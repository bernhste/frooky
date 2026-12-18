import Java from "frida-java-bridge";
import { Param, RetType } from "../../shared/decoders/decodable";
import { BaseDecoderSettings, DecoderSettings } from "../../shared/frookySettings";
import { MethodType } from "../../shared/hook/hook";
import { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import { isSameTypeName } from "../../shared/inputParsing/inputJavaNames";
import { logger } from "../../shared/logger";
import { compileNamePattern } from "../../shared/utils";
import { classFactoryOf } from "../javaClassFactories";
import { findBlockedMethod, warnBlockedMethod } from "./javaBlockedMethods";
import { JavaHook } from "./javaHook";

export function resolveMethodHooks(javaClasses: Java.Wrapper[], declaration: JavaHookDeclaration): JavaHook[] | null {
  const pattern = declaration.method.includes("*") ? compileNamePattern(declaration.method) : undefined;
  const classNames = new Set(javaClasses.map((javaClass) => String(javaClass.$className)));
  const hooks: JavaHook[] = [];
  for (const javaClass of javaClasses) {
    try {
      if (!pattern) {
        const method = resolveMethod(javaClass, declaration);
        const inheritedBy = inheritingClass(javaClass, method, declaration, classNames);
        if (inheritedBy !== null) hooks.push(...resolveOverloads(method, declaration, false, javaClass, inheritedBy));
        continue;
      }
      const methodNames = declaredMethodNames(javaClass).filter((name) => pattern.test(name));
      if (methodNames.length === 0) logger.debug(`No method of class '${javaClass.$className}' matches '${declaration.method}'.`);
      for (const methodName of methodNames) {
        const method: Java.MethodDispatcher | undefined = javaClass[methodName];
        if (method) hooks.push(...resolveOverloads(method, { ...declaration, method: methodName }, true, javaClass));
      }
    } catch (e) {
      if (declaration.javaClass.includes("*") && e instanceof Error && e.message.includes("declares no constructors")) {
        logger.debug(e.message);
      } else {
        logger.warn(e instanceof Error ? e.message : String(e));
      }
    }
  }
  return hooks.length > 0 ? hooks : null;
}

// Returns `javaClass` if inherited, `undefined` if declared on `javaClass`, or `null` to skip hooking.
function inheritingClass(
  javaClass: Java.Wrapper,
  method: Java.MethodDispatcher,
  declaration: JavaHookDeclaration,
  classNames: Set<string>,
): Java.Wrapper | undefined | null {
  const className = String(javaClass.$className);
  const declaringClass = String(method.holder.$className);
  if (declaringClass === className) return undefined;
  if (classNames.has(declaringClass)) {
    logger.debug(`'${className}' inherits '${declaration.method}' from '${declaringClass}', which is hooked too.`);
    return null;
  }
  if (method.overloads.some((overload) => overload.type === Java.MethodType.Static)) {
    warnInheritedStatic(className, declaration.method, declaringClass);
    return null;
  }
  logger.info(
    `'${className}' inherits '${declaration.method}' from '${declaringClass}'. Only the calls on instances of '${className}' are recorded.`,
  );
  return javaClass;
}

function warnInheritedStatic(className: string, method: string, declaringClass: string): void {
  logger.warn(
    `Skipping hook for '${method}'. '${className}' inherits this static method from '${declaringClass}': hook it there with 'javaClass: ${declaringClass}'.`,
  );
}

function findOverload(dispatcher: Java.MethodDispatcher, paramTypes: string[]): Java.Method | undefined {
  try {
    return dispatcher.overload(...paramTypes);
  } catch (_) {
    return dispatcher.overloads.find(
      ({ argumentTypes }) =>
        argumentTypes.length === paramTypes.length && argumentTypes.every((type, i) => isSameTypeName(type.className ?? type.name, paramTypes[i])),
    );
  }
}

// frida-java-bridge only lists overloads of the nearest class declaring the name, missing overloads declared only on
// a superclass (e.g. FilterInputStream.read(byte[]) on BufferedInputStream).
function findInheritedOverload(javaClass: Java.Wrapper, methodName: string, paramTypes: string[]): Java.Method | undefined {
  for (let superclass = javaClass.class.getSuperclass(); superclass !== null; superclass = superclass.getSuperclass()) {
    try {
      const dispatcher: Java.MethodDispatcher | undefined = classFactoryOf(superclass.getClassLoader()).use(superclass.getName())[methodName];
      const overload = dispatcher && findOverload(dispatcher, paramTypes);
      if (overload) return overload;
    } catch (_) {}
  }
  return undefined;
}

// Classes without constructors (interfaces, Kotlin file facades) cause Frida to fall back to Object.<init>.
function hasDeclaredConstructors(javaClass: Java.Wrapper): boolean {
  try {
    return Array.from(javaClass.class?.getDeclaredConstructors?.() ?? []).length > 0;
  } catch {
    return false;
  }
}

function declaredMethodNames(javaClass: Java.Wrapper): string[] {
  const methods: Java.Wrapper[] = Array.from(javaClass.class.getDeclaredMethods());
  return [...new Set(methods.map((method) => String(method.getName())))];
}

function buildParamsFromArgumentTypes(argTypes: Java.Type[], decoderSettings: BaseDecoderSettings, declaringClass: string): Param[] {
  return argTypes.reduce((params: Param[], type: Java.Type) => {
    if (type.className) {
      params.push({
        type: type.className,
        direction: "in",
        declaringClass,
        settings: decoderSettings,
      });
    } else {
      logger.warn(`No Frida type name for the VM type ${type.name} found.`);
    }
    return params;
  }, []);
}

function methodTypeOf(method: Java.Method): MethodType {
  return method.type === Java.MethodType.Static ? "static" : "instance";
}

function buildRetType(method: Java.Method, declaringClass: string, settings: DecoderSettings): RetType | undefined {
  return method.returnType.className ? { type: method.returnType.className, declaringClass, settings } : undefined;
}

function resolveMethod(javaClass: Java.Wrapper, declaration: JavaHookDeclaration): Java.MethodDispatcher {
  if (declaration.method === "$init" && !hasDeclaredConstructors(javaClass)) {
    throw Error(`Skipping hook for '$init'. Class '${javaClass.$className}' declares no constructors.`);
  }
  const resolvedMethod = javaClass[declaration.method];
  if (resolvedMethod) {
    return resolvedMethod;
  } else {
    throw Error(`Skipping hook for '${declaration.method}'. This method does not exist in class '${javaClass.$className}'.`);
  }
}

function resolveOverloads(
  method: Java.MethodDispatcher,
  declaration: JavaHookDeclaration,
  matched: boolean,
  javaClass: Java.Wrapper,
  inheritedBy?: Java.Wrapper,
): JavaHook[] {
  const result: JavaHook[] = [];
  const declaringClass = method.holder.$className;
  const hookedClass = String((inheritedBy ?? method.holder).$className);
  // Keep the declared name (e.g. "$init"), since Frida names constructor Method objects after the class.
  const methodName = declaration.method;
  if (declaration.overloads?.length) {
    for (const overload of declaration.overloads) {
      const params: Param[] = overload.params.map((param) => ({ ...param, declaringClass: hookedClass }));
      const paramTypes: string[] = params.map((param) => param.type);
      const blocked = findBlockedMethod(declaringClass, methodName, paramTypes);
      if (blocked) {
        warnBlockedMethod(declaringClass, methodName, blocked, paramTypes);
        continue;
      }
      let overloadMethod = findOverload(method, paramTypes);
      // Wildcard patterns only match methods declared by the class itself.
      if (!overloadMethod && !matched && methodName !== "$init") overloadMethod = findInheritedOverload(javaClass, methodName, paramTypes);
      if (!overloadMethod) {
        (matched ? logger.debug : logger.warn)(`Skipping overload for method '${declaration.method}(${paramTypes})'. The overload does not exist.`);
        continue;
      }
      const overloadClass = String(overloadMethod.holder.$className);
      const inherited = overloadClass !== String(javaClass.$className);
      if (inherited && overloadClass !== declaringClass) {
        const blockedInherited = findBlockedMethod(overloadClass, methodName, paramTypes);
        if (blockedInherited) {
          warnBlockedMethod(overloadClass, methodName, blockedInherited, paramTypes);
          continue;
        }
        if (overloadMethod.type === Java.MethodType.Static) {
          warnInheritedStatic(String(javaClass.$className), `${methodName}(${paramTypes})`, overloadClass);
          continue;
        }
        logger.info(
          `'${javaClass.$className}' inherits '${methodName}(${paramTypes})' from '${overloadClass}'. Only the calls on instances of '${javaClass.$className}' are recorded.`,
        );
      }
      const { argumentTypes } = overloadMethod;
      const effectiveInheritedBy = inherited ? (inheritedBy ?? javaClass) : undefined;
      const effectiveHookedClass = String((effectiveInheritedBy ?? overloadMethod.holder).$className);
      const returns = buildRetType(overloadMethod, effectiveHookedClass, overload.returns ?? declaration.decoderSettings);
      result.push({
        methodName,
        methodType: methodTypeOf(overloadMethod),
        method: overloadMethod,
        inheritedBy: effectiveInheritedBy,
        params: params.map((param, i) => ({
          ...param,
          type: argumentTypes[i].className ?? param.type,
          ...(inherited && { declaringClass: String(javaClass.$className) }),
        })),
        ...(returns && { returns }),
        hookSettings: declaration.hookSettings,
        decoderSettings: declaration.decoderSettings,
      });
    }
  } else {
    for (const javaMethod of method.overloads) {
      const paramTypes = javaMethod.argumentTypes.map((type) => type.className ?? type.name);
      const blocked = findBlockedMethod(declaringClass, methodName, paramTypes);
      if (blocked) {
        warnBlockedMethod(declaringClass, methodName, blocked, paramTypes);
        continue;
      }
      const params: Param[] = buildParamsFromArgumentTypes(javaMethod.argumentTypes, declaration.decoderSettings, hookedClass);
      const returns = buildRetType(javaMethod, hookedClass, declaration.decoderSettings);
      result.push({
        methodName,
        methodType: methodTypeOf(javaMethod),
        method: javaMethod,
        inheritedBy,
        params,
        ...(returns && { returns }),
        hookSettings: declaration.hookSettings,
        decoderSettings: declaration.decoderSettings,
      });
    }
  }
  return result;
}
