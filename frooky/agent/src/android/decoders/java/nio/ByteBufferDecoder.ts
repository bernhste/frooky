import Java from "frida-java-bridge";
import { Decoder } from "../../../../shared/decoders/baseDecoder";
import { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { formatBytes, readBytesLimited } from "../../../../shared/utils";
import { inLocalFrame, newByteArray } from "../../../jni";
import { wrapReference } from "../../utils/javaReferences";
import { decodeFields, useJavaClass } from "../../utils/javaValues";

export class ByteBufferDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "ByteBufferDecoder";
  readonly description =
    "Decodes a `java.nio.ByteBuffer`: position, limit, capacity and the remaining bytes according to `byteFormat`, up to `maxLength` bytes, without moving its position.";

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    const buffer = Java.cast(value, useJavaClass("java.nio.ByteBuffer"));
    // Zero-arg position()/limit()/capacity() are declared on Buffer, not ByteBuffer.
    const base = Java.cast(value, useJavaClass("java.nio.Buffer"));
    return {
      type: this.type,
      name: this.name,
      value: decodeFields(this.type, {
        position: () => base.position(),
        limit: () => base.limit(),
        capacity: () => base.capacity(),
        direct: () => base.isDirect(),
        readOnly: () => base.isReadOnly(),
        remaining: () => this.readRemaining(buffer, base.remaining()),
      }),
    };
  }

  private readRemaining(buffer: Java.Wrapper, remaining: number): string {
    const length = Math.min(remaining, this.settings.maxLength);
    if (length === 0) return formatBytes(new Uint8Array(0), this.settings.byteFormat, remaining > 0);
    const bytes = inLocalFrame(() => wrapReference(newByteArray(length), "[B"));
    // duplicate() returns an implementation subclass (e.g. HeapByteBuffer) whose wrapper lacks get(byte[]).
    const duplicate = Java.cast(buffer.duplicate(), useJavaClass("java.nio.ByteBuffer"));
    duplicate.get.overload("[B").call(duplicate, bytes);
    const [raw] = readBytesLimited(bytes as unknown as ArrayLike<number>, length);
    return formatBytes(raw, this.settings.byteFormat, remaining > length);
  }
}
