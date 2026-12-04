import { InputFrookyConfig } from "../../../shared/frookyConfig";
import { FrookySettings } from "../../../shared/frookySettings";
import { SwiftHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { HookNormalizer } from "../../../shared/hook/hookNormalizer";
import {
  InputSwiftHookCollection,
  isSwiftHookCollection,
  mergeSwiftHookCollectionSettings,
  normalizeSwiftHook,
  swiftTypeOf,
} from "../../../shared/inputParsing/inputSwiftHookCollection";
import { logger } from "../../../shared/logger";

export class SwiftHookNormalizer implements HookNormalizer<SwiftHookDeclaration, InputSwiftHookCollection> {
  normalizeHooks(inputFrookyConfig: InputFrookyConfig, settings: FrookySettings): SwiftHookDeclaration[] {
    const normalizedHooks: SwiftHookDeclaration[] = [];
    for (const hookCollection of this.getPlatformHookCollections(inputFrookyConfig)) {
      const { hookSettings, decoderSettings } = mergeSwiftHookCollectionSettings(hookCollection, settings);
      const swiftType = swiftTypeOf(hookCollection);
      for (const inputHook of hookCollection.hooks) {
        normalizedHooks.push(normalizeSwiftHook(swiftType, inputHook, hookSettings, decoderSettings));
      }
    }
    if (logger.isEnabled("debug")) logger.debug(`Normalized Swift hook: ${JSON.stringify(normalizedHooks, null, 2)}`);
    return normalizedHooks;
  }

  getPlatformHookCollections(inputFrookyConfig: InputFrookyConfig): InputSwiftHookCollection[] {
    return inputFrookyConfig.hookCollections.filter(isSwiftHookCollection);
  }
}
