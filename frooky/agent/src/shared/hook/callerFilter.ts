import type { CallerFilter } from "../frookySettings";
import { compileCondition } from "./argFilter";

export type CallerMatcher = {
  matchesName: (name: string) => boolean;
  // Records the calls without a matching caller.
  negated: boolean;
};

const matcherCache = new WeakMap<CallerFilter, CallerMatcher>();

export function compileCallerFilter(filter: CallerFilter): CallerMatcher {
  let matcher = matcherCache.get(filter);
  if (matcher === undefined) {
    const negated = "not" in filter;
    matcher = { matchesName: compileCondition(negated ? filter.not : filter), negated };
    matcherCache.set(filter, matcher);
  }
  return matcher;
}
