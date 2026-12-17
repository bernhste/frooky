import { findType, parseSwiftSignature } from "frida-swift-bridge/abi";
import { GENERIC_PARAMETER } from "./swiftTypeNames";

const GENERIC_PARAM_TOKEN = /(?<![.\w])([A-Z]{1,2}\d*)(?!\w)/g;
const metadataTypeNameCache = new Map<string, string>();

type OuterSegment = {
  name: string;
  isGeneric: boolean;
};

export type SwiftGenericShape = {
  moduleName: string;
  segments: OuterSegment[];
  genericDepthCount: number;
  ownParamCount: number;
  depthParamHints: number[];
};

export type SwiftGenericSpecialization = {
  key: string;
  swiftType: string;
  typeMap: ReadonlyMap<string, string>;
};

export function genericParamName(depth: number, index: number): string {
  let name = "";
  let n = index;
  do {
    name += String.fromCharCode(65 + (n % 26));
    n = Math.floor(n / 26);
  } while (n > 0);
  return depth === 0 ? name : `${name}${depth}`;
}

function parseParamToken(token: string): { depth: number; index: number } | undefined {
  const match = /^([A-Z]{1,2})(\d*)$/.exec(token);
  if (!match) return undefined;
  const [, letters, digits] = match;
  let index = 0;
  for (let i = 0; i < letters.length; i++) {
    index = index * 26 + (letters.charCodeAt(i) - 65);
  }
  return { depth: digits === "" ? 0 : Number(digits), index };
}

export function mentionsGenericSwiftParam(typeName: string): boolean {
  for (const match of typeName.matchAll(GENERIC_PARAM_TOKEN)) {
    if (GENERIC_PARAMETER.test(match[1])) return true;
  }
  return false;
}

export function substituteGenericSwiftParams(typeName: string, typeMap: ReadonlyMap<string, string>): string {
  if (typeMap.size === 0) return typeName;
  return typeName.replace(GENERIC_PARAM_TOKEN, (token) => typeMap.get(token) ?? token);
}

export function resolveSwiftGenericShape(
  swiftType: string,
  demangledSymbol: string,
  argTypeNames: readonly string[],
  retTypeName: string,
): SwiftGenericShape | undefined {
  const segments: OuterSegment[] = [];
  let moduleName = "";
  for (let cur = findType(swiftType); cur !== null; cur = cur.parent) {
    if (cur.isType && cur.name) {
      segments.unshift({ name: cur.name, isGeneric: cur.isGeneric });
    } else if (!cur.isType && cur.name) {
      moduleName = cur.name;
    }
  }
  const genericDepthCount = segments.filter((s) => s.isGeneric).length;
  const parsed = parseSwiftSignature(`static ${demangledSymbol}`) ?? parseSwiftSignature(demangledSymbol);
  const ownParamCount = parsed?.kind === "function" ? parsed.genericParams.length : 0;
  const mentionsAny = argTypeNames.some(mentionsGenericSwiftParam) || mentionsGenericSwiftParam(retTypeName);
  if (genericDepthCount === 0 && ownParamCount === 0 && !mentionsAny) return undefined;

  const depthParamHints = new Array<number>(genericDepthCount).fill(1);
  for (const match of demangledSymbol.matchAll(GENERIC_PARAM_TOKEN)) {
    const info = parseParamToken(match[1]);
    if (info && info.depth < genericDepthCount) {
      depthParamHints[info.depth] = Math.max(depthParamHints[info.depth], info.index + 1);
    }
  }
  return { moduleName, segments, genericDepthCount, ownParamCount, depthParamHints };
}

export function readRuntimeTypeArguments(invocation: InvocationContext): readonly string[] | undefined {
  const ctx = invocation as InvocationContext & {
    generics?: readonly { handle: NativePointer }[];
    typeArguments?: readonly string[];
  };
  const generics = ctx.generics;
  if (generics && generics.length > 0) {
    const keys = generics.map((m) => m.handle.toString());
    if (keys.every((key) => metadataTypeNameCache.has(key))) {
      return keys.map((key) => metadataTypeNameCache.get(key)!);
    }
    try {
      const names = ctx.typeArguments;
      if (names && names.length === keys.length) {
        keys.forEach((key, i) => metadataTypeNameCache.set(key, names[i]));
      }
      return names;
    } catch {
      return undefined;
    }
  }
  try {
    return ctx.typeArguments;
  } catch {
    return undefined;
  }
}

export function buildGenericSpecialization(
  baseSwiftType: string,
  shape: SwiftGenericShape,
  typeArguments: readonly string[],
): SwiftGenericSpecialization | undefined {
  if (typeArguments.length === 0) return undefined;
  const typeMap = new Map<string, string>();
  const outerTotal = Math.max(0, typeArguments.length - shape.ownParamCount);

  if (shape.genericDepthCount === 0 || outerTotal === 0) {
    typeArguments.forEach((arg, i) => typeMap.set(genericParamName(shape.genericDepthCount, i), arg));
    return { key: typeArguments.join("|"), swiftType: baseSwiftType, typeMap };
  }

  const counts =
    shape.genericDepthCount === 1 ? [outerTotal] : shape.depthParamHints.map((hint, d) => (d === shape.genericDepthCount - 1 ? 0 : hint));
  if (shape.genericDepthCount > 1) {
    const assigned = counts.reduce((sum, n) => sum + n, 0);
    counts[shape.genericDepthCount - 1] = Math.max(0, outerTotal - assigned);
  }

  let cursor = 0;
  let genericIdx = 0;
  const formattedSegments = shape.segments.map((seg) => {
    if (!seg.isGeneric) return seg.name;
    const count = counts[genericIdx++];
    const slice = typeArguments.slice(cursor, cursor + count);
    slice.forEach((arg, i) => typeMap.set(genericParamName(genericIdx - 1, i), arg));
    cursor += count;
    return slice.length > 0 ? `${seg.name}<${slice.join(", ")}>` : seg.name;
  });

  typeArguments.slice(outerTotal).forEach((arg, i) => typeMap.set(genericParamName(shape.genericDepthCount, i), arg));

  const swiftType =
    formattedSegments.length > 0
      ? `${shape.moduleName ? `${shape.moduleName}.` : ""}${formattedSegments.join(".")}`
      : `${baseSwiftType}<${typeArguments.slice(0, outerTotal).join(", ")}>`;

  return { key: typeArguments.join("|"), swiftType, typeMap };
}
