import { InputFrookyConfig } from "../../../shared/frookyConfig";
import { FrookySettings } from "../../../shared/frookySettings";
import { SwiftHookDeclaration } from "../../../shared/hook/hookDeclaration";
import { HookNormalizer } from "../../../shared/hook/hookNormalizer";
import {
  InputSwiftHookCollection,
  isSwiftHookCollection,
  normalizeSwiftHook,
  swiftTypeOf,
} from "../../../shared/inputParsing/inputSwiftHookCollection";
import { mergeCollectionSettings } from "../../../shared/inputParsing/inputSettings";
import { logger } from "../../../shared/logger";

export class SwiftHookNormalizer implements HookNormalizer<SwiftHookDeclaration, InputSwiftHookCollection> {
  normalizeHooks(inputFrookyConfig: InputFrookyConfig, settings: FrookySettings): SwiftHookDeclaration[] {
    const normalizedHooks: SwiftHookDeclaration[] = [];
    for (const hookCollection of this.getHookCollections(inputFrookyConfig)) {
      const { hookSettings, decoderSettings } = mergeCollectionSettings(hookCollection, settings);
      const swiftType = swiftTypeOf(hookCollection);
      for (const inputHook of hookCollection.hooks) {
        normalizedHooks.push(normalizeSwiftHook(swiftType, inputHook, hookSettings, decoderSettings));
      }
    }
    if (logger.isEnabled("debug")) logger.debug(`Normalized Swift hook: ${JSON.stringify(normalizedHooks, null, 2)}`);
    return normalizedHooks;
  }

  getHookCollections(inputFrookyConfig: InputFrookyConfig): InputSwiftHookCollection[] {
    return inputFrookyConfig.hookCollections.filter(isSwiftHookCollection);
  }
}
