export interface DecodedValue {
  type: string;
  name?: string;
  value?: any;
  // Both are set instead of `value` when `set` changed the value: what the caller passed, and what the app got.
  originalValue?: any;
  setValue?: any;
}

export type DecodedErrno = { number: number; name: string | null; message: string | null };

export interface DecodedReturnValue extends DecodedValue {
  // Only of native hooks with `errno: true`: `null` if the call didn't fail.
  errno?: DecodedErrno | null;
}
