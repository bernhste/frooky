import Java from "frida-java-bridge";
import { Decoder } from "../../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { formatBytes } from "../../../../shared/bytes";
import { inLocalFrame, newByteArray, readByteArray } from "../../../jni";
import { wrapReference } from "../../utils/javaReferences";
import { borrowAs, decodeFields, useJavaClass } from "../../utils/javaValues";

export class ByteBufferDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "ByteBufferDecoder";
  override readonly description =
    "Decodes a `java.nio.ByteBuffer`: position, limit, capacity and the remaining bytes according to `byteFormat`, up to `maxLength` bytes, without moving its position.";

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    const buffer = borrowAs(value, "java.nio.ByteBuffer");
    // Zero-arg position()/limit()/capacity() are declared on Buffer, not ByteBuffer.
    const base = borrowAs(value, "java.nio.Buffer");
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
    // duplicate() returns an implementation subclass (e.g. HeapByteBuffer) whose wrapper lacks get(byte[]).
    const duplicate = Java.cast(buffer.duplicate(), useJavaClass("java.nio.ByteBuffer"));
    return inLocalFrame(() => {
      const bytes = newByteArray(length);
      duplicate.get.overload("[B").call(duplicate, wrapReference(bytes, "[B"));
      return formatBytes(readByteArray(bytes, length)[0], this.settings.byteFormat, remaining > length);
    });
  }
}
