import Java from "frida-java-bridge";
import type { Decodable } from "../../../shared/decoders/decodable";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { logger } from "../../../shared/logger";
import { logTypeName } from "../../../shared/logTypeName";
import { compileNamePattern } from "../../../shared/namePattern";
import { errorMessage } from "../../../shared/utils";
import { classFactoryOf, useDeclaredClass } from "../../javaClassFactories";

const constantCache = new Map<string, DecodedValue[]>();

function readFieldValue(field: Java.Wrapper, typeName: string): unknown {
  switch (typeName) {
    case "int":
      return field.getInt(null) >>> 0;
    case "short":
      return field.getShort(null);
    case "byte":
      return field.getByte(null);
    case "char":
      return field.getChar(null);
    case "boolean":
      return field.getBoolean(null);
    case "float":
      return field.getFloat(null);
    case "double":
      return field.getDouble(null);
    case "long":
      return field.getLong(null).toString();
    default:
      return field.get(null);
  }
}

function useClassVisibleTo(className: string, visibleTo?: string): Java.Wrapper {
  try {
    return useDeclaredClass(Java.classFactory, className);
  } catch (e) {
    if (!visibleTo) throw e;
  }
  for (const loader of Java.enumerateClassLoadersSync()) {
    try {
      loader.loadClass(visibleTo);
      return useDeclaredClass(classFactoryOf(loader), className);
    } catch {}
  }
  throw new Error(`Class '${logTypeName(className)}' not found, neither in the default class loader nor in the one of '${logTypeName(visibleTo)}'`);
}

// java.lang.reflect.Modifier.STATIC | java.lang.reflect.Modifier.FINAL.
const STATIC_FINAL_MODIFIERS = 0x0008 | 0x0010;

export function decodeConstantValues(className: string, pattern = "*", visibleTo?: string): DecodedValue[] {
  const cacheKey = `${className}#${pattern}`;
  const cached = constantCache.get(cacheKey);
  if (cached) {
    if (logger.isEnabled("debug")) logger.debug(`Constant cache hit: ${logTypeName(className)}#${pattern}, ${cached.length} constant(s)`);
    return cached;
  }

  const JavaClass = useClassVisibleTo(className, visibleTo);
  const namePattern = compileNamePattern(pattern);
  const fields = JavaClass.class.getDeclaredFields();
  const constants: DecodedValue[] = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const name: string = f.getName();
    if (!namePattern.test(name) || (f.getModifiers() & STATIC_FINAL_MODIFIERS) !== STATIC_FINAL_MODIFIERS) continue;

    const type: string = f.getType().getName();
    f.setAccessible(true);
    constants.push({ type, name, value: readFieldValue(f, type) });
  }

  constantCache.set(cacheKey, constants);
  logger.debug(`Constant cache miss: ${logTypeName(className)}#${pattern}, reflected ${constants.length} constant(s)`);
  return constants;
}

export function classConstants(className: string, pattern: string, type: string, visibleTo?: string): DecodedValue[] {
  try {
    const constants = decodeConstantValues(className, pattern, visibleTo).filter((constant) => constant.type === type);
    if (constants.length === 0) {
      logger.warn(`'${logTypeName(className)}' has no static final ${logTypeName(type)} field matching '${pattern}', the value is decoded as it is.`);
    }
    return constants;
  } catch (e) {
    logger.warn(`${errorMessage(e)}, the value is decoded as it is.`);
    return [];
  }
}

export function configClassConstants(decodable: Decodable): DecodedValue[] {
  const options = decodable.settings.decoderOptions;
  const className = options?.class ?? decodable.declaringClass;
  if (options?.constants || !className) return [];
  return classConstants(className, options?.fields ?? "*", decodable.type, decodable.declaringClass);
}
