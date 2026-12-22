import type { NativeArgSlot } from "../../../gum/nativeFloatArgs";
import { describeSetError, SetNotSupported, warnValueNotSet } from "../../../shared/hook/setValue";
import { logger } from "../../../shared/logger";
import type { ArgPlace } from "../objcStructs";
import type { ObjcHook } from "./objcHook";
import { describeObjcHook } from "./objcHook";
import type { ObjcSetSource } from "./objcSetValue";
import { objcSetSource } from "./objcSetValue";

type ObjcSet = { paramIndex: number; place: NativeArgSlot; source: ObjcSetSource };
export type ObjcChanges = { sets: ObjcSet[]; returnSet?: ObjcSetSource; changedParams: ReadonlySet<number> };

// Builds what a hook's `set` writes, once at install time. An encoding that can't take the value is reported here.
export function planObjcChanges(hook: ObjcHook, argPlaces: readonly ArgPlace[]): ObjcChanges {
  const sets: ObjcSet[] = [];
  let returnSet: ObjcSetSource | undefined;
  const report = (what: string, e: unknown) => {
    warnValueNotSet(describeObjcHook(hook), what, describeSetError(e));
  };

  hook.params.forEach((param, paramIndex) => {
    if (param.settings.set === undefined) return;
    if (param.direction === "out") {
      logger.warn(`${describeObjcHook(hook)}: 'set' on the parameter #${paramIndex} has no effect with 'direction: out'.`);
      return;
    }
    const place = argPlaces[paramIndex];
    const encoding = hook.encodedArgTypes[paramIndex];
    if (place === undefined || encoding === undefined || place.kind === "struct") {
      report(`'set' of the parameter #${paramIndex}`, new SetNotSupported("frooky doesn't know where this argument is passed"));
      return;
    }
    try {
      sets.push({ paramIndex, place, source: objcSetSource(encoding, param.type, param.settings.set) });
    } catch (e) {
      report(`'set' of the parameter #${paramIndex}`, e);
    }
  });

  const returnsSet = hook.returns?.settings.set;
  if (returnsSet !== undefined) {
    try {
      returnSet = objcSetSource(hook.encodedReturnType, hook.returns!.type, returnsSet);
    } catch (e) {
      report("'set' of the return value", e);
    }
  }
  return { sets, returnSet, changedParams: new Set(sets.map(({ paramIndex }) => paramIndex)) };
}
