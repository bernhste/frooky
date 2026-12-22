import Java from "frida-java-bridge";

export const JAVA_STRING = "java.lang.String";

// JNI functions called directly, for what every event needs: the Java bridge takes 3 to 10 times as long, as it looks up
// the method and wraps the result in each call.
type JniFunctions = {
  deleteLocalRef: NativeFunction<void, [NativePointer, NativePointer]>;
  isSameObject: NativeFunction<number, [NativePointer, NativePointer, NativePointer]>;
  getObjectClass: NativeFunction<NativePointer, [NativePointer, NativePointer]>;
  getStringLength: NativeFunction<number, [NativePointer, NativePointer]>;
  getStringRegion: NativeFunction<void, [NativePointer, NativePointer, number, number, NativePointer]>;
  getByteArrayRegion: NativeFunction<void, [NativePointer, NativePointer, number, number, NativePointer]>;
  getLongArrayRegion: NativeFunction<void, [NativePointer, NativePointer, number, number, NativePointer]>;
  exceptionCheck: NativeFunction<number, [NativePointer]>;
};

export type JniEnv = {
  handle: NativePointer;
  findClass(name: string): NativePointer;
  newStringUtf(text: string): NativePointer;
  newGlobalRef(reference: NativePointer): NativePointer;
  deleteGlobalRef(reference: NativePointer): void;
  getMethodId(classRef: NativePointer, name: string, signature: string): NativePointer;
  // A method of frida-java-bridge's Env with this name, not a constructor signature.
  // oxlint-disable-next-line typescript/no-misused-new
  constructor(argTypes: string[]): NativeFunction<NativePointer, NativePointer[]>;
  getStaticMethodId(classRef: NativePointer, name: string, signature: string): NativePointer;
  staticVaMethod(returnType: string, argTypes: string[]): NativeFunction<number, NativePointer[]>;
  getClassName(classRef: NativePointer): string;
  throwIfExceptionPending(): void;
  exceptionClear(): void;
  pushLocalFrame(capacity: number): number;
  popLocalFrame(result: NativePointer): NativePointer;
  getArrayLength(array: NativePointer): number;
  getObjectArrayElement(array: NativePointer, index: number): NativePointer;
  newByteArray(length: number): NativePointer;
  setByteArrayRegion(array: NativePointer, start: number, length: number, bytes: NativePointer): void;
  isInstanceOf(object: NativePointer, classRef: NativePointer): boolean;
  fromReflectedMethod(method: NativePointer): NativePointer;
  vaMethod(returnType: string, argTypes: string[], options: NativeFunctionOptions): NativeFunction<any, any[]>;
  getField(type: string): NativeFunction<any, NativePointer[]>;
};

let functions: JniFunctions | undefined;

// All threads share one function table. Index: https://docs.oracle.com/en/java/javase/21/docs/specs/jni/functions.html
function jniFunctions(env: JniEnv): JniFunctions {
  if (functions) return functions;
  const table = env.handle.readPointer();
  const jniFunction = (index: number, returnType: NativeFunctionReturnType, argTypes: NativeFunctionArgumentType[]) =>
    new NativeFunction(table.add(index * Process.pointerSize).readPointer(), returnType, argTypes, { exceptions: "propagate" });
  return (functions = {
    deleteLocalRef: jniFunction(23, "void", ["pointer", "pointer"]),
    isSameObject: jniFunction(24, "uint8", ["pointer", "pointer", "pointer"]),
    getObjectClass: jniFunction(31, "pointer", ["pointer", "pointer"]),
    getStringLength: jniFunction(164, "int32", ["pointer", "pointer"]),
    getByteArrayRegion: jniFunction(200, "void", ["pointer", "pointer", "int32", "int32", "pointer"]),
    getLongArrayRegion: jniFunction(204, "void", ["pointer", "pointer", "int32", "int32", "pointer"]),
    getStringRegion: jniFunction(220, "void", ["pointer", "pointer", "int32", "int32", "pointer"]),
    exceptionCheck: jniFunction(228, "uint8", ["pointer"]),
  } as unknown as JniFunctions);
}

let identityHashCodeOf: ((env: JniEnv, object: NativePointer) => number) | undefined;

// System.identityHashCode()
export function identityHashCode(object: NativePointer): number {
  const env: JniEnv = Java.vm.getEnv();
  if (!identityHashCodeOf) {
    const systemClass = env.newGlobalRef(env.findClass("java/lang/System"));
    const methodId = env.getStaticMethodId(systemClass, "identityHashCode", "(Ljava/lang/Object;)I");
    const callStaticIntMethod = env.staticVaMethod("int32", ["pointer"]);
    identityHashCodeOf = ({ handle }, instance) => callStaticIntMethod(handle, systemClass, methodId, instance);
  }
  return identityHashCodeOf(env, object);
}

// ART ends the app if a Java method is called through JNI while an exception is pending.
export function isExceptionPending(): boolean {
  const env: JniEnv = Java.vm.getEnv();
  return jniFunctions(env).exceptionCheck(env.handle) !== 0;
}

// The first `limit` characters of a java.lang.String and one more if it is longer, so that a caller sees that it is.
export function readJavaString(string: NativePointer, limit: number): string {
  const env: JniEnv = Java.vm.getEnv();
  const { getStringLength, getStringRegion } = jniFunctions(env);
  const length = getStringLength(env.handle, string);
  if (length === 0) return "";
  let count = Math.min(length, limit + 2);
  const characters = Memory.alloc(count * 2);
  getStringRegion(env.handle, string, 0, count, characters);
  // Frida can't read half a surrogate pair.
  if (count < length && (characters.add((count - 1) * 2).readU16() & 0xfc00) === 0xd800) count--;
  return characters.readUtf16String(count)!;
}

type StackFunctions = { newThrowable: (env: JniEnv) => NativePointer; stackText: (env: JniEnv, throwable: NativePointer) => NativePointer };
let stackFunctions: StackFunctions | undefined;

function javaStackFunctions(env: JniEnv): StackFunctions {
  if (stackFunctions) return stackFunctions;
  const throwableClass = env.newGlobalRef(env.findClass("java/lang/Throwable"));
  const initId = env.getMethodId(throwableClass, "<init>", "()V");
  const newObject = env.constructor([]);
  const logClass = env.newGlobalRef(env.findClass("android/util/Log"));
  const textId = env.getStaticMethodId(logClass, "getStackTraceString", "(Ljava/lang/Throwable;)Ljava/lang/String;");
  const callStaticObjectMethod = env.staticVaMethod("pointer", ["pointer"]);
  return (stackFunctions = {
    newThrowable: ({ handle }) => newObject(handle, throwableClass, initId),
    stackText: ({ handle }, throwable) => callStaticObjectMethod(handle, logClass, textId, throwable) as unknown as NativePointer,
  });
}

// A global reference to a new Throwable, which holds the Java stack of this thread. The caller deletes it.
export function captureThrowable(): NativePointer {
  const env: JniEnv = Java.vm.getEnv();
  const throwable = javaStackFunctions(env).newThrowable(env);
  env.throwIfExceptionPending();
  const reference = env.newGlobalRef(throwable);
  jniFunctions(env).deleteLocalRef(env.handle, throwable);
  return reference;
}

// The stack as `Throwable.printStackTrace()` writes it.
export function stackTraceText(throwable: NativePointer): string {
  const env: JniEnv = Java.vm.getEnv();
  const text = javaStackFunctions(env).stackText(env, throwable);
  env.throwIfExceptionPending();
  try {
    return readJavaString(text, Infinity);
  } finally {
    jniFunctions(env).deleteLocalRef(env.handle, text);
  }
}

// DexFile.getClassNameList(). The bridge would read each of an app's many thousand names with its own JNI calls.
export function dexClassNames(dexFileClass: Java.Wrapper, cookie: Java.Wrapper): string[] {
  const env: JniEnv = Java.vm.getEnv();
  const { deleteLocalRef } = jniFunctions(env);
  const callStatic = (argTypes: string[], ...args: NativePointer[]): NativePointer => {
    const result = env.staticVaMethod("pointer", argTypes)(env.handle, ...args) as unknown as NativePointer;
    env.throwIfExceptionPending();
    return result;
  };
  const references: NativePointer[] = [];
  const local = (reference: NativePointer) => {
    references.push(reference);
    return reference;
  };
  try {
    const names = local(callStatic(["pointer"], dexFileClass.class.$h, dexFileClass.getClassNameList.overload("java.lang.Object").handle, cookie.$h));
    if (names.isNull()) return [];
    const stringClass = local(env.findClass("java/lang/String"));
    const join = env.getStaticMethodId(stringClass, "join", "(Ljava/lang/CharSequence;[Ljava/lang/CharSequence;)Ljava/lang/String;");
    const separator = local(env.newStringUtf("\n"));
    const text = readJavaString(local(callStatic(["pointer", "pointer"], stringClass, join, separator, names)), Infinity);
    return text === "" ? [] : text.split("\n");
  } finally {
    for (const reference of references) if (!reference.isNull()) deleteLocalRef(env.handle, reference);
  }
}

const classRefs = new Map<string, NativePointer>();

// The name of an object's class. It keeps the class of the last object, as a value of a hook mostly has the same one,
// and compares classes in a fraction of the time that Class.getName() takes.
export class RuntimeClassName {
  // One object, as another thread can replace it during the JNI calls.
  private last?: { classRef: NativePointer; className: string };

  of(object: NativePointer): string {
    const env: JniEnv = Java.vm.getEnv();
    const { deleteLocalRef, isSameObject, getObjectClass } = jniFunctions(env);
    const objectClass = getObjectClass(env.handle, object);
    try {
      const last = this.last;
      if (last && isSameObject(env.handle, objectClass, last.classRef)) return last.className;
      const className = env.getClassName(objectClass);
      let classRef = classRefs.get(className);
      if (!classRef) classRefs.set(className, (classRef = env.newGlobalRef(objectClass)));
      // Another class loader can have a class of the same name, whose name is looked up for each object.
      if (isSameObject(env.handle, objectClass, classRef)) this.last = { classRef, className };
      return className;
    } finally {
      deleteLocalRef(env.handle, objectClass);
    }
  }
}

export type JniReturnType = "pointer" | "uint8" | "int8" | "uint16" | "int16" | "int32" | "int64" | "float" | "double" | "void";

type ResolvedMethod = { id: NativePointer; invoke: NativeFunction<any, any[]> };

// ART turns the faults of its implicit null checks into exceptions itself.
const CALL_OPTIONS: NativeFunctionOptions = { exceptions: "propagate" };

// Calls an instance method without parameters, given as a java.lang.reflect.Method. If it throws, the error doesn't say
// what, as reading that takes longer than the call.
export function callerOf(method: NativePointer, returnType: JniReturnType): (object: NativePointer) => any {
  const env: JniEnv = Java.vm.getEnv();
  const resolved = { id: env.fromReflectedMethod(method), invoke: env.vaMethod(returnType, [], CALL_OPTIONS) };
  const { exceptionCheck } = jniFunctions(env);
  return (object) => {
    const env: JniEnv = Java.vm.getEnv();
    const result = resolved.invoke(env.handle, object, resolved.id);
    if (exceptionCheck(env.handle) !== 0) {
      env.exceptionClear();
      throw new Error("The method threw an exception");
    }
    return result;
  };
}

export function isInstanceOf(object: NativePointer, classRef: NativePointer): boolean {
  return Boolean((Java.vm.getEnv() as JniEnv).isInstanceOf(object, classRef));
}

// An instance method of a framework class or interface. Objects that it returns are local references.
export class JavaMethod<T = NativePointer> {
  private method?: ResolvedMethod;

  constructor(
    private readonly className: string,
    private readonly name: string,
    private readonly signature: string,
    private readonly returnType: JniReturnType = "pointer",
    private readonly argTypes?: ("pointer" | "int32")[],
  ) {}

  call(object: NativePointer, ...args: (NativePointer | number)[]): T {
    // ART ends the app if the object is null.
    if (object.isNull()) throw new Error(`${this.className}.${this.name}() called on null`);
    const env: JniEnv = Java.vm.getEnv();
    const { id, invoke } = (this.method ??= this.resolve(env, args.length));
    const result = invoke(env.handle, object, id, ...args);
    if (jniFunctions(env).exceptionCheck(env.handle) !== 0) env.throwIfExceptionPending();
    return result;
  }

  private resolve(env: JniEnv, argCount: number) {
    const classRef = env.findClass(this.className.replace(/\./g, "/"));
    env.throwIfExceptionPending();
    try {
      const id = env.getMethodId(classRef, this.name, this.signature);
      env.throwIfExceptionPending();
      const argTypes = this.argTypes ?? Array<string>(argCount).fill("pointer");
      return { id, invoke: env.vaMethod(this.returnType, argTypes, CALL_OPTIONS) };
    } finally {
      jniFunctions(env).deleteLocalRef(env.handle, classRef);
    }
  }
}

// An instance field of a framework class. An object that it returns is a local reference.
export class JavaField<T = NativePointer> {
  private field?: { id: NativePointer; get: NativeFunction<any, NativePointer[]> };

  constructor(
    private readonly className: string,
    private readonly name: string,
    private readonly type: JniReturnType = "pointer",
  ) {}

  read(object: NativePointer): T {
    const env: JniEnv = Java.vm.getEnv();
    // GetFieldID doesn't find private fields that Android hides from apps, but the bridge does.
    const { id, get } = (this.field ??= { id: Java.use(this.className)[this.name]._p[3], get: env.getField(this.type) });
    return get(env.handle, object, id);
  }
}

// Deletes the local references that `fn` creates.
export function inLocalFrame<T>(fn: () => T): T {
  const env: JniEnv = Java.vm.getEnv();
  env.pushLocalFrame(16);
  try {
    return fn();
  } finally {
    env.popLocalFrame(NULL);
  }
}

const backtraceOf = new JavaField("java.lang.Throwable", "backtrace");
let hasKnownBacktrace: boolean | undefined;

// The addresses of the ArtMethods on the stack of a Throwable, innermost first, or undefined if ART keeps them in another
// way or the stack was read before, which clears them. `backtrace` is an Object[] of a long[] with the methods and then
// their dex pcs, and the classes of the methods.
// https://cs.android.com/android/platform/superproject/main/+/main:art/runtime/thread.cc (BuildInternalStackTraceVisitor)
export function stackMethods(throwable: NativePointer): number[] | undefined {
  if (hasKnownBacktrace === false) return undefined;
  const env: JniEnv = Java.vm.getEnv();
  const { deleteLocalRef, getLongArrayRegion } = jniFunctions(env);
  const references: NativePointer[] = [];
  const local = (reference: NativePointer) => {
    references.push(reference);
    return reference;
  };
  try {
    const backtrace = local(backtraceOf.read(throwable));
    if (backtrace.isNull()) return undefined;
    hasKnownBacktrace ??= isInstanceOfClass(env, backtrace, "[Ljava/lang/Object;");
    if (!hasKnownBacktrace || env.getArrayLength(backtrace) === 0) return undefined;
    const methodsAndPcs = local(env.getObjectArrayElement(backtrace, 0));
    if (methodsAndPcs.isNull() || !isLongArray(env, methodsAndPcs)) {
      hasKnownBacktrace = false;
      return undefined;
    }
    const count = env.getArrayLength(methodsAndPcs) >> 1;
    if (count === 0) return [];
    const buffer = Memory.alloc(count * 8);
    getLongArrayRegion(env.handle, methodsAndPcs, 0, count, buffer);
    const words = new Uint32Array(buffer.readByteArray(count * 8)!);
    const methods: number[] = new Array(count);
    // Without the tag that the upper 16 bits of an address can have, so that a number holds it exactly.
    for (let i = 0; i < count; i++) methods[i] = words[2 * i] + (words[2 * i + 1] & 0xffff) * 0x100000000;
    return methods;
  } catch (_) {
    hasKnownBacktrace = false;
    return undefined;
  } finally {
    for (const reference of references) if (!reference.isNull()) deleteLocalRef(env.handle, reference);
  }
}

// A global reference that keeps the classes on the stack of a Throwable loaded, also after the stack is read.
export function retainStackClasses(throwable: NativePointer): NativePointer {
  const env: JniEnv = Java.vm.getEnv();
  const backtrace = backtraceOf.read(throwable);
  const reference = env.newGlobalRef(backtrace);
  jniFunctions(env).deleteLocalRef(env.handle, backtrace);
  return reference;
}

function isInstanceOfClass(env: JniEnv, object: NativePointer, className: string): boolean {
  const classRef = env.findClass(className);
  env.throwIfExceptionPending();
  try {
    return Boolean(env.isInstanceOf(object, classRef));
  } finally {
    jniFunctions(env).deleteLocalRef(env.handle, classRef);
  }
}

let longArrayClass: NativePointer | undefined;

function isLongArray(env: JniEnv, object: NativePointer): boolean {
  if (!longArrayClass) {
    const classRef = env.findClass("[J");
    longArrayClass = env.newGlobalRef(classRef);
    jniFunctions(env).deleteLocalRef(env.handle, classRef);
  }
  return Boolean(env.isInstanceOf(object, longArrayClass));
}

const iteratorOf = new JavaMethod("java.lang.Iterable", "iterator", "()Ljava/util/Iterator;");
const hasNext = new JavaMethod<number>("java.util.Iterator", "hasNext", "()Z", "uint8");
const next = new JavaMethod("java.util.Iterator", "next", "()Ljava/lang/Object;");

// Visits up to `limit` elements, as local references which are only valid during the visit. Returns whether there are more.
export function visitElements(iterable: NativePointer, limit: number, visit: (element: NativePointer) => void): boolean {
  return inLocalFrame(() => {
    const iterator = iteratorOf.call(iterable);
    for (let count = 0; hasNext.call(iterator) !== 0; count++) {
      if (count >= limit) return true;
      inLocalFrame(() => visit(next.call(iterator)));
    }
    return false;
  });
}

export function arrayLength(array: NativePointer): number {
  return (Java.vm.getEnv() as JniEnv).getArrayLength(array);
}

export function visitArray(array: NativePointer, start: number, count: number, visit: (element: NativePointer) => void): void {
  const env: JniEnv = Java.vm.getEnv();
  for (let i = 0; i < count; i++) inLocalFrame(() => visit(env.getObjectArrayElement(array, start + i)));
}

export function readByteArray(array: NativePointer, limit: number): [bytes: Uint8Array, truncated: boolean] {
  const env: JniEnv = Java.vm.getEnv();
  const length = env.getArrayLength(array);
  const count = Math.min(length, limit);
  if (count === 0) return [new Uint8Array(0), length > 0];
  const buffer = Memory.alloc(count);
  jniFunctions(env).getByteArrayRegion(env.handle, array, 0, count, buffer);
  return [new Uint8Array(buffer.readByteArray(count)!), length > count];
}

// Returns a local reference.
export function newByteArray(length: number): NativePointer {
  const env: JniEnv = Java.vm.getEnv();
  const array = env.newByteArray(length);
  env.throwIfExceptionPending();
  return array;
}

const toStringOf = new JavaMethod("java.lang.Object", "toString", "()Ljava/lang/String;");

// The toString() of an object, as long as readJavaString() reads it.
export function javaText(object: NativePointer, limit: number): string {
  return inLocalFrame(() => {
    const text = toStringOf.call(object);
    return text.isNull() ? "null" : readJavaString(text, limit);
  });
}
