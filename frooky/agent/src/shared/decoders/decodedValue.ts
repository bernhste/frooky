export interface DecodedValue {
  type: string;
  name?: string;
  // What `set` replaced. `value` is then what the app got.
  originalValue?: any;
  value?: any;
  // Of `decoder: hashCode`: the `hashCode` of the events about this object. `value` is then its class.
  hashCode?: string;
}

export type DecodedErrno = { number: number; name: string | null; message: string | null };

export interface DecodedReturnValue extends DecodedValue {
  // Only of native hooks with `errno: true`: `null` if the call didn't fail.
  errno?: DecodedErrno | null;
}

export type DecodedArgs = {
  in?: DecodedValue[];
  out?: DecodedValue[];
};
