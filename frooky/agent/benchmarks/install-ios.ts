import { iosPlatform } from "../src/ios/platform";
import { createInstallExports } from "./installHarness";

rpc.exports = createInstallExports(iosPlatform, [
  { name: "native: 1 function", hookCollections: [{ module: "libcommonCrypto.dylib", hooks: ["CC_SHA256"] }] },
  { name: "native: CC* of libcommonCrypto.dylib", hookCollections: [{ module: "libcommonCrypto.dylib", hooks: ["CC*"] }] },
  { name: "objc: 1 method", hookCollections: [{ objcClass: "NSURL", hooks: ["-absoluteString"] }] },
  { name: "objc: all instance methods of NSURL", hookCollections: [{ objcClass: "NSURL", hooks: ["-*"] }] },
  { name: "objc: -init* of NSURL*", hookCollections: [{ objcClass: "NSURL*", hooks: ["-init*"] }] },
  {
    name: "objc: 1 method of NSData and its subclasses",
    hookCollections: [{ objcClass: "NSData", includeSubclasses: true, hooks: ["-writeToFile:atomically:"] }],
  },
  { name: "objc: class pattern without a match", hookCollections: [{ objcClass: "FrookyMissing*", hooks: ["-*"] }], matchesNothing: true },
  { name: "swift: 1 method", hookCollections: [{ swiftStruct: "Foundation.URL", hooks: ["init(string:)"] }] },
  { name: "swift: all methods of Data", hookCollections: [{ swiftStruct: "Foundation.Data", hooks: ["*"] }] },
  { name: "swift: 1 method of Foundation.URL*", hookCollections: [{ swiftStruct: "Foundation.URL*", hooks: ["init(string:)"] }] },
  { name: "swift: 1 method of Foundation.A*", hookCollections: [{ swiftStruct: "Foundation.A*", hooks: ["init(from:)"] }] },
]);
