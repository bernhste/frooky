import type { NativeArgSlot } from "../../gum/nativeFloatArgs";
import { bitsFromNumber } from "../../gum/nativeFloatArgs";
import type { Param, RetType } from "../../shared/decoders/decodable";
import { describeSetError, warnValueNotSet } from "../../shared/hook/setValue";
import { logger } from "../../shared/logger";
import type { BitsSource, JavaReferenceBuilder, NativeSetValue } from "./nativeSetValue";
import { bytesSource, nativeSetValue } from "./nativeSetValue";

type PlannedSet = { bits: BitsSource; paramIndex: number; slot: NativeArgSlot };
type PlannedWrite = { paramIndex: number; bytes: Uint8Array };
type PlannedReturnSet = { bits: BitsSource; isFloat: boolean; byteLength: 4 | 8 };

export type ValueChanges = {
  sets: PlannedSet[];
  writesIn: PlannedWrite[];
  writesOut: PlannedWrite[];
  returnSet?: PlannedReturnSet;
  // The parameters whose value changes before and after the call.
  changedIn: ReadonlySet<number>;
  changedOut: ReadonlySet<number>;
};

function sourceOf(built: NativeSetValue): BitsSource {
  if ("bits" in built) return built.bits;
  if ("bytes" in built) return bytesSource(built.bytes);
  const bits = bitsFromNumber(built.float, built.byteLength);
  return () => bits;
}

// Builds what a hook's `set` does, once at install time. A value the C type can't take is reported here, so
// that a running hook never checks it again.
export function planValueChanges(
  target: string,
  params: Param[] | undefined,
  returns: RetType | undefined,
  argSlots: readonly NativeArgSlot[],
  returnsFloat: boolean,
  buildJavaReference?: JavaReferenceBuilder,
): ValueChanges {
  const sets: PlannedSet[] = [];
  const writesIn: PlannedWrite[] = [];
  const writesOut: PlannedWrite[] = [];
  let returnSet: PlannedReturnSet | undefined;

  const report = (what: string, e: unknown) => {
    warnValueNotSet(target, what, describeSetError(e));
  };

  (params ?? []).forEach((param, paramIndex) => {
    const slot = argSlots[paramIndex];
    if (param.settings.set === undefined) return;
    try {
      const built = nativeSetValue(param, param.settings.set, buildJavaReference);
      if ("bytes" in built) {
        // The app keeps its own pointer across the call, so an `out` or `inout` value goes into the memory it points at.
        if (param.direction === "in") {
          if (slot !== undefined) sets.push({ paramIndex, slot, bits: bytesSource(built.bytes) });
        } else if (param.direction === "out") {
          writesOut.push({ paramIndex, bytes: built.bytes });
        } else {
          writesIn.push({ paramIndex, bytes: built.bytes });
        }
        return;
      }
      if (param.direction === "out") {
        logger.warn(
          `${target}: 'set' on the parameter #${paramIndex} has no effect with 'direction: out', because the caller passes the argument before the call.`,
        );
        return;
      }
      if (slot !== undefined) sets.push({ paramIndex, slot, bits: sourceOf(built) });
    } catch (e) {
      report(`'set' of the parameter #${paramIndex}`, e);
    }
  });

  if (returns?.settings.set !== undefined) {
    try {
      const built = nativeSetValue(returns, returns.settings.set, buildJavaReference);
      returnSet = { bits: sourceOf(built), isFloat: returnsFloat, byteLength: "float" in built ? built.byteLength : 8 };
    } catch (e) {
      report("'set' of the return value", e);
    }
  }

  return {
    sets,
    writesIn,
    writesOut,
    returnSet,
    changedIn: new Set([...sets, ...writesIn].map(({ paramIndex }) => paramIndex)),
    changedOut: new Set(writesOut.map(({ paramIndex }) => paramIndex)),
  };
}

export function applyWrites(target: string, writes: readonly PlannedWrite[], args: readonly NativePointer[]): void {
  for (const { paramIndex, bytes } of writes) {
    const pointer = args[paramIndex];
    if (pointer === undefined || pointer.isNull()) continue;
    try {
      pointer.writeByteArray(Array.from(bytes));
    } catch (e) {
      logger.warn(`${target}: 'set' of the parameter #${paramIndex} couldn't write into its memory: ${e}. It may be read-only.`);
    }
  }
}
