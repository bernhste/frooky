import { Direction } from "./decoders/decodable";
import { DecoderSettings, FrookySettings, HookSettings, BaseDecoderSettings } from "./frookySettings";

export const DEFAULT_DECODE_AT: Direction = "in";

export const DEFAULT_BASE_DECODER_SETTINGS: BaseDecoderSettings = {
  maxDepth: 10,
  maxItems: 100,
  maxLength: 1000,
  byteFormat: "auto",
  decoder: undefined,
};

export const DEFAULT_DECODER_SETTINGS: DecoderSettings = {
  ...DEFAULT_BASE_DECODER_SETTINGS,
  length: undefined,
  offset: undefined,
  decoderOptions: undefined,
  argFilter: undefined,
};

export const DEFAULT_HOOK_SETTINGS: HookSettings = {
  maxStackFrames: 5,
  nativeStackTrace: false,
  javaStackTrace: false,
  callerFilter: null,
  early: false,
};

export const DEFAULT_FROOKY_SETTINGS: FrookySettings = {
  hookSettings: DEFAULT_HOOK_SETTINGS,
  decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
};

export const DEFAULT_SETTING_LOG_LEVEL = "info";
export const SEND_INTERVAL_MS = 100;
export const SEND_BATCH_SIZE = 200;
export const MAX_EVENT_QUEUE_SIZE = 10000;
export const PROGRESS_INTERVAL_MS = 250;
export const SELF_TERMINATION_RECEIPT_TIMEOUT_MS = 500;
