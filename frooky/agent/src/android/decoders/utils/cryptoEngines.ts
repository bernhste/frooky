import type Java from "frida-java-bridge";

// Cipher, Mac, and Signature choose their provider lazily on init() or first use. Calling provider-dependent getters
// (getProvider(), getIV(), getBlockSize(), getMacLength()) beforehand forces early provider selection, which can
// break a later init() (e.g. with an Android Keystore key). Decoders read private fields until a provider is chosen.
export function chosenProviderName(engine: Java.Wrapper): string | null {
  const provider = engine.provider.value;
  return provider == null ? null : provider.getName();
}

export function constantName(javaClass: Java.Wrapper, names: string[], value: number): string | number {
  return names.find((name) => javaClass[name].value === value) ?? value;
}
