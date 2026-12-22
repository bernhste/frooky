import type { Decodable } from "../../../shared/decoders/decodable";
import type { DecodedValue } from "../../../shared/decoders/decodedValue";
import { childSettings, RecursiveDecoder } from "../../../shared/decoders/recursiveDecoder";
import type { StructLayout, ValueLayout } from "../objcTypeEncoding";
import { ObjcDecoderResolver } from "./objcDecoderResolver";

// A method's type encoding has the types of the fields, but not their names.
const FIELD_NAMES: Record<string, string> = {
  _NSRange: "location length",
  CGPoint: "x y",
  CGSize: "width height",
  CGRect: "origin size",
  CGVector: "dx dy",
  CGAffineTransform: "a b c d tx ty",
  CATransform3D: "m11 m12 m13 m14 m21 m22 m23 m24 m31 m32 m33 m34 m41 m42 m43 m44",
  UIEdgeInsets: "top left bottom right",
  NSDirectionalEdgeInsets: "top leading bottom trailing",
  UIOffset: "horizontal vertical",
  CLLocationCoordinate2D: "latitude longitude",
};

type ReadValue = (address: NativePointer) => unknown;

// Decodes a struct at an address: an object of its fields if their names are known, else a list.
export class ObjcStructDecoder extends RecursiveDecoder<NativePointer> {
  readonly decoderName = "ObjcStructDecoder";
  override readonly description = "Decodes a struct passed by value as its fields.";
  private readonly read: ReadValue;

  constructor(decodable: Decodable, layout: StructLayout) {
    super(decodable);
    this.read = this.readerOf(layout);
  }

  protected decodeRecursive(value: NativePointer): DecodedValue {
    return { type: this.type, name: this.name, value: value.isNull() ? null : this.read(value) };
  }

  private readerOf(layout: ValueLayout): ReadValue {
    if (layout.kind === "struct") {
      const fields = layout.fields.map(({ name, offset, layout: field }) => ({ name, offset, read: this.readerOf(field) }));
      const known = FIELD_NAMES[layout.name]?.split(" ");
      const names = known?.length === fields.length ? known : fields.map(({ name }) => name);
      if (names.includes(undefined)) return (address) => fields.map(({ offset, read }) => read(address.add(offset)));
      return (address) => Object.fromEntries(fields.map(({ offset, read }, i) => [names[i], read(address.add(offset))]));
    }
    if (layout.kind === "array") {
      const { element, count } = layout;
      const { maxItems } = this.settings;
      const read = this.readerOf(element);
      return (address) => {
        const items: unknown[] = Array.from({ length: Math.min(count, maxItems) }, (_, i) => read(address.add(i * element.size)));
        if (count > maxItems) items.push(`[truncated at ${maxItems}]`);
        return items;
      };
    }
    const { type, size } = layout;
    const decoder = ObjcDecoderResolver.resolveDecoder({ type, settings: childSettings(this.settings) });
    return (address) => decoder.decode(readBits(address, size)).value;
  }
}

function readBits(address: NativePointer, size: number): NativePointer {
  if (size === 8) return address.readPointer();
  return ptr(size === 4 ? address.readU32() : size === 2 ? address.readU16() : address.readU8());
}
