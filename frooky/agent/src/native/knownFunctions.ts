import { BaseDecoderSettings, NativeDecoderName } from "../shared/frookySettings";
import { NativeHookDeclaration } from "../shared/hook/hookDeclaration";
import { normalizeInputParams, normalizeInputReturn } from "../shared/inputParsing/inputDecodableTypes";
import { InputNativeHookBase } from "../shared/inputParsing/inputNativeHookCollection";
import { compileNamePattern } from "../shared/utils";
import { parseNativeFridaType } from "./decoders/nativeFridaType";

type KnownFunction = Required<Pick<InputNativeHookBase, "params">> & Pick<InputNativeHookBase, "returns">;

export type KnownLibrary = {
  // Without it, the functions are known in every module, e.g. the OpenSSL an app ships under its own name.
  modules?: string[];
  functions: Record<string, KnownFunction>;
};

export type KnownDeclaration = Pick<NativeHookDeclaration, "params" | "returns">;

function findKnownFunction(libraries: readonly KnownLibrary[], moduleName: string, symbol: string): KnownFunction | undefined {
  return libraries.find(
    ({ modules, functions }) =>
      Object.hasOwn(functions, symbol) && (modules === undefined || modules.some((pattern) => compileNamePattern(pattern).test(moduleName))),
  )?.functions[symbol];
}

const TEXT_OR_BYTES = ["char", "uchar", "int8", "uint8"];

function isTextOrBuffer(type: string, hasLength: boolean): boolean {
  const parsed = parseNativeFridaType(type);
  if (typeof parsed !== "object" || parsed.depth !== 1) return false;
  return TEXT_OR_BYTES.includes(parsed.pointee) || (parsed.pointee === "void" && hasLength);
}

// A `decoder` of the hook, e.g. `[SSL_write, { decoder: hex }]`, is for the texts and buffers, not for an fd or a length.
export function knownDeclaration(
  libraries: readonly KnownLibrary[],
  moduleName: string,
  symbol: string,
  { decoder, ...decoderSettings }: BaseDecoderSettings,
): KnownDeclaration | undefined {
  const known = findKnownFunction(libraries, moduleName, symbol);
  if (!known) return undefined;
  const params = normalizeInputParams(known.params, decoderSettings);
  const returns = known.returns && normalizeInputReturn(known.returns, decoderSettings);
  if (decoder !== undefined && (decoder as NativeDecoderName) !== "errno") {
    for (const { type, settings } of returns ? [...params, returns] : params) {
      if (settings.decoder === undefined && isTextOrBuffer(type, settings.slice?.length !== undefined)) settings.decoder = decoder;
    }
  }
  return { params, ...(returns && { returns }) };
}

export function describeKnownFunction(symbol: string, { params, returns }: KnownDeclaration): string {
  const declare = (type: string, name = "") => `${type}${type.endsWith("*") || !name ? "" : " "}${name}`;
  return `${declare(returns?.type ?? "void", symbol)}(${(params ?? []).map(({ type, name }) => declare(type, name)).join(", ")})`;
}
