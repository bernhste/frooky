export class FilterMismatchError extends Error {
  static readonly INSTANCE = new FilterMismatchError();
}

// Uses defineProperty so app-supplied keys like `__proto__` cannot mutate the prototype,
// and suffixes duplicate keys (`key #2`) to avoid dropping entries.
export function addEntry(target: Record<string, unknown>, key: string, value: unknown): void {
  let unique = key;
  for (let n = 2; Object.prototype.hasOwnProperty.call(target, unique); n++) unique = `${key} #${n}`;
  Object.defineProperty(target, unique, { value, writable: true, enumerable: true, configurable: true });
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val) =>
    val && typeof val === "object" && !Array.isArray(val)
      ? Object.fromEntries(
          Object.keys(val)
            .sort()
            .map((k) => [k, val[k]]),
        )
      : val,
  );
}

export function formatHashCode(hashCode: number): string {
  return (hashCode >>> 0).toString(16);
}

// Matches Java's Long.hashCode() (upper and lower 32 bits XORed).
export function addressHashCode(address: NativePointer): string {
  return formatHashCode(address.and(0xffffffff).toUInt32() ^ address.shr(32).toUInt32());
}

export function truncateString(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const lastCode = text.charCodeAt(end - 1);
  // Drop a dangling high surrogate so the truncated string stays valid UTF-16.
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end--;
  return text.slice(0, end) + "...";
}

export function sleepMilliseconds(milliSeconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliSeconds));
}

export function previewValue(value: unknown, maxLength: number = 200): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > maxLength ? `${text.slice(0, maxLength)}... (${text.length} chars)` : text;
}

export function plural(count: number, noun: string, pluralNoun: string = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : pluralNoun}`;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function fromSource(source?: string): string {
  return source ? ` (${source})` : "";
}
