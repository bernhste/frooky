import Java from "frida-java-bridge";

// JNI functions called directly, for what every event needs: the Java bridge takes 3 to 10 times as long, as it looks up
// the method and wraps the result in each call.
type JniFunctions = {
  deleteLocalRef: NativeFunction<void, [NativePointer, NativePointer]>;
  isSameObject: NativeFunction<number, [NativePointer, NativePointer, NativePointer]>;
  getObjectClass: NativeFunction<NativePointer, [NativePointer, NativePointer]>;
  getStringLength: NativeFunction<number, [NativePointer, NativePointer]>;
  getStringRegion: NativeFunction<void, [NativePointer, NativePointer, number, number, NativePointer]>;
};

type JniEnv = {
  handle: NativePointer;
  findClass(name: string): NativePointer;
  newStringUtf(text: string): NativePointer;
  newGlobalRef(reference: NativePointer): NativePointer;
  deleteGlobalRef(reference: NativePointer): void;
  getMethodId(classRef: NativePointer, name: string, signature: string): NativePointer;
  constructor(argTypes: string[]): NativeFunction<NativePointer, NativePointer[]>;
  getStaticMethodId(classRef: NativePointer, name: string, signature: string): NativePointer;
  staticVaMethod(returnType: string, argTypes: string[]): NativeFunction<number, NativePointer[]>;
  getClassName(classRef: NativePointer): string;
  throwIfExceptionPending(): void;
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
    getStringRegion: jniFunction(220, "void", ["pointer", "pointer", "int32", "int32", "pointer"]),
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
  private classRef?: NativePointer;
  private className = "";

  of(object: NativePointer): string {
    const env: JniEnv = Java.vm.getEnv();
    const { deleteLocalRef, isSameObject, getObjectClass } = jniFunctions(env);
    const objectClass = getObjectClass(env.handle, object);
    try {
      if (this.classRef && isSameObject(env.handle, objectClass, this.classRef)) return this.className;
      const className = env.getClassName(objectClass);
      let classRef = classRefs.get(className);
      if (!classRef) classRefs.set(className, (classRef = env.newGlobalRef(objectClass)));
      // Another class loader can have a class of the same name, whose name is looked up for each object.
      if (isSameObject(env.handle, objectClass, classRef)) {
        this.classRef = classRef;
        this.className = className;
      }
      return className;
    } finally {
      deleteLocalRef(env.handle, objectClass);
    }
  }
}
