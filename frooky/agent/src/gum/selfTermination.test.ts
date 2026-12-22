import { JS_THREAD_POLL_MS } from "../shared/jsThread";
import type { PlatformStackTrace } from "../shared/platformStackTrace";
import { canCompileCModule, describeWithCModule, itOnAndroid, waitUntil } from "../shared/testSupport";
import type { SelfTerminationReport, Terminator } from "./selfTermination";
import { watchSelfTermination } from "./selfTermination";

const SIGKILL = 9;
const fakeStackTrace: PlatformStackTrace = { build: () => ({ javaStackTrace: ["com.example.App.check (App.kt:1)"], nativeStackTrace: [] }) };

// Stand-ins for the libc functions, which would end the test process.
const cm = canCompileCModule
  ? new CModule(
      `
  extern int fork (void);
  extern int waitpid (int, int *, int);
  extern void _exit (int);
  volatile int calls = 0;
  int fake_kill (int pid, int sig) { calls++; return pid + sig; }
  void fake_exit (int status) { calls += status; }
  int fork_and_exit (void) {
    int pid = fork ();
    if (pid == 0) {
      fake_exit (1);
      _exit (0);
    }
    return pid;
  }
  int has_exited (int pid) { return waitpid (pid, 0, 1) == pid; }
  `,
      {
        fork: Module.getGlobalExportByName("fork"),
        waitpid: Module.getGlobalExportByName("waitpid"),
        _exit: Module.getGlobalExportByName("_exit"),
      },
    )
  : null!;
const fakeKill = canCompileCModule ? new NativeFunction(cm.fake_kill, "int", ["int", "int"]) : null!;
const fakeExit = canCompileCModule ? new NativeFunction(cm.fake_exit, "void", ["int"]) : null!;
const TERMINATORS: Terminator[] = canCompileCModule
  ? [
      { name: "kill", address: cm.fake_kill, pidArg: 0, signalArg: 1 },
      { name: "exit", address: cm.fake_exit },
    ]
  : [];

// Filtering in JS is for processes without CModule, which these stand-ins need: ios/iosSelfTermination.test.ts tests it there.
for (const inJs of [false, true]) {
  describeWithCModule(`watchSelfTermination() ${inJs ? "in JS" : "in native code"}`, () => {
    let reports: SelfTerminationReport[];
    let watch: { detach(): void } | undefined;

    const startWatch = (overrides: Partial<Parameters<typeof watchSelfTermination>[0]> = {}) => {
      watch = watchSelfTermination({
        stackTrace: fakeStackTrace,
        terminators: TERMINATORS,
        inJs,
        deliver: (report, received) => {
          reports.push(report);
          received();
        },
        ...overrides,
      });
      Interceptor.flush();
    };

    beforeEach(() => {
      reports = [];
    });

    afterEach(() => {
      watch?.detach();
      watch = undefined;
      Interceptor.flush();
    });

    it("reports a fatal signal the process sends itself, with the stack", () => {
      startWatch();

      fakeKill(Process.id, SIGKILL);

      expect(reports).toHaveLength(1);
      expect(reports[0].call).toBe(`kill(${Process.id}, SIGKILL)`);
      expect(reports[0].javaStackTrace).toEqual(["com.example.App.check (App.kt:1)"]);
    });

    it("reports an exit with its status", () => {
      startWatch();

      fakeExit(3);

      expect(reports.map(({ call }) => call)).toEqual(["exit(3)"]);
    });

    it("ignores other processes and signals that end nothing", () => {
      startWatch();

      fakeKill(Process.id + 1, SIGKILL);
      fakeKill(Process.id, 0);
      fakeKill(Process.id, 1000);
      fakeKill(Process.id, 3);

      expect(reports).toEqual([]);
    });

    it("reports each way to end the process once", () => {
      startWatch();

      fakeKill(Process.id, SIGKILL);
      fakeKill(Process.id, SIGKILL);
      fakeKill(Process.id, 15);

      expect(reports).toHaveLength(2);
    });

    it("holds an app thread until the report is received", async () => {
      let receivedAt = 0;
      let returnedAt = 0;
      startWatch({
        receiptTimeoutMs: 10000,
        deliver: (_report, received) => {
          setTimeout(() => {
            receivedAt = Date.now();
            received();
          }, 50);
        },
      });

      runOnAppThread(() => (returnedAt = Date.now()));
      await waitUntil(() => returnedAt !== 0, "the app thread to go on");

      expect(receivedAt).toBeGreaterThan(0);
      expect(returnedAt).toBeGreaterThanOrEqual(receivedAt);
    });

    it("lets the app thread go on without a receipt", async () => {
      let delivered = false;
      let returned = false;
      startWatch({ receiptTimeoutMs: JS_THREAD_POLL_MS * 5, deliver: () => (delivered = true) });

      runOnAppThread(() => (returned = true));
      await waitUntil(() => returned, "the app thread to go on");

      expect(delivered).toBe(true);
    });

    (inJs ? it.skip : itOnAndroid)("doesn't hang or report a forked child that exits", async () => {
      startWatch();

      const child = new NativeFunction(cm.fork_and_exit, "int", [])();

      expect(child).toBeGreaterThan(0);
      const hasExited = new NativeFunction(cm.has_exited, "int", ["int"]);
      await waitUntil(() => hasExited(child) === 1, "the forked child to exit");
      expect(reports).toEqual([]);
    });

    it("reports nothing after detach()", () => {
      startWatch();
      watch!.detach();
      Interceptor.flush();

      fakeExit(0);

      expect(reports).toEqual([]);
    });
  });
}

const threadModule = canCompileCModule
  ? new CModule(
      `
  extern int pthread_create (void *, const void *, void * (*) (void *), void *);
  extern int fake_kill (int, int);
  extern void done (void);
  static void * run (void * pid) { fake_kill ((int) (long) pid, 9); done (); return 0; }
  static void * thread;
  void start (long pid) { pthread_create (&thread, 0, run, (void *) pid); }
  `,
      {
        pthread_create: Module.getGlobalExportByName("pthread_create"),
        fake_kill: cm.fake_kill,
        done: new NativeCallback(() => onDone(), "void", []),
      },
    )
  : null!;
let onDone = (): void => {};

// Doesn't join, as the JS thread has to send the report meanwhile.
function runOnAppThread(done: () => void): void {
  onDone = done;
  new NativeFunction(threadModule.start, "void", ["long"])(Process.id);
}
