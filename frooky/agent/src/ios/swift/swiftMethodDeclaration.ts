import { namePatternToRegExp } from "../../shared/utils";

// A Swift method as parseSwiftMethodSignature() parses its demangled symbol, e.g.
// `MyApp.LoginViewModel.authenticate(user: Swift.String, password: Swift.String) -> Swift.Bool`
export type SwiftMethodSignature = {
  methodName: string;
  // `""` for an unlabeled argument
  argLabels: string[];
  // the types of the explicit arguments, without `self`, e.g. `Swift.String`
  argTypeNames: string[];
  // `()` for a method that returns nothing
  retTypeName: string;
  // an `async` method, whose calling convention differs
  isAsync?: boolean;
  // a method that `throws`: on leave, x21 holds the error it threw, or 0
  throws?: boolean;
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

// the end of the bracket group that starts at `open`, `(`, `[` or `<`, or -1; the `>` of a closure's `->` closes none
export function closingBracket(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === ">" && text[i - 1] === "-") continue;
    if (c === "(" || c === "[" || c === "<") depth++;
    else if ((c === ")" || c === "]" || c === ">") && --depth === 0) return i;
  }
  return -1;
}

// `text` split at the `, ` outside of brackets, e.g. `a: Swift.Int, b: [Swift.String : Swift.Int]` in two
export function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "<") {
      const close = closingBracket(text, i);
      if (close === -1) break;
      i = close;
    } else if (c === "," && text[i + 1] === " ") {
      parts.push(text.slice(start, i));
      start = i + 2;
    }
  }
  return [...parts, text.slice(start)].filter((part) => part !== "");
}

// what follows a method's argument list: `async`, `throws` or `throws(MyError)`, then the return type
const AFTER_ARGUMENTS = /^( async)?( throws(?:\([^)]*\))?)? -> (.+)$/;

// ownership and other modifiers that don't change where a value is passed, e.g. `__shared Swift.String`
const OWNERSHIP = /^(?:__shared|__owned|borrowing|consuming) /;

// The method of a demangled symbol, split at the top level of its argument list, e.g.
// `Foundation.URL.init(string: __shared Swift.String) -> Swift.Optional<Foundation.URL>` or
// `static MyApp.Api.check<A where A: Swift.Hashable>(_: A, count: Swift.Int) throws -> Swift.Bool`. Ownership modifiers
// are dropped from the argument types; `inout` stays. undefined for a symbol without an argument list, e.g. a getter.
export function parseSwiftMethodSignature(demangledSymbol: string): SwiftMethodSignature | undefined {
  const symbol = withoutStatic(demangledSymbol.trim());
  // the start of a generic parameter clause right before the argument list, e.g. `<A where A: Swift.Hashable>`
  let genericStart = -1;
  for (let i = 0; i < symbol.length; i++) {
    const c = symbol[i];
    if (c !== "(" && c !== "[" && c !== "<") continue;
    const close = closingBracket(symbol, i);
    if (close === -1) return undefined;
    const after = c === "(" ? AFTER_ARGUMENTS.exec(symbol.slice(close + 1)) : null;
    if (!after) {
      genericStart = c === "<" ? i : -1;
      // e.g. `(extension in Foundation):` or the generic arguments of a type, `MyApp.Box<Swift.Int>.get()`
      i = close;
      continue;
    }
    const nameEnd = genericStart !== -1 && symbol.slice(genericStart, i).endsWith(">") ? genericStart : i;
    const methodName = /([A-Za-z_]\w*)$/.exec(symbol.slice(0, nameEnd))?.[1];
    if (!methodName) return undefined;
    const args = splitTopLevel(symbol.slice(i + 1, close)).map((arg) => {
      const labeled = /^([A-Za-z_]\w*): (.+)$/.exec(arg);
      return { label: labeled && labeled[1] !== "_" ? labeled[1] : "", type: (labeled ? labeled[2] : arg).replace(OWNERSHIP, "") };
    });
    return {
      methodName,
      argLabels: args.map((arg) => arg.label),
      argTypeNames: args.map((arg) => arg.type),
      retTypeName: after[3],
      ...(after[1] && { isAsync: true }),
      ...(after[2] && { throws: true }),
    };
  }
  return undefined;
}

// The demangled symbol without a leading `static `, so the type name comes first, e.g.
// `static MyApp.MastgTest.passString(Swift.String) -> Swift.String` -> `MyApp.MastgTest.passString(...) -> ...`
export function withoutStatic(demangledSymbol: string): string {
  return demangledSymbol.replace(/^static /, "");
}
