export interface DecodedValue {
  type: string;
  name?: string;
  value: any;
}

export type DecodedErrno = { number: number; name: string | null; message: string | null };

export interface DecodedReturnValue extends DecodedValue {
  // Only of native hooks with `errno: true`: `null` if the call didn't fail.
  errno?: DecodedErrno | null;
}
