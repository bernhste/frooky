import { DecodedValue } from "../decoders/decodedValue";
import { DecodedArgs } from "../hook/hookManager";
import { HookStackTrace } from "../platformStackTrace";
import { BaseEvent } from "./baseEvent";

export abstract class HookEvent extends BaseEvent {
  stackTrace?: HookStackTrace;
  hashCode?: string;
  argsIn?: DecodedValue[];
  argsOut?: DecodedValue[];
  returnValue?: DecodedValue;
  exception?: string;

  constructor(decodedArgs?: DecodedArgs, returnValue?: DecodedValue, stackTrace?: HookStackTrace, exception?: string) {
    super();
    if (decodedArgs) {
      this.argsIn = decodedArgs.in;
      this.argsOut = decodedArgs.out;
    }
    this.returnValue = returnValue;
    this.stackTrace = stackTrace;
    this.exception = exception;
  }

  protected abstract targetFields(): Record<string, unknown>;
  public abstract describeTarget(): string;

  toRecord(keepEmptyFields = false): Record<string, unknown> {
    if (keepEmptyFields) {
      return {
        id: this.id,
        timestamp: this.timestamp,
        type: this.type,
        ...this.targetFields(),
        hashCode: this.hashCode,
        argsIn: this.argsIn,
        argsOut: this.argsOut,
        returnValue: this.returnValue,
        exception: this.exception,
        stackTrace: this.stackTrace,
      };
    }
    return {
      id: this.id,
      timestamp: this.timestamp,
      type: this.type,
      ...this.targetFields(),
      hashCode: this.hashCode,
      argsIn: this.argsIn && this.argsIn.length > 0 ? this.argsIn : undefined,
      argsOut: this.argsOut && this.argsOut.length > 0 ? this.argsOut : undefined,
      returnValue: this.returnValue && this.returnValue.type !== "void" ? this.returnValue : undefined,
      exception: this.exception,
      stackTrace: compactStackTrace(this.stackTrace),
    };
  }

  toJSON(): Record<string, unknown> {
    return this.toRecord(false);
  }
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
