import { InputFrookyConfig } from "../frookyConfig";
import { FrookySettings } from "../frookySettings";

export interface HookNormalizer<THookNormalized, THookCollection> {
  normalizeHooks(inputFrookyConfig: InputFrookyConfig, settings: FrookySettings): THookNormalized[];
  getPlatformHookCollections(inputFrookyConfig: InputFrookyConfig): THookCollection[];
}
