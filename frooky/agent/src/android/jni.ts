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
  newGlobalRef(reference: NativePointer): NativePointer;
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
