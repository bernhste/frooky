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

  protected abstract targetFields(fridaTypes: boolean): Record<string, unknown>;
  public abstract describeTarget(): string;

  // Values as shown in events; hook kinds override it to write types in their own syntax.
  protected outputValues(_fridaTypes: boolean): Pick<HookEvent, "argsIn" | "argsOut" | "returnValue"> {
    return this;
  }

  toRecord(keepEmptyFields = false, fridaTypes = false): Record<string, unknown> {
    const { argsIn, argsOut, returnValue } = this.outputValues(fridaTypes);
    if (keepEmptyFields) {
      return {
        id: this.id,
        timestamp: this.timestamp,
        type: this.type,
        ...this.targetFields(fridaTypes),
        hashCode: this.hashCode,
        argsIn,
        argsOut,
        returnValue,
        exception: this.exception,
        stackTrace: this.stackTrace,
      };
    }
    return {
      id: this.id,
      timestamp: this.timestamp,
      type: this.type,
      ...this.targetFields(fridaTypes),
      hashCode: this.hashCode,
      argsIn: argsIn && argsIn.length > 0 ? argsIn : undefined,
      argsOut: argsOut && argsOut.length > 0 ? argsOut : undefined,
      returnValue: returnValue && returnValue.type !== "void" ? returnValue : undefined,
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
