import { Decoder } from "./baseDecoder";
import type { DecodedValue } from "./decodedValue";
import type { DecoderArgValues } from "./decoderArgs";
import type { DecoderSettings } from "../frookySettings";

export const MAX_DEPTH_MARKER = "[max depth reached]";
export const MAX_ITEMS_PER_VALUE_MARKER = "[max items per value reached]";

// Caps total expanded elements per value to prevent maxItems ** maxDepth blowups
// and exhausting ART's 51,200 JNI global reference limit.
export const MAX_ITEMS_PER_VALUE = 20_000;

let itemsLeft = Infinity;

// Saves and restores the outer budget so re-entrant hooks (e.g. inside toString) get their own.
export function decodeWithItemBudget<TValue>(decoder: Decoder<TValue>, value: TValue, args?: DecoderArgValues): DecodedValue {
  const outer = itemsLeft;
  itemsLeft = MAX_ITEMS_PER_VALUE;
  try {
    return decoder.decode(value, args);
  } finally {
    itemsLeft = outer;
  }
}

export function childSettings(settings: DecoderSettings): DecoderSettings {
  return { ...settings, maxDepth: settings.maxDepth - 1 };
}

export function expansionLimit(settings: DecoderSettings): string | null {
  if (settings.maxDepth <= 0) return MAX_DEPTH_MARKER;
  if (itemsLeft < settings.maxItems) return MAX_ITEMS_PER_VALUE_MARKER;
  itemsLeft -= settings.maxItems;
  return null;
}

export abstract class RecursiveDecoder<TValue> extends Decoder<TValue> {
  private readonly childSettings = childSettings(this.settings);

  public decode(value: TValue, args?: DecoderArgValues): DecodedValue {
    const marker = expansionLimit(this.settings);
    if (marker !== null) {
      return { type: this.type, name: this.name, value: marker };
    }
    return this.decodeRecursive(value, this.childSettings, args);
  }

  // Pass `this.settings` instead of `childSettings` when delegating the current level to another decoder.
  protected abstract decodeRecursive(value: TValue, childSettings: DecoderSettings, args?: DecoderArgValues): DecodedValue;
}
