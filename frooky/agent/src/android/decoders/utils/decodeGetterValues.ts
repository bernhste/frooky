import type Java from "frida-java-bridge";
import type { Decoder } from "../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import type { DecoderSettings } from "../../../shared/frookySettings";
import type { JniReturnType } from "../../jni";
import { callerOf, inLocalFrame, isInstanceOf, JAVA_STRING, readJavaString } from "../../jni";
import { JavaDecoderResolver } from "../javaDecoderResolver";
import { logger } from "../../../shared/logger";
import { logTypeName } from "../../../shared/logTypeName";
import { StringDecoder } from "../builtin/StringDecoder";
import { wrapReference } from "./javaReferences";
import { javaBytesToHex, useClassOf, useJavaClass } from "./javaValues";

// java.lang.reflect.Modifier bits.
const MODIFIER_PUBLIC = 0x1;
const MODIFIER_STATIC = 0x8;

type JavaMethodDescriptor = {
  methodName: string;
  propertyName: string;
  returnType: string;
  call: (object: NativePointer) => any;
};

// How JNI returns a primitive value, and what the event shows of it.
const PRIMITIVE_TYPES: Record<string, { jniType: JniReturnType; read: (raw: any) => unknown }> = {
  void: { jniType: "void", read: () => null },
  boolean: { jniType: "uint8", read: (raw: number) => raw !== 0 },
  byte: { jniType: "int8", read: (raw) => raw },
  char: { jniType: "uint16", read: (raw: number) => String.fromCharCode(raw) },
  short: { jniType: "int16", read: (raw) => raw },
  int: { jniType: "int32", read: (raw) => raw },
  long: { jniType: "int64", read: (raw: Int64) => raw.toString() },
  float: { jniType: "float", read: (raw) => raw },
  double: { jniType: "double", read: (raw) => raw },
};

export interface GetterOptions {
  prefixes?: string[];
  className?: string;
  inherited?: boolean;
  compactArrays?: boolean;
}

const DEFAULT_PREFIXES = ["get"];

const classReferences = new Map<string, Java.Wrapper>();

function classReference(className: string, JavaClass: Java.Wrapper): NativePointer {
  let classObject = classReferences.get(className);
  if (!classObject) classReferences.set(className, (classObject = JavaClass.class));
  return classObject.$h;
}

const methodDescriptorCache = new Map<string, JavaMethodDescriptor[]>();
// Matches java.beans.Introspector.decapitalize(): keep acronyms like IV or URL uppercase.
function toPropertyName(name: string): string {
  if (name.length > 1 && name[0] === name[0].toUpperCase() && name[1] === name[1].toUpperCase() && name[1] !== name[1].toLowerCase()) {
    return name;
  }
  return name[0].toLowerCase() + name.slice(1);
}

// Skip mutating getters (e.g. relative Buffer.get*() and AtomicInteger.getAndIncrement()) to avoid altering app state.
function changesState(methodName: string, isBuffer: boolean): boolean {
  return methodName.startsWith("getAnd") || (isBuffer && /^get(Char|Short|Int|Long|Float|Double)?$/.test(methodName));
}

function getPublicNonArgumentMethodNames(JavaClass: Java.Wrapper, className: string, prefixes: string[], inherited: boolean): JavaMethodDescriptor[] {
  const cacheKey = `${className}#${prefixes.join(",")}#${inherited}`;
  const cached = methodDescriptorCache.get(cacheKey);
  if (cached) {
    if (logger.isEnabled("debug")) logger.debug(`Getter cache hit: ${logTypeName(className)}, ${cached.length} getter(s)`);
    return cached;
  }

  const descriptors: JavaMethodDescriptor[] = [];
  const seen = new Set<string>();
  const isBuffer: boolean = useJavaClass("java.nio.Buffer").class.isAssignableFrom(JavaClass.class);

  for (let javaClass: Java.Wrapper | null = JavaClass.class; javaClass !== null; javaClass = inherited ? javaClass.getSuperclass() : null) {
    // Skip java.lang.Object.getClass() on subclasses.
    if (javaClass.getName() === "java.lang.Object" && className !== "java.lang.Object") break;

    const methods = javaClass.getDeclaredMethods();
    for (let i = 0; i < methods.length; i++) {
      const method = methods[i];
      const modifiers: number = method.getModifiers();
      if ((modifiers & MODIFIER_PUBLIC) === 0 || (modifiers & MODIFIER_STATIC) !== 0) continue;
      if (method.getParameterTypes().length !== 0) continue;

      const methodName: string = method.getName();
      if (seen.has(methodName)) continue;
      const prefix = prefixes.find((candidate) => methodName.startsWith(candidate) && methodName.length > candidate.length);
      if (!prefix) continue;
      if (changesState(methodName, isBuffer)) continue;
      seen.add(methodName);

      const propertyName = toPropertyName(methodName.slice(prefix.length));
      const returnType: string = method.getReturnType().getName();
      const call = callerOf(method.$h, PRIMITIVE_TYPES[returnType]?.jniType ?? "pointer");
      descriptors.push({ methodName, propertyName, returnType, call });
    }
  }

  methodDescriptorCache.set(cacheKey, descriptors);
  logger.debug(`Getter cache miss: ${logTypeName(className)}, reflected ${descriptors.length} getter(s)`);
  return descriptors;
}

// Getters whose values are decoded with the same settings use the same decoders on every call.
const decodersBySettings = new WeakMap<DecoderSettings, Map<JavaMethodDescriptor, Decoder<Java.Wrapper>>>();

function decoderOf(descriptor: JavaMethodDescriptor, settings: DecoderSettings): Decoder<Java.Wrapper> {
  let decoders = decodersBySettings.get(settings);
  if (!decoders) decodersBySettings.set(settings, (decoders = new Map()));
  let decoder = decoders.get(descriptor);
  if (!decoder) {
    decoder = JavaDecoderResolver.resolveDecoder({ type: descriptor.returnType, name: descriptor.propertyName, settings });
    decoders.set(descriptor, decoder);
  }
  return decoder;
}

function decodeGetter(object: NativePointer, descriptor: JavaMethodDescriptor, settings: DecoderSettings, compactArrays: boolean): DecodedValue {
  const { returnType: type, propertyName: name, call } = descriptor;
  const raw = call(object);
  const primitive = PRIMITIVE_TYPES[type];
  if (primitive) return { type, name, value: primitive.read(raw) };
  if (raw.isNull()) return { type, name, value: null };
  if (type === JAVA_STRING) return { type, name, value: readJavaString(raw, Infinity) };
  const value = wrapReference(raw, type);
  if (compactArrays && type === "[B") return { type, name, value: javaBytesToHex(value, settings.maxLength) };
  if (compactArrays && type === "[C") return new StringDecoder({ type, name, settings }).decode(value);
  return decoderOf(descriptor, settings).decode(value);
}

// Pass the same `settings` object for every call, as it identifies the decoders of the getters.
export function decodeGetterValues(instance: Java.Wrapper, settings: DecoderSettings, options: GetterOptions = {}): DecodedValue[] {
  const className = options.className ?? instance.$className;
  const JavaClass = useClassOf(instance, className);
  const descriptors = getPublicNonArgumentMethodNames(JavaClass, className, options.prefixes ?? DEFAULT_PREFIXES, options.inherited ?? false);
  const object = instance.$h;
  // A class of the same name from another class loader has other methods.
  if (!isInstanceOf(object, classReference(className, JavaClass))) {
    throw new Error(`${logTypeName(instance.$className)} is no ${logTypeName(className)}`);
  }

  return inLocalFrame(() =>
    descriptors.map((descriptor) => {
      try {
        return decodeGetter(object, descriptor, settings, options.compactArrays ?? false);
      } catch {
        return { type: "null", name: descriptor.propertyName, value: null };
      }
    }),
  );
}
