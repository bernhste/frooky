import type { LogLevel } from "./logger";
import { logger } from "./logger";
import { runOnNewThread } from "./testSupport";

describe("logger", () => {
  let spy: Mock | undefined;

  beforeEach(() => {
    logger.setVerbosity("error");
  });

  afterEach(() => {
    logger.flush();
    spy?.mockRestore();
    spy = undefined;
  });

  describe("configuration", () => {
    it("defaults to error verbosity", () => {
      spy = spyOn(console, "error").mockImplementation(() => {});
      logger.error("boom");
      expect(spy).toHaveBeenCalled();
    });

    it("setVerbosity() changes which levels are logged", () => {
      logger.setVerbosity("warn");

      const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
      spy = spyOn(console, "error").mockImplementation(() => {});

      logger.warn("careful");
      logger.error("failure");

      expect(warnSpy).toHaveBeenCalled();
      expect(spy).toHaveBeenCalled();

      warnSpy.mockRestore();
    });
  });

  describe("verbosity filtering", () => {
    const cases: Array<{
      verbosity: LogLevel;
      call: "error" | "warn" | "info" | "debug";
      method: "error" | "warn" | "log" | "debug";
      expectLogged: boolean;
    }> = [
      { verbosity: "none", call: "error", method: "error", expectLogged: false },
      { verbosity: "error", call: "error", method: "error", expectLogged: true },
      { verbosity: "error", call: "warn", method: "warn", expectLogged: false },
      { verbosity: "warn", call: "warn", method: "warn", expectLogged: true },
      { verbosity: "warn", call: "info", method: "log", expectLogged: false },
      { verbosity: "info", call: "info", method: "log", expectLogged: true },
      { verbosity: "info", call: "debug", method: "debug", expectLogged: false },
      { verbosity: "debug", call: "debug", method: "debug", expectLogged: true },
    ];

    for (const { verbosity, call, method, expectLogged } of cases) {
      it(`verbosity="${verbosity}" ${expectLogged ? "allows" : "suppresses"} .${call}()`, () => {
        logger.setVerbosity(verbosity);

        spy = spyOn(console, method).mockImplementation(() => {});
        logger[call]("message");

        if (expectLogged) {
          expect(spy).toHaveBeenCalled();
        } else {
          expect(spy).not.toHaveBeenCalled();
        }
      });
    }
  });

  describe("message formatting", () => {
    it("passes the message through without a level prefix or colors", () => {
      logger.setVerbosity("info");

      spy = spyOn(console, "log").mockImplementation(() => {});
      logger.info("connected");

      expect(spy).toHaveBeenCalledWith("connected");
    });
  });

  describe("console target dispatch", () => {
    it("routes info to console.log", () => {
      logger.setVerbosity("info");
      spy = spyOn(console, "log").mockImplementation(() => {});
      logger.info("x");
      expect(spy).toHaveBeenCalled();
    });

    it("routes warn to console.warn", () => {
      logger.setVerbosity("warn");
      spy = spyOn(console, "warn").mockImplementation(() => {});
      logger.warn("x");
      expect(spy).toHaveBeenCalled();
    });

    it("routes error to console.error", () => {
      spy = spyOn(console, "error").mockImplementation(() => {});
      logger.error("x");
      expect(spy).toHaveBeenCalled();
    });

    it("routes debug to console.debug", () => {
      logger.setVerbosity("debug");
      spy = spyOn(console, "debug").mockImplementation(() => {});
      logger.debug("x");
      expect(spy).toHaveBeenCalled();
    });
  });

  describe("flush()", () => {
    it("synchronously writes pending app-thread console logs in order", () => {
      logger.setVerbosity("info");
      spy = spyOn(console, "log").mockImplementation(() => {});

      runOnNewThread(() => {
        logger.info("from-app-1");
        logger.info("from-app-2");
      });

      // queued while on the app thread, not written synchronously
      expect(spy).not.toHaveBeenCalled();

      logger.flush();
      expect(spy.mock.calls).toEqual([["from-app-1"], ["from-app-2"]]);
    });
  });
});
