import { Param, RetType } from "../../../shared/decoders/decodable";
import { Hook } from "../../../shared/hook/hook";
import { SwiftTypeKind } from "../../../shared/hook/hookDeclaration";
import { SwiftValueLocation } from "../swiftArgLocator";

// A resolved Swift method to hook: one overload of a method of one type
export interface SwiftHook extends Hook {
  // e.g. `MyApp.LoginViewModel`
  swiftType: string;
  swiftKind: SwiftTypeKind;
  // e.g. `authenticate`
  methodName: string;
  // the demangled symbol, e.g. `MyApp.LoginViewModel.authenticate(user: Swift.String, password: Swift.String) -> Swift.Bool`
  methodSymbol: string;
  // the mangled symbol without the Mach-O `_` prefix, e.g. `$s5MyApp14LoginViewModelC12authenticate4userSbSS_tF`
  mangledSymbol?: string;
  // a static or class method: no instance in `self`
  isStatic: boolean;
  address: NativePointer;
  // the argument labels of the overload, `""` for an unlabeled argument
  argLabels: string[];
  // the explicit arguments, without `self`
  params: Param[];
  // where each explicit argument is on entry
  argLocations: SwiftValueLocation[];
  // undefined for a method that returns nothing, or a return value frooky doesn't locate
  returns?: RetType;
  // where the return value is on leave, with `returns`
  returnLocation?: SwiftValueLocation;
  // the method throws: when it threw, it returned no value
  throws?: boolean;
}

// e.g. `MyApp.LoginViewModel.authenticate(user:password:)`
export function describeSwiftHook(hook: SwiftHook): string {
  const labels = hook.argLabels.map((label) => `${label || "_"}:`).join("");
  return `${hook.swiftType}.${hook.methodName}(${labels})`;
}
