import { Direction } from "./decoders/decodable";
import { DecoderSettings, FrookySettings, HookSettings, BaseDecoderSettings } from "./frookySettings";

export const DEFAULT_DECODE_AT: Direction = "in";

export const DEFAULT_BASE_DECODER_SETTINGS: BaseDecoderSettings = {
  maxDepth: 10,
  maxItems: 100,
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
  callerFilter: [],
  early: false,
};

export const DEFAULT_FROOKY_SETTINGS: FrookySettings = {
  hookSettings: DEFAULT_HOOK_SETTINGS,
  decoderSettings: DEFAULT_BASE_DECODER_SETTINGS,
};

export const DEFAULT_SETTING_LOG_LEVEL = "info";
export const DEFAULT_SETTING_LOG_TO = "console";
// interval for sending cached events to the host
export const SEND_INTERVAL_MS = 100;

// number of events sent per batch; reaching it schedules an immediate flush on the JS thread
export const SEND_BATCH_SIZE = 200;

// maximum number of events buffered in the event sender before new events are dropped
export const MAX_EVENT_QUEUE_SIZE = 10000;

// minimum interval between two progress reports to the host
export const PROGRESS_INTERVAL_MS = 250;
