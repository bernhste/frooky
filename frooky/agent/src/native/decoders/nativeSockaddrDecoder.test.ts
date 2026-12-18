import { DEFAULT_DECODER_SETTINGS } from "../../shared/defaultValues";
import { onAndroid, writeSockaddrFamily } from "../../shared/testSupport";
import { NativeDecoderResolver } from "./nativeDecoderResolver";

const AF_UNIX = 1;
const AF_INET = 2;
const AF_INET6 = onAndroid ? 10 : 30;

const decoder = NativeDecoderResolver.resolveDecoder({
  type: "const struct sockaddr *",
  settings: { ...DEFAULT_DECODER_SETTINGS, decoder: "sockaddr" },
});
const decode = (address: NativePointer, length?: unknown) => decoder.decode(address, length === undefined ? undefined : { length }).value;

function sockaddr(family: number, size: number): NativePointer {
  const address = Memory.alloc(size);
  writeSockaddrFamily(address, family, size);
  return address;
}

function ipv4(port: number): NativePointer {
  const address = sockaddr(AF_INET, 16);
  address.add(2).writeByteArray([port >> 8, port & 0xff, 10, 0, 2, 16]);
  return address;
}

describe("NativeSockaddrDecoder", () => {
  it("decodes an IPv4 address with its port, with and without a length", () => {
    expect(decode(ipv4(443), 16)).toBe("10.0.2.16:443");
    expect(decode(ipv4(443))).toBe("10.0.2.16:443");
  });

  it("decodes an IPv6 address with its port", () => {
    const address = sockaddr(AF_INET6, 28);
    address.add(2).writeByteArray([0x01, 0xbb]);
    address.add(23).writeU8(1);
    expect(decode(address, 28)).toBe("[::1]:443");
    expect(decode(address)).toBe("[::1]:443");
  });

  it("decodes the path of a Unix socket", () => {
    const address = sockaddr(AF_UNIX, 110);
    address.add(2).writeUtf8String("/dev/socket/x");
    expect(decode(address)).toBe("/dev/socket/x");
  });

  it("decodes NULL, and no address if its length is NULL", () => {
    expect(decode(NULL, 16)).toBe(null);
    expect(decode(ipv4(443), null)).toBe(null);
  });
});
