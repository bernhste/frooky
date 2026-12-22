import type { Direction } from "./decoders/decodable";
import type { DecoderSettings, FrookySettings, HookSettings, BaseDecoderSettings } from "./frookySettings";

export const DEFAULT_DECODE_AT: Direction = "in";

export const DEFAULT_BASE_DECODER_SETTINGS: BaseDecoderSettings = {
  maxDepth: 10,
  maxItems: 100,
  maxLength: 1000,
  byteFormat: "auto",
};

export const DEFAULT_DECODER_SETTINGS: DecoderSettings = {
  ...DEFAULT_BASE_DECODER_SETTINGS,
  decoder: undefined,
  slice: undefined,
  decoderOptions: undefined,
  argFilter: undefined,
  set: undefined,
};

export const DEFAULT_HOOK_SETTINGS: HookSettings = {
  maxStackFrames: 5,
  nativeStackTrace: false,
  javaStackTrace: false,
  callerFilter: null,
  installEarly: false,
};

export const DEFAULT_FROOKY_SETTINGS: FrookySettings = {
  hookSettings: DEFAULT_HOOK_SETTINGS,
  decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
};

export const DEFAULT_SETTING_LOG_LEVEL = "info";
export const SEND_INTERVAL_MS = 100;
export const SEND_BATCH_SIZE = 200;
export const MAX_EVENT_QUEUE_SIZE = 10000;
export const FLUSH_BUDGET_MS = 5;
export const PAUSE_MS = 1;
export const BREAK_INTERVAL_MS = 20;
export const BUSY_EVENTS_PER_MS = 15;
export const PROGRESS_INTERVAL_MS = 250;
export const SELF_TERMINATION_RECEIPT_TIMEOUT_MS = 500;
