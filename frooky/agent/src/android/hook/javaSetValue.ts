import Java from "frida-java-bridge";
import type { SetValue } from "../../shared/frookySettings";
import { isSetBytes, isSetMap, isSetNumber, setBytes, setInteger, setNotSupported, setNumber, wholeNumber } from "../../shared/hook/setValue";
import { previewValue } from "../../shared/utils";

const PRIMITIVE_ELEMENTS: Record<string, string> = {
  Z: "boolean",
  B: "byte",
  C: "char",
  S: "short",
  I: "int",
  J: "long",
  F: "float",
  D: "double",
};

const BOXED_PRIMITIVES: Record<string, string> = {
  "Ljava/lang/Boolean;": "Z",
  "Ljava/lang/Byte;": "B",
  "Ljava/lang/Character;": "C",
  "Ljava/lang/Short;": "S",
  "Ljava/lang/Integer;": "I",
  "Ljava/lang/Long;": "J",
  "Ljava/lang/Float;": "F",
  "Ljava/lang/Double;": "D",
};

// Classes a `set` can build. Other object types can't be constructed from a hook file.
const MAP_CLASSES = new Set(["Ljava/util/Map;", "Ljava/util/HashMap;", "Ljava/util/AbstractMap;", "Landroid/os/Bundle;"]);

const INTEGER_BITS: Record<string, number> = { B: 8, S: 16, I: 32, J: 64 };

// frida-java-bridge types the members of a wrapper as zero-argument functions.
function boxValue(className: string, value: unknown): unknown {
  const wrapper = Java.use(className) as unknown as { valueOf: (value: unknown) => unknown };
  return wrapper.valueOf(value);
}

function javaTypeName(vmName: string): string {
  const primitive = PRIMITIVE_ELEMENTS[vmName];
  if (primitive) return primitive;
  if (vmName.startsWith("[")) return `${javaTypeName(vmName.slice(1))}[]`;
  return vmName.startsWith("L") ? vmName.slice(1, -1).replace(/\//g, ".") : vmName;
}

function setScalar(vmName: string, set: SetValue): unknown {
  const typeName = javaTypeName(vmName);
  if (vmName === "Z") {
    if (typeof set !== "boolean") throw setNotSupported(typeName, set, "needs true or false");
    return set;
  }
  if (vmName === "C") {
    if (typeof set !== "string" || Array.from(set).length !== 1) throw setNotSupported(typeName, set, "needs a string of one character");
    return set;
  }
  if (vmName === "F" || vmName === "D") return setNumber(typeName, set);
  const value = setInteger(typeName, set, INTEGER_BITS[vmName], true);
  return vmName === "J" ? Java.use("java.lang.Long").parseLong(value.toString()) : Number(value);
}

function setByteArray(set: SetValue): unknown {
  const bytes = isSetBytes(set) ? setBytes(set) : undefined;
  if (bytes === undefined) {
    if (!Array.isArray(set)) throw setNotSupported("byte[]", set, "needs a list, { hex: ... } or { base64: ... }");
    return Java.array(
      "byte",
      set.map((element) => setScalar("B", element) as number),
    );
  }
  // Java bytes are signed.
  return Java.array(
    "byte",
    Array.from(bytes, (byte) => (byte > 127 ? byte - 256 : byte)),
  );
}

function setArray(vmName: string, set: SetValue): unknown {
  const elementVmName = vmName.slice(1);
  if (elementVmName === "B") return setByteArray(set);
  if (!Array.isArray(set)) throw setNotSupported(javaTypeName(vmName), set, "needs a list");
  const primitive = PRIMITIVE_ELEMENTS[elementVmName];
  if (primitive) {
    return Java.array(
      primitive,
      set.map((element) => setScalar(elementVmName, element)),
    );
  }
  if (elementVmName === "Ljava/lang/String;") {
    for (const element of set) {
      if (element !== null && typeof element !== "string") throw setNotSupported("java.lang.String", element, "needs a string or null");
    }
    return Java.array("java.lang.String", set as (string | null)[]);
  }
  if (elementVmName.startsWith("[")) {
    // frida-java-bridge looks the element class up by its VM name, e.g. `[I` and not `int[]`.
    return Java.array(
      elementVmName,
      set.map((element) => setArray(elementVmName, element)),
    );
  }
  throw setNotSupported(javaTypeName(vmName), set, "frooky can only build arrays of primitives, strings and nested arrays");
}

function fitsInt(value: bigint): boolean {
  return BigInt.asIntN(32, value) === value;
}

function setMap(vmName: string, set: SetValue): unknown {
  if (!isSetMap(set)) throw setNotSupported(javaTypeName(vmName), set, "needs the fields of the map");
  if (vmName === "Landroid/os/Bundle;") {
    const bundle = Java.use("android.os.Bundle").$new();
    for (const [key, value] of Object.entries(set)) {
      const integer = wholeNumber(value);
      if (integer !== undefined) {
        if (fitsInt(integer)) bundle.putInt(key, Number(integer));
        else bundle.putLong(key, setScalar("J", value));
      } else if (typeof value === "string") bundle.putString(key, value);
      else if (typeof value === "boolean") bundle.putBoolean(key, value);
      else if (typeof value === "number") bundle.putDouble(key, value);
      else throw setNotSupported("android.os.Bundle", value, `the field '${key}' isn't a string, a number or a boolean`);
    }
    return bundle;
  }
  const map = Java.use("java.util.HashMap").$new();
  const stringClass = Java.use("java.lang.String");
  for (const [key, value] of Object.entries(set)) {
    if (typeof value !== "string") throw setNotSupported("java.util.Map", value, `the field '${key}' isn't a string`);
    map.put(stringClass.$new(key), stringClass.$new(value));
  }
  return map;
}

// Builds the value that a `set` writes for a parameter or return value of the hooked method. Throws SetNotSupported
// when the declared type can't be built from a hook file.
export function javaSetValue(javaType: Java.Type, set: SetValue): unknown {
  const vmName = javaType.name;
  if (vmName === "V") throw setNotSupported("void", set, "the method has no return value");
  if (set === null) {
    if (PRIMITIVE_ELEMENTS[vmName]) throw setNotSupported(javaTypeName(vmName), set, "a primitive can't be null");
    return null;
  }
  const value = buildValue(vmName, set);
  if (!javaType.isCompatible(value)) {
    throw setNotSupported(javaTypeName(vmName), set, `the value ${previewValue(value)} doesn't fit the type`);
  }
  return value;
}

function buildValue(vmName: string, set: SetValue): unknown {
  if (PRIMITIVE_ELEMENTS[vmName]) return setScalar(vmName, set);
  const boxed = BOXED_PRIMITIVES[vmName];
  if (boxed) return boxValue(javaTypeName(vmName), setScalar(boxed, set));
  if (vmName === "Ljava/lang/String;" || vmName === "Ljava/lang/CharSequence;" || vmName === "Ljava/lang/Object;") {
    if (typeof set === "string") return Java.use("java.lang.String").$new(set);
    if (vmName !== "Ljava/lang/Object;") throw setNotSupported(javaTypeName(vmName), set, "needs a string");
    if (typeof set === "boolean") return boxValue("java.lang.Boolean", set);
    if (isSetNumber(set)) {
      const integer = wholeNumber(set);
      if (integer === undefined) return boxValue("java.lang.Double", set);
      return fitsInt(integer) ? boxValue("java.lang.Integer", Number(integer)) : boxValue("java.lang.Long", setScalar("J", set));
    }
    throw setNotSupported("java.lang.Object", set, "frooky can only build a string, a number or a boolean for Object");
  }
  if (vmName === "Ljava/lang/StringBuilder;") {
    if (typeof set !== "string") throw setNotSupported(javaTypeName(vmName), set, "needs a string");
    return Java.use("java.lang.StringBuilder").$new.overload("java.lang.String").call(Java.use("java.lang.StringBuilder"), set);
  }
  if (vmName === "Ljava/nio/ByteBuffer;") {
    if (!isSetBytes(set)) throw setNotSupported(javaTypeName(vmName), set, "needs { hex: ... } or { base64: ... }");
    return Java.use("java.nio.ByteBuffer").wrap(setByteArray(set));
  }
  if (vmName.startsWith("[")) return setArray(vmName, set);
  if (MAP_CLASSES.has(vmName)) return setMap(vmName, set);
  throw setNotSupported(javaTypeName(vmName), set, "frooky can't build an object of this class from a hook file");
}
