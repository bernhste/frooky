import { Decoder } from "../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../shared/decoders/decodedValue";
import type { DecoderArgValues } from "../../shared/decoders/decoderArgs";
import { countArg, logDecodeFailure } from "../../shared/decoders/decoderArgs";
import { formatSockaddr, SOCKADDR_SIZE, sockaddrSize } from "./nativeFdDecoder";

export class NativeSockaddrDecoder extends Decoder<NativePointer> {
  readonly decoderName = "NativeSockaddrDecoder";
  override readonly sliceRoles = ["length"] as const;
  override readonly description =
    "Decodes a `struct sockaddr *` to its address, e.g. `10.0.2.16:443`, `[::1]:443` or the path of a Unix socket, and any other one to the number of its address family.";

  public decode(value: NativePointer, args?: DecoderArgValues): DecodedValue {
    let decoded: string | number | null = null;
    if (!value.isNull()) {
      try {
        decoded = formatSockaddr(value, Math.min(countArg(args, "length") ?? sockaddrSize(value), SOCKADDR_SIZE));
      } catch (e) {
        logDecodeFailure(`Unable to decode the socket address at ${value}`, e);
      }
    }
    return { type: this.type, name: this.name, value: decoded };
  }
}
