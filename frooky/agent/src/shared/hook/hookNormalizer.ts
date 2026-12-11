import { InputFrookyConfig } from "../frookyConfig";
import { FrookySettings } from "../frookySettings";

export interface HookNormalizer<TDeclaration, TCollection> {
  normalizeHooks(
    inputFrookyConfig: InputFrookyConfig,
    settings: FrookySettings,
    sanitizeSettings?: (declarations: TDeclaration[]) => TDeclaration[],
  ): TDeclaration[];
  getHookCollections(inputFrookyConfig: InputFrookyConfig): TCollection[];
}
