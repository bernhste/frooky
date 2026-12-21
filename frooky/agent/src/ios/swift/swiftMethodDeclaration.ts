import { compileNamePattern } from "../../shared/namePattern";

export type SwiftMethodSignature = {
  methodName: string;
  argLabels: string[];
  argTypeNames: string[];
  retTypeName: string;
  isAsync?: boolean;
  throws?: boolean;
  throwsTypedError?: boolean;
};

// Swift 5 ($s/_$s), Swift 4.2 ($S), and Swift 4 (_T0) mangled symbols.
const MANGLED_SYMBOL = /^_?(\$[sS]|_T0)[A-Za-z0-9_$]+$/;
const INOUT = /^inout /;

export function isMangledSwiftSymbol(name: string): boolean {
  return MANGLED_SYMBOL.test(name.trim());
}

export function withoutSymbolPrefix(symbol: string): string {
  const trimmed = symbol.trim();
  return trimmed.startsWith("_$") ? trimmed.slice(1) : trimmed;
}

export function isInout(typeName: string): boolean {
  return INOUT.test(typeName);
}

export function withoutInout(typeName: string): string {
  return typeName.replace(INOUT, "");
}

export function unwrapOptionalTypeDeclaration(typeName: string): string | undefined {
  const trimmed = typeName.trim();
  if (trimmed.endsWith("?")) return trimmed.slice(0, -1).trim();
  for (const prefix of ["Swift.Optional<", "Optional<"]) {
    if (trimmed.startsWith(prefix) && trimmed.endsWith(">")) {
      return trimmed.slice(prefix.length, -1).trim();
    }
  }
  return undefined;
}

export function returnsVoid(signature: SwiftMethodSignature): boolean {
  return ["()", "void", "Swift.Void", "Swift.()"].includes(signature.retTypeName);
}

export function matchesSwiftMethodDeclaration(signature: Pick<SwiftMethodSignature, "methodName" | "argLabels">, declaration: string): boolean {
  const match = /^\s*([A-Za-z_*][\w*]*)\s*(?:\((.*)\))?\s*$/.exec(declaration);
  if (!match) return false;
  const [, name, labelList] = match;
  if (!(name.includes("*") ? compileNamePattern(name).test(signature.methodName) : name === signature.methodName)) return false;
  if (labelList === undefined) return true;
  if (labelList !== "" && !labelList.endsWith(":")) return false;
  const declaredLabels = labelList === "" ? [] : labelList.split(":").slice(0, -1);
  return (
    declaredLabels.length === signature.argLabels.length &&
    declaredLabels.every((label, i) => (label === "_" ? "" : label) === signature.argLabels[i])
  );
}

// Fallback name match for demangled symbols whose signature cannot be parsed.
export function matchesSwiftMethodName(demangledSymbol: string, declaration: string): boolean {
  const methodName = /\.([A-Za-z_]\w*)(?:<[^(]*>)?\(/.exec(demangledSymbol)?.[1];
  return methodName !== undefined && matchesSwiftMethodDeclaration({ methodName, argLabels: [] }, declaration.replace(/\(.*\)\s*$/, ""));
}

// Skips '>' in '->' so closure arrows do not close angle-bracket groups.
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

const AFTER_ARGUMENTS = /^( async)?( throws(?:\([^)]*\))?)? -> (.+)$/;

// Ownership modifiers do not affect argument register placement.
const OWNERSHIP = /^(?:__shared|__owned|borrowing|consuming|sending|isolated) /;

export function parseSwiftMethodSignature(demangledSymbol: string): SwiftMethodSignature | undefined {
  const symbol = withoutStatic(demangledSymbol.trim());
  let genericStart = -1;
  for (let i = 0; i < symbol.length; i++) {
    const c = symbol[i];
    if (c !== "(" && c !== "[" && c !== "<") continue;
    const close = closingBracket(symbol, i);
    if (close === -1) return undefined;
    const after = c === "(" ? AFTER_ARGUMENTS.exec(symbol.slice(close + 1)) : null;
    if (!after) {
      genericStart = c === "<" ? i : -1;
      // Skip non-argument bracket groups such as `(extension in Foundation):` or generic type args.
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
      ...(after[2]?.endsWith(")") && { throwsTypedError: true }),
    };
  }
  return undefined;
}

export function withoutStatic(demangledSymbol: string): string {
  return demangledSymbol.replace(/^(?:static|class) /, "");
}
