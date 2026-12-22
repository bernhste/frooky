import type { HookKind } from "../shared/hook/hook";
import { logger } from "../shared/logger";

type HookedAddress = { kind: HookKind; hook: object; target: string };

// Each hook kind multiplexes its own hooks per function; this index lets a native hook and an Objective-C or Swift
// hook on the same code see each other.
export class HookedAddresses {
  private readonly byAddress = new Map<string, HookedAddress[]>();
  private readonly addressOf = new Map<object, string>();

  add(kind: HookKind, hook: object, address: NativePointer, target: string): void {
    this.delete(hook);
    const key = address.strip().toString();
    const hooked = this.byAddress.get(key) ?? [];
    const otherKind = hooked.find((other) => other.kind !== kind);
    if (otherKind) {
      logger.warn(`${target} is the same function as ${otherKind.target} (${address}): each call is recorded once per hook.`);
    }
    this.byAddress.set(key, [...hooked, { kind, hook, target }]);
    this.addressOf.set(hook, key);
  }

  delete(hook: object): void {
    const key = this.addressOf.get(hook);
    if (key === undefined) return;
    this.addressOf.delete(hook);
    const remaining = this.byAddress.get(key)!.filter((other) => other.hook !== hook);
    if (remaining.length > 0) this.byAddress.set(key, remaining);
    else this.byAddress.delete(key);
  }

  hooksOfOtherKindsAt(hook: object): object[] {
    const key = this.addressOf.get(hook);
    if (key === undefined) return [];
    const hooked = this.byAddress.get(key)!;
    const kind = hooked.find((other) => other.hook === hook)!.kind;
    return hooked.filter((other) => other.kind !== kind).map((other) => other.hook);
  }
}

export const hookedAddresses = new HookedAddresses();
