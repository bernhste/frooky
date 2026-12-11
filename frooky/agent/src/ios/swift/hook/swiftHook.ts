import { Param } from "../../../shared/decoders/decodable";
import { Hook, MethodType } from "../../../shared/hook/hook";
import { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { SwiftMethodSignature } from "../swiftMethodDeclaration";

export interface SwiftHook extends Hook {
  swiftType: string;
  swiftKind: SwiftTypeKind;
  methodName: string;
  methodType: MethodType;
  methodSymbol: string;
  // Without the Mach-O '_' prefix.
  mangledSymbol?: string;
  address: NativePointer;
  argLabels: string[];
  signature: SwiftMethodSignature;
  params: Param[];
  throws?: boolean;
  isAsync?: boolean;
}

export function describeSwiftHook(hook: SwiftHook): string {
  const labels = hook.argLabels.map((label) => `${label || "_"}:`).join("");
  return `${hook.swiftType}.${hook.methodName}(${labels})`;
}
