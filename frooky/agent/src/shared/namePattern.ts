// Compiled glob pattern using NFA matching (O(pattern * name)); RegExp `.*` backtracks exponentially
// with multiple wildcards.
export interface NamePattern {
  test(name: string): boolean;
}

type PatternToken =
  | { kind: "char"; char: string }
  | { kind: "dot" }
  | { kind: "any" } // .*
  | { kind: "segment" } // [^.]+
  | { kind: "optionalPackages" } // (?:.*\.)?
  | { kind: "packages" } // \.(?:.*\.)?
  | { kind: "dotAny" }; // \..*

// A `.`, or the `$` of a nested class that has a name in Java, e.g. `Outer$Inner` but not `Outer$1`.
function isClassSeparator(name: string, index: number): boolean {
  return name[index] === "." || (name[index] === "$" && /[A-Z]/.test(name[index + 1] ?? ""));
}

// Runs of characters that a matching name contains in this order.
function literalsOf(tokens: PatternToken[]): string[] {
  const literals = [""];
  for (const token of tokens) {
    if (token.kind === "char") literals[literals.length - 1] += token.char;
    else if (literals.at(-1) !== "") literals.push("");
  }
  return literals.filter((literal) => literal !== "");
}

function compilePattern(tokens: PatternToken[]): NamePattern {
  const literals = literalsOf(tokens);
  const start = tokens[0]?.kind === "char" ? literals[0] : "";

  return {
    test(name: string): boolean {
      // Rules out most names with the engine's built-ins: patterns are tested against all classes of an app.
      if (!name.startsWith(start)) return false;
      for (let i = 0, from = 0; i < literals.length; i++) {
        const index = name.indexOf(literals[i], from);
        if (index === -1) return false;
        from = index + literals[i].length;
      }

      const n = name.length;
      let reach = new Uint8Array(n + 1);
      reach[0] = 1;
      for (const token of tokens) {
        const next = new Uint8Array(n + 1);
        let first = -1;
        for (let p = 0; p <= n; p++) {
          if (reach[p]) {
            first = p;
            break;
          }
        }
        if (first === -1) return false;
        switch (token.kind) {
          case "char":
            for (let p = first; p < n; p++) if (reach[p] && name[p] === token.char) next[p + 1] = 1;
            break;
          case "dot":
            for (let p = first; p < n; p++) if (reach[p] && isClassSeparator(name, p)) next[p + 1] = 1;
            break;
          case "any":
            next.fill(1, first);
            break;
          case "segment":
            for (let p = first, open = false; p < n; p++) {
              if (name[p] === ".") open = false;
              else {
                open ||= reach[p] === 1;
                if (open) next[p + 1] = 1;
              }
            }
            break;
          case "packages":
          case "optionalPackages": {
            const from = new Uint8Array(n + 1);
            if (token.kind === "packages") {
              for (let p = first; p < n; p++) if (reach[p] && isClassSeparator(name, p)) from[p + 1] = 1;
            } else from.set(reach);
            let start = -1;
            for (let p = 0; p <= n; p++) {
              if (from[p]) {
                next[p] = 1;
                if (start === -1) start = p;
              }
              if (start !== -1 && p < n && isClassSeparator(name, p)) next[p + 1] = 1;
            }
            break;
          }
          case "dotAny":
            for (let p = first; p < n; p++) {
              if (reach[p] && isClassSeparator(name, p)) {
                next.fill(1, p + 1);
                break;
              }
            }
            break;
        }
        reach = next;
      }
      return reach[n] === 1;
    },
  };
}

// `*` matches one dot-separated segment; `**` matches across package segments (including none). A `.` also separates nested classes.
export function compileClassPattern(pattern: string): NamePattern {
  const marked = pattern
    .replace(/\.\*{2,}\./g, "\0packages\0")
    .replace(/^\*{2,}\./g, "\0optionalPackages\0")
    .replace(/\.\*{2,}$/g, "\0dotAny\0")
    .replace(/\*{2,}/g, "\0any\0")
    .replace(/\*/g, "\0segment\0");
  const tokens: PatternToken[] = [];
  marked.split("\0").forEach((part, i) => {
    if (i % 2 === 1) tokens.push({ kind: part as Exclude<PatternToken["kind"], "char"> });
    else for (const char of part) tokens.push(char === "." ? { kind: "dot" } : { kind: "char", char });
  });
  return compilePattern(tokens);
}

export function compileNamePattern(pattern: string): NamePattern {
  const tokens: PatternToken[] = [];
  for (const char of pattern.replace(/\*+/g, "*")) tokens.push(char === "*" ? { kind: "any" } : { kind: "char", char });
  return compilePattern(tokens);
}
