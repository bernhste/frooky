import { isJsThread, runOnJsThread } from "./jsThread";

export type LogLevel = "none" | "error" | "warn" | "info" | "debug";

const levelOrder: Record<LogLevel, number> = {
  none: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
};

let verbosity: LogLevel = "error";

const pendingLogs: { level: LogLevel; msg: string }[] = [];

function shouldLog(level: LogLevel): boolean {
  return levelOrder[verbosity] >= levelOrder[level];
}

// Messages from app threads are queued and written from the JS thread: writing on an app thread can deadlock
// the app while libc read/write are hooked. JS thread messages queue behind pending ones to keep the order.
function emit(level: LogLevel, msg: string): void {
  if (!shouldLog(level)) return;

  if (pendingLogs.length > 0 || !isJsThread()) {
    if (pendingLogs.push({ level, msg }) === 1) runOnJsThread(writePendingLogs);
    return;
  }
  write(level, msg);
}

function writePendingLogs(): void {
  while (pendingLogs.length > 0) {
    for (const { level, msg } of pendingLogs.splice(0)) write(level, msg);
  }
}

function write(level: LogLevel, msg: string): void {
  switch (level) {
    case "info":
      console.log(msg);
      break;
    case "warn":
      console.warn(msg);
      break;
    case "error":
      console.error(msg);
      break;
    case "debug":
      console.debug(msg);
      break;
    default:
      console.log(msg);
      break;
  }
}

export const logger = {
  setVerbosity: (level: LogLevel) => {
    verbosity = level;
  },
  isEnabled: (level: LogLevel) => shouldLog(level),
  flush: () => {
    if (isJsThread()) writePendingLogs();
    else if (pendingLogs.length > 0) runOnJsThread(writePendingLogs);
  },
  debug: (msg: string) => emit("debug", msg),
  info: (msg: string) => emit("info", msg),
  warn: (msg: string) => emit("warn", msg),
  error: (msg: string) => emit("error", msg),
};

export type Logger = typeof logger;
