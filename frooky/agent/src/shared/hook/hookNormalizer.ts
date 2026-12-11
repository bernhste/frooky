import { InputFrookyConfig } from "../frookyConfig";
import { FrookySettings } from "../frookySettings";

export interface HookNormalizer<THookNormalized, THookCollection> {
  normalizeHooks(
    inputFrookyConfig: InputFrookyConfig,
    settings: FrookySettings,
    sanitizeSettings?: (hooks: THookNormalized[]) => THookNormalized[],
  ): THookNormalized[];
  getPlatformHookCollections(inputFrookyConfig: InputFrookyConfig): THookCollection[];
}
