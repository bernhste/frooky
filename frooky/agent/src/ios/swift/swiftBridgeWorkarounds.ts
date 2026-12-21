import { SwiftValueObject } from "frida-swift-bridge";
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
  getUnlabelledTupleTypeMetadata,
  parseTypeExpr,
  projectBox,
  projectEnumData,
  readEnumCase,
  readValue,
  resolveType,
  shouldPassIndirectly,
  TypeExpr,
  typeName,
  ValueInstance,
} from "frida-swift-bridge/abi";
import { isSwiftBridgeObject, typeBridgesToObjc } from "./decoders/swiftBridging";
import { plainReaderOf, SwiftArray, SwiftData, SwiftHashTable } from "./decoders/swiftMemoryReaders";
import { isPreparedByGumGraft } from "../appImports";
import type { SwiftAttachCallbacks } from "./hook/swiftHook";
import { IMPORTED_C_TYPES } from "./importedCTypes";
import { isInout, returnsVoid, SwiftMethodSignature, unwrapOptionalTypeDeclaration, withoutInout } from "./swiftMethodDeclaration";
import { mangledNameAt } from "./swiftMethodSymbols";

// Numbered workarounds for bugs of frida-swift-bridge 4.0.0-preview.1; remove each section once fixed upstream.
// Keep each `Issue N` block self-contained (upstream file/function, root cause, and fix) for upstream PRs:
//   - Issue 1: `Swift.Interceptor` `decodeBorrowedValue()` omits `MetadataKind.Optional` unwrapping
//   - Issue 2: `resolveObjCType()` fails on metadata-less `__C.*` C enums, option sets, and typed constants
//   - Issue 3: `PRIMITIVE_READERS` omits `Swift.Character`, surfacing `{ _str: string }` field objects
//   - Issue 4: `parsedSignatureAt()` can't parse the name of a class method's dispatch thunk
//   - Issue 5: `attach()` and `attachAsync()` decode the arguments of every call, also of one the hook doesn't record
//   - Issue 6: `attach()` looks up how each value is passed again in every call
//   - Issue 7: `attachAsync()` creates machine code to see a call complete, which iOS forbids without a jailbreak

// Issue 1 (frida-swift-bridge `runtime/interceptor.ts`: `decodeBorrowedValue()`):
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
export function unwrapInterceptorValue(raw: unknown, declaredType: string): unknown {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof SwiftData || raw instanceof SwiftArray || raw instanceof SwiftHashTable) return raw;
  if (isSwiftBridgeObject(raw) && raw.$kind === "value" && raw.$type.name.startsWith("Swift.Optional<")) {
    const inner = unwrapOptionalTypeDeclaration(declaredType) ?? unwrapOptionalTypeDeclaration(raw.$type.name) ?? "";
    return unwrapInterceptorValue(unwrapOptionalAt(metadataOf((raw as SwiftValueObject).$type), raw.$handle), inner);
  }
  const innerType = unwrapOptionalTypeDeclaration(declaredType);
  if (innerType === undefined) return raw;
  if (raw === "none") return null;
  if (typeof raw === "object" && !isSwiftBridgeObject(raw) && !(raw instanceof NativePointer) && !Array.isArray(raw)) {
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length === 1 && entries[0][0] === "some") {
      return unwrapInterceptorValue(entries[0][1], innerType);
    }
  }
  return raw;
}
// Issue 2 (frida-swift-bridge `runtime/symbolication.ts`: `resolveObjCType()` / `resolveType()`, `runtime/interceptor.ts`):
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
  if (expr.kind === "tuple") {
    const elements = expr.elements.map(({ type }) => resolveMetadataExpr(type));
    return elements.length > 0 && elements.every((element) => element !== null) ? getUnlabelledTupleTypeMetadata(elements) : null;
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
export function isUnresolvedImportedCType(error: unknown): boolean {
  return error instanceof Error && /^could not resolve type: __C\./.test(error.message) && Process.arch === "arm64";
}

export function attachWithImportedCFallback(
  address: NativePointer,
  signature: SwiftMethodSignature,
  callbacks: SwiftAttachCallbacks,
): InvocationListener {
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
            callbacks.onLeave!.call(this, null, errorPtr);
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

// Issue 3 (frida-swift-bridge `abi/instance.ts`: `PRIMITIVE_READERS` / `PRIMITIVE_WRITERS` / `PRIMITIVE_VALIDATORS`):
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

// Issue 4 (frida-swift-bridge `runtime/interceptor.ts`: `parsedSignatureAt()`):
//   Symptom: `Swift.Interceptor.attach()` throws `Error: could not parse signature: dispatch thunk of <method>` on the
//     dispatch thunk (`...Tj`) of a class method. Some methods of Apple's frameworks have no other symbol on a device,
//     e.g. `Foundation.JSONEncoder.encode(_:)`.
//   Root cause: `symbolicate()` names the thunk with the prefix `dispatch thunk of `, which `parseSwiftSignature()`
//     rejects, although a thunk takes the arguments of its method in the same registers.
//   Workaround: name the thunk as its method while the bridge attaches, under a module path of its own, as the bridge
//     caches the names of a module by its path.
//   Upstream PR: Strip `dispatch thunk of ` from the demangled name in `parsedSignatureAt()`.
const DISPATCH_THUNK_SUFFIX = "Tj";

export function attachToDispatchThunk<T>(address: NativePointer, attach: () => T): T {
  try {
    return attach();
  } catch (e) {
    if (!(e instanceof Error) || !e.message.startsWith("could not parse signature: dispatch thunk of ")) throw e;
    const thunk = mangledNameAt(address);
    if (!thunk?.endsWith(DISPATCH_THUNK_SUFFIX)) throw e;
    return withSymbolAt(address, thunk.slice(0, -DISPATCH_THUNK_SUFFIX.length), attach);
  }
}

function withSymbolAt<T>(address: NativePointer, name: string, run: () => T): T {
  const process = Process as { findModuleByAddress: (address: NativePointerValue) => Module | null };
  const { findModuleByAddress } = process;
  const target = address.strip();
  const module = {
    path: `${findModuleByAddress(target)?.path}!${name}`,
    enumerateExports: () => [{ type: "function", name, address: target }],
  } as unknown as Module;
  process.findModuleByAddress = (other) => (target.equals(other as NativePointer) ? module : findModuleByAddress(other));
  try {
    return run();
  } finally {
    process.findModuleByAddress = findModuleByAddress;
  }
}

// Issue 5 (frida-swift-bridge `runtime/interceptor.ts`: `attach()` and `attachAsync()`):
//   Symptom: A call that a hook's `callerFilter` drops takes ~40 us, almost as long as one it records.
//   Root cause: The bridge's own `onEnter` locates the generics and `self` and decodes all arguments
//     (`materializeArgs()`) before it calls `callbacks.onEnter`, the first place where a hook can see the return address.
//   Workaround: While the bridge attaches, the global `Interceptor` is one whose `attach()` wraps the bridge's listener, so
//     that a dropped call never reaches it. `Interceptor.attach` itself is read-only.
//   Upstream PR: Add an option `shouldEnter(this: InvocationContext): boolean` to `attach()` and `attachAsync()`, called
//     before `materializeArgs()`.
export function attachWithoutDroppedCalls<T>(dropsCall: (context: InvocationContext) => boolean, attach: () => T): T {
  return attachWithWrappedListener((listener) => withoutDroppedCalls(listener, dropsCall), attach);
}

type InterceptorListener = InvocationListenerCallbacks | InstructionProbeCallback;

function attachWithWrappedListener<T>(wrap: (listener: InterceptorListener) => InterceptorListener, attach: () => T): T {
  const globals = globalThis as { Interceptor: typeof Interceptor };
  const interceptor = globals.Interceptor;
  const attachingThread = Process.getCurrentThreadId();
  globals.Interceptor = Object.create(interceptor, {
    attach: {
      value: (target: NativePointer, listener: InterceptorListener) =>
        interceptor.attach(target, Process.getCurrentThreadId() === attachingThread ? wrap(listener) : listener),
    },
  });
  try {
    return attach();
  } finally {
    globals.Interceptor = interceptor;
  }
}

function withoutDroppedCalls(listener: InterceptorListener, dropsCall: (context: InvocationContext) => boolean): InterceptorListener {
  if (typeof listener === "function") {
    return function (this: InvocationContext, args) {
      if (!dropsCall(this)) listener.call(this, args);
    };
  }
  const { onEnter, onLeave } = listener as ScriptInvocationListenerCallbacks;
  return {
    onEnter(args) {
      if (dropsCall(this)) return;
      if (onLeave) this.isRecorded = true;
      onEnter?.call(this, args);
    },
    ...(onLeave && {
      onLeave(this: InvocationContext, returnValue: InvocationReturnValue) {
        if (this.isRecorded) onLeave.call(this, returnValue);
      },
    }),
  };
}

// Issue 6 (frida-swift-bridge `runtime/interceptor.ts`: `materializeArgs()`, `materializeReturn()`, `exposeSelf()`):
//   Symptom: The bridge adds ~35 us to each call of a hooked function, also if it only takes and returns an `Int`.
//   Root cause: Each call goes through the metadata of every type (`valueWitnesses`, `loweredScalars()`, allocator,
//     scratch memory) and defines `self` and `typeArguments` as new properties of the invocation context.
//   Workaround: Functions that only take and return values `plainReaderOf()` knows, in registers, get a listener of
//     frooky's own. The bridge still reads all others.
//   Upstream PR: Plan registers and readers of all parameters once in `attach()`, and define `self` and `typeArguments` on
//     a prototype.
type Registers = Record<string, NativePointer & number>;
type RegisterReader = (registers: Registers, indirectReturn?: NativePointer) => unknown;

const MAX_DIRECT_SIZE = 4 * 8;
// No other thread can run a script before the value is read from it. The last scalar is written as a whole word.
const scratch = Memory.alloc(MAX_DIRECT_SIZE + 8);
const scratchSecondWord = scratch.add(8);

function resolvePlainType(type: string): Metadata | null {
  if (isInout(type)) return null;
  try {
    const parsed = parseTypeExpr(type);
    return parsed && resolveMetadataExpr(parsed);
  } catch {
    // The bridge may still be able to hook the function, and says why if it isn't.
    return null;
  }
}

// A value that Objective-C code can decode, e.g. a `URL`, or an `Optional` of one, is handed over as the bridge does.
function borrowingReaderOf(metadata: Metadata): ((address: NativePointer) => unknown) | undefined {
  const payload = metadata.kind === MetadataKind.Optional ? new Metadata(metadata.genericArguments.readPointer()) : metadata;
  if (payload.kind !== MetadataKind.Struct || payload.valueWitnesses.isPOD || !typeBridgesToObjc(typeName(payload))) return undefined;
  const { size } = metadata.typeLayout;
  return (address) => asSwiftObject(ValueInstance.borrow(metadata, Memory.dup(address, size)));
}

const NUMBERS_IN_D_REGISTERS = /^(Swift\.(Double|Float)|Foundation\.Date)$/;

// How to read each value, or undefined if one needs the bridge or is passed on the stack.
function planPlainValues(types: string[], isReturn = false): RegisterReader[] | undefined {
  const readers: RegisterReader[] = [];
  let gp = 0;
  let fp = 0;
  for (const type of types) {
    const metadata = resolvePlainType(type);
    const read = metadata && (plainReaderOf(metadata) ?? borrowingReaderOf(metadata));
    if (!read) return undefined;
    if (shouldPassIndirectly(metadata)) {
      const register = ARM64_X[gp];
      if (!isReturn) gp++;
      readers.push((registers, indirectReturn) => read(isReturn ? indirectReturn! : registers[register]));
    } else {
      const scalars = loweredScalarsOf(metadata).map(({ offset, cls }) => {
        const register = cls === "int" ? ARM64_X[gp++] : (cls === "double" ? ARM64_D : ARM64_S)[fp++];
        return { cls, register, target: scratch.add(offset) };
      });
      if (metadata.typeLayout.size > MAX_DIRECT_SIZE) return undefined;
      const [{ register }] = scalars;
      if (NUMBERS_IN_D_REGISTERS.test(type)) {
        readers.push((registers) => registers[register]);
      } else if (scalars.length <= 2 && scalars.every(({ cls, target }, i) => cls === "int" && target.equals(scratch.add(i * 8)))) {
        // Most values: without the loop below, which takes longer than reading them.
        const second = scalars[1]?.register;
        readers.push((registers) => {
          scratch.writePointer(registers[register]);
          if (second) scratchSecondWord.writePointer(registers[second]);
          return read(scratch);
        });
      } else {
        readers.push((registers) => {
          for (const { cls, register, target } of scalars) {
            if (cls === "int") target.writePointer(registers[register]);
            else if (cls === "double") target.writeDouble(registers[register]);
            else target.writeFloat(registers[register]);
          }
          return read(scratch);
        });
      }
    }
    if (gp > ARM64_X.length || fp > ARM64_D.length) return undefined;
  }
  return readers;
}

// Returns undefined if the function needs the bridge.
export function attachToPlainFunction(
  address: NativePointer,
  signature: SwiftMethodSignature,
  callbacks: SwiftAttachCallbacks,
): InvocationListener | undefined {
  if (Process.arch !== "arm64" || signature.isAsync || signature.throwsTypedError) return undefined;
  const readArgs = planPlainValues(signature.argTypeNames);
  const readReturnValue = returnsVoid(signature) ? [] : planPlainValues([signature.retTypeName], true);
  if (!readArgs || !readReturnValue) return undefined;
  const isReturnIndirect = readReturnValue.length > 0 && shouldPassIndirectly(resolvePlainType(signature.retTypeName)!);

  const { onEnter, onLeave } = callbacks;
  return Interceptor.attach(address, {
    onEnter:
      onEnter || isReturnIndirect
        ? function () {
            const args: unknown[] = [];
            if (readArgs.length > 0 || isReturnIndirect) {
              const registers = this.context as unknown as Registers;
              if (isReturnIndirect) this.indirectReturn = registers.x8;
              if (!onEnter) return;
              for (let i = 0; i < readArgs.length; i++) args.push(readArgs[i](registers));
            }
            onEnter!.call(this, args);
          }
        : undefined,
    onLeave:
      onLeave &&
      function () {
        const registers = this.context as unknown as Registers;
        if (signature.throws) {
          const error = registers.x21;
          if (!error.isNull()) {
            onLeave.call(this, null, error);
            return;
          }
        }
        onLeave.call(this, readReturnValue.length > 0 ? readReturnValue[0](registers, this.indirectReturn as NativePointer) : null);
      },
  });
}

// Issue 7 (frida-swift-bridge `runtime/interceptor.ts`: `attachAsync()`, `getCompletionTrampoline()`):
//   Symptom: `onComplete` ends the app on an iPhone without a jailbreak (`Process.codeSigningPolicy === "required"`).
//   Root cause: The bridge replaces the address where the caller continues (`ResumeParent` of the call's async context) by a
//     trampoline that it writes at runtime with `Memory.patchCode()`.
//   Workaround: Put the address of the caller's continuation back before the function runs, and attach to the continuation,
//     which gum-graft prepared like every function of the app. Its listener passes the registers to the callback that the
//     bridge's trampoline would call, so the bridge still decodes the result.
//   Upstream PR: Attach to `ResumeParent` in `armCompletion()` if code signing is required.
type AsyncCompletion = (this: { returnAddress: NativePointer }, asyncContext: NativePointer, registers: NativePointer) => unknown;

const RESUME_PARENT_OFFSET = 8;
// The registers as the bridge's trampoline saves them: x0 to x7, d0 to d7, x20.
const SAVED_D_OFFSET = 0x40;
const SAVED_X20_OFFSET = 0x80;
const SAVED_REGISTERS_SIZE = 0x90;

let completeAsyncCall: AsyncCompletion | undefined;
let savedRegisters: NativePointer | undefined;
const callsToComplete = new Set<string>();
const hookedContinuations = new Map<string, boolean>();

// Continuations stay hooked, as calls of several functions can complete in the same one.
function hookContinuation(continuation: NativePointer): boolean {
  const key = continuation.toString();
  const known = hookedContinuations.get(key);
  if (known !== undefined) return known;
  let isHooked = false;
  try {
    // Attaching to a function of iOS succeeds too, but its listener is never called.
    if (isPreparedByGumGraft(continuation)) {
      Interceptor.attach(continuation, function () {
        const registers = this.context as unknown as Registers;
        const asyncContext = registers.x22;
        if (!callsToComplete.delete(asyncContext.toString())) return;
        savedRegisters ??= Memory.alloc(SAVED_REGISTERS_SIZE);
        for (let i = 0; i < 8; i++) {
          savedRegisters.add(i * 8).writePointer(registers[ARM64_X[i]]);
          savedRegisters.add(SAVED_D_OFFSET + i * 8).writeDouble(registers[ARM64_D[i]]);
        }
        savedRegisters.add(SAVED_X20_OFFSET).writePointer(registers.x20);
        completeAsyncCall!.call({ returnAddress: this.returnAddress }, asyncContext, savedRegisters);
      });
      // Another thread may complete its call as soon as it finds the continuation in the map.
      Interceptor.flush();
      isHooked = true;
    }
  } catch {
    // The caller records the call without its result.
  }
  hookedContinuations.set(key, isHooked);
  return isHooked;
}

// Takes the callback from the bridge when it creates its trampoline, which stays empty and never runs. Returns how to undo it.
function captureAsyncCompletion(): () => void {
  const globals = globalThis as unknown as { NativeCallback: unknown; Memory: typeof Memory };
  const { NativeCallback: nativeCallback, Memory: memory } = globals;
  globals.NativeCallback = function (callback: AsyncCompletion) {
    completeAsyncCall = callback;
  };
  globals.Memory = Object.create(memory, { patchCode: { value: () => undefined } });
  return () => {
    globals.NativeCallback = nativeCallback;
    globals.Memory = memory;
  };
}

const SKIP_COMPLETION = new Error("the call's completion isn't observed");

// `attach` has to call `Swift.Interceptor.attachAsync()` with an `onEnter` that ends with a call of `arm`. If the call can't
// be seen completing, `arm` throws, which keeps the bridge from observing it, after it called `onUnobservable`.
export function attachAsyncWithoutNewCode(
  attach: (arm: (asyncContext: NativePointer, isRecorded: boolean, onUnobservable: () => void) => void) => InvocationListener,
): InvocationListener {
  let stopCapture: (() => void) | undefined;
  const arm = (asyncContext: NativePointer, isRecorded: boolean, onUnobservable: () => void) => {
    if (!isRecorded) throw SKIP_COMPLETION;
    if (hookContinuation(asyncContext.add(RESUME_PARENT_OFFSET).readPointer().strip())) {
      // Not earlier: decoding the arguments can let other threads run scripts, which must not see the replaced globals.
      if (!completeAsyncCall) stopCapture = captureAsyncCompletion();
      return;
    }
    onUnobservable();
    throw SKIP_COMPLETION;
  };
  return attachWithWrappedListener(
    (listener) => {
      const bridgeListener = listener as InstructionProbeCallback;
      return function (this: InvocationContext, args) {
        const asyncContext = (this.context as unknown as Registers).x22;
        const resumeParent = asyncContext.add(RESUME_PARENT_OFFSET);
        const continuation = resumeParent.readPointer();
        try {
          bridgeListener.call(this, args);
          callsToComplete.add(asyncContext.toString());
        } catch (e) {
          if (e !== SKIP_COMPLETION) throw e;
        } finally {
          stopCapture?.();
          stopCapture = undefined;
          resumeParent.writePointer(continuation);
        }
      };
    },
    () => attach(arm),
  );
}
