import { Param, RetType } from "../../../shared/decoders/decodable";
import { Hook } from "../../../shared/hook/hook";
import { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { SwiftMethodSignature } from "../swiftMethodDeclaration";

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
  signature: SwiftMethodSignature;
  params: Param[];
  returns?: RetType;
  throws?: boolean;
  isAsync?: boolean;
}

export function describeSwiftHook(hook: SwiftHook): string {
  const labels = hook.argLabels.map((label) => `${label || "_"}:`).join("");
  return `${hook.swiftType}.${hook.methodName}(${labels})`;
}
