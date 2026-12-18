import { toJavaTypeName } from "./inputParsing/inputJavaNames";

let fridaTypes = false;

export function setFridaTypesInLogs(enabled: boolean): void {
  fridaTypes = enabled;
}

export function logTypeName(type: string): string {
  return fridaTypes ? type : toJavaTypeName(type);
}

export function logTypeNames(types: string[]): string {
  return types.map(logTypeName).join(", ");
}

export function describeTypedValue(type: string, name?: string): string {
  return `${logTypeName(type)}${name ? ` '${name}'` : ""}`;
}

export function stringifyForLog(value: unknown): string {
  return JSON.stringify(value, (key, entry) => (key === "type" && typeof entry === "string" ? logTypeName(entry) : entry), 2);
}
