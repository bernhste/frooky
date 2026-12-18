import Java from "frida-java-bridge";
import { Decodable } from "../../../shared/decoders/decodable";
import { DecodedValue } from "../../../shared/decoders/decodedValue";
import { DecoderSettings } from "../../../shared/frookySettings";
import { JAVA_PRIMITIVE_TYPES, JavaDecoderResolver } from "../javaDecoderResolver";
import { logger } from "../../../shared/logger";
import { logTypeName } from "../../../shared/logTypeName";
import { StringDecoder } from "../builtin/StringDecoder";
import { javaBytesToHex, useClassOf, useJavaClass } from "./javaValues";

// java.lang.reflect.Modifier bits.
const MODIFIER_PUBLIC = 0x1;
const MODIFIER_STATIC = 0x8;

type JavaMethodDescriptor = {
  methodName: string;
  propertyName: string;
  returnType: string;
  isPrimitive: boolean;
  needsUnwrap: boolean;
};

export interface GetterOptions {
  prefixes?: string[];
  className?: string;
  inherited?: boolean;
  compactArrays?: boolean;
}

const DEFAULT_PREFIXES = ["get"];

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
      const isPrimitive = JAVA_PRIMITIVE_TYPES.has(returnType) || returnType === "void" || returnType === "java.lang.String";
      const needsUnwrap = returnType === "long" || returnType === "java.lang.String";

      descriptors.push({ methodName, propertyName, returnType, isPrimitive, needsUnwrap });
    }
  }

  methodDescriptorCache.set(cacheKey, descriptors);
  logger.debug(`Getter cache miss: ${logTypeName(className)}, reflected ${descriptors.length} getter(s)`);
  return descriptors;
}

export function decodeGetterValues(instance: Java.Wrapper, settings: DecoderSettings, options: GetterOptions = {}): DecodedValue[] {
  const className = options.className ?? instance.$className;
  const JavaClass = useClassOf(instance, className);
  const descriptors = getPublicNonArgumentMethodNames(JavaClass, className, options.prefixes ?? DEFAULT_PREFIXES, options.inherited ?? false);
  const values: DecodedValue[] = [];

  // Cast because the wrapper may be typed as a supertype that does not declare these getters.
  const typedInstance = Java.cast(instance, JavaClass);

  for (const { methodName, propertyName, returnType, isPrimitive, needsUnwrap } of descriptors) {
    try {
      const fn: Java.MethodDispatcher = typedInstance[methodName];
      if (typeof fn?.call !== "function") {
        continue;
      }

      const raw = fn.call(typedInstance);
      if (raw === null || raw === undefined) {
        values.push({ type: returnType, name: propertyName, value: null });
      } else if (isPrimitive) {
        values.push({
          type: returnType,
          name: propertyName,
          value: needsUnwrap ? raw.toString() : raw,
        });
      } else if (options.compactArrays && returnType === "[B") {
        values.push({ type: returnType, name: propertyName, value: javaBytesToHex(raw, settings.maxLength) });
      } else if (options.compactArrays && returnType === "[C") {
        values.push(new StringDecoder({ type: returnType, name: propertyName, settings }).decode(raw));
      } else {
        const decodable: Decodable = { type: returnType, name: propertyName, settings };
        values.push(JavaDecoderResolver.resolveDecoder(decodable).decode(raw));
      }
    } catch {
      values.push({ type: "null", name: propertyName, value: null });
    }
  }

  return values;
}
