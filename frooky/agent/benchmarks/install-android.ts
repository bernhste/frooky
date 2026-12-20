import { androidPlatform } from "../src/android/platform";
import { createInstallExports } from "./installHarness";

const TEN_METHODS = [
  ["android.content.Intent", "getStringExtra"],
  ["android.database.sqlite.SQLiteDatabase", "rawQuery"],
  ["android.os.Bundle", "getBundle"],
  ["android.webkit.CookieManager", "setCookie"],
  ["java.io.File", "delete"],
  ["java.net.URL", "openConnection"],
  ["java.security.KeyStore", "getKey"],
  ["java.security.MessageDigest", "digest"],
  ["java.security.SecureRandom", "nextBytes"],
  ["javax.crypto.Cipher", "doFinal"],
];

rpc.exports = createInstallExports(androidPlatform, [
  { name: "native: 1 function", hookCollections: [{ module: "libc.so", hooks: ["getppid"] }] },
  { name: "native: EVP_* of libcrypto.so", hookCollections: [{ module: "libcrypto.so", hooks: ["EVP_*"] }] },
  { name: "native: 1 function in lib*.so", hookCollections: [{ module: "lib*.so", hooks: ["JNI_OnLoad"] }] },
  { name: "java: 1 method", hookCollections: [{ javaClass: "javax.crypto.Cipher", hooks: ["getInstance"] }] },
  { name: "java: 10 methods of 10 classes", hookCollections: TEN_METHODS.map(([javaClass, method]) => ({ javaClass, hooks: [method] })) },
  { name: "java: all methods of Cipher", hookCollections: [{ javaClass: "javax.crypto.Cipher", hooks: ["*"] }] },
  {
    name: "java: all methods of android.security.keystore.*",
    hookCollections: [{ javaClass: "android.security.keystore.*", hooks: ["*"] }],
  },
  { name: "java: class pattern without a match", hookCollections: [{ javaClass: "com.example.**", hooks: ["*"] }], matchesNothing: true },
]);
