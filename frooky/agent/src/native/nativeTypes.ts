import type { Decodable } from "../shared/decoders/decodable";
import type { DecoderResolver } from "../shared/decoders/decoderResolver";
import type { NativeHookDeclaration } from "../shared/hook/hookDeclaration";
import { paramNameHint } from "../shared/inputParsing/inputDecodableTypes";
import { logger } from "../shared/logger";
import { cTypeOf, parseNativeFridaType } from "./decoders/nativeFridaType";
import { NativeNamedTypeDecoder } from "./decoders/nativeNamedTypeDecoder";
import { isUtf16PointerType } from "./decoders/nativeUtf16Decoder";

// The `types` of a hook file: names and the C types they stand for.
export type TypeDefinitions = Readonly<Record<string, string>>;

// Splits `const GLfloat *` into the name `GLfloat` and the declarator `*`.
function typeParts(type: string): { name: string; declarator: string } {
  const unqualified = type
    .replace(/\b(const|volatile)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const end = unqualified.search(/[*&[]/);
  return end === -1 ? { name: unqualified, declarator: "" } : { name: unqualified.slice(0, end).trim(), declarator: unqualified.slice(end) };
}

// The C type that a name of the platform's own API stands for, e.g. of an enum.
export type PlatformCType = (name: string) => string | undefined;

function definedCType(type: string, definitions: TypeDefinitions, platformCType?: PlatformCType): string | undefined {
  const { name, declarator } = typeParts(type);
  const definition = Object.hasOwn(definitions, name) ? definitions[name] : platformCType?.(name);
  if (definition === undefined || isUtf16PointerType(type)) return undefined;
  return `${definition}${declarator}`;
}

export function applyTypeDefinitions(
  hook: NativeHookDeclaration,
  definitions: TypeDefinitions,
  platformCType?: PlatformCType,
): NativeHookDeclaration {
  const define = <T extends Decodable>(decodable: T): T => {
    const cType = definedCType(decodable.type, definitions, platformCType);
    return cType === undefined ? decodable : { ...decodable, cType };
  };
  return { ...hook, ...(hook.params && { params: hook.params.map(define) }), ...(hook.returns && { returns: define(hook.returns) }) };
}

// An address takes one register, whatever it points to.
function hasKnownRegisters(type: string): boolean {
  return /[*&[]/.test(type) || parseNativeFridaType(type) !== undefined;
}

// A value of an unknown type can be in any register: a `float` or a struct also moves the registers of the values after it.
export function skipHooksWithUnknownTypes(
  hooks: NativeHookDeclaration[],
  module: string,
  isPlatformType: (type: string) => boolean = () => false,
): NativeHookDeclaration[] {
  const undefinedNames = new Set<string>();
  const badDefinitions = new Set<string>();
  const nameHints = new Set<string>();
  const skipped: string[] = [];
  const kept = hooks.filter((hook) => {
    const unknown = [...(hook.params ?? []), ...(hook.returns ? [hook.returns] : [])].filter((decodable) => {
      const cType = cTypeOf(decodable);
      return !hasKnownRegisters(cType) && !isPlatformType(cType);
    });
    if (unknown.length === 0) return true;
    for (const { type, cType } of unknown) {
      if (cType === undefined) undefinedNames.add(typeParts(type).name);
      else badDefinitions.add(`${typeParts(type).name}: ${cType}`);
    }
    const nameHint = hook.params && unknown.includes(hook.params[1]) ? paramNameHint(hook.params) : undefined;
    if (nameHint) nameHints.add(nameHint);
    skipped.push(hook.symbol ?? hook.offset);
    return false;
  });
  if (skipped.length > 0) {
    const names = [...undefinedNames];
    const reasons = [
      names.length > 0 &&
        `frooky doesn't know the type${names.length > 1 ? "s" : ""} ${names.join(", ")}, so it can't tell where the values are. ${[...nameHints, nameHints.size > 0 ? "Otherwise, say" : "Say"].join(" ")} what ${names.length > 1 ? "they stand" : "it stands"} for at the top of the hook file: 'types: { ${names.map((name) => `${name}: ...`).join(", ")} }'`,
      badDefinitions.size > 0 && `frooky doesn't know the type in 'types: { ${[...badDefinitions].join(", ")} }' either`,
    ].filter((reason) => reason !== false);
    logger.warn(
      `Skipping ${skipped.join(", ")} of ${module}: ${reasons.join(". ")}. Use a basic type, e.g. int, unsigned int, float, double or void *. A struct passed by value can't be decoded: leave it and the parameters after it out.`,
    );
  }
  return kept;
}

export function resolveNamedTypes(resolver: DecoderResolver<NativePointer>): DecoderResolver<NativePointer> {
  return {
    resolveDecoder: (decodable) =>
      decodable.cType === undefined
        ? resolver.resolveDecoder(decodable)
        : new NativeNamedTypeDecoder(decodable, resolver.resolveDecoder({ ...decodable, type: decodable.cType })),
  };
}
