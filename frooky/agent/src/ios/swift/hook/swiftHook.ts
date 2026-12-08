import { Param, RetType } from "../../../shared/decoders/decodable";
import { Hook } from "../../../shared/hook/hook";
import { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { SwiftValueLocation } from "../swiftArgLocator";

export interface SwiftHook extends Hook {
  swiftType: string;
  swiftKind: SwiftTypeKind;
  methodName: string;
  methodSymbol: string;
  // Without the Mach-O '_' prefix.
  mangledSymbol?: string;
  isStatic: boolean;
  address: NativePointer;
  argLabels: string[];
  params: Param[];
  argLocations: SwiftValueLocation[];
  returns?: RetType;
  returnLocation?: SwiftValueLocation;
  throws?: boolean;
}

export function describeSwiftHook(hook: SwiftHook): string {
  const labels = hook.argLabels.map((label) => `${label || "_"}:`).join("");
  return `${hook.swiftType}.${hook.methodName}(${labels})`;
}
