import { namePatternToRegExp } from "../../shared/utils";

// A Swift method as the bridge parses its demangled symbol, e.g.
// `MyApp.LoginViewModel.authenticate(user: Swift.String, password: Swift.String) -> Swift.Bool`
export type SwiftMethodSignature = {
  methodName: string;
  // `""` for an unlabeled argument
  argLabels: string[];
  // the types of the explicit arguments, without `self`, e.g. `Swift.String`
  argTypeNames: string[];
  // `()` for a method that returns nothing
  retTypeName: string;
};

// e.g. `$s5MyApp9LoginViewC5loginyyF` or `_$s...` (Swift 5), `$S...` (Swift 4.2), `_T0...` (Swift 4)
const MANGLED_SYMBOL = /^_?(\$[sS]|_T0)[A-Za-z0-9_$]+$/;

export function isMangledSwiftSymbol(name: string): boolean {
  return MANGLED_SYMBOL.test(name.trim());
}

// The symbol without the `_` that Mach-O symbol tables prefix to C names, e.g. `_$s5MyApp...` -> `$s5MyApp...`
export function withoutSymbolPrefix(symbol: string): string {
  const trimmed = symbol.trim();
  return trimmed.startsWith("_$") ? trimmed.slice(1) : trimmed;
}

export function returnsVoid(signature: SwiftMethodSignature): boolean {
  return ["()", "void", "Swift.Void", "Swift.()"].includes(signature.retTypeName);
}

// `authenticate` matches every overload, `authenticate(user:password:)` only the one with these argument labels, `_`
// being an unlabeled argument as in Swift. A `*` in the name matches any characters.
export function matchesSwiftMethodDeclaration(signature: Pick<SwiftMethodSignature, "methodName" | "argLabels">, declaration: string): boolean {
  const match = /^\s*([A-Za-z_*][\w*]*)\s*(?:\((.*)\))?\s*$/.exec(declaration);
  if (!match) return false;
  const [, name, labelList] = match;
  if (!(name.includes("*") ? namePatternToRegExp(name).test(signature.methodName) : name === signature.methodName)) return false;
  if (labelList === undefined) return true;
  if (labelList !== "" && !labelList.endsWith(":")) return false;
  const declaredLabels = labelList === "" ? [] : labelList.split(":").slice(0, -1);
  return (
    declaredLabels.length === signature.argLabels.length &&
    declaredLabels.every((label, i) => (label === "_" ? "" : label) === signature.argLabels[i])
  );
}

// Whether the method of a demangled symbol has the name of a declaration, its argument labels left out: for a method
// the bridge can't parse, e.g. `passList` of `MyApp.MastgTest.passList([Swift.String]) -> [Swift.String]`
export function matchesSwiftMethodName(demangledSymbol: string, declaration: string): boolean {
  const methodName = /\.([A-Za-z_]\w*)(?:<[^(]*>)?\(/.exec(demangledSymbol)?.[1];
  return methodName !== undefined && matchesSwiftMethodDeclaration({ methodName, argLabels: [] }, declaration.replace(/\(.*\)\s*$/, ""));
}

// The number of arguments in a demangled method symbol, counted at the top level of its argument list, e.g. 2 for
// `Foo.bar(a: Swift.Int, b: [Swift.String : Swift.Int]) -> ()`. undefined if the symbol has no argument list. The
// bridge's own parser skips arguments of some types, e.g. arrays and generics, so its argument types are only used if
// it found as many.
export function countSwiftArguments(demangledSymbol: string): number | undefined {
  const arrow = demangledSymbol.lastIndexOf(") -> ");
  if (arrow === -1) return undefined;
  // the argument list's opening parenthesis, matched from its closing one
  let depth = 0;
  let open = -1;
  for (let i = arrow; i >= 0; i--) {
    const c = demangledSymbol[i];
    if (c === ">" && demangledSymbol[i - 1] === "-") continue;
    if (c === ")" || c === "]" || c === ">") depth++;
    else if (c === "(" || c === "[" || c === "<") depth--;
    if (depth === 0) {
      open = i;
      break;
    }
  }
  if (open === -1) return undefined;
  const list = demangledSymbol.slice(open + 1, arrow).trim();
  if (list === "") return 0;
  let count = 1;
  depth = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    // the `>` of a closure type's `->`
    if (c === ">" && list[i - 1] === "-") continue;
    if (c === "(" || c === "[" || c === "<") depth++;
    else if (c === ")" || c === "]" || c === ">") depth--;
    else if (c === "," && depth === 0) count++;
  }
  return count;
}

// The demangled symbol without a leading `static `, so the type name comes first, e.g.
// `static MyApp.MastgTest.passString(Swift.String) -> Swift.String` -> `MyApp.MastgTest.passString(...) -> ...`
export function withoutStatic(demangledSymbol: string): string {
  return demangledSymbol.replace(/^static /, "");
}
