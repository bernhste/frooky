import Java from "frida-java-bridge";
import type { CallerMatcher } from "../shared/hook/callerFilter";
import { retainStackClasses, stackMethods } from "./jni";

const MAX_KNOWN_METHODS = 10_000;

// Names by ArtMethod, of the methods that were on a stack before. Reading them from the text of the stack takes most of
// the time of a filtered call.
const methodNames = new Map<number, string>();
let matchesByFilter = new WeakMap<CallerMatcher, Map<number, boolean>>();

// ART can reuse the address of a method once its class is unloaded.
const retainedClasses: NativePointer[] = [];

// Changes when an address may belong to another method, so that a thread doesn't remember one that it read before.
let generation = 0;

// Must run before a replaced method's copy is freed.
export function forgetMethods(): void {
  generation++;
  methodNames.clear();
  matchesByFilter = new WeakMap();
  if (retainedClasses.length === 0) return;
  const references = retainedClasses.splice(0);
  Java.vm.perform(() => {
    const env = Java.vm.getEnv();
    for (const reference of references) env.deleteGlobalRef(reference);
  });
}

export function nameOfFrame(frame: string): string {
  return frame.slice(0, frame.indexOf("("));
}

// The first method is the hooked one itself.
function findCaller(methods: readonly number[], matcher: CallerMatcher): boolean | undefined {
  let matches = matchesByFilter.get(matcher);
  if (!matches) matchesByFilter.set(matcher, (matches = new Map()));
  for (let i = 1; i < methods.length; i++) {
    let isMatch = matches.get(methods[i]);
    if (isMatch === undefined) {
      const name = methodNames.get(methods[i]);
      if (name === undefined) return undefined;
      matches.set(methods[i], (isMatch = matcher.matchesName(name)));
    }
    if (isMatch) return true;
  }
  return false;
}

// Whether a caller on the stack of `throwable` matches, or undefined if it has no frames.
export function hasMatchingCaller(
  throwable: NativePointer,
  matcher: CallerMatcher,
  readFrames: (throwable: NativePointer) => readonly string[],
): boolean | undefined {
  const generationBefore = generation;
  const methods = stackMethods(throwable);
  if (methods && methods.length > 0) {
    const found = findCaller(methods, matcher);
    if (found !== undefined) return found;
  }
  const classes = methods && retainStackClasses(throwable);
  const frames = readFrames(throwable);
  const names = frames.map(nameOfFrame);
  if (classes) {
    if (methodNames.size > MAX_KNOWN_METHODS) forgetMethods();
    if (methods.length === names.length && generation === generationBefore) {
      retainedClasses.push(classes);
      methods.forEach((method, i) => methodNames.set(method, names[i]));
    } else {
      Java.vm.getEnv().deleteGlobalRef(classes);
    }
  }
  return frames.length === 0 ? undefined : names.some((name, i) => i > 0 && matcher.matchesName(name));
}
