type TypeNode =
  | { kind: "named"; components: { name: string; args: TypeNode[] }[] }
  | { kind: "tuple"; elements: { label?: string; type: TypeNode }[] }
  | { kind: "function"; params: TypeNode[]; result: TypeNode }
  | { kind: "composition"; members: TypeNode[] };

const IGNORED_KEYWORDS = new Set(["inout", "any", "some", "__shared", "__owned", "borrowing", "consuming", "sending", "isolated"]);
const EFFECTS = new Set(["async", "throws", "rethrows"]);
const ATTRIBUTES_WITH_ARGUMENTS = new Set(["convention", "differentiable"]);
// Generic parameters and their associated types, as the demangler names them: `A`, `B1`, `A.Element`, `Self`.
export const GENERIC_PARAMETER = /^(?:[A-Z]\d*|Self|τ_\d+_\d+|qd__)$/;
const IDENTIFIER = /^[^\s.,:;<>()[\]?!&@-]+/;

function tokenize(text: string): string[] | undefined {
  const tokens: string[] = [];
  let rest = text.replace(/\(extension in [^)]*\):/g, "");
  while ((rest = rest.trimStart()) !== "") {
    const symbol = ["->", "...", ".", ",", ":", "<", ">", "(", ")", "[", "]", "?", "!", "&", "@"].find((s) => rest.startsWith(s));
    const token = symbol ?? IDENTIFIER.exec(rest)?.[0];
    if (!token) return undefined;
    tokens.push(token);
    rest = rest.slice(token.length);
  }
  return tokens;
}

const named = (path: string[], args: TypeNode[] = []): TypeNode => ({
  kind: "named",
  components: path.map((name, i) => ({ name, args: i === path.length - 1 ? args : [] })),
});

class TypeParser {
  private pos = 0;

  constructor(private readonly tokens: string[]) {}

  parseAll(): TypeNode | undefined {
    const type = this.type();
    return this.pos === this.tokens.length ? type : undefined;
  }

  private peek(offset = 0): string | undefined {
    return this.tokens[this.pos + offset];
  }

  private take(expected?: string): string {
    const token = this.tokens[this.pos];
    if (token === undefined || (expected !== undefined && token !== expected)) throw new SyntaxError(`expected ${expected ?? "a token"}`);
    this.pos++;
    return token;
  }

  private skipAttributesAndKeywords(): void {
    for (;;) {
      if (this.peek() === "@") {
        this.take("@");
        if (ATTRIBUTES_WITH_ARGUMENTS.has(this.take()) && this.peek() === "(") this.skipGroup();
      } else if (IGNORED_KEYWORDS.has(this.peek() ?? "") && this.peek(1) !== "." && this.peek(1) !== undefined) {
        this.take();
      } else {
        return;
      }
    }
  }

  private skipGroup(): void {
    let depth = 0;
    do {
      const token = this.take();
      if (token === "(") depth++;
      else if (token === ")") depth--;
    } while (depth > 0);
  }

  private type(): TypeNode {
    this.skipAttributesAndKeywords();
    const members = [this.postfixType()];
    while (this.peek() === "&") {
      this.take("&");
      members.push(this.postfixType());
    }
    return members.length === 1 ? members[0] : { kind: "composition", members };
  }

  private postfixType(): TypeNode {
    let type = this.primaryType();
    for (;;) {
      const token = this.peek();
      if (token === "?" || token === "!") {
        this.take();
        type = named(["Swift", "Optional"], [type]);
      } else if (token === "...") {
        this.take();
        type = named(["Swift", "Array"], [type]);
      } else if (token === "." && type.kind === "named") {
        this.take(".");
        type.components.push({ name: this.take(), args: this.genericArguments() });
      } else {
        return type;
      }
    }
  }

  private primaryType(): TypeNode {
    const token = this.peek();
    if (token === "[") return this.collectionType();
    if (token === "(") return this.tupleOrFunctionType();
    const components = [{ name: this.take(), args: this.genericArguments() }];
    while (this.peek() === ".") {
      this.take(".");
      components.push({ name: this.take(), args: this.genericArguments() });
    }
    const path = components.map((c) => c.name).join(".");
    if (path === "Void" || path === "Swift.Void") return { kind: "tuple", elements: [] };
    return { kind: "named", components };
  }

  private genericArguments(): TypeNode[] {
    if (this.peek() !== "<") return [];
    this.take("<");
    const args = [this.type()];
    while (this.peek() === ",") {
      this.take(",");
      args.push(this.type());
    }
    this.take(">");
    return args;
  }

  private collectionType(): TypeNode {
    this.take("[");
    const element = this.type();
    if (this.peek() === ":") {
      this.take(":");
      const value = this.type();
      this.take("]");
      return named(["Swift", "Dictionary"], [element, value]);
    }
    this.take("]");
    return named(["Swift", "Array"], [element]);
  }

  private tupleOrFunctionType(): TypeNode {
    this.take("(");
    const elements: { label?: string; type: TypeNode }[] = [];
    while (this.peek() !== ")") {
      if (elements.length > 0) this.take(",");
      let label: string | undefined;
      if (this.peek(1) === ":" && IDENTIFIER.test(this.peek() ?? "")) {
        label = this.take();
        this.take(":");
      }
      elements.push({ ...(label !== undefined && label !== "_" && { label }), type: this.type() });
    }
    this.take(")");
    while (EFFECTS.has(this.peek() ?? "")) {
      if (this.take() === "throws" && this.peek() === "(") this.skipGroup();
    }
    if (this.peek() === "->") {
      this.take("->");
      return { kind: "function", params: elements.map((element) => element.type), result: this.type() };
    }
    if (elements.length === 1 && elements[0].label === undefined) return elements[0].type;
    return { kind: "tuple", elements };
  }
}

function parseSwiftType(text: string): TypeNode | undefined {
  const tokens = tokenize(text);
  if (!tokens) return undefined;
  try {
    return new TypeParser(tokens).parseAll();
  } catch {
    return undefined;
  }
}

// Demangled symbols qualify every nominal type with its module, so a type whose first name is a generic parameter is
// one or one of its associated types.
function isGenericParameter(type: TypeNode): boolean {
  return type.kind === "named" && GENERIC_PARAMETER.test(type.components[0].name);
}

type NamedType = Extract<TypeNode, { kind: "named" }>;

// Swift imports a C type by its prefix as a nested type, e.g. NSDataBase64DecodingOptions as NSData.Base64DecodingOptions,
// and Foundation aliases that, e.g. Data.Base64DecodingOptions. Demangled symbols keep the C name, `__C.<name>`, and
// aliases leave no trace in them, so the names in Apple's documentation are matched by this naming rule.
function matchesImportedCName(declared: NamedType, actual: NamedType): boolean {
  if (actual.components.length !== 2 || actual.components[0].name !== "__C") return false;
  const cName = actual.components[1].name;
  const names = declared.components.map((component) => component.name);
  if (declared.components.some((component) => component.args.length > 0)) return false;
  for (let start = 0; start < names.length - 1; start++) {
    const joined = names.slice(start).join("");
    if (cName === joined || cName === `NS${joined}`) return true;
  }
  return false;
}

// Type aliases of Apple's documentation, which leave no trace in symbols.
const TYPE_ALIASES: Record<string, string> = {
  TimeInterval: "Swift.Double",
  "Foundation.TimeInterval": "Swift.Double",
};

function resolveAlias(declared: NamedType): TypeNode {
  if (declared.components.some((component) => component.args.length > 0)) return declared;
  const aliased = TYPE_ALIASES[declared.components.map((component) => component.name).join(".")];
  return (aliased && parseSwiftType(aliased)) || declared;
}

function matches(declared: TypeNode, actual: TypeNode): boolean {
  if (isGenericParameter(actual)) return true;
  if (declared.kind === "named") declared = resolveAlias(declared);
  if (declared.kind === "named" && actual.kind === "named") {
    if (matchesImportedCName(declared, actual)) return true;
    const offset = actual.components.length - declared.components.length;
    if (offset < 0) return false;
    return declared.components.every((component, i) => {
      const other = actual.components[offset + i];
      if (component.name !== other.name) return false;
      if (component.args.length === 0) return true;
      return component.args.length === other.args.length && component.args.every((arg, j) => matches(arg, other.args[j]));
    });
  }
  if (declared.kind === "tuple" && actual.kind === "tuple") {
    return (
      declared.elements.length === actual.elements.length &&
      declared.elements.every((element, i) => {
        const other = actual.elements[i];
        return (element.label === undefined || other.label === undefined || element.label === other.label) && matches(element.type, other.type);
      })
    );
  }
  if (declared.kind === "function" && actual.kind === "function") {
    return (
      declared.params.length === actual.params.length &&
      declared.params.every((param, i) => matches(param, actual.params[i])) &&
      matches(declared.result, actual.result)
    );
  }
  if (declared.kind === "composition" && actual.kind === "composition") {
    return (
      declared.members.length === actual.members.length && declared.members.every((member) => actual.members.some((other) => matches(member, other)))
    );
  }
  return false;
}

// Whether a declared type names the type of a demangled symbol, e.g. `[Int]` for `Swift.Array<Swift.Int>` or
// `Credentials` for `MyApp.Credentials`. A generic parameter of the symbol matches every type.
export function matchesSwiftType(declaredType: string, symbolType: string): boolean {
  const declared = parseSwiftType(declaredType);
  const actual = parseSwiftType(symbolType);
  if (!declared || !actual) return declaredType.replace(/\s+/g, "") === symbolType.replace(/\s+/g, "");
  return matches(declared, actual);
}
