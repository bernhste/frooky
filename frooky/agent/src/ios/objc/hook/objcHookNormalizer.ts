import { InputFrookyConfig } from "../../../shared/frookyConfig";
import { FrookySettings } from "../../../shared/frookySettings";
import { ObjcHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { HookNormalizer } from "../../../shared/hook/hookNormalizer";
import {
  InputObjcHookCollection,
  isObjcHookCollection,
  mergeObjcHookCollectionSettings,
  normalizeObjcHook,
} from "../../../shared/inputParsing/inputObjcHookCollection";
import { logger } from "../../../shared/logger";

export class ObjcHookNormalizer implements HookNormalizer<ObjcHookDeclaration, InputObjcHookCollection> {
  normalizeHooks(inputFrookyConfig: InputFrookyConfig, settings: FrookySettings): ObjcHookDeclaration[] {
    const normalizedHooks: ObjcHookDeclaration[] = [];
    for (const hookCollection of this.getPlatformHookCollections(inputFrookyConfig)) {
      const { hookSettings, decoderSettings } = mergeObjcHookCollectionSettings(hookCollection, settings);
      for (const inputHook of hookCollection.hooks) {
        normalizedHooks.push(normalizeObjcHook(hookCollection.objcClass, inputHook, hookSettings, decoderSettings, hookCollection.includeSubclasses));
      }
    }
    if (logger.isEnabled("debug")) logger.debug(`Normalized Objective-C hook: ${JSON.stringify(normalizedHooks, null, 2)}`);
    return normalizedHooks;
  }

  getPlatformHookCollections(inputFrookyConfig: InputFrookyConfig): InputObjcHookCollection[] {
    return inputFrookyConfig.hookCollections.filter(isObjcHookCollection);
  }
}
