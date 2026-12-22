import type { Decoder } from "./baseDecoder";
import type { Decodable } from "./decodable";

export interface DecoderResolver<TValue> {
  resolveDecoder(decodable: Decodable): Decoder<TValue>;
}
