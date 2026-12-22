import Java from "frida-java-bridge";
import type { Param, RetType } from "../../shared/decoders/decodable";
import type { BaseDecoderSettings, DecoderSettings } from "../../shared/frookySettings";
import type { MethodType } from "../../shared/hook/hook";
import type { JavaHookDeclaration } from "../../shared/hook/hookDeclaration";
import { paramNameHint } from "../../shared/inputParsing/inputDecodableTypes";
import { isPrimitiveTypeName, isSameTypeName, isTypeNameWithoutPackage } from "../../shared/inputParsing/inputJavaNames";
import { logger } from "../../shared/logger";
import { logTypeName, logTypeNames } from "../../shared/logTypeName";
import { compileNamePattern } from "../../shared/namePattern";
import { errorMessage } from "../../shared/utils";
import { classFactoryOf } from "../javaClassFactories";
import { findBlockedMethod, warnBlockedMethod } from "./javaBlockedMethods";
import type { JavaHook } from "./javaHook";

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
      if (methodNames.length === 0) logger.debug(`No method of class '${logTypeName(javaClass.$className)}' matches '${declaration.method}'.`);
      for (const methodName of methodNames) {
        const method: Java.MethodDispatcher | undefined = javaClass[methodName];
        if (method) hooks.push(...resolveOverloads(method, { ...declaration, method: methodName }, true, javaClass));
      }
    } catch (e) {
      if (declaration.javaClass.includes("*") && e instanceof Error && e.message.includes("declares no constructors")) {
        logger.debug(e.message);
      } else {
        logger.warn(errorMessage(e));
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
    logger.debug(`'${logTypeName(className)}' inherits '${declaration.method}' from '${logTypeName(declaringClass)}', which is hooked too.`);
    return null;
  }
  if (method.overloads.some((overload) => overload.type === Java.MethodType.Static)) {
    warnInheritedStatic(className, declaration.method, declaringClass);
    return null;
  }
  noteInherited(className, declaration.method, declaringClass);
  return javaClass;
}

function noteInherited(className: string, method: string, declaringClass: string): void {
  const hookedClass = logTypeName(className);
  logger.info(
    `'${hookedClass}' inherits '${method}' from '${logTypeName(declaringClass)}'. Only the calls on instances of '${hookedClass}' are recorded.`,
  );
}

function warnInheritedStatic(className: string, method: string, declaringClass: string): void {
  declaringClass = logTypeName(declaringClass);
  logger.warn(
    `Skipping hook for '${method}'. '${logTypeName(className)}' inherits this static method from '${declaringClass}': hook it there with 'javaClass: ${declaringClass}'.`,
  );
}

// More than one if a type without its package fits several classes, e.g. `Date`.
function findOverloads(dispatcher: Java.MethodDispatcher, paramTypes: string[]): Java.Method[] {
  try {
    return [dispatcher.overload(...paramTypes)];
  } catch (_) {
    const withTypes = (matches: (declared: string, actual: string) => boolean) =>
      dispatcher.overloads.filter(
        ({ argumentTypes }) =>
          argumentTypes.length === paramTypes.length && argumentTypeNames(argumentTypes).every((type, i) => matches(paramTypes[i], type)),
      );
    const sameNames = withTypes(isSameTypeName);
    if (sameNames.length > 0) return sameNames.slice(0, 1);
    const fitting = withTypes((declared, actual) => isSameTypeName(declared, actual) || isTypeNameWithoutPackage(declared, actual));
    // Bridge methods have the same parameters as the method they call.
    return [...new Map(fitting.reverse().map((overload) => [argumentTypeNames(overload.argumentTypes).join(), overload])).values()].reverse();
  }
}

// frida-java-bridge only lists overloads of the nearest class declaring the name, missing overloads declared only on
// a superclass (e.g. FilterInputStream.read(byte[]) on BufferedInputStream).
function findInheritedOverloads(javaClass: Java.Wrapper, methodName: string, paramTypes: string[]): Java.Method[] {
  for (let superclass = javaClass.class.getSuperclass(); superclass !== null; superclass = superclass.getSuperclass()) {
    try {
      const dispatcher: Java.MethodDispatcher | undefined = classFactoryOf(superclass.getClassLoader()).use(superclass.getName())[methodName];
      const overloads = dispatcher ? findOverloads(dispatcher, paramTypes) : [];
      if (overloads.length > 0) return overloads;
    } catch (_) {}
  }
  return [];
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

function argumentTypeNames(argumentTypes: Java.Type[]): string[] {
  return argumentTypes.map((type) => type.className ?? type.name);
}

function methodTypeOf(method: Java.Method): MethodType {
  return method.type === Java.MethodType.Static ? "static" : "instance";
}

function buildRetType(method: Java.Method, declaringClass: string, settings: DecoderSettings): RetType | undefined {
  return method.returnType.className ? { type: method.returnType.className, declaringClass, settings } : undefined;
}

function resolveMethod(javaClass: Java.Wrapper, declaration: JavaHookDeclaration): Java.MethodDispatcher {
  if (declaration.method === "$init" && !hasDeclaredConstructors(javaClass)) {
    throw Error(`Skipping hook for '$init'. Class '${logTypeName(javaClass.$className)}' declares no constructors.`);
  }
  const resolvedMethod = javaClass[declaration.method];
  if (resolvedMethod) {
    return resolvedMethod;
  } else {
    throw Error(`Skipping hook for '${declaration.method}'. This method does not exist in class '${logTypeName(javaClass.$className)}'.`);
  }
}

function resolveOverloads(
  method: Java.MethodDispatcher,
  declaration: JavaHookDeclaration,
  matched: boolean,
  javaClass: Java.Wrapper,
  inheritedBy?: Java.Wrapper,
): JavaHook[] {
  if (declaration.params) {
    const hook = resolveDeclaredOverload(method, declaration, declaration.params, matched, javaClass, inheritedBy);
    return hook ? [hook] : [];
  }
  const { method: methodName, hookSettings, decoderSettings } = declaration;
  const declaringClass = method.holder.$className;
  const hookedClass = String((inheritedBy ?? method.holder).$className);
  const result: JavaHook[] = [];
  for (const javaMethod of method.overloads) {
    const paramTypes = argumentTypeNames(javaMethod.argumentTypes);
    const blocked = findBlockedMethod(declaringClass, methodName, paramTypes);
    if (blocked) {
      warnBlockedMethod(declaringClass, methodName, blocked, paramTypes);
      continue;
    }
    const returns = buildRetType(javaMethod, hookedClass, declaration.returns ?? decoderSettings);
    result.push({
      methodName,
      methodType: methodTypeOf(javaMethod),
      method: javaMethod,
      inheritedBy,
      params: buildParamsFromArgumentTypes(javaMethod.argumentTypes, decoderSettings, hookedClass),
      ...(returns && { returns }),
      hookSettings,
      decoderSettings,
    });
  }
  return result;
}

// Classes start with a capital letter, names of parameters don't.
function javaParamNameHint(params: Param[]): string | undefined {
  const lastType = params.at(-1)?.type ?? "";
  if (!/^[a-z_]/.test(lastType) || isPrimitiveTypeName(lastType)) return undefined;
  return paramNameHint(params.map(({ type, name }) => ({ type: logTypeName(type), name })));
}

function resolveDeclaredOverload(
  method: Java.MethodDispatcher,
  declaration: JavaHookDeclaration,
  declaredParams: Param[],
  matched: boolean,
  javaClass: Java.Wrapper,
  inheritedBy?: Java.Wrapper,
): JavaHook | undefined {
  // Keep the declared name (e.g. "$init"), since Frida names constructor Method objects after the class.
  const { method: methodName, hookSettings, decoderSettings } = declaration;
  const className = String(javaClass.$className);
  const declaredTypes = declaredParams.map((param) => param.type);
  const signature = `${methodName}(${logTypeNames(declaredTypes)})`;
  let overloads = findOverloads(method, declaredTypes);
  // Wildcard patterns only match methods declared by the class itself.
  if (overloads.length === 0 && !matched && methodName !== "$init") {
    overloads = findInheritedOverloads(javaClass, methodName, declaredTypes);
  }
  if (overloads.length === 0) {
    const hint = javaParamNameHint(declaredParams);
    (matched ? logger.debug : logger.warn)(`Skipping overload for method '${signature}'. The overload does not exist.${hint ? ` ${hint}` : ""}`);
    return undefined;
  }
  if (overloads.length > 1) {
    const candidates = overloads.map(({ argumentTypes }) => `(${logTypeNames(argumentTypeNames(argumentTypes))})`).join(" and ");
    logger.warn(`Skipping overload for method '${signature}'. It fits ${candidates}: write the types with their packages.`);
    return undefined;
  }
  const [overload] = overloads;
  const overloadClass = String(overload.holder.$className);
  const overloadTypes = argumentTypeNames(overload.argumentTypes);
  const blocked = findBlockedMethod(overloadClass, methodName, overloadTypes);
  if (blocked) {
    warnBlockedMethod(overloadClass, methodName, blocked, overloadTypes);
    return undefined;
  }
  const inherited = overloadClass !== className;
  if (inherited && overloadClass !== method.holder.$className) {
    if (overload.type === Java.MethodType.Static) {
      warnInheritedStatic(className, signature, overloadClass);
      return undefined;
    }
    noteInherited(className, signature, overloadClass);
  }
  const hookedClass = String((inherited ? (inheritedBy ?? javaClass) : overload.holder).$className);
  const returns = buildRetType(overload, hookedClass, declaration.returns ?? decoderSettings);
  return {
    methodName,
    methodType: methodTypeOf(overload),
    method: overload,
    inheritedBy: inherited ? (inheritedBy ?? javaClass) : undefined,
    params: declaredParams.map((param, i) => ({ ...param, type: overloadTypes[i], declaringClass: hookedClass })),
    ...(returns && { returns }),
    hookSettings,
    decoderSettings,
  };
}
