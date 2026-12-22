import type { DecodedArgs, DecodedReturnValue, DecodedValue } from "../decoders/decodedValue";
import type { Hook, HookKind } from "../hook/hook";
import type { HookStackTrace } from "../platformStackTrace";
import { BaseEvent } from "./baseEvent";

export abstract class HookEvent extends BaseEvent {
  declare stackTrace?: HookStackTrace;
  declare hashCode?: string;
  declare argsIn?: DecodedValue[];
  declare argsOut?: DecodedValue[];
  declare returnValue?: DecodedReturnValue;
  declare exception?: string;
  declare protected readonly hook?: object;
  // Only set when hooks of several hook files recorded the call in the same way.
  declare private mergedHookFiles?: string[];
  declare private content?: { text: string; keepEmptyFields: boolean; fridaTypes: boolean };
  abstract readonly kind: HookKind;

  constructor(decodedArgs?: DecodedArgs, returnValue?: DecodedReturnValue, stackTrace?: HookStackTrace, exception?: string, hashCode?: string) {
    super();
    this.hashCode = hashCode;
    if (decodedArgs) {
      this.argsIn = decodedArgs.in;
      this.argsOut = decodedArgs.out;
    }
    this.returnValue = returnValue;
    this.stackTrace = stackTrace;
    this.exception = exception;
  }

  protected abstract targetFields(fridaTypes: boolean): Record<string, unknown>;
  public abstract describeTarget(): string;

  // Values as shown in events; hook kinds override it to write types in their own syntax.
  protected outputValues(_fridaTypes: boolean): Pick<HookEvent, "argsIn" | "argsOut" | "returnValue"> {
    return this;
  }

  // Distinguishes the targets of a hook whose events don't all have the same one.
  protected targetVariant(): string | undefined {
    return undefined;
  }

  get type() {
    return "call";
  }

  get hookFiles(): string[] {
    if (this.mergedHookFiles) return this.mergedHookFiles;
    const hookFile = (this.hook as Hook | undefined)?.hookFile;
    return hookFile === undefined ? [] : [hookFile];
  }

  addHookFilesOf(other: HookEvent): void {
    const hookFiles = (this.mergedHookFiles ??= this.hookFiles);
    for (const hookFile of other.hookFiles) {
      if (!hookFiles.includes(hookFile)) hookFiles.push(hookFile);
    }
  }

  // Written as text, which takes half as long as JSON.stringify() of the whole event.
  toJsonText(keepEmptyFields = false, fridaTypes = false): string {
    const hookFiles = this.mergedHookFiles ? JSON.stringify(this.mergedHookFiles) : (this.hook as Hook | undefined)?.hookFilesText;
    const { content } = this;
    const sameContent = content && content.keepEmptyFields === keepEmptyFields && content.fridaTypes === fridaTypes;
    return (
      `{"id":"${this.id}","timestamp":"${this.timestamp}","type":"call","kind":"${this.kind}"` +
      (hookFiles === undefined ? "" : `,"hookFiles":${hookFiles}`) +
      (sameContent ? content.text : this.contentText(keepEmptyFields, fridaTypes)) +
      "}"
    );
  }

  // What the record says about the call. Kept for toJsonText(), which follows when the event is sent.
  mergeKey(keepEmptyFields: boolean, fridaTypes: boolean): string {
    const text = this.contentText(keepEmptyFields, fridaTypes);
    this.content = { text, keepEmptyFields, fridaTypes };
    return text;
  }

  private contentText(keepEmptyFields: boolean, fridaTypes: boolean): string {
    const { argsIn, argsOut, returnValue } = this.outputValues(fridaTypes);
    const values = keepEmptyFields
      ? jsonField("argsIn", argsIn) + jsonField("argsOut", argsOut) + jsonField("returnValue", returnValue)
      : jsonField("argsIn", nonEmpty(argsIn)) + jsonField("argsOut", nonEmpty(argsOut)) + jsonField("returnValue", compactReturnValue(returnValue));
    return (
      this.targetText(fridaTypes) +
      jsonField("hashCode", this.hashCode) +
      values +
      jsonField("exception", this.exception) +
      jsonField("stackTrace", keepEmptyFields ? this.stackTrace : compactStackTrace(this.stackTrace))
    );
  }

  toJSON(): Record<string, unknown> {
    return JSON.parse(this.toJsonText());
  }

  private targetText(fridaTypes: boolean): string {
    const variant = this.targetVariant();
    const cached = this.hook && targetTexts.get(this.hook);
    if (cached && cached.fridaTypes === fridaTypes && cached.variant === variant) return cached.text;
    const text = Object.entries(this.targetFields(fridaTypes))
      .map(([name, value]) => jsonField(name, value))
      .join("");
    if (this.hook) targetTexts.set(this.hook, { text, variant, fridaTypes });
    return text;
  }
}

// The fields of an event that name the hooked method or function, the same in each event of a hook.
const targetTexts = new WeakMap<object, { text: string; variant?: string; fridaTypes: boolean }>();

function jsonField(name: string, value: unknown): string {
  if (value === undefined) return "";
  const json = JSON.stringify(value);
  return json === undefined ? "" : `,"${name}":${json}`;
}

function nonEmpty<T>(values?: T[]): T[] | undefined {
  return values && values.length > 0 ? values : undefined;
}

function compactReturnValue(returnValue?: DecodedReturnValue): DecodedReturnValue | undefined {
  if (!returnValue || returnValue.type === "void") return undefined;
  return returnValue.errno === null ? { ...returnValue, errno: undefined } : returnValue;
}

function compactStackTrace(stackTrace?: HookStackTrace): Partial<HookStackTrace> | undefined {
  if (!stackTrace) return undefined;
  const javaStackTrace = stackTrace.javaStackTrace.length > 0 ? stackTrace.javaStackTrace : undefined;
  const nativeStackTrace = stackTrace.nativeStackTrace.length > 0 ? stackTrace.nativeStackTrace : undefined;
  if (!javaStackTrace && !nativeStackTrace && !stackTrace.skipped) return undefined;
  return {
    javaStackTrace,
    nativeStackTrace,
    skipped: stackTrace.skipped,
  };
}
