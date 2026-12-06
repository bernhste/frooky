import SwiftUI
import Foundation
import CommonCrypto
import CryptoKit
import LocalAuthentication
import os

// The integration tests wait for these lines of mastgTest() in the simulator's log (subsystem frooky-target): "mastgTest
// started" shows that the tap on "Start" arrived, "mastgTest finished" that every call of mastgTest() has happened.
let testLog = Logger(subsystem: "frooky-target", category: "mastgTest")

// Objective-C methods for frooky's objcClass hooks. `@objc dynamic` makes Swift call them through objc_msgSend, so
// each call runs the method's Objective-C implementation (IMP) like a call from Objective-C code. The selectors are
// in the comments.
@objc(MastgObjcTest) class MastgObjcTest: NSObject {
    // -receiveString:
    @objc dynamic func receiveString(_ value: String) -> String { value }
    // -receiveInt: (NSInteger)
    @objc dynamic func receiveInt(_ value: Int) -> Int { value }
    // -receiveBool: (BOOL)
    @objc dynamic func receiveBool(_ value: Bool) -> Bool { value }
    // -receiveDouble: (double, in a floating point register)
    @objc dynamic func receiveDouble(_ value: Double) -> Double { value }
    // -receiveData: (NSData)
    @objc dynamic func receiveData(_ value: Data) -> Data { value }
    // -receiveNumber: (NSNumber)
    @objc dynamic func receiveNumber(_ value: NSNumber) -> NSNumber { value }
    // -receiveArray: (NSArray)
    @objc dynamic func receiveArray(_ value: [String]) -> [String] { value }
    // -receiveDictionary: (NSDictionary with a nested NSArray and NSDictionary)
    @objc dynamic func receiveDictionary(_ value: [String: Any]) -> [String: Any] { value }
    // -receiveURL: (NSURL)
    @objc dynamic func receiveURL(_ value: URL) -> URL { value }
    // -receiveRect:label: a struct passed by value (CGRect), then an object
    @objc dynamic func receiveRect(_ rect: CGRect, label: String) -> String { "\(label): \(rect.width)x\(rect.height)" }
    // -receiveFlags: (NSInteger) bit flags, e.g. for `decoder: bitmask`
    @objc dynamic func receiveFlags(_ flags: Int) -> Int { flags }
    // -receiveBase64: base64 text, e.g. for `decoder: base64`
    @objc dynamic func receiveBase64(_ text: String) -> String { text }
    // -trackEvent: called with "button_click" and "sdk_flush", e.g. for argFilter
    @objc dynamic func trackEvent(_ name: String) {}
    // -fillSecret: writes an NSError into its NSError ** out parameter and returns NO
    @objc dynamic func fillSecret(_ error: NSErrorPointer) -> Bool {
        error?.pointee = NSError(domain: "org.owasp.mastestapp", code: 42, userInfo: [NSLocalizedDescriptionKey: "no secret"])
        return false
    }
    // +makeToken: a class method
    @objc dynamic class func makeToken(_ length: Int) -> String { String(repeating: "t", count: length) }
}

// A subclass that overrides one method and inherits the others, e.g. for class name wildcards (`MastgObjc*`)
@objc(MastgObjcChild) class MastgObjcChild: MastgObjcTest {
    // -receiveString: of the subclass
    @objc dynamic override func receiveString(_ value: String) -> String { value.uppercased() }
}

// A Swift class for frooky's swiftClass hooks. Its methods are in its vtable, as it isn't `final`.
class MastgSwiftService {
    let name: String

    init(name: String) { self.name = name }

    // two overloads of greet, told apart by their argument labels: greet(_:) and greet(_:times:)
    func greet(_ who: String) -> String { "Hello \(who) from \(name)" }
    func greet(_ who: String, times: Int) -> String { Array(repeating: greet(who), count: times).joined(separator: " ") }
    // authenticate(user:password:) with labeled arguments
    func authenticate(user: String, password: String) -> Bool { user == "admin" && password == "s3cr3t" }
    // returns nothing: frooky records the call when the method is entered
    func log(_ message: String) {}
    // `final`: not in the vtable, so only found by its mangled symbol
    final func token() -> String { "tkn-42" }
    // a class method, in the vtable
    class func version() -> Int { 2 }
}

// A top-level Swift enum with methods for frooky's swiftEnum hooks
enum MastgDirection: String {
    case north = "NORTH"
    case east = "EAST"
    case south = "SOUTH"
    case west = "WEST"

    // an instance method
    func turnedRight() -> MastgDirection {
        switch self {
        case .north: return .east
        case .east: return .south
        case .south: return .west
        case .west: return .north
        }
    }

    // a static method
    static func named(_ name: String) -> MastgDirection { MastgDirection(rawValue: name) ?? .north }
}

// Calls of Foundation, LocalAuthentication and CommonCrypto APIs, for the API examples in docs/examples/ios
enum MastgSystemApis {
    static func run() -> [String] {
        var results: [String] = []

        // -[NSUserDefaults setObject:forKey:] and -[NSUserDefaults stringForKey:]
        UserDefaults.standard.set("secret-token", forKey: "authToken")
        results.append(UserDefaults.standard.string(forKey: "authToken") ?? "nil")

        // -[NSData writeToFile:atomically:]
        let path = NSTemporaryDirectory() + "frooky.txt"
        let data = "frooky data".data(using: .utf8)! as NSData
        results.append(String(data.write(toFile: path, atomically: true)))

        // -[NSString writeToFile:atomically:encoding:error:]
        do {
            try ("frooky text" as NSString).write(toFile: path, atomically: false, encoding: String.Encoding.utf8.rawValue)
            results.append("written")
        } catch {
            results.append(error.localizedDescription)
        }

        // -[NSURL initWithString:]
        results.append(NSURL(string: "https://mas.owasp.org/?token=abc")?.host ?? "nil")

        // -[LAContext canEvaluatePolicy:error:], NO in the simulator without enrolled biometrics
        var error: NSError?
        results.append(String(LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)))

        // CC_SHA256 of libcommonCrypto.dylib, a native function
        let input = Array("frooky".utf8)
        var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
        CC_SHA256(input, CC_LONG(input.count), &digest)
        results.append(digest.prefix(4).map { String(format: "%02x", $0) }.joined())

        return results
    }
}

// Types nested in other types, as CryptoKit's `Insecure.MD5`: an enum used as a namespace, with a struct in it
enum MastgCrypto {
    enum Legacy {
        struct Checksum {
            // a static method of a type nested two levels deep: h = h * 31 + byte over the UTF-8 bytes, wrapping
            static func of(_ text: String) -> Int { text.utf8.reduce(0) { $0 &* 31 &+ Int($1) } }
        }
    }
}

// A struct of a floating-point and an integer field: the Swift calling convention passes it in a d and an x register
struct MastgMixed {
    let ratio: Double
    let count: Int

    // an instance method of a struct, which gets the struct as `self`
    func scaled(by factor: Int) -> Int { Int(ratio * Double(count * factor)) }
}

// Calls of Swift APIs of Apple's frameworks and of value types the Swift calling convention splits into registers.
// Each `call...` function takes no argument and returns an Int, so an agent test can call it and see the registers of
// the call it makes, as the compiler set them.
enum MastgSwiftApis {
    // a struct with a Double and an Int, passed and returned by value
    static func passMixed(_ arg: MastgMixed) -> MastgMixed { arg }

    // passMixed(MastgMixed(ratio: 0.5, count: 8)), returns 8
    static func callPassMixed() -> Int { passMixed(MastgMixed(ratio: 0.5, count: 8)).count }
    // MastgMixed(ratio: 0.5, count: 8).scaled(by: 3), returns 12
    static func callScaled() -> Int { MastgMixed(ratio: 0.5, count: 8).scaled(by: 3) }
    // Foundation.Date.init(timeIntervalSinceNow: 60), returns 60
    static func callDate() -> Int { Int(Date(timeIntervalSinceNow: 60).timeIntervalSinceNow.rounded()) }
    // Foundation.URL.init(string:), returns the length of the host "mas.owasp.org", 13
    static func callURL() -> Int { URL(string: "https://mas.owasp.org/?token=abc")?.host?.count ?? 0 }
    // CryptoKit.Insecure.MD5: init(), update(data:) with "frooky", finalize(); returns the first byte of the digest
    static func callMD5() -> Int {
        var md5 = Insecure.MD5()
        md5.update(data: Data("frooky".utf8))
        return Int(Array(md5.finalize())[0])
    }
    // CryptoKit.SymmetricKey.init(size: .bits256), returns its bit count, 256
    static func callSymmetricKey() -> Int { SymmetricKey(size: .bits256).bitCount }
    // Foundation.Data.write(to:options:) of "frooky swift" into <tmp>/frooky-swift.txt, returns 1 if written
    static func callDataWrite() -> Int {
        let url = URL(fileURLWithPath: NSTemporaryDirectory() + "frooky-swift.txt")
        return (try? Data("frooky swift".utf8).write(to: url)) != nil ? 1 : 0
    }
    // MastgCrypto.Legacy.Checksum.of("frooky")
    static func callChecksum() -> Int { MastgCrypto.Legacy.Checksum.of("frooky") }

    static func run() -> [String] {
        [callPassMixed(), callScaled(), callDate(), callURL(), callMD5(), callSymmetricKey(), callDataWrite(), callChecksum()].map { String($0) }
    }
}

struct MastgTest {

    enum Direction: String {
        case north = "NORTH"
        case south = "SOUTH"
        case east  = "EAST"
        case west  = "WEST"
    }

    // Single types
    static func passString(_ arg: String) -> String { arg }
    static func passBool(_ arg: Bool) -> Bool { arg }
    static func passInt8(_ arg: Int8) -> Int8 { arg }
    static func passInt16(_ arg: Int16) -> Int16 { arg }
    static func passInt32(_ arg: Int32) -> Int32 { arg }
    static func passInt64(_ arg: Int64) -> Int64 { arg }
    static func passFloat(_ arg: Float) -> Float { arg }
    static func passDouble(_ arg: Double) -> Double { arg }
    static func passChar(_ arg: Character) -> Character { arg }

    // Big number types
    static func passDecimalNumber(_ arg: NSDecimalNumber) -> NSDecimalNumber { arg }

    // Collections
    static func passList(_ arg: [String]) -> [String] { arg }
    static func passMap(_ arg: [String: String]) -> [String: String] { arg }
    static func passSet(_ arg: Set<String>) -> Set<String> { arg }
    static func passEnum(_ arg: Direction) -> Direction { arg }

    // Arrays
    static func passStringArray(_ arg: [String]) -> [String] { arg }
    static func passBoolArray(_ arg: [Bool]) -> [Bool] { arg }
    static func passInt8Array(_ arg: [Int8]) -> [Int8] { arg }
    static func passInt16Array(_ arg: [Int16]) -> [Int16] { arg }
    static func passInt32Array(_ arg: [Int32]) -> [Int32] { arg }
    static func passInt64Array(_ arg: [Int64]) -> [Int64] { arg }
    static func passFloatArray(_ arg: [Float]) -> [Float] { arg }
    static func passDoubleArray(_ arg: [Double]) -> [Double] { arg }
    static func passCharArray(_ arg: [Character]) -> [Character] { arg }

    static func mastgTest(completion: @escaping (String) -> Void) {
        testLog.notice("mastgTest started")
        let r = DemoResults(demoId: "basic-parameter")

        r.add(status: .pass, message: passString("Test String"))
        r.add(status: .pass, message: String(passBool(true)))
        r.add(status: .pass, message: String(passInt8(127)))
        r.add(status: .pass, message: String(passInt16(32767)))
        r.add(status: .pass, message: String(passInt32(2_147_483_647)))
        r.add(status: .pass, message: String(passInt64(9_223_372_036_854_775_807)))
        r.add(status: .pass, message: String(passFloat(3.14)))
        r.add(status: .pass, message: String(passDouble(3.141592653589793)))
        r.add(status: .pass, message: String(passChar("A")))

        r.add(status: .pass, message: passStringArray(["a", "b", "c"]).joined(separator: ", "))
        r.add(status: .pass, message: passBoolArray([true, false]).map { String($0) }.joined(separator: ", "))
        r.add(status: .pass, message: passInt8Array([1, 2, 3]).map { String($0) }.joined(separator: ", "))
        r.add(status: .pass, message: passInt16Array([1, 2, 3]).map { String($0) }.joined(separator: ", "))
        r.add(status: .pass, message: passInt32Array([1, 2, 3]).map { String($0) }.joined(separator: ", "))
        r.add(status: .pass, message: passInt64Array([1, 2, 3]).map { String($0) }.joined(separator: ", "))
        r.add(status: .pass, message: passFloatArray([1.1, 2.2]).map { String($0) }.joined(separator: ", "))
        r.add(status: .pass, message: passDoubleArray([1.1, 2.2]).map { String($0) }.joined(separator: ", "))
        r.add(status: .pass, message: passCharArray(["x", "y", "z"]).map { String($0) }.joined(separator: ", "))

        r.add(status: .pass, message: passDecimalNumber(NSDecimalNumber(string: "3.141592653589793238462643383")).stringValue)
        r.add(status: .pass, message: passList(["a", "b", "c"]).description)
        r.add(status: .pass, message: passMap(["key": "value"]).description)
        r.add(status: .pass, message: passSet(["a", "b", "c"]).sorted().description)
        r.add(status: .pass, message: passEnum(.north).rawValue)

        // Objective-C methods, called through objc_msgSend
        let objc = MastgObjcTest()
        r.add(status: .pass, message: objc.receiveString("Welcome OWASP MASCon"))
        r.add(status: .pass, message: String(objc.receiveInt(2_147_483_647)))
        r.add(status: .pass, message: String(objc.receiveBool(true)))
        r.add(status: .pass, message: String(objc.receiveDouble(3.141592653589793)))
        r.add(status: .pass, message: objc.receiveData(Data("frooky".utf8)).base64EncodedString())
        r.add(status: .pass, message: objc.receiveNumber(NSNumber(value: 9_007_199_254_740_993 as Int64)).stringValue)
        r.add(status: .pass, message: objc.receiveArray(["alpha", "beta", "gamma"]).joined(separator: ", "))
        r.add(status: .pass, message: objc.receiveDictionary(["user": "admin", "roles": ["read", "write"], "limits": ["max": 3]]).description)
        r.add(status: .pass, message: objc.receiveURL(URL(string: "https://mas.owasp.org/MASTG/")!).absoluteString)
        r.add(status: .pass, message: objc.receiveRect(CGRect(x: 1, y: 2, width: 3, height: 4), label: "rect"))
        r.add(status: .pass, message: String(objc.receiveFlags(0b101)))
        r.add(status: .pass, message: objc.receiveBase64("ZnJvb2t5"))
        objc.trackEvent("button_click")
        objc.trackEvent("sdk_flush")
        var secretError: NSError?
        r.add(status: .pass, message: String(objc.fillSecret(&secretError)) + " " + (secretError?.localizedDescription ?? "nil"))
        r.add(status: .pass, message: MastgObjcTest.makeToken(8))
        r.add(status: .pass, message: MastgObjcChild().receiveString("child"))

        // Swift class and enum methods
        let service = MastgSwiftService(name: "frooky")
        r.add(status: .pass, message: service.greet("MAS"))
        r.add(status: .pass, message: service.greet("MAS", times: 2))
        r.add(status: .pass, message: String(service.authenticate(user: "admin", password: "s3cr3t")))
        service.log("logged in")
        r.add(status: .pass, message: service.token())
        r.add(status: .pass, message: String(MastgSwiftService.version()))
        r.add(status: .pass, message: MastgDirection.named("SOUTH").turnedRight().rawValue)

        // system APIs
        r.add(status: .pass, message: MastgSystemApis.run().joined(separator: ", "))

        // Swift APIs of Apple's frameworks, nested types and value types split into registers
        r.add(status: .pass, message: MastgSwiftApis.run().joined(separator: ", "))

        testLog.notice("mastgTest finished")
        completion(r.toJson())
    }
}
