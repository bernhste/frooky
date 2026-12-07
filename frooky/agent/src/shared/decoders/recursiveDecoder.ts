import { Decoder } from "./baseDecoder";
import { DecodedValue } from "./decodedValue";
import { DecoderArgValues } from "./decoderArgs";
import { DecoderSettings } from "../frookySettings";

export const MAX_DEPTH_MARKER = "[max depth reached]";
export const MAX_ITEMS_PER_VALUE_MARKER = "[max items per value reached]";

// How many elements the containers of one value may expand in all. maxDepth and maxItems alone allow
// maxItems ** maxDepth: a list of the app that holds itself 100 times would be expanded 100^10 times with the
// defaults. On Android, each element's Java wrapper also holds a JNI global reference until it is garbage
// collected, and ART aborts the app once 51,200 are held.
export const MAX_ITEMS_PER_VALUE = 20_000;

// the elements the value being decoded may still expand, see withItemBudget()
let itemsLeft = Infinity;

// Runs `decode` for one value with a budget of MAX_ITEMS_PER_VALUE. A hook that runs while it decodes, e.g. in a
// toString() of the app, decodes with a budget of its own.
export function withItemBudget<T>(decode: () => T): T {
  const outer = itemsLeft;
  itemsLeft = MAX_ITEMS_PER_VALUE;
  try {
    return decode();
  } finally {
    itemsLeft = outer;
  }
}

// `maxDepth` counts the container levels left to expand, so each level down gets one less.
export function childSettings(settings: DecoderSettings): DecoderSettings {
  return { ...settings, maxDepth: settings.maxDepth - 1 };
}

// Called by a container before it expands its elements: the marker to decode it as instead, once no depth is left
// or the value's budget has no room for `maxItems` more elements, else null. Leaf values (primitives, strings, ...)
// are always decoded.
export function expansionLimit(settings: DecoderSettings): string | null {
  if (settings.maxDepth <= 0) return MAX_DEPTH_MARKER;
  if (itemsLeft < settings.maxItems) return MAX_ITEMS_PER_VALUE_MARKER;
  itemsLeft -= settings.maxItems;
  return null;
}

// Base class of decoders for values that contain other values (arrays, maps, bundles, ...), decoded as the marker of
// expansionLimit() once it says so. Leaf decoders extend Decoder directly.
export abstract class RecursiveDecoder<TValue> extends Decoder<TValue> {
  public decode(value: TValue, args?: DecoderArgValues): DecodedValue {
    const marker = expansionLimit(this.settings);
    if (marker !== null) {
      return { type: this.type, name: this.name, value: marker };
    }
    return this.decodeRecursive(value, childSettings(this.settings), args);
  }

  // `childSettings` are for the elements, one level deeper. A decoder that delegates its own level to another
  // decoder (e.g. a map to its key set) passes `this.settings` instead.
  protected abstract decodeRecursive(value: TValue, childSettings: DecoderSettings, args?: DecoderArgValues): DecodedValue;
}
