import type Java from "frida-java-bridge";
import { Decoder } from "../../../../shared/decoders/baseDecoder";
import type { DecodedValue } from "../../../../shared/decoders/decodedValue";
import { inLocalFrame, JavaMethod } from "../../../jni";
import { stringOrNull } from "../../utils/javaReferences";
import { decodeFields, useJavaClass } from "../../utils/javaValues";

const LOCATION = "android.location.Location";
const getProvider = new JavaMethod(LOCATION, "getProvider", "()Ljava/lang/String;");
const getLatitude = new JavaMethod<number>(LOCATION, "getLatitude", "()D", "double");
const getLongitude = new JavaMethod<number>(LOCATION, "getLongitude", "()D", "double");
const getTime = new JavaMethod<Int64>(LOCATION, "getTime", "()J", "int64");

function optionalGetter(name: string, signature: string, type: "float" | "double"): (location: NativePointer) => number | null {
  const has = new JavaMethod<number>(LOCATION, `has${name}`, "()Z", "uint8");
  const get = new JavaMethod<number>(LOCATION, `get${name}`, signature, type);
  return (location) => (has.call(location) !== 0 ? get.call(location) : null);
}

const accuracyOf = optionalGetter("Accuracy", "()F", "float");
const altitudeOf = optionalGetter("Altitude", "()D", "double");
const speedOf = optionalGetter("Speed", "()F", "float");
const bearingOf = optionalGetter("Bearing", "()F", "float");

// isMock() was added in API 31; older versions use isFromMockProvider().
let isMock: JavaMethod<number> | undefined;

export class LocationDecoder extends Decoder<Java.Wrapper> {
  readonly decoderName = "LocationDecoder";
  override readonly description =
    "Decodes an `android.location.Location`: provider, coordinates, accuracy in meters, altitude, speed, bearing, time and whether it is mocked.";

  decode(value: Java.Wrapper): DecodedValue {
    if (value == null) return { type: this.type, name: this.name, value: null };
    const location: NativePointer = value.$h;
    isMock ??= new JavaMethod(LOCATION, useJavaClass(LOCATION).isMock ? "isMock" : "isFromMockProvider", "()Z", "uint8");
    const isMockOf = isMock;
    return {
      type: this.type,
      name: this.name,
      value: inLocalFrame(() =>
        decodeFields(this.type, {
          provider: () => stringOrNull(getProvider.call(location)),
          latitude: () => getLatitude.call(location),
          longitude: () => getLongitude.call(location),
          accuracy: () => accuracyOf(location),
          altitude: () => altitudeOf(location),
          speed: () => speedOf(location),
          bearing: () => bearingOf(location),
          time: () => new Date(Number(getTime.call(location))).toISOString(),
          mock: () => isMockOf.call(location) !== 0,
        }),
      ),
    };
  }
}
