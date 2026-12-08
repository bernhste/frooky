import ObjC from "frida-objc-bridge";
import Swift, { CallResult, isSwiftObject, SwiftError, SwiftInvocationContext, SwiftObject, SwiftValue, SwiftValueObject } from "frida-swift-bridge";
import {
  asSwiftObject,
  buildGenericMetadata,
  ClassInstance,
  enumerateFields,
  enumerateTupleElements,
  fieldTypeIn,
  findType,
  Metadata,
  MetadataKind,
  metadataOf,
  parseTypeExpr,
  projectBox,
  projectEnumData,
  readEnumCase,
  readValue,
  resolveType,
  shouldPassIndirectly,
  TypeExpr,
  ValueInstance,
} from "frida-swift-bridge/abi";
import { FROZEN_SWIFT_TYPES } from "./frozenSwiftTypes";
import { IMPORTED_C_TYPES } from "./importedCTypes";
import { isInout, returnsVoid, SwiftMethodSignature, withoutInout } from "./swiftMethodDeclaration";

// Numbered workarounds for upstream frida-swift-bridge 4.0.0-preview.1 issues; remove each section once fixed upstream.
// Keep each `Issue N` block self-contained (upstream file/function, root cause, and fix) for upstream PRs:
//   - Issue 1: `@frozen` SDK structs with only `@inlinable` members and non-stdlib generic structs treated as indirect
//   - Issue 2: `isSwiftObject()` parameter typed too narrowly (`CallResult` instead of `unknown`)
//   - Issue 3: `Swift.Interceptor` `decodeBorrowedValue()` omits `MetadataKind.Optional` unwrapping
//   - Issue 4: `resolveObjCType()` fails on metadata-less `__C.*` C enums, option sets, and typed constants
//   - Issue 5: `embedsManagedReference()` treats `Swift.String`-backed non-POD structs as plain field objects
//   - Issue 6: `Swift.Interceptor.attachAsync()` does not preserve `this` invocation state from `onEnter` to `onComplete`
//   - Issue 7: `decodeThrownError()` returns bare `NativePointer`s for ObjC-bridged Darwin error boxes
//   - Issue 8 (in `swiftMethodSymbols.ts`): `enumerateMethods()` only scans Mach-O exports, missing `LC_SYMTAB` methods
//   - Issue 9: `PRIMITIVE_READERS` omits `Swift.Character`, surfacing `{ _str: string }` field objects

// Issue 1 (frida-swift-bridge `runtime/calling-convention.ts`: `isResilientNominal()`):
//   Symptom: Hooking functions that pass or return `@frozen` Apple SDK structs whose members are all `@inlinable` (e.g.
//     `CoreGraphics.CGPoint`, `UIKit.UIEdgeInsets`) or `@frozen` non-stdlib generic structs reads the wrong registers.
//   Root cause: `isResilientNominal()` treats every generic struct outside `Swift` and `Synchronization` as resilient
//     without probing, and when a struct exports no non-inlined getter/initializer symbols to disassemble, defaults to
//     resilient (indirect) instead of direct register lowering.
//   Upstream PR: Check nominal descriptor / module evolution flags where present, probe generic instantiations rather
//     than assuming non-stdlib generics are resilient, or ship a compact `@frozen` Apple SDK allowlist.
let frozenTypesSeeded = false;

export function seedFrozenSdkTypes(): void {
  if (frozenTypesSeeded) return;
  frozenTypesSeeded = true;
  for (const [module, names] of Object.entries(FROZEN_SWIFT_TYPES)) {
    for (const name of names) {
      Swift.markFrozen(`${module}.${name}`);
    }
  }
}

// Issue 2 (frida-swift-bridge `runtime/method.ts`: `isSwiftObject()`):
//   Symptom: Passing an `unknown` callback value (e.g. from `Swift.Interceptor` `onEnter`/`onLeave`) to `isSwiftObject()`
//     fails TypeScript typechecking.
//   Root cause: `isSwiftObject(value: CallResult): value is SwiftObject` restricts its input parameter to `CallResult`
//     instead of `unknown`.
//   Upstream PR: Widen the type guard signature in `runtime/method.ts` to `export function isSwiftObject(value: unknown): value is SwiftObject`.
export function isSwiftBridgeObject(value: unknown): value is SwiftObject {
  return isSwiftObject(value as CallResult);
}

// Issue 3 (frida-swift-bridge `runtime/interceptor.ts`: `decodeBorrowedValue()`):
//   Symptom: `Swift.Interceptor` delivers `Optional<T>` arguments and return values as `"none"` / `{ some: value }` for
//     POD payloads and as an un-unwrapped `SwiftValueObject` of `Swift.Optional<T>` for non-POD payloads (e.g. `URL?`),
//     inconsistent with `decodeReturn()` in `runtime/method.ts` (which returns `null` or the unwrapped `T`).
//   Root cause: `decodeBorrowedValue()` handles `Tuple`, `Class`, `ObjCClassWrapper`, `embedsManagedReference()`, and
//     `readValue()`, but omits a `MetadataKind.Optional` branch.
//   Upstream PR: Add a `MetadataKind.Optional` branch to `decodeBorrowedValue()` in `runtime/interceptor.ts` using
//     `readEnumCase()` (plus `projectEnumData()`/`projectBox()` on a scratch copy for indirect payloads) to return `null`
//     for `.none` and recursively `decodeBorrowedValue(payloadType, payloadAddr)` for `.some`.
function embedsReference(metadata: Metadata): boolean {
  if (metadata.kind === MetadataKind.Class) return true;
  if (metadata.valueWitnesses.isPOD) return false;
  if (metadata.kind !== MetadataKind.Struct && metadata.kind !== MetadataKind.Enum && metadata.kind !== MetadataKind.Optional) {
    return metadata.kind !== MetadataKind.Existential;
  }
  return true;
}

function decodeBorrowedMetadata(metadata: Metadata, address: NativePointer): unknown {
  if (metadata.kind === MetadataKind.Optional) return unwrapOptionalAt(metadata, address);
  if (metadata.kind === MetadataKind.Tuple) {
    const tuple = ValueInstance.borrow(metadata, address);
    return [...enumerateTupleElements(metadata)].map((e) => decodeBorrowedMetadata(e.type, address.add(e.offset)) ?? tuple);
  }
  if (metadata.kind === MetadataKind.Class) {
    const ptr = address.readPointer();
    return ptr.isNull() ? null : asSwiftObject(new ClassInstance(ptr));
  }
  if (metadata.kind === MetadataKind.ObjCClassWrapper) {
    const ptr = address.readPointer();
    return ptr.isNull() ? null : ptr;
  }
  if (embedsReference(metadata)) {
    return asSwiftObject(ValueInstance.borrow(metadata, address));
  }
  return readValue(metadata, address);
}

function unwrapOptionalAt(metadata: Metadata, address: NativePointer): unknown {
  const { payloadType, isIndirect } = readEnumCase(metadata, address);
  if (payloadType === null) return null;
  if (!isIndirect) return decodeBorrowedMetadata(payloadType, address);
  const scratch = Memory.alloc(Math.max(metadata.typeLayout.stride, Process.pointerSize));
  Memory.copy(scratch, address, metadata.typeLayout.stride);
  projectEnumData(metadata, scratch);
  return decodeBorrowedMetadata(payloadType, projectBox(scratch.readPointer()));
}

export function isOptionalTypeDeclaration(typeName: string): boolean {
  const trimmed = typeName.trim();
  return trimmed.endsWith("?") || trimmed.startsWith("Swift.Optional<") || trimmed.startsWith("Optional<");
}

export function unwrapOptionalTypeDeclaration(typeName: string): string | undefined {
  const trimmed = typeName.trim();
  if (trimmed.endsWith("?")) return trimmed.slice(0, -1).trim();
  for (const prefix of ["Swift.Optional<", "Optional<"]) {
    if (trimmed.startsWith(prefix) && trimmed.endsWith(">")) {
      return trimmed.slice(prefix.length, -1).trim();
    }
  }
  return undefined;
}

export function unwrapInterceptorValue(raw: unknown, declaredType: string): unknown {
  if (raw === null || raw === undefined) return null;
  const innerType = unwrapOptionalTypeDeclaration(declaredType);
  if (innerType === undefined) return raw;
  if (raw === "none") return null;
  if (isSwiftBridgeObject(raw) && raw.$kind === "value" && raw.$type.name.startsWith("Swift.Optional<")) {
    return unwrapInterceptorValue(unwrapOptionalAt(metadataOf((raw as SwiftValueObject).$type), raw.$handle), innerType);
  }
  if (typeof raw === "object" && !isSwiftBridgeObject(raw) && !(raw instanceof NativePointer) && !Array.isArray(raw)) {
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length === 1 && entries[0][0] === "some") {
      return unwrapInterceptorValue(entries[0][1], innerType);
    }
  }
  return raw;
}

// Issue 4 (frida-swift-bridge `runtime/symbolication.ts`: `resolveObjCType()` / `resolveType()`, `runtime/interceptor.ts`):
//   Symptom: `Swift.Interceptor.attach()` throws `Error: could not resolve type: __C.<Name>` on any Swift function whose
//     demangled signature mentions an imported C enum, `NS_OPTIONS` option set, or `NS_STRING_ENUM` / typed C constant
//     (e.g. `__C.NSDataWritingOptions`, `__C.NSURLRequestCachePolicy`, `__C.SecTrustResultType`).
//   Root cause: `resolveObjCType()` only resolves `__C.<Name>` when it is a registered ObjC class, ObjC protocol, or has
//     a Swift nominal descriptor in `__swift5_types`. Apple SDK frameworks emit no Swift descriptors for plain C enums,
//     option sets, or bridged C typedefs unless reflected in metadata.
//   Upstream PR: Add a `Swift.registerCType(name, scalarKind)` API (or built-in Darwin SDK C-type table) consulted by
//     `resolveObjCType()` / `planType()` in `runtime/symbolication.ts` and `runtime/interceptor.ts` so `__C.*` scalars
//     and bridged object pointers lower directly through `ArgumentAllocator` without aborting `attach()`.
export type ImportedCKind = "int8" | "uint8" | "int16" | "uint16" | "int32" | "uint32" | "int64" | "uint64" | "float" | "double" | "object";

let importedCTypesByName: Map<string, ImportedCKind> | undefined;

export function importedCKindOf(typeName: string): ImportedCKind | undefined {
  if (!typeName.startsWith("__C.")) return undefined;
  if (!importedCTypesByName) {
    importedCTypesByName = new Map();
    for (const [kind, names] of Object.entries(IMPORTED_C_TYPES)) {
      for (const name of names.split(" ")) {
        if (name) importedCTypesByName.set(name, kind as ImportedCKind);
      }
    }
  }
  return importedCTypesByName.get(typeName.slice(4));
}

export function decodeImportedCMemory(kind: ImportedCKind, handle: NativePointer): unknown {
  switch (kind) {
    case "int8":
      return handle.readS8();
    case "uint8":
      return handle.readU8();
    case "int16":
      return handle.readS16();
    case "uint16":
      return handle.readU16();
    case "int32":
      return handle.readS32();
    case "uint32":
      return handle.readU32();
    case "int64":
      return handle.readS64();
    case "uint64":
      return handle.readU64();
    case "float":
      return handle.readFloat();
    case "double":
      return handle.readDouble();
    case "object": {
      const ptr = handle.readPointer();
      return ptr.isNull() ? null : ptr;
    }
  }
}

type FallbackScalar = { offset: number; size: number; cls: "int" | "float" | "double" };

type FallbackPlan =
  | { kind: "importedC"; cKind: ImportedCKind; optional: boolean }
  | { kind: "inout"; metadata: Metadata }
  | { kind: "indirect"; metadata: Metadata }
  | { kind: "direct"; metadata: Metadata; scalars: FallbackScalar[] };

function floatClassOf(metadata: Metadata): "float" | "double" | null {
  if (metadata.kind !== MetadataKind.Struct) return null;
  const name = metadata.description.fullTypeName;
  if (name === "Swift.Double" || name === "Swift.Float64") return "double";
  if (name === "Swift.Float" || name === "Swift.Float32") return "float";
  return null;
}

function* scalarLeavesOf(metadata: Metadata, offset: number): Generator<{ offset: number; size: number; cls: "bytes" | "float" | "double" }> {
  const fp = floatClassOf(metadata);
  if (fp !== null) {
    yield { offset, size: metadata.valueWitnesses.size, cls: fp };
    return;
  }
  if (metadata.kind === MetadataKind.Struct) {
    const vectorOffset = metadata.description.handle.add(0x18).readU32();
    if (vectorOffset !== 0) {
      const offsets = metadata.handle.add(vectorOffset * Process.pointerSize);
      const fields = [...enumerateFields(metadata.description)];
      if (fields.length > 0) {
        let resolvedAll = true;
        const resolved = fields.map((f, i) => {
          const t = fieldTypeIn(metadata, f);
          if (!t) resolvedAll = false;
          return { type: t!, offset: offsets.add(i * 4).readU32() };
        });
        if (resolvedAll) {
          for (const m of resolved) yield* scalarLeavesOf(m.type, offset + m.offset);
          return;
        }
      }
    }
  } else if (metadata.kind === MetadataKind.Tuple) {
    const elements = [...enumerateTupleElements(metadata)];
    if (elements.length > 0) {
      for (const e of elements) yield* scalarLeavesOf(e.type, offset + e.offset);
      return;
    }
  } else if (metadata.kind === MetadataKind.Enum) {
    const cases = [...enumerateFields(metadata.description)];
    if (cases.length === 1 && cases[0].mangledTypeName !== null && !cases[0].isIndirectCase) {
      const payload = fieldTypeIn(metadata, cases[0]);
      if (payload) {
        yield* scalarLeavesOf(payload, offset);
        return;
      }
    }
  }
  const size = metadata.valueWitnesses.size;
  if (size > 0) yield { offset, size, cls: "bytes" };
}

function loweredScalarsOf(metadata: Metadata): FallbackScalar[] {
  const out: FallbackScalar[] = [];
  let run: { begin: number; end: number } | null = null;
  const flush = (begin: number, end: number) => {
    while (begin < end) {
      const localEnd = Math.min(end, (Math.floor(begin / 8) + 1) * 8);
      let size = 1;
      while (Math.floor(begin / size) * size + size < localEnd) size *= 2;
      out.push({ offset: Math.floor(begin / size) * size, size, cls: "int" });
      begin = localEnd;
    }
  };
  for (const leaf of scalarLeavesOf(metadata, 0)) {
    if (leaf.cls === "bytes" && run !== null && Math.floor((run.end - 1) / 8) === Math.floor(leaf.offset / 8)) {
      run.end = leaf.offset + leaf.size;
      continue;
    }
    if (run !== null) {
      flush(run.begin, run.end);
      run = null;
    }
    if (leaf.cls === "bytes") run = { begin: leaf.offset, end: leaf.offset + leaf.size };
    else out.push({ offset: leaf.offset, size: leaf.size, cls: leaf.cls });
  }
  if (run !== null) flush(run.begin, run.end);
  return out;
}

function resolveMetadataExpr(expr: TypeExpr): Metadata | null {
  if (expr.kind === "nominal") {
    if (expr.args.length === 0) return resolveType(expr.name);
    const desc = findType(expr.name);
    if (!desc) return null;
    const args = expr.args.map(resolveMetadataExpr);
    if (args.some((a) => a === null)) return null;
    return buildGenericMetadata(desc, args as Metadata[]);
  }
  if (expr.kind === "optional") {
    const optionalDesc = findType("Swift.Optional");
    const wrapped = resolveMetadataExpr(expr.wrapped);
    return optionalDesc && wrapped ? buildGenericMetadata(optionalDesc, [wrapped]) : null;
  }
  return null;
}

function planFallbackType(rawType: string): FallbackPlan {
  const inout = isInout(rawType);
  const clean = withoutInout(rawType).trim();
  const unwrapped = unwrapOptionalTypeDeclaration(clean);
  const directCKind = importedCKindOf(clean);
  if (!inout && directCKind) return { kind: "importedC", cKind: directCKind, optional: false };
  const optCKind = unwrapped ? importedCKindOf(unwrapped) : undefined;
  if (!inout && optCKind) return { kind: "importedC", cKind: optCKind, optional: true };

  const parsed = parseTypeExpr(clean);
  const metadata = parsed ? resolveMetadataExpr(parsed) : resolveType(clean);
  if (!metadata) throw new Error(`could not resolve type: ${clean}`);
  if (inout) return { kind: "inout", metadata };
  if (metadata.kind !== MetadataKind.Class && metadata.kind !== MetadataKind.ObjCClassWrapper && shouldPassIndirectly(metadata)) {
    return { kind: "indirect", metadata };
  }
  return { kind: "direct", metadata, scalars: loweredScalarsOf(metadata) };
}

const ARM64_X = ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7"];
const ARM64_D = ["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"];
const ARM64_S = ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"];

function readImportedCFromRegs(
  ctx: Record<string, NativePointer | number>,
  cKind: ImportedCKind,
  optional: boolean,
  next: { gp: number; fp: number },
): unknown {
  if (cKind === "float" || cKind === "double") {
    if (optional) {
      // Optional<Float/Double> lowers payload + tag in GP registers as an enum with no extra inhabitants.
      if (next.gp + 2 > 8) throw new Error("stack arguments are unsupported in __C fallback");
      const rawBits = ctx[ARM64_X[next.gp++]] as NativePointer;
      const tag = ctx[ARM64_X[next.gp++]] as NativePointer;
      if ((Number(tag.and(1)) & 1) !== 0) return null;
      const buf = Memory.alloc(8).writePointer(rawBits);
      return cKind === "float" ? buf.readFloat() : buf.readDouble();
    }
    if (next.fp >= 8) throw new Error("stack FP arguments are unsupported in __C fallback");
    return ctx[(cKind === "float" ? ARM64_S : ARM64_D)[next.fp++]] as number;
  }
  if (next.gp >= 8) throw new Error("stack GP arguments are unsupported in __C fallback");
  const first = ctx[ARM64_X[next.gp++]] as NativePointer;
  if (cKind === "object") {
    return first.isNull() ? null : first;
  }
  if (optional) {
    if (next.gp >= 8) throw new Error("stack GP arguments are unsupported in __C fallback");
    const tag = ctx[ARM64_X[next.gp++]] as NativePointer;
    if ((Number(tag.and(1)) & 1) !== 0) return null;
  }
  const buf = Memory.alloc(8).writePointer(first);
  return decodeImportedCMemory(cKind, buf);
}

function readScalarsFromRegs(
  ctx: Record<string, NativePointer | number>,
  metadata: Metadata,
  scalars: FallbackScalar[],
  next: { gp: number; fp: number },
): unknown {
  const words = Math.max(1, Math.ceil(metadata.valueWitnesses.size / 8));
  const scratch = Memory.alloc(words * 8);
  for (const scalar of scalars) {
    const at = scratch.add(scalar.offset);
    if (scalar.cls === "double") {
      if (next.fp >= 8) throw new Error("stack FP arguments are unsupported in __C fallback");
      at.writeDouble(ctx[ARM64_D[next.fp++]] as number);
    } else if (scalar.cls === "float") {
      if (next.fp >= 8) throw new Error("stack FP arguments are unsupported in __C fallback");
      at.writeFloat(ctx[ARM64_S[next.fp++]] as number);
    } else {
      if (next.gp >= 8) throw new Error("stack GP arguments are unsupported in __C fallback");
      const word = Memory.alloc(8).writePointer(ctx[ARM64_X[next.gp++]] as NativePointer);
      Memory.copy(at, word, Math.min(scalar.size, 8));
    }
  }
  return decodeBorrowedMetadata(metadata, scratch);
}

export type SwiftAttachCallbacks = {
  onEnter?: (this: InvocationContext, args: unknown[]) => void;
  onLeave?: (this: InvocationContext, retval: unknown, error?: unknown) => void;
};

function describeObjcBridgedError(errorPtr: NativePointer): string {
  try {
    return ObjC.available ? String(new ObjC.Object(errorPtr)) : errorPtr.toString();
  } catch {
    return errorPtr.toString();
  }
}

function attachWithImportedCFallback(address: NativePointer, signature: SwiftMethodSignature, callbacks: SwiftAttachCallbacks): InvocationListener {
  const argPlans = signature.argTypeNames.map(planFallbackType);
  const retPlan = returnsVoid(signature) ? undefined : planFallbackType(signature.retTypeName);
  const captureX8 = retPlan?.kind === "indirect";

  return Interceptor.attach(address, {
    onEnter:
      callbacks.onEnter || captureX8
        ? function () {
            const regs = this.context as unknown as Record<string, NativePointer | number>;
            if (captureX8) this.indirectReturn = regs.x8 as NativePointer;
            if (!callbacks.onEnter) return;
            const next = { gp: 0, fp: 0 };
            const values = argPlans.map((plan) => {
              if (plan.kind === "importedC") return readImportedCFromRegs(regs, plan.cKind, plan.optional, next);
              if (plan.kind === "inout" || plan.kind === "indirect") {
                if (next.gp >= 8) throw new Error("stack GP arguments are unsupported in __C fallback");
                const ptr = regs[ARM64_X[next.gp++]] as NativePointer;
                return plan.kind === "inout" ? asSwiftObject(ValueInstance.borrow(plan.metadata, ptr)) : decodeBorrowedMetadata(plan.metadata, ptr);
              }
              return readScalarsFromRegs(regs, plan.metadata, plan.scalars, next);
            });
            callbacks.onEnter.call(this, values);
          }
        : undefined,
    onLeave: callbacks.onLeave
      ? function () {
          const regs = this.context as unknown as Record<string, NativePointer | number>;
          const errorPtr = signature.throws ? (regs.x21 as NativePointer) : NULL;
          if (!errorPtr.isNull()) {
            callbacks.onLeave!.call(this, null, describeObjcBridgedError(errorPtr));
            return;
          }
          if (!retPlan) {
            callbacks.onLeave!.call(this, null);
            return;
          }
          const next = { gp: 0, fp: 0 };
          let retval: unknown;
          if (retPlan.kind === "importedC") {
            retval = readImportedCFromRegs(regs, retPlan.cKind, retPlan.optional, next);
          } else if (retPlan.kind === "indirect") {
            retval = decodeBorrowedMetadata(retPlan.metadata, (this.indirectReturn as NativePointer) ?? NULL);
          } else if (retPlan.kind === "direct") {
            retval = readScalarsFromRegs(regs, retPlan.metadata, retPlan.scalars, next);
          }
          callbacks.onLeave!.call(this, retval);
        }
      : undefined,
  });
}

// Issue 5 (frida-swift-bridge `abi/instance.ts`: `embedsManagedReference()`, `runtime/interceptor.ts`: `decodeBorrowedValue()`):
//   Symptom: Non-POD structs whose stored fields are only `Swift.String`s and primitives (e.g. `Foundation.URLQueryItem`)
//     arrive in `Swift.Interceptor` callbacks as plain `{ name, value }` JS objects instead of `SwiftValueObject` facades,
//     so instance methods such as `_bridgeToObjectiveC()` cannot be invoked on them.
//   Root cause: `embedsManagedReference()` explicitly returns `false` for `Swift.String` (so `readValue()` turns `String`
//     into a JS `string`), which causes composite structs containing only `String`/primitive fields to also return `false`
//     from `embedsManagedReference()` even though `!metadata.valueWitnesses.isPOD` (because `String`'s `_guts` holds a
//     managed `_StringObject` reference).
//   Upstream PR: In `decodeBorrowedValue()` (`runtime/interceptor.ts`), wrap nominal structs/enums with
//     `!metadata.valueWitnesses.isPOD` (or types conforming to `_ObjectiveCBridgeable` / declaring methods) as
//     `asSwiftObject(ValueInstance.borrow(metadata, address))`, or attach non-enumerable `$value` / method facades.
export function withReconstructedSwiftStruct<T>(
  typeName: string,
  fields: Record<string, unknown>,
  use: (value: SwiftValueObject) => T,
): T | undefined {
  try {
    const metadata = resolveType(typeName);
    if (!metadata || metadata.kind !== MetadataKind.Struct) return undefined;
    const instance = ValueInstance.fromJS(metadata, fields as SwiftValue);
    try {
      return use(asSwiftObject(instance));
    } finally {
      instance.dispose();
    }
  } catch {
    return undefined;
  }
}

// Issue 9 (frida-swift-bridge `abi/instance.ts`: `PRIMITIVE_READERS` / `PRIMITIVE_WRITERS` / `PRIMITIVE_VALIDATORS`):
//   Symptom: `Swift.Character` arguments, return values, and collection elements arrive from `readValue()`, `$fields`,
//     and `$container()` as `{ _str: "A" }` field objects instead of JS strings.
//   Root cause: `PRIMITIVE_READERS` registers `"Swift.String": (p) => readString(p)` and the standard library scalar
//     structs, but omits `"Swift.Character"` (`@frozen public struct Character { var _str: String }`), so `readValue()`
//     falls through to `enumerateInstanceFields()`.
//   Upstream PR: Add `"Swift.Character": (p) => readString(p)` (and matching writer/validator) in `abi/instance.ts`.
export function unwrapSwiftCharacter(raw: unknown): string | undefined {
  const source = isSwiftBridgeObject(raw) && raw.$kind === "value" ? raw.$fields : raw;
  if (typeof source === "string") return source;
  if (source !== null && typeof source === "object" && "_str" in source) {
    const str = (source as Record<string, unknown>)._str;
    if (typeof str === "string") return str;
  }
  return undefined;
}

export function attachSwiftHook(address: NativePointer, signature: SwiftMethodSignature, callbacks: SwiftAttachCallbacks): InvocationListener {
  seedFrozenSdkTypes();
  if (signature.isAsync) {
    // Issue 6 (frida-swift-bridge `runtime/interceptor.ts`: `attachAsync()` / `getCompletionTrampoline()`):
    //   Symptom: Properties stored on `this` inside `attachAsync({ onEnter })` are `undefined` inside `onComplete`.
    //   Root cause: Sync `Interceptor.attach()` / `Swift.Interceptor.attach()` bind `onEnter` and `onLeave` to the same
    //     per-invocation `this` object, whereas `attachAsync()` invokes `onEnter` with Gum's `InvocationContext` and
    //     `onComplete` with a fresh `{ context, returnAddress, threadId }` object literal in `completionBridge`.
    //   Upstream PR: Store a shared per-call state object on the `pending` entry (keyed by `asyncContext`) in
    //     `runtime/interceptor.ts`, bind `onEnter` to it, update `context`/`threadId` on resume, and bind `onComplete` to it.
    const pendingByAsyncCtx = new Map<string, Record<string, unknown>>();
    return Swift.Interceptor.attachAsync(address, {
      onEnter: callbacks.onEnter
        ? function (this: SwiftInvocationContext, args: unknown[], asyncCtx: NativePointer) {
            const state: Record<string, unknown> = { context: this.context, returnAddress: this.returnAddress, threadId: this.threadId };
            callbacks.onEnter!.call(state as unknown as InvocationContext, args);
            if (callbacks.onLeave && state.hookCalls !== undefined) {
              pendingByAsyncCtx.set(asyncCtx.toString(), state);
            }
          }
        : undefined,
      onComplete: callbacks.onLeave
        ? function (retval: unknown, error?: unknown) {
            const asyncCtx = ((this.context as unknown as Record<string, NativePointer>).x22 ?? NULL).toString();
            const state = pendingByAsyncCtx.get(asyncCtx);
            if (!state) return;
            pendingByAsyncCtx.delete(asyncCtx);
            state.context = this.context;
            callbacks.onLeave!.call(state as unknown as InvocationContext, retval, error);
          }
        : undefined,
    });
  }

  try {
    return Swift.Interceptor.attach(address, {
      onEnter: callbacks.onEnter,
      onLeave: callbacks.onLeave
        ? function (retval: unknown, error?: unknown) {
            if (error !== undefined) {
              // Issue 7 (frida-swift-bridge `runtime/thrown-error.ts`: `decodeThrownError()`, `runtime/interceptor.ts`):
              //   Symptom: When a hooked throwing function throws an `NSError` or bridged Swift `Error`, `onLeave`'s
              //     `error` argument arrives as a bare `NativePointer` (e.g. `"0x600001234560"`) or raw payload without
              //     its `NSError` domain/code/description.
              //   Root cause: `decodeThrownError()` projects the error existential box (`swifterror` `x21`) and calls
              //     `readValue(type, value)`, which returns a raw `NativePointer` for `MetadataKind.ObjCClassWrapper`.
              //     On Darwin, every untyped `Error` existential box in `x21` is Toll-Free Bridged to `NSError` (`_SwiftNativeNSError`).
              //   Upstream PR: In `decodeThrownError()`, return an ObjC/Swift facade (or `SwiftError` exposing both the
              //     bridged `NSError` pointer and projected Swift value) instead of a raw `NativePointer`.
              const x21 = (this.context as unknown as Record<string, NativePointer | undefined>).x21;
              const described =
                x21 && !x21.isNull() ? describeObjcBridgedError(x21) : error instanceof SwiftError ? String(error.value ?? error.message) : error;
              callbacks.onLeave!.call(this, null, described);
              return;
            }
            callbacks.onLeave!.call(this, retval);
          }
        : undefined,
    });
  } catch (e) {
    if (e instanceof Error && /^could not resolve type: __C\./.test(e.message) && Process.arch === "arm64") {
      return attachWithImportedCFallback(address, signature, callbacks);
    }
    throw e;
  }
}
