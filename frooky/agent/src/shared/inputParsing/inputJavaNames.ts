import type { CallerFilter, CallerFilterCondition } from "../frookySettings";

/**
 * A Java type as written in Java, with or without the package of a class, e.g. `int`, `String`, `java.lang.String`,
 * `byte[]`, `String...` or `android.content.ClipData.Item`. Also accepts the syntax of Frida, e.g. `[B`,
 * `[Ljava.lang.String;` or `android.content.ClipData$Item`.
 *
 * @pattern ^(?:\[+(?:[ZBCSIJFD]|L[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+(?:\.[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+)*;)|[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+(?:\.[^\s./;\[\]<>():,\x00-\x1f\x7f-\x9f]+)*(?:\[\])*(?:\.\.\.)?)$
 * @public
 */
export type JavaValueType = string;

const PRIMITIVE_DESCRIPTORS: Record<string, string> = {
  boolean: "Z",
  byte: "B",
  char: "C",
  short: "S",
  int: "I",
  long: "J",
  float: "F",
  double: "D",
};

export function isPrimitiveTypeName(type: string): boolean {
  return Object.hasOwn(PRIMITIVE_DESCRIPTORS, type);
}

// `byte[]` -> `[B`, `java.lang.String...` -> `[Ljava.lang.String;`. Keeps the dots of nested classes, which only the
// running app can tell from those of packages.
export function toFridaTypeName(type: string): string {
  const [, element, suffix] = type.match(/^(.*?)((?:\[\])*(?:\.\.\.)?)$/)!;
  if (suffix === "") return type;
  const dimensions = suffix.replace("...", "[]").length / 2;
  return "[".repeat(dimensions) + (isPrimitiveTypeName(element) ? PRIMITIVE_DESCRIPTORS[element] : `L${element};`);
}

export const PRIMITIVE_NAMES = Object.fromEntries(Object.entries(PRIMITIVE_DESCRIPTORS).map(([name, descriptor]) => [descriptor, name]));
// Leaves out classes without a name in Java, e.g. `Outer$1`, `Outer$run$1` or `$Proxy2`.
const NESTED_CLASS = /^[\w.]*\w(?:\$[A-Z]\w*)+$/;

// `[B` -> `byte[]`, `a.Outer$Inner` -> `a.Outer.Inner`.
export function toJavaTypeName(type: string): string {
  const array = type.match(/^(\[+)(?:([ZBCSIJFD])|L(.+);)$/);
  if (array) return (array[2] ? PRIMITIVE_NAMES[array[2]] : toJavaTypeName(array[3])) + "[]".repeat(array[1].length);
  return NESTED_CLASS.test(type) ? type.replace(/\$/g, ".") : type;
}

const CAPITALIZED = /^[A-Z]/;

// The name as written, then with `$` for its dots from right to left: `a.Outer.Inner` -> `a.Outer.Inner`,
// `a.Outer$Inner`. Only dots after a capitalized segment are tried, so that most names need a single lookup.
export function classNameCandidates(name: string): string[] {
  const segments = name.split(".");
  const firstClass = segments.findIndex((segment) => CAPITALIZED.test(segment));
  const candidates = [name];
  if (firstClass === -1) return candidates;
  for (let outer = segments.length - 2; outer >= firstClass; outer--) {
    if (!CAPITALIZED.test(segments[outer])) continue;
    candidates.push([...segments.slice(0, outer), segments.slice(outer).join("$")].join("."));
  }
  return candidates;
}

export function isSameTypeName(a: string, b: string): boolean {
  return a.replace(/\$/g, ".") === b.replace(/\$/g, ".");
}

// Also without the package: `String` is `java.lang.String`, `ClipData.Item[]` is `android.content.ClipData$Item[]`.
export function isTypeNameWithoutPackage(name: string, type: string): boolean {
  return isSameTypeName(name, type.replace(/^(\[+L)?.*\./, "$1"));
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A nested class can be written with `.` or `$`, and a constructor as `$init`.
function toJavaCallerCondition(condition: CallerFilterCondition): CallerFilterCondition {
  if ("matches" in condition) return { matches: toJavaCallerPattern(condition.matches) };
  const toPattern = (name: string) => escapeRegExp(name.replace(/\.\$init(?!\w)/g, ".<init>")).replace(/\\\./g, "[.$]");
  if ("equals" in condition) return { matches: `^${toPattern(condition.equals)}$` };
  if ("startsWith" in condition) return { matches: `^${toPattern(condition.startsWith)}` };
  return { matches: toPattern(condition.contains) };
}

export function toJavaCallerFilter(filter: CallerFilter): CallerFilter {
  return "not" in filter ? { not: toJavaCallerCondition(filter.not) } : toJavaCallerCondition(filter);
}

// In a callerFilter regex, `$` before a name can never match as an anchor, so it is the `$` of a nested class. Stack
// traces name constructors `<init>`, hook files `$init`.
export function toJavaCallerPattern(pattern: string): string {
  return pattern.replace(/(\\?\.)\\?\$init(?!\w)|\\[^]|\$(?=\$*\w)/g, (match, dot?: string) => {
    if (dot !== undefined) return `${dot}<init>`;
    return match === "$" ? "\\$" : match;
  });
}
