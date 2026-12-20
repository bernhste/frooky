import ObjC from "frida-objc-bridge";
import Swift, { EnumType, StructType, SwiftValueObject } from "frida-swift-bridge";
import { Decoder } from "../../../shared/decoders/baseDecoder";
import { decodeBitmask, decodeConstant } from "../../../shared/decoders/constantNames";
import { Decodable } from "../../../shared/decoders/decodable";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { childSettings, expansionLimit } from "../../../shared/decoders/recursiveDecoder";
import { ByteFormat, DecoderSettings } from "../../../shared/frookySettings";
import { addEntry, base64ReadLimit, bytesToString, decodeBase64Value, formatBytes, toHex, trimIncompleteUtf8Tail } from "../../../shared/utils";
import { decodeObject, nsDataBytes } from "../../objc/decoders/objcObjectDecoder";
import { importedCKindOf, ImportedCKind, unwrapInterceptorValue, unwrapSwiftCharacter } from "../swiftBridgeWorkarounds";
import { closingBracket, splitTopLevel, unwrapOptionalTypeDeclaration } from "../swiftMethodDeclaration";
import { GENERIC_PARAMETER } from "../swiftTypeNames";
import { bridgedObject, bridgedSnapshotFields, isSwiftBridgeObject } from "./swiftBridging";

export type SwiftHookValue = unknown;

// Seconds between Unix epoch (1970) and Foundation's reference date (2001).
const REFERENCE_DATE_SECONDS = 978307200;

const CGFLOAT_TYPES = new Set(["CoreGraphics.CGFloat", "CoreFoundation.CGFloat", "Foundation.CGFloat"]);
const ARRAY_BASES = new Set(["Swift.Array", "Swift.ContiguousArray"]);

const PRIMITIVE_INT_INFO: Record<string, { size: number; signed: boolean }> = {
  "Swift.Int": { size: 8, signed: true },
  "Swift.Int64": { size: 8, signed: true },
  "Swift.UInt": { size: 8, signed: false },
  "Swift.UInt64": { size: 8, signed: false },
  "Swift.Int32": { size: 4, signed: true },
  "Swift.UInt32": { size: 4, signed: false },
  "Swift.Int16": { size: 2, signed: true },
  "Swift.UInt16": { size: 2, signed: false },
  "Swift.Int8": { size: 1, signed: true },
  "Swift.UInt8": { size: 1, signed: false },
};

const PRIMITIVE_FLOAT_SIZES: Record<string, number> = {
  "Swift.Float": 4,
  "Swift.Double": 8,
  "CoreGraphics.CGFloat": 8,
  "CoreFoundation.CGFloat": 8,
  "Foundation.CGFloat": 8,
};

const C_KIND_INT_INFO: Partial<Record<ImportedCKind, { size: number; signed: boolean }>> = {
  int8: { size: 1, signed: true },
  uint8: { size: 1, signed: false },
  int16: { size: 2, signed: true },
  uint16: { size: 2, signed: false },
  int32: { size: 4, signed: true },
  uint32: { size: 4, signed: false },
  int64: { size: 8, signed: true },
  uint64: { size: 8, signed: false },
};

const C_KIND_FLOAT_SIZES: Partial<Record<ImportedCKind, number>> = {
  float: 4,
  double: 8,
};

// Demangled symbols leave only generic parameters and `Any` without a module.
export function qualifySwiftType(type: string): string {
  const trimmed = type.trim();
  return /^[A-Za-z_]\w*$/.test(trimmed) && trimmed !== "Any" && !GENERIC_PARAMETER.test(trimmed) ? `Swift.${trimmed}` : trimmed;
}

export function stripOptionalLayers(typeName: string): string {
  let current = qualifySwiftType(typeName);
  for (;;) {
    const inner = unwrapOptionalTypeDeclaration(current);
    if (inner === undefined) return current;
    current = qualifySwiftType(inner);
  }
}

export function isDynamicSwiftType(typeName: string): boolean {
  const base = stripOptionalLayers(typeName);
  return base === "Any" || base.startsWith("any ") || GENERIC_PARAMETER.test(base.split(".")[0]);
}

export function utf8EncodeLimited(text: string, limit: number): [bytes: Uint8Array, truncated: boolean] {
  const out: number[] = [];
  let truncated = false;
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    const needed = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (out.length + needed > limit) {
      truncated = true;
      break;
    }
    if (needed === 1) {
      out.push(cp);
    } else if (needed === 2) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (needed === 3) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return [new Uint8Array(out), truncated];
}

export function truncateUtf8String(text: string, maxLength: number): string {
  const [bytes, truncated] = utf8EncodeLimited(text, maxLength);
  return truncated ? bytesToString(trimIncompleteUtf8Tail(bytes)) + "..." : text;
}

function genericArguments(typeName: string): [string, string[]] | undefined {
  const open = typeName.indexOf("<");
  if (open <= 0 || closingBracket(typeName, open) !== typeName.length - 1) return undefined;
  return [typeName.slice(0, open), splitTopLevel(typeName.slice(open + 1, -1))];
}

function normalizeCollectionSugar(typeName: string): string {
  const trimmed = qualifySwiftType(typeName);
  if (trimmed.startsWith("[") && closingBracket(trimmed, 0) === trimmed.length - 1) {
    const inner = trimmed.slice(1, -1);
    const colonIdx = splitColonTopLevel(inner);
    if (colonIdx !== -1) {
      const keyType = normalizeCollectionSugar(inner.slice(0, colonIdx).trim());
      const valType = normalizeCollectionSugar(inner.slice(colonIdx + 1).trim());
      return `Swift.Dictionary<${keyType}, ${valType}>`;
    }
    return `Swift.Array<${normalizeCollectionSugar(inner)}>`;
  }
  return trimmed;
}

function splitColonTopLevel(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "[" || c === "<") {
      const close = closingBracket(text, i);
      if (close === -1) return -1;
      i = close;
    } else if (c === ":") {
      return i;
    }
  }
  return -1;
}

function isFunctionType(typeName: string): boolean {
  for (let i = 0; i < typeName.length; i++) {
    const c = typeName[i];
    if (c === "(" || c === "[" || c === "<") {
      const close = closingBracket(typeName, i);
      if (close === -1) return false;
      i = close;
    } else if (typeName.startsWith(" -> ", i)) {
      return true;
    }
  }
  return false;
}

function parseTupleType(typeName: string): { label?: string; type: string }[] | undefined {
  if (!typeName.startsWith("(") || closingBracket(typeName, 0) !== typeName.length - 1 || isFunctionType(typeName)) return undefined;
  const inner = typeName.slice(1, -1).trim();
  if (inner === "") return [];
  const elements = splitTopLevel(inner).map((element) => {
    const match = /^(?:([A-Za-z_]\w*):\s*)?(.+)$/.exec(element.trim());
    return match ? { ...(match[1] && { label: match[1] }), type: qualifySwiftType(match[2]) } : { type: qualifySwiftType(element) };
  });
  if (elements.length === 1 && !elements[0].label) return undefined;
  return elements;
}

const objcClasses = new Map<string, boolean>();

function isObjcClassName(typeName: string): boolean {
  if (!typeName.startsWith("__C.")) return false;
  const ident = typeName.slice(4);
  if (!objcClasses.has(ident)) {
    objcClasses.set(ident, ObjC.available && Object.prototype.hasOwnProperty.call(ObjC.classes, ident));
  }
  return objcClasses.get(ident)!;
}

const memberTypeCache = new Map<string, Map<string, string> | null>();

function memberTypesOf(typeName: string): Map<string, string> | null {
  if (memberTypeCache.has(typeName)) return memberTypeCache.get(typeName)!;
  let map: Map<string, string> | null = null;
  try {
    const facade = Swift.type(typeName);
    const reflection = facade?.$type;
    if (reflection instanceof StructType) {
      map = new Map();
      for (const f of reflection.fields) {
        if (f.type) map.set(f.name, f.type.name);
      }
    } else if (reflection instanceof EnumType) {
      map = new Map();
      for (const c of reflection.cases) {
        if (c.type) map.set(c.name, c.type.name);
      }
    }
  } catch {
    map = null;
  }
  memberTypeCache.set(typeName, map);
  return map;
}

function formatDateSeconds(seconds: number): string | number {
  const date = new Date((seconds + REFERENCE_DATE_SECONDS) * 1000);
  return Number.isNaN(date.getTime()) ? seconds : date.toISOString();
}

function extractSingleNumberField(raw: unknown, fieldName: string): number | undefined {
  const source = isSwiftBridgeObject(raw) && raw.$kind === "value" ? raw.$fields : raw;
  if (typeof source === "number") return source;
  if (source && typeof source === "object" && fieldName in source) {
    const val = (source as Record<string, unknown>)[fieldName];
    if (typeof val === "number") return val;
  }
  return undefined;
}

function isCharacterSnapshot(value: unknown): boolean {
  if (value === null || typeof value !== "object" || isSwiftBridgeObject(value) || value instanceof NativePointer || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "_str" && typeof (value as Record<string, unknown>)._str === "string";
}

function isRuntimeDataObject(value: unknown): value is SwiftValueObject {
  return isSwiftBridgeObject(value) && value.$kind === "value" && stripOptionalLayers(value.$type.name) === "Foundation.Data";
}

function extractSwiftText(raw: unknown, baseType: string): string | undefined {
  const effectiveType = isSwiftBridgeObject(raw) ? raw.$type.name : baseType;
  if (effectiveType === "Swift.Character" || baseType === "Swift.Character" || (isDynamicSwiftType(baseType) && isCharacterSnapshot(raw))) {
    return unwrapSwiftCharacter(raw);
  }
  const source = isSwiftBridgeObject(raw) && raw.$kind === "value" ? raw.$fields : raw;
  return typeof source === "string" ? source : undefined;
}

function decodeDataObject(value: SwiftValueObject, maxLength: number, byteFormat: ByteFormat): unknown {
  return (
    bridgedObject(value, (nsData) => {
      const [bytes, truncated] = nsDataBytes(nsData, maxLength);
      return formatBytes(bytes, byteFormat, truncated);
    }) ?? value.$handle.toString()
  );
}

function decodeContainerValue(value: SwiftValueObject, effectiveType: string, settings: DecoderSettings): unknown {
  const marker = expansionLimit(settings);
  if (marker !== null) return marker;
  let container: unknown;
  try {
    container = value.$container();
  } catch {
    return value.$handle.toString();
  }
  if (container === null || container === undefined) return null;
  if (typeof container === "object" && "objcBacked" in (container as Record<string, unknown>)) {
    const ptr = (container as { objcBacked: NativePointer }).objcBacked;
    return ptr.isNull() ? null : decodeObject(new ObjC.Object(ptr), settings).value;
  }
  if (!Array.isArray(container)) return value.$handle.toString();

  const generic = genericArguments(effectiveType);
  const args = generic?.[1] ?? [];
  const nextSettings = childSettings(settings);
  const { maxItems } = settings;

  if (effectiveType === "Swift.Dictionary" || effectiveType.startsWith("Swift.Dictionary<")) {
    const [keyType = "", valType = ""] = args;
    const entries: Record<string, unknown> = {};
    const limit = Math.min(container.length, maxItems);
    for (let i = 0; i < limit; i++) {
      const pair = container[i] as { key: unknown; value: unknown };
      const formattedKey = decodeSwiftValue(pair.key, keyType, nextSettings);
      const formattedVal = decodeSwiftValue(pair.value, valType, nextSettings);
      addEntry(entries, typeof formattedKey === "string" ? formattedKey : JSON.stringify(formattedKey), formattedVal);
    }
    if (container.length > maxItems) addEntry(entries, "...", `[truncated at ${maxItems}]`);
    return entries;
  }

  const elementType = args[0] ?? "";
  const limit = Math.min(container.length, maxItems);
  const elements: unknown[] = [];
  for (let i = 0; i < limit; i++) {
    elements.push(decodeSwiftValue(container[i], elementType, nextSettings));
  }
  if (container.length > maxItems) elements.push(`[truncated at ${maxItems}]`);
  return elements;
}

export function decodeSwiftValue(raw: unknown, declaredType: string, settings: DecoderSettings): unknown {
  const unwrapped = unwrapInterceptorValue(raw, declaredType);
  if (unwrapped === null || unwrapped === undefined) return null;

  const baseType = normalizeCollectionSugar(stripOptionalLayers(declaredType));
  const effectiveType = isSwiftBridgeObject(unwrapped) ? unwrapped.$type.name : baseType;

  if (effectiveType === "Foundation.Date" || baseType === "Foundation.Date") {
    const seconds = extractSingleNumberField(unwrapped, "_time");
    if (seconds !== undefined) return formatDateSeconds(seconds);
  }

  if (CGFLOAT_TYPES.has(effectiveType) || CGFLOAT_TYPES.has(baseType)) {
    const num = extractSingleNumberField(unwrapped, "native");
    if (num !== undefined) return num;
  }

  if (effectiveType === "Swift.Character" || baseType === "Swift.Character") {
    const char = unwrapSwiftCharacter(unwrapped);
    if (char !== undefined) return truncateUtf8String(char, settings.maxLength);
  }

  if (isSwiftBridgeObject(unwrapped)) {
    if (unwrapped.$kind === "object") {
      return unwrapped.$handle.isNull() ? null : unwrapped.$handle.toString();
    }
    const valueObj = unwrapped as SwiftValueObject;
    if (effectiveType === "Foundation.Data") {
      return decodeDataObject(valueObj, settings.maxLength, settings.byteFormat);
    }
    const [containerBase] = genericArguments(effectiveType) ?? [effectiveType, []];
    if (ARRAY_BASES.has(containerBase) || containerBase === "Swift.Set" || containerBase === "Swift.Dictionary") {
      return decodeContainerValue(valueObj, effectiveType || baseType, settings);
    }
    const bridged = bridgedObject(valueObj, (object) => decodeObject(object, settings).value);
    if (bridged !== undefined && bridged !== null) return bridged;
    try {
      const fields = valueObj.$fields;
      if (fields === null || fields === undefined) return valueObj.$handle.toString();
      return decodeSwiftValue(fields, effectiveType, settings);
    } catch {
      return valueObj.$handle.toString();
    }
  }

  if (unwrapped instanceof NativePointer) {
    const cKind = importedCKindOf(baseType);
    if (cKind === "object" || isObjcClassName(baseType)) {
      if (unwrapped.isNull()) return null;
      const decoded = decodeObject(new ObjC.Object(unwrapped), settings);
      return cKind === "object" ? decoded.value : decoded;
    }
    return unwrapped.toString();
  }

  if (unwrapped instanceof Int64 || unwrapped instanceof UInt64 || typeof unwrapped === "bigint") {
    return unwrapped.toString();
  }

  if (typeof unwrapped === "string") {
    return truncateUtf8String(unwrapped, settings.maxLength);
  }

  if (typeof unwrapped === "boolean" || typeof unwrapped === "number") {
    return unwrapped;
  }

  if (Array.isArray(unwrapped)) {
    const marker = expansionLimit(settings);
    if (marker !== null) return marker;
    const nextSettings = childSettings(settings);
    const tupleElements = parseTupleType(baseType);
    if (tupleElements && tupleElements.length === unwrapped.length) {
      if (tupleElements.length > 0 && tupleElements.every((e) => e.label !== undefined)) {
        const named: Record<string, unknown> = {};
        for (let i = 0; i < tupleElements.length; i++) {
          addEntry(named, tupleElements[i].label!, decodeSwiftValue(unwrapped[i], tupleElements[i].type, nextSettings));
        }
        return named;
      }
      return unwrapped.map((item, i) => decodeSwiftValue(item, tupleElements[i].type, nextSettings));
    }
    const limit = Math.min(unwrapped.length, settings.maxItems);
    const out: unknown[] = [];
    for (let i = 0; i < limit; i++) out.push(decodeSwiftValue(unwrapped[i], "", nextSettings));
    if (unwrapped.length > settings.maxItems) out.push(`[truncated at ${settings.maxItems}]`);
    return out;
  }

  if (typeof unwrapped === "object") {
    const obj = unwrapped as Record<string, unknown>;
    if (isFunctionType(baseType) && obj.function instanceof NativePointer) {
      return obj.function.toString();
    }
    const bridged = bridgedSnapshotFields(effectiveType, obj, (object) => decodeObject(object, settings).value);
    if (bridged !== undefined && bridged !== null) return bridged;
    const marker = expansionLimit(settings);
    if (marker !== null) return marker;
    const nextSettings = childSettings(settings);
    const memberTypes = memberTypesOf(effectiveType);
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj)) {
      addEntry(result, key, decodeSwiftValue(val, memberTypes?.get(key) ?? "", nextSettings));
    }
    return result;
  }

  return String(unwrapped);
}

function readDataOrStringBytes(unwrapped: unknown, baseType: string, limit: number): [bytes: Uint8Array, truncated: boolean] | undefined {
  const text = extractSwiftText(unwrapped, baseType);
  if (text !== undefined) {
    return utf8EncodeLimited(text, limit);
  }
  if (isRuntimeDataObject(unwrapped)) {
    return bridgedObject(unwrapped, (nsData) => nsDataBytes(nsData, limit));
  }
  return undefined;
}

function unsignedBitsOfNumber(raw: unknown, size: number, isFloat = false): UInt64 | undefined {
  const value = isSwiftBridgeObject(raw) && raw.$kind === "value" ? raw.$fields : raw;
  const scratch = Memory.alloc(8);
  if (isFloat) {
    const num = extractSingleNumberField(value, "native") ?? (typeof value === "number" ? value : undefined);
    if (num === undefined) return undefined;
    if (size === 4) {
      scratch.writeFloat(num);
      return uint64(scratch.readU32());
    }
    scratch.writeDouble(num);
    return scratch.readU64();
  }
  if (value instanceof UInt64) return value;
  if (value instanceof Int64) {
    scratch.writeS64(value);
    return size === 1
      ? uint64(scratch.readU8())
      : size === 2
        ? uint64(scratch.readU16())
        : size === 4
          ? uint64(scratch.readU32())
          : scratch.readU64();
  }
  if (typeof value === "number") {
    if (size === 1) {
      if (value < 0) scratch.writeS8(value);
      else scratch.writeU8(value);
      return uint64(scratch.readU8());
    }
    if (size === 2) {
      if (value < 0) scratch.writeS16(value);
      else scratch.writeU16(value);
      return uint64(scratch.readU16());
    }
    if (size === 4) {
      if (value < 0) scratch.writeS32(value);
      else scratch.writeU32(value);
      return uint64(scratch.readU32());
    }
    if (value < 0) scratch.writeS64(value);
    else scratch.writeU64(value);
    return scratch.readU64();
  }
  return undefined;
}

function runtimeBaseType(raw: unknown, baseType: string): string {
  return isSwiftBridgeObject(raw) ? stripOptionalLayers(raw.$type.name) : baseType;
}

function integerInfoOf(baseType: string): { size: number; signed: boolean } | undefined {
  const prim = PRIMITIVE_INT_INFO[baseType];
  if (prim) return prim;
  const cKind = importedCKindOf(baseType);
  return cKind ? C_KIND_INT_INFO[cKind] : undefined;
}

// A struct around one integer, as an `OptionSet` is, e.g. `JSONEncoder.OutputFormatting`.
function rawValueTypeOf(baseType: string): string | undefined {
  const members = memberTypesOf(baseType);
  const rawValueType = members?.size === 1 ? members.get("rawValue") : undefined;
  return rawValueType !== undefined && integerInfoOf(rawValueType) ? rawValueType : undefined;
}

function integerInfoForValue(raw: unknown, baseType: string): { size: number; signed: boolean } | undefined {
  const effective = runtimeBaseType(raw, baseType);
  const known = integerInfoOf(effective);
  if (known) return known;
  if (!isDynamicSwiftType(effective)) return undefined;
  const inner = isSwiftBridgeObject(raw) && raw.$kind === "value" ? raw.$fields : raw;
  if (inner instanceof Int64) return { size: 8, signed: true };
  if (inner instanceof UInt64) return { size: 8, signed: false };
  if (typeof inner === "number" && Number.isInteger(inner)) {
    const fits32 = inner >= -0x80000000 && inner <= 0xffffffff;
    return { size: fits32 ? 4 : 8, signed: inner < 0 };
  }
  return undefined;
}

function floatSizeOf(baseType: string): number | undefined {
  const prim = PRIMITIVE_FLOAT_SIZES[baseType];
  if (prim) return prim;
  const cKind = importedCKindOf(baseType);
  return cKind ? C_KIND_FLOAT_SIZES[cKind] : undefined;
}

function floatSizeForValue(raw: unknown, baseType: string): number | undefined {
  const effective = runtimeBaseType(raw, baseType);
  const known = floatSizeOf(effective);
  if (known) return known;
  if (!isDynamicSwiftType(effective)) return undefined;
  const inner = isSwiftBridgeObject(raw) && raw.$kind === "value" ? raw.$fields : raw;
  return typeof inner === "number" && !Number.isInteger(inner) ? 8 : undefined;
}

function readIntegerForConstants(raw: unknown, baseType: string): { value: number | string; bits: UInt64 } | undefined {
  const info = integerInfoForValue(raw, baseType);
  const inner = isSwiftBridgeObject(raw) && raw.$kind === "value" ? raw.$fields : raw;
  if (!info) {
    if (typeof inner !== "object" || inner === null || Object.keys(inner).join() !== "rawValue") return undefined;
    const type = runtimeBaseType(raw, baseType);
    return readIntegerForConstants((inner as { rawValue: unknown }).rawValue, rawValueTypeOf(type) ?? type);
  }
  const bits = unsignedBitsOfNumber(inner, info.size);
  if (!bits) return undefined;
  if (inner instanceof Int64 || inner instanceof UInt64) {
    return { value: info.size < 8 ? inner.toNumber() : inner.toString(), bits };
  }
  if (typeof inner === "number") {
    return { value: info.size === 8 ? String(inner) : inner, bits };
  }
  return undefined;
}

export function supportsCustomDecoderType(typeName: string, decoder: "hex" | "base64" | "constant" | "bitmask"): boolean {
  if (isDynamicSwiftType(typeName)) return true;
  const base = stripOptionalLayers(typeName);
  if (decoder === "constant" || decoder === "bitmask") return integerInfoOf(base) !== undefined || rawValueTypeOf(base) !== undefined;
  if (decoder === "base64") return base === "Swift.String" || base === "Swift.Character" || base === "Foundation.Data";
  return (
    base === "Swift.String" ||
    base === "Swift.Character" ||
    base === "Foundation.Data" ||
    integerInfoOf(base) !== undefined ||
    floatSizeOf(base) !== undefined
  );
}

export class SwiftStringDecoder extends Decoder<SwiftHookValue> {
  readonly decoderName = "SwiftStringDecoder";
  readonly description = "Decodes a `Swift.String`, `Swift.Character` or runtime `Foundation.Data` as text, up to `maxLength` bytes.";

  private readonly baseType = stripOptionalLayers(this.type);

  decode(value: SwiftHookValue): DecodedValue {
    const unwrapped = unwrapInterceptorValue(value, this.type);
    if (unwrapped === null || unwrapped === undefined) return { type: this.type, name: this.name, value: null };
    if (isRuntimeDataObject(unwrapped)) {
      return { type: this.type, name: this.name, value: decodeDataObject(unwrapped, this.settings.maxLength, "string") };
    }
    const text = extractSwiftText(unwrapped, this.baseType);
    if (text !== undefined) {
      return { type: this.type, name: this.name, value: truncateUtf8String(text, this.settings.maxLength) };
    }
    const decoded = decodeSwiftValue(unwrapped, this.baseType, this.settings);
    if (decoded === null) return { type: this.type, name: this.name, value: null };
    const str = typeof decoded === "string" ? decoded : typeof decoded === "object" ? JSON.stringify(decoded) : String(decoded);
    return { type: this.type, name: this.name, value: truncateUtf8String(str, this.settings.maxLength) };
  }
}

export class SwiftDataStringDecoder extends Decoder<SwiftHookValue> {
  readonly decoderName = "SwiftDataStringDecoder";
  readonly description = "Decodes a `Foundation.Data` (or `Optional<Foundation.Data>`) as UTF-8 text, up to `maxLength` bytes.";

  decode(value: SwiftHookValue): DecodedValue {
    const unwrapped = unwrapInterceptorValue(value, this.type);
    if (unwrapped === null || unwrapped === undefined) return { type: this.type, name: this.name, value: null };
    const decoded = isRuntimeDataObject(unwrapped) ? decodeDataObject(unwrapped, this.settings.maxLength, "string") : String(unwrapped);
    return { type: this.type, name: this.name, value: decoded };
  }
}

export class SwiftHexDecoder extends Decoder<SwiftHookValue> {
  readonly decoderName = "SwiftHexDecoder";
  readonly description = "Decodes a `Foundation.Data`, `Swift.String` or number as hex, up to `maxLength` bytes.";

  private readonly baseType = stripOptionalLayers(this.type);

  decode(value: SwiftHookValue): DecodedValue {
    const unwrapped = unwrapInterceptorValue(value, this.type);
    if (unwrapped === null || unwrapped === undefined) return { type: this.type, name: this.name, value: null };
    const byteResult = readDataOrStringBytes(unwrapped, this.baseType, this.settings.maxLength);
    if (byteResult) {
      const [bytes, truncated] = byteResult;
      return { type: this.type, name: this.name, value: toHex(bytes) + (truncated ? "..." : "") };
    }
    const intInfo = integerInfoForValue(unwrapped, this.baseType);
    if (intInfo) {
      const bits = unsignedBitsOfNumber(unwrapped, intInfo.size);
      if (bits) return { type: this.type, name: this.name, value: "0x" + bits.toString(16) };
    }
    const floatSize = floatSizeForValue(unwrapped, this.baseType);
    if (floatSize) {
      const bits = unsignedBitsOfNumber(unwrapped, floatSize, true);
      if (bits) return { type: this.type, name: this.name, value: "0x" + bits.toString(16) };
    }
    return { type: this.type, name: this.name, value: decodeSwiftValue(unwrapped, runtimeBaseType(unwrapped, this.baseType), this.settings) };
  }
}

export class SwiftBase64Decoder extends Decoder<SwiftHookValue> {
  readonly decoderName = "SwiftBase64Decoder";
  readonly description = "Base64-decodes a `Swift.String` or `Foundation.Data`, as text if printable, otherwise as hex, up to `maxLength` bytes.";

  private readonly baseType = stripOptionalLayers(this.type);

  decode(value: SwiftHookValue): DecodedValue {
    const unwrapped = unwrapInterceptorValue(value, this.type);
    if (unwrapped === null || unwrapped === undefined) return { type: this.type, name: this.name, value: null };
    const { maxLength } = this.settings;
    const byteResult = readDataOrStringBytes(unwrapped, this.baseType, base64ReadLimit(maxLength));
    if (!byteResult) {
      return { type: this.type, name: this.name, value: decodeSwiftValue(unwrapped, runtimeBaseType(unwrapped, this.baseType), this.settings) };
    }
    const [bytes, truncated] = byteResult;
    return { type: this.type, name: this.name, value: decodeBase64Value(bytesToString(bytes), maxLength, truncated) };
  }
}

export class SwiftConstantsDecoder extends Decoder<SwiftHookValue> {
  readonly decoderName = "SwiftConstantsDecoder";
  readonly description = "Decodes a Swift integer, an imported C enum or the `rawValue` of a struct as the name of its constant.";

  private readonly constants: Record<string, number>;
  private readonly baseType = stripOptionalLayers(this.type);

  constructor(decodable: Decodable) {
    super(decodable);
    const constants = decodable.settings.decoderOptions?.constants;
    if (!constants) throw new Error("decoder 'constant' needs its constants, e.g. { constant: { open: 1 } }");
    this.constants = constants;
  }

  decode(value: SwiftHookValue): DecodedValue {
    const unwrapped = unwrapInterceptorValue(value, this.type);
    if (unwrapped === null || unwrapped === undefined) return { type: this.type, name: this.name, value: null };
    const int = readIntegerForConstants(unwrapped, this.baseType);
    return {
      type: this.type,
      name: this.name,
      value: int ? decodeConstant(int.value, this.constants) : decodeSwiftValue(unwrapped, runtimeBaseType(unwrapped, this.baseType), this.settings),
    };
  }
}

export class SwiftBitmaskDecoder extends Decoder<SwiftHookValue> {
  readonly decoderName = "SwiftBitmaskDecoder";
  readonly description =
    "Decodes a Swift integer, an imported C option set or the `rawValue` of an `OptionSet` as the names of the constants whose bits are set.";

  private readonly constantSet: { constants: Record<string, number> };
  private readonly baseType = stripOptionalLayers(this.type);

  constructor(decodable: Decodable) {
    super(decodable);
    const constants = decodable.settings.decoderOptions?.constants;
    if (!constants) throw new Error("decoder 'bitmask' needs its constants, e.g. { bitmask: { read: 1 } }");
    this.constantSet = { constants };
  }

  decode(value: SwiftHookValue): DecodedValue {
    const unwrapped = unwrapInterceptorValue(value, this.type);
    if (unwrapped === null || unwrapped === undefined) return { type: this.type, name: this.name, value: null };
    const int = readIntegerForConstants(unwrapped, this.baseType);
    return {
      type: this.type,
      name: this.name,
      value: int ? decodeBitmask(int.bits, this.constantSet) : decodeSwiftValue(unwrapped, runtimeBaseType(unwrapped, this.baseType), this.settings),
    };
  }
}

export class SwiftValueDecoder extends Decoder<SwiftHookValue> {
  readonly decoderName = "SwiftValueDecoder";
  readonly description =
    "Decodes a Swift value: standard library primitives and 64-bit decimal strings, structs as field objects, tuples as arrays (or objects when all elements are labeled), enums by case name and payload, Optionals as null or unwrapped value, Arrays/Sets/Dictionaries up to `maxItems`, Foundation types via Objective-C bridging (`URL` as absolute string, `Data` according to `byteFormat`) or `Date` as ISO 8601, Objective-C objects by class, and Swift class instances as their address.";

  decode(value: SwiftHookValue): DecodedValue {
    return { type: this.type, name: this.name, value: decodeSwiftValue(value, this.type, this.settings) };
  }
}
