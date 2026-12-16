// Runs the Swift ABI probe (swiftAbiProbe.ts) in the iOS target app, prints where the type catalog found each value and
// writes the report as JSON, see docs/swift-abi.md. A diagnostic, not a test: it exits with 1 only if it can't call an
// app function or one returns another value.
//
//   tsx probes/ios/runSwiftAbiProbe.ts --simulator [-o <report>]            the app in the booted iOS Simulator, launched
//   tsx probes/ios/runSwiftAbiProbe.ts -U [-o <report>]                     the app on the USB device, spawned
//   tsx probes/ios/runSwiftAbiProbe.ts -D <id> [-o <report>]                the app on the device with this id, spawned
//   tsx probes/ios/runSwiftAbiProbe.ts -H <host> -n <name> [-o <report>]    an already-running app (e.g. FridaGadget), attached
//
// -n <name> or -p <pid> attaches instead of spawning on -U, -D or -H. FRIDA_TEST_APP names another app to spawn than
// the target app, DEVICE_UDID another simulator than the booted one.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import frida from "frida";

const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PROBE_SOURCE = path.join(AGENT_DIR, "probes", "ios", "swiftAbiProbe.ts");
const PROBE_BUNDLE = path.join(AGENT_DIR, "dist", "probe-swift-abi-ios.js");
const TARGET_APP = process.env.FRIDA_TEST_APP || "value_passing.frooky.target.app";
// how long a spawned app may take to load its Swift types
const READY_TIMEOUT_MS = 30_000;

type ProbeReport = { label: string; ok: boolean; result?: number; expected: number; error?: string };
type Located = { summary: string };
type CatalogReport = { label: string; ok: boolean; result?: number; error?: string; arguments?: Located[]; returnValue?: Located };

// e.g. `ok     String: x0, x1 -> x0, x1`
function catalogLine(entry: CatalogReport): string {
  if (entry.error) return `FAILED ${entry.label}: ${entry.error}`;
  const args = (entry.arguments ?? []).map((arg) => arg.summary).join("; ");
  const outcome = `${args}${entry.returnValue ? ` -> ${entry.returnValue.summary}` : ""}`;
  return `${entry.ok ? "ok    " : "FAILED"} ${entry.label}: ${outcome}${entry.ok ? "" : `, the app's function returned ${entry.result}`}`;
}

function options() {
  const { values } = parseArgs({
    options: {
      simulator: { type: "boolean", default: false },
      usb: { type: "boolean", short: "U", default: false },
      device: { type: "string", short: "D" },
      host: { type: "string", short: "H" },
      "attach-name": { type: "string", short: "n" },
      "attach-pid": { type: "string", short: "p" },
      output: { type: "string", short: "o", default: "swift-abi-probe.json" },
    },
  });
  if ([values.simulator, values.usb, values.device !== undefined, values.host !== undefined].filter(Boolean).length !== 1) {
    throw new Error("Pass one of --simulator, -U, -D <id> or -H <host>");
  }
  const attachName = values["attach-name"];
  const attachPid = values["attach-pid"];
  if (attachName !== undefined && attachPid !== undefined) {
    throw new Error("Pass at most one of -n <name> and -p <pid>");
  }
  if (values.simulator && (attachName !== undefined || attachPid !== undefined)) {
    throw new Error("-n and -p are for -U, -D or -H, not --simulator");
  }
  // npm runs scripts in frooky/agent: a relative path is the caller's
  return { ...values, attachName, attachPid, output: path.resolve(process.env.INIT_CWD ?? process.cwd(), values.output) };
}

// Bundles the probe with this package's frida-compile, as build.js does for the agents
function compileProbe(): string {
  const require = createRequire(import.meta.url);
  const packageJsonPath = require.resolve("frida-compile/package.json");
  const { bin } = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  const cliPath = path.join(path.dirname(packageJsonPath), typeof bin === "string" ? bin : bin["frida-compile"]);
  const result = spawnSync(process.execPath, [cliPath, PROBE_SOURCE, "-o", PROBE_BUNDLE, "-T", "none"], { stdio: "inherit" });
  if (result.status !== 0) throw new Error(`frida-compile failed with ${result.error ?? `exit code ${result.status}`}`);
  return fs.readFileSync(PROBE_BUNDLE, "utf8");
}

// `xcrun simctl <command> [options] <simulator> <app>`: simctl takes options only before the simulator
function simctl(command: string, options: string[], app: string): string {
  const simulator = process.env.DEVICE_UDID || "booted";
  const result = spawnSync("xcrun", ["simctl", command, ...options, simulator, app], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`xcrun simctl ${command} failed: ${result.stderr || result.error}`);
  return result.stdout;
}

// The app's process and how to end it. Frida can't spawn the simulator's apps, so a simulator app is launched with
// simctl and attached to.
async function startApp(opts: ReturnType<typeof options>): Promise<{
  session: frida.Session;
  attached: boolean;
  appName: string;
  resume: () => Promise<void>;
  stop: () => Promise<void>;
  device?: Record<string, unknown>;
}> {
  if (opts.simulator) {
    // e.g. `value_passing.frooky.target.app: 4242`
    const pid = Number(simctl("launch", ["--terminate-running-process"], TARGET_APP).trim().split(" ").pop());
    const session = await (await frida.getLocalDevice()).attach(pid);
    return {
      session,
      attached: false,
      appName: TARGET_APP,
      resume: async () => undefined,
      stop: async () => void simctl("terminate", [], TARGET_APP),
    };
  }
  const device = opts.usb
    ? await frida.getUsbDevice()
    : opts.host !== undefined
      ? await frida.getDeviceManager().addRemoteDevice(opts.host)
      : await frida.getDevice(opts.device!);
  // without its name and identifiers
  const { os, platform, arch } = await device.querySystemParameters();
  const deviceMeta = { type: device.type, os, platform, arch };
  if (opts.attachName !== undefined || opts.attachPid !== undefined) {
    const target = opts.attachName ?? Number(opts.attachPid);
    const session = await device.attach(target);
    return {
      session,
      attached: true,
      appName: opts.attachName ?? `pid:${opts.attachPid}`,
      resume: async () => undefined,
      stop: async () => undefined,
      device: deviceMeta,
    };
  }
  const pid = await device.spawn(TARGET_APP);
  const session = await device.attach(pid);
  return {
    session,
    attached: false,
    appName: TARGET_APP,
    resume: () => device.resume(pid),
    stop: () => device.kill(pid),
    device: deviceMeta,
  };
}

// The version of the Frida binding: its package.json isn't in its package's `exports`, so it is the first one above
// its entry point, e.g. node_modules/frida/build/src/frida.js
function fridaBindingVersion(): string | undefined {
  let dir = path.dirname(createRequire(import.meta.url).resolve("frida"));
  for (;;) {
    const packageJsonPath = path.join(dir, "package.json");
    if (fs.existsSync(packageJsonPath)) return JSON.parse(fs.readFileSync(packageJsonPath, "utf8")).version;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

// Where the runner ran: the Mac's Xcode, which built the simulator, and the versions of Node and its Frida binding.
// Leaves out what it can't find rather than lose the report.
function host(): Record<string, unknown> {
  let fridaBinding: string | undefined;
  try {
    fridaBinding = fridaBindingVersion();
  } catch {
    fridaBinding = undefined;
  }
  // e.g. `Xcode 26.3\nBuild version 17C52`
  const xcodebuild = process.platform === "darwin" ? spawnSync("xcrun", ["xcodebuild", "-version"], { encoding: "utf8" }) : undefined;
  const xcode = xcodebuild?.status === 0 ? xcodebuild.stdout.trim().split("\n").join(", ") : undefined;
  return { platform: process.platform, arch: process.arch, node: process.version, ...(fridaBinding && { fridaBinding }), ...(xcode && { xcode }) };
}

async function waitUntilReady(script: frida.Script): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!(await script.exports.ready())) {
    if (Date.now() > deadline) throw new Error(`${TARGET_APP} didn't load its Swift types within ${READY_TIMEOUT_MS / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function main(): Promise<number> {
  const opts = options();
  const source = compileProbe();
  const app = await startApp(opts);
  try {
    const script = await app.session.createScript(source);
    script.message.connect((message) => {
      if (message.type === frida.MessageType.Error) console.error(message.stack ?? message.description);
    });
    await script.load();
    await app.resume();
    if (app.attached) {
      if (!(await script.exports.ready())) {
        console.warn(
          `Warning: MASTestApp.MastgSwiftApis isn't loaded in '${app.appName}' (install tests/target-apps/ios/value-passing for the app probes); collecting environment and framework layouts.`,
        );
      }
    } else {
      await waitUntilReady(script);
    }
    const report = await script.exports.run();
    const isSimulator = opts.simulator || Boolean((report.environment as Record<string, unknown> | undefined)?.simulator);
    const mode = isSimulator ? "simulator" : "device";
    const meta = { app: app.appName, date: new Date().toISOString(), mode, host: host(), ...(app.device && { device: app.device }) };
    fs.writeFileSync(opts.output, `${JSON.stringify({ ...meta, ...report }, null, 2)}\n`);

    const catalog = report.catalog as CatalogReport[];
    console.log("Type catalog (arguments -> return value):");
    for (const entry of catalog) console.log(catalogLine(entry));
    const specialCases = report.specialCases as ProbeReport[];
    console.log("Special cases:");
    for (const probe of specialCases) {
      const outcome = probe.error ?? `returned ${probe.result}${probe.ok ? "" : `, expected ${probe.expected}`}`;
      console.log(`${probe.ok ? "ok    " : "FAILED"} ${probe.label}: ${outcome}`);
    }
    console.log(`Report: ${opts.output}`);
    return [...catalog, ...specialCases].every((probe) => probe.ok) ? 0 : 1;
  } finally {
    await app.session.detach().catch(() => undefined);
    await app.stop().catch(() => undefined);
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
