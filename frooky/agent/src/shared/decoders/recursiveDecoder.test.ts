import { DEFAULT_DECODER_SETTINGS } from "../defaultValues";
import type { DecoderSettings } from "../frookySettings";
import type { Decoder } from "./baseDecoder";
import { decodeWithItemBudget, expansionLimit, MAX_DEPTH_MARKER, MAX_ITEMS_PER_VALUE, MAX_ITEMS_PER_VALUE_MARKER } from "./recursiveDecoder";

function withItemBudget(decode: () => unknown): unknown {
  return decodeWithItemBudget({ decode: () => ({ type: "test", value: decode() }) } as unknown as Decoder<null>, null).value;
}

// how many containers with these settings expansionLimit() lets expand before it returns a marker, and the marker
function expandAll(settings: DecoderSettings = DEFAULT_DECODER_SETTINGS): { expanded: number; marker: string | null } {
  let expanded = 0;
  for (; expanded <= MAX_ITEMS_PER_VALUE; expanded++) {
    const marker = expansionLimit(settings);
    if (marker !== null) return { expanded, marker };
  }
  return { expanded, marker: null };
}

const CONTAINERS = MAX_ITEMS_PER_VALUE / DEFAULT_DECODER_SETTINGS.maxItems;

describe("expansionLimit()", () => {
  it("returns the max depth marker once no depth is left", () => {
    expect(withItemBudget(() => expansionLimit({ ...DEFAULT_DECODER_SETTINGS, maxDepth: 0 }))).toBe(MAX_DEPTH_MARKER);
  });

  it("lets the containers of one value expand MAX_ITEMS_PER_VALUE elements, maxItems per container", () => {
    expect(withItemBudget(() => expandAll())).toEqual({ expanded: CONTAINERS, marker: MAX_ITEMS_PER_VALUE_MARKER });
    expect(withItemBudget(() => expandAll({ ...DEFAULT_DECODER_SETTINGS, maxItems: 10 }))).toEqual({
      expanded: MAX_ITEMS_PER_VALUE / 10,
      marker: MAX_ITEMS_PER_VALUE_MARKER,
    });
  });

  it("gives each value a budget of its own", () => {
    withItemBudget(() => expandAll());

    expect(withItemBudget(() => expandAll())).toEqual({ expanded: CONTAINERS, marker: MAX_ITEMS_PER_VALUE_MARKER });
  });

  it("gives a value decoded while another one is a budget of its own, and restores the other's", () => {
    const result = withItemBudget(() => {
      expansionLimit(DEFAULT_DECODER_SETTINGS);
      const inner = withItemBudget(() => expandAll());
      return { inner, outer: expandAll() };
    });

    expect(result).toEqual({
      inner: { expanded: CONTAINERS, marker: MAX_ITEMS_PER_VALUE_MARKER },
      outer: { expanded: CONTAINERS - 1, marker: MAX_ITEMS_PER_VALUE_MARKER },
    });
  });

  it("has no budget outside decodeWithItemBudget()", () => {
    expect(expandAll()).toEqual({ expanded: MAX_ITEMS_PER_VALUE + 1, marker: null });
  });
});
