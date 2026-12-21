import SwiftUI
import Foundation
import CommonCrypto
import CryptoKit
import LocalAuthentication
import MastgSDK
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
    // two overloads of format(_:) with the same argument label, told apart by the argument's type only
    func format(_ value: Int) -> String { "#\(value)" }
    func format(_ value: String) -> String { "'\(value)'" }
    // authenticate(user:password:) with labeled arguments
    func authenticate(user: String, password: String) -> Bool { user == "admin" && password == "s3cr3t" }
    // `final`: not in the vtable, so only found by its mangled symbol
    final func token() -> String { "tkn-42" }
    // a class method, in the vtable
    class func version() -> Int { 2 }
}

// A Swift class with an Objective-C method, as an app has for a selector: `@objc` without `dynamic`. The Objective-C
// runtime names the class by its mangled name, _TtC10MASTestApp12MastgSession, also in a stripped build.
// NotificationCenter calls didLogIn(_:) through objc_msgSend, which runs its Objective-C implementation; Swift code
// calls its Swift implementation directly.
class MastgSession: NSObject {
    static let loginNotification = Notification.Name("MastgSessionDidLogIn")
    private(set) var logins = 0

    @objc func didLogIn(_ notification: Notification) { logins += 1 }
}

// A function of the app for frooky's native hooks by offset: in a stripped build its machine code has no symbol.
// @inline(never) and @_optimize(none) keep it a function of its own that takes the Int in x0 and returns the Bool in w0.
enum MastgLicense {
    @inline(never) @_optimize(none)
    static func isValid(_ code: Int) -> Bool { code % 97 == 1 }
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
struct MastgMixed: Equatable {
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
    // CryptoKit.HMAC<SHA256>.authenticationCode(for:using:) of "frooky" with a key of 32 bytes 0x01, generic over its
    // hash function and its data; returns the first byte of the code, 202 (0xCA)
    static func callHMAC() -> Int {
        let key = SymmetricKey(data: Data(repeating: 1, count: 32))
        return Int(Array(HMAC<SHA256>.authenticationCode(for: Data("frooky".utf8), using: key))[0])
    }
    // An API request with a key in its query and a token in a header: URLComponents.init(string:)
    // "https://mas.owasp.org/api", URLQueryItem.init(name: "api_key", value: "s3cr3t"),
    // URLRequest.init(url:cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30) and
    // URLRequest.setValue("Bearer frooky-token", forHTTPHeaderField: "Authorization"); returns the timeout, 30
    static func callURLRequest() -> Int {
        guard var components = URLComponents(string: "https://mas.owasp.org/api") else { return 0 }
        components.queryItems = [URLQueryItem(name: "api_key", value: "s3cr3t")]
        guard let url = components.url else { return 0 }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        request.setValue("Bearer frooky-token", forHTTPHeaderField: "Authorization")
        return Int(request.timeoutInterval)
    }
    // URL.appendingPathComponent("frooky-secret.key") of the temporary directory; returns the length of the name, 17
    static func callAppendPath() -> Int {
        URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("frooky-secret.key").lastPathComponent.count
    }
    // URL.appendingPathComponent("keys", isDirectory: true), the overload with another label; returns the length of the
    // name, 4
    static func callAppendDirectory() -> Int {
        URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("keys", isDirectory: true).lastPathComponent.count
    }
    // Data.init(contentsOf:options:) of <tmp>/frooky-read.txt, which holds "frooky file"; returns its length, 11
    static func callReadFile() -> Int {
        let path = NSTemporaryDirectory() + "frooky-read.txt"
        FileManager.default.createFile(atPath: path, contents: Data("frooky file".utf8))
        return (try? Data(contentsOf: URL(fileURLWithPath: path)))?.count ?? 0
    }
    // Data.init(base64Encoded: "ZnJvb2t5"), the bytes of "frooky"; returns their count, 6
    static func callBase64() -> Int { Data(base64Encoded: "ZnJvb2t5")?.count ?? 0 }
    // Data.init(base64Encoded:) of the Data "ZnJvb2t5", the overload with the same labels for a Data instead of a String;
    // returns the count of the decoded bytes, 6
    static func callBase64Data() -> Int { Data(base64Encoded: Data("ZnJvb2t5".utf8))?.count ?? 0 }
    // Data.init(contentsOf:options:) of <tmp>/frooky-missing.txt, which doesn't exist, so it throws; returns 1 if it threw
    static func callReadMissingFile() -> Int {
        (try? Data(contentsOf: URL(fileURLWithPath: NSTemporaryDirectory() + "frooky-missing.txt"))) == nil ? 1 : 0
    }
    // JSONEncoder.init() and encode(_:) of ["user": "admin", "token": "frooky-token"] with sorted keys, a class of
    // Foundation and a generic method; returns the length of {"token":"frooky-token","user":"admin"}, 39
    static func callJSONEncoder() -> Int {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return (try? encoder.encode(["user": "admin", "token": "frooky-token"]))?.count ?? 0
    }
    // MastgSession.didLogIn(_:) through NotificationCenter, with userInfo ["user": "admin"], and once from Swift, with
    // ["user": "swift"]; returns the number of logins, 2
    static func callSession() -> Int {
        let session = MastgSession()
        let center = NotificationCenter.default
        center.addObserver(session, selector: #selector(MastgSession.didLogIn(_:)), name: MastgSession.loginNotification, object: nil)
        center.post(name: MastgSession.loginNotification, object: nil, userInfo: ["user": "admin"])
        center.removeObserver(session)
        session.didLogIn(Notification(name: MastgSession.loginNotification, object: nil, userInfo: ["user": "swift"]))
        return session.logins
    }
    // MastgAnalytics.init(apiKey: "frooky-api-key") and track(event: "login", properties: ["user": "admin"]) of the
    // MastgSDK framework; returns 1 if the event was queued
    static func callAnalytics() -> Int {
        MastgAnalytics(apiKey: "frooky-api-key").track(event: "login", properties: ["user": "admin"]) ? 1 : 0
    }
    // MastgTokenVault.store(token: "frooky-token", account: "admin") of the MastgSDK framework; returns the length of
    // the key it returns, "vault/admin/12", 14
    static func callTokenVault() -> Int { MastgTokenVault.store(token: "frooky-token", account: "admin").count }
    // MastgLicense.isValid(9701), 9701 % 97 == 1; returns 1 if valid
    static func callLicense() -> Int { MastgLicense.isValid(9701) ? 1 : 0 }
    // UUID.init(uuidString:); returns the length of its string, 36
    static func callUUID() -> Int { UUID(uuidString: "E621E1F8-C36C-495A-93FC-0C247A3E6E5F")?.uuidString.count ?? 0 }
    // AES.GCM.open(_:using:) of "frooky secret", sealed with a key of 32 bytes 0x02; returns the plaintext's length, 13
    static func callAESGCMOpen() -> Int {
        let key = SymmetricKey(data: Data(repeating: 2, count: 32))
        guard let box = try? AES.GCM.seal(Data("frooky secret".utf8), using: key) else { return 0 }
        return (try? AES.GCM.open(box, using: key))?.count ?? 0
    }
    // Data.base64EncodedString(options:) of "frooky key" with the options lineLength64Characters (1) and
    // endLineWithLineFeed (32), 33, which don't change a string this short: "ZnJvb2t5IGtleQ=="; returns its length, 16
    static func callBase64Encode() -> Int {
        Data("frooky key".utf8).base64EncodedString(options: [.lineLength64Characters, .endLineWithLineFeed]).count
    }

    // Calendar.date(byAdding: .day, value: 7, to: 2001-01-01) of the Gregorian calendar: a Swift enum of Foundation that
    // isn't @frozen, an Int, a Date and a Bool, with self by address. Neither type is in frooky or its ABI probe: frooky
    // lays them out by their metadata alone. Returns the days since 2001-01-01, 7
    static func callCalendarAdd() -> Int {
        let calendar = Calendar(identifier: .gregorian)
        guard let date = calendar.date(byAdding: .day, value: 7, to: Date(timeIntervalSinceReferenceDate: 0)) else { return 0 }
        return Int(date.timeIntervalSinceReferenceDate / 86_400)
    }
    // Calendar.range(of: .day, in: .month, for: 2001-01-01) of the Gregorian calendar: the days of January, 1..<32, a
    // Range<Int>, a struct of the standard library that is @frozen, returned as an Optional. Returns its count, 31
    static func callCalendarRange() -> Int {
        Calendar(identifier: .gregorian).range(of: .day, in: .month, for: Date(timeIntervalSinceReferenceDate: 0))?.count ?? 0
    }
    // TimeZone.init(identifier: "Europe/Zurich"); returns its offset from GMT on 2001-01-01 in seconds, 3600
    static func callTimeZone() -> Int {
        TimeZone(identifier: "Europe/Zurich")?.secondsFromGMT(for: Date(timeIntervalSinceReferenceDate: 0)) ?? 0
    }

    static func run() -> [String] {
        [
            callCalendarAdd(), callCalendarRange(), callTimeZone(),
            callPassMixed(), callScaled(), callDate(), callURL(), callMD5(), callSymmetricKey(), callDataWrite(), callChecksum(), callHMAC(),
            callURLRequest(), callAppendPath(), callReadFile(), callBase64(), callUUID(), callAESGCMOpen(), callBase64Encode(),
            callAppendDirectory(), callBase64Data(), callReadMissingFile(), callJSONEncoder(), callSession(), callAnalytics(),
            callTokenVault(), callLicense(),
        ].map { String($0) }
    }
}

// The types of the type catalog of the Swift ABI probe, see MastgAbiCatalog
struct MastgTwoInts: Equatable { let a: Int; let b: Int }
struct MastgFourInts: Equatable { let a: Int; let b: Int; let c: Int; let d: Int }
struct MastgFiveInts: Equatable { let a: Int; let b: Int; let c: Int; let d: Int; let e: Int }
enum MastgColor { case red, green, blue }
enum MastgPayload: Equatable { case number(Int), ratio(Double), pair(Int, Int) }
protocol MastgShape { func area() -> Int }
struct MastgSquare: MastgShape, Equatable {
    let side: Int
    func area() -> Int { side &* side }
}
protocol MastgNamed: AnyObject { var value: Int { get } }
final class MastgBox: MastgNamed {
    let value: Int
    init(value: Int) { self.value = value }
    // an instance method of a class, whose instance is self
    func echo(_ a: Int) -> Int { a }
}
struct MastgAbiError: Error {}
// two Int32 in one 8-byte chunk, which the calling convention merges into one x register
struct MastgPair32: Equatable { let a: Int32; let b: Int32 }
// a Bool and an Int8 merged into one x register, a Float in an s register
struct MastgFlags: Equatable { let on: Bool; let level: Int8; let ratio: Float }
// a struct in a struct, and a String: four parts, a d and three x registers
struct MastgLabeled: Equatable { let mixed: MastgMixed; let name: String }

// The type catalog of the Swift ABI probe (frooky/agent/probes/ios, docs/swift-abi.md): one `pass...` function per
// kind of value and order of parameters, which returns what it got. Each `call...` function calls one with markers,
// values whose bits the probe looks for in the registers and memory of the call, and returns 1 if the values came back
// unchanged. mastgTest() doesn't call them.
enum MastgAbiCatalog {
    // the markers: Ints 0x0A0A0A0A0A0A0A01 to ...09, Doubles 1.5 to 9.5
    static func int(_ k: Int) -> Int { 0x0A0A_0A0A_0A0A_0A00 | k }
    static func double(_ k: Int) -> Double { Double(k) + 0.5 }

    static func passInt(_ a: Int) -> Int { a }
    static func passInt8(_ a: Int8) -> Int8 { a }
    static func passInt32(_ a: Int32) -> Int32 { a }
    static func passInt16(_ a: Int16) -> Int16 { a }
    static func passInt64(_ a: Int64) -> Int64 { a }
    static func passUInt(_ a: UInt) -> UInt { a }
    static func passUInt8(_ a: UInt8) -> UInt8 { a }
    static func passBool(_ a: Bool) -> Bool { a }
    static func passDouble(_ a: Double) -> Double { a }
    static func passFloat(_ a: Float) -> Float { a }
    static func passString(_ a: String) -> String { a }
    static func passCharacter(_ a: Character) -> Character { a }
    static func passOptionalInt(_ a: Int?) -> Int? { a }
    static func passOptionalDouble(_ a: Double?) -> Double? { a }
    static func passOptionalString(_ a: String?) -> String? { a }
    static func passOptionalBox(_ a: MastgBox?) -> MastgBox? { a }
    static func passOptionalData(_ a: Data?) -> Data? { a }
    static func passColor(_ a: MastgColor) -> MastgColor { a }
    static func passPayload(_ a: MastgPayload) -> MastgPayload { a }
    static func passTuple(_ a: (Int, Double)) -> (Int, Double) { a }
    static func passFourInts(_ a: MastgFourInts) -> MastgFourInts { a }
    static func passFiveInts(_ a: MastgFiveInts) -> MastgFiveInts { a }
    static func passArray(_ a: [Int]) -> [Int] { a }
    static func passSet(_ a: Set<Int>) -> Set<Int> { a }
    static func passDictionary(_ a: [Int: Int]) -> [Int: Int] { a }
    static func passBox(_ a: MastgBox) -> MastgBox { a }
    static func passClosure(_ f: (Int) -> Int) -> Int { f(41) }
    static func passGeneric<T>(_ a: T) -> T { a }
    // generic parameters with a protocol constraint, as CryptoKit's `<D: DataProtocol>`
    static func passHashable<T: Hashable>(_ a: T) -> T { a }
    static func passDataProtocol<D: DataProtocol>(_ a: D) -> D { a }
    // existentials: of a protocol, and of a class-only protocol
    static func passExistential(_ a: any MastgShape) -> any MastgShape { a }
    static func passClassExistential(_ a: any MastgNamed) -> any MastgNamed { a }
    static func passInout(_ a: inout Int) -> Int { a }
    // an inout argument the function changes: int(1) becomes int(2)
    static func passInoutIncrement(_ a: inout Int) { a += 1 }
    static func passPair32(_ a: MastgPair32) -> MastgPair32 { a }
    static func passFlags(_ a: MastgFlags) -> MastgFlags { a }
    static func passLabeled(_ a: MastgLabeled) -> MastgLabeled { a }
    static func passOptionalInt32(_ a: Int32?) -> Int32? { a }
    static func passOptionalMixed(_ a: MastgMixed?) -> MastgMixed? { a }
    static func passOptionalColor(_ a: MastgColor?) -> MastgColor? { a }
    // Foundation's Data and Date are @frozen, passed in registers; URL isn't, passed by address
    static func passData(_ a: Data) -> Data { a }
    static func passDate(_ a: Date) -> Date { a }
    static func passURL(_ a: URL) -> URL { a }
    static func passStringArray(_ a: [String]) -> [String] { a }
    static func passThrowing(_ a: Int, fail: Bool) throws -> Int {
        if fail { throw MastgAbiError() }
        return a
    }
    // suspends, so it completes when it resumes, not when it first returns to its caller
    static func passAsync(_ a: Int) async -> Int {
        try? await Task.sleep(nanoseconds: 1_000_000)
        return a
    }
    static func passAsyncThrowing(_ a: Int, fail: Bool) async throws -> Int {
        try await Task.sleep(nanoseconds: 1_000_000)
        if fail { throw MastgAbiError() }
        return a
    }
    // results in memory, of a generic type, and in d0
    static func passAsyncFiveInts(_ a: MastgFiveInts) async -> MastgFiveInts { await Task.yield(); return a }
    static func passAsyncGeneric<T>(_ a: T) async -> T { await Task.yield(); return a }
    static func passAsyncDouble(_ a: Double) async -> Double { await Task.yield(); return a }
    static func passAsyncImmediate(_ a: Int) async -> Int { a }
    static func passAsyncNested(_ a: Int) async -> Int { await passAsyncImmediate(a) }
    static func passAsyncIndex(_ a: Int) async -> Int {
        try? await Task.sleep(nanoseconds: 1_000_000)
        return a
    }
    // the same kinds of parameters in other orders
    static func passIntDoubleInt(_ a: Int, _ b: Double, _ c: Int) -> Int { c }
    static func passDoubleIntInt(_ a: Double, _ b: Int, _ c: Int) -> Int { c }
    static func passBoolStringDouble(_ a: Bool, _ b: String, _ c: Double) -> Double { c }
    // more parameters than argument registers
    static func passNineInts(_ a: Int, _ b: Int, _ c: Int, _ d: Int, _ e: Int, _ f: Int, _ g: Int, _ h: Int, _ i: Int) -> Int { i }
    static func passNineDoubles(_ a: Double, _ b: Double, _ c: Double, _ d: Double, _ e: Double, _ f: Double, _ g: Double, _ h: Double, _ i: Double) -> Double { i }
    // a struct of two Ints after seven Ints, with one x register left
    static func passSevenIntsAndPair(_ a: Int, _ b: Int, _ c: Int, _ d: Int, _ e: Int, _ f: Int, _ g: Int, _ p: MastgTwoInts) -> Int { p.b }

    static func callInt() -> Int { passInt(int(1)) == int(1) ? 1 : 0 }
    static func callInt8() -> Int { passInt8(-2) == -2 ? 1 : 0 }
    static func callInt32() -> Int { passInt32(-3) == -3 ? 1 : 0 }
    static func callInt16() -> Int { passInt16(-4) == -4 ? 1 : 0 }
    static func callInt64() -> Int { passInt64(Int64(int(1))) == Int64(int(1)) ? 1 : 0 }
    static func callUInt() -> Int { passUInt(0x8A0A_0A0A_0A0A_0A01) == 0x8A0A_0A0A_0A0A_0A01 ? 1 : 0 }
    static func callUInt8() -> Int { passUInt8(250) == 250 ? 1 : 0 }
    static func callBool() -> Int { passBool(true) ? 1 : 0 }
    static func callDouble() -> Int { passDouble(double(1)) == double(1) ? 1 : 0 }
    static func callFloat() -> Int { passFloat(2.5) == 2.5 ? 1 : 0 }
    static func callString() -> Int { passString("frooky") == "frooky" ? 1 : 0 }
    static func callCharacter() -> Int { passCharacter("A") == "A" ? 1 : 0 }
    static func callOptionalInt() -> Int { passOptionalInt(int(1)) == int(1) ? 1 : 0 }
    static func callOptionalIntNone() -> Int { passOptionalInt(nil) == nil ? 1 : 0 }
    static func callOptionalDouble() -> Int { passOptionalDouble(double(1)) == double(1) ? 1 : 0 }
    static func callOptionalDoubleNone() -> Int { passOptionalDouble(nil) == nil ? 1 : 0 }
    static func callOptionalString() -> Int { passOptionalString("frooky") == "frooky" ? 1 : 0 }
    static func callOptionalStringNone() -> Int { passOptionalString(nil) == nil ? 1 : 0 }
    static func callOptionalBox() -> Int {
        let box = MastgBox(value: int(1))
        return passOptionalBox(box) === box ? 1 : 0
    }
    static func callOptionalBoxNone() -> Int { passOptionalBox(nil) == nil ? 1 : 0 }
    static func callOptionalData() -> Int { passOptionalData(Data("frooky".utf8)) == Data("frooky".utf8) ? 1 : 0 }
    static func callOptionalDataNone() -> Int { passOptionalData(nil) == nil ? 1 : 0 }
    static func callColor() -> Int { passColor(.blue) == .blue ? 1 : 0 }
    static func callPayloadRatio() -> Int { passPayload(.ratio(double(1))) == .ratio(double(1)) ? 1 : 0 }
    static func callPayloadPair() -> Int { passPayload(.pair(int(1), int(2))) == .pair(int(1), int(2)) ? 1 : 0 }
    static func callTuple() -> Int { passTuple((int(1), double(1))) == (int(1), double(1)) ? 1 : 0 }
    static func callFourInts() -> Int {
        let value = MastgFourInts(a: int(1), b: int(2), c: int(3), d: int(4))
        return passFourInts(value) == value ? 1 : 0
    }
    static func callFiveInts() -> Int {
        let value = MastgFiveInts(a: int(1), b: int(2), c: int(3), d: int(4), e: int(5))
        return passFiveInts(value) == value ? 1 : 0
    }
    static func callArray() -> Int { passArray([int(1), int(2)]) == [int(1), int(2)] ? 1 : 0 }
    static func callSet() -> Int { passSet([int(1), int(2)]) == [int(1), int(2)] ? 1 : 0 }
    static func callDictionary() -> Int { passDictionary([int(1): int(2)]) == [int(1): int(2)] ? 1 : 0 }
    static func callBox() -> Int {
        let box = MastgBox(value: int(1))
        return passBox(box) === box ? 1 : 0
    }
    static func callClosure() -> Int { passClosure({ $0 + 1 }) == 42 ? 1 : 0 }
    static func callGeneric() -> Int { passGeneric(int(1)) == int(1) ? 1 : 0 }
    static func callHashable() -> Int { passHashable(int(1)) == int(1) ? 1 : 0 }
    static func callDataProtocol() -> Int { passDataProtocol(Data("frooky".utf8)) == Data("frooky".utf8) ? 1 : 0 }
    static func callExistential() -> Int {
        let square = MastgSquare(side: int(1))
        return (passExistential(square) as? MastgSquare) == square ? 1 : 0
    }
    static func callClassExistential() -> Int {
        let box = MastgBox(value: int(2))
        return passClassExistential(box) === box ? 1 : 0
    }
    static func callInout() -> Int {
        var value = int(1)
        return passInout(&value) == int(1) ? 1 : 0
    }
    static func callInoutIncrement() -> Int {
        var value = int(1)
        passInoutIncrement(&value)
        return value == int(2) ? 1 : 0
    }
    static func callPair32() -> Int { passPair32(MastgPair32(a: -3, b: 7)) == MastgPair32(a: -3, b: 7) ? 1 : 0 }
    static func callFlags() -> Int {
        let value = MastgFlags(on: true, level: -2, ratio: 2.5)
        return passFlags(value) == value ? 1 : 0
    }
    static func callLabeled() -> Int {
        let value = MastgLabeled(mixed: MastgMixed(ratio: double(1), count: int(1)), name: "frooky")
        return passLabeled(value) == value ? 1 : 0
    }
    static func callOptionalInt32() -> Int { passOptionalInt32(-3) == -3 ? 1 : 0 }
    static func callOptionalInt32None() -> Int { passOptionalInt32(nil) == nil ? 1 : 0 }
    static func callOptionalMixed() -> Int {
        let value = MastgMixed(ratio: double(1), count: int(1))
        return passOptionalMixed(value) == value ? 1 : 0
    }
    static func callOptionalMixedNone() -> Int { passOptionalMixed(nil) == nil ? 1 : 0 }
    static func callOptionalColor() -> Int { passOptionalColor(.blue) == .blue ? 1 : 0 }
    static func callOptionalColorNone() -> Int { passOptionalColor(nil) == nil ? 1 : 0 }
    static func callData() -> Int { passData(Data("frooky".utf8)) == Data("frooky".utf8) ? 1 : 0 }
    // 2001-01-01T00:00:01.5Z, double(1) seconds after the reference date of Date
    static func callPassDate() -> Int { passDate(Date(timeIntervalSinceReferenceDate: double(1))) == Date(timeIntervalSinceReferenceDate: double(1)) ? 1 : 0 }
    static func callPassURL() -> Int {
        let url = URL(string: "https://mas.owasp.org/MASTG/")!
        return passURL(url) == url ? 1 : 0
    }
    static func callStringArray() -> Int { passStringArray(["a", "frooky"]) == ["a", "frooky"] ? 1 : 0 }
    static func callBoxEcho() -> Int { MastgBox(value: int(2)).echo(int(1)) == int(1) ? 1 : 0 }
    static func callThrowingReturns() -> Int { (try? passThrowing(int(1), fail: false)) == int(1) ? 1 : 0 }
    static func callThrowingThrows() -> Int { (try? passThrowing(int(1), fail: true)) == nil ? 1 : 0 }
    // starts passAsync and returns at once: its event comes when it completes
    static func callAsync() -> Int {
        Task { _ = await passAsync(int(1)) }
        return 1
    }
    static func callAsyncThrowingReturns() -> Int {
        Task { _ = try? await passAsyncThrowing(int(1), fail: false) }
        return 1
    }
    static func callAsyncThrowingThrows() -> Int {
        Task { _ = try? await passAsyncThrowing(int(1), fail: true) }
        return 1
    }
    static func callAsyncFiveInts() -> Int {
        Task { _ = await passAsyncFiveInts(MastgFiveInts(a: int(1), b: int(2), c: int(3), d: int(4), e: int(5))) }
        return 1
    }
    static func callAsyncGeneric() -> Int {
        Task { _ = await passAsyncGeneric(int(1)) }
        return 1
    }
    static func callAsyncDouble() -> Int {
        Task { _ = await passAsyncDouble(double(1)) }
        return 1
    }
    static func callAsyncImmediate() -> Int {
        Task { _ = await passAsyncImmediate(int(1)) }
        return 1
    }
    static func callAsyncNested() -> Int {
        Task { _ = await passAsyncNested(int(1)) }
        return 1
    }
    // 100 calls at once, with 0 to 99
    static func callAsyncMany() -> Int {
        for index in 0..<100 { Task { _ = await passAsyncIndex(index) } }
        return 1
    }
    static func callIntDoubleInt() -> Int { passIntDoubleInt(int(1), double(1), int(2)) == int(2) ? 1 : 0 }
    static func callDoubleIntInt() -> Int { passDoubleIntInt(double(1), int(1), int(2)) == int(2) ? 1 : 0 }
    static func callBoolStringDouble() -> Int { passBoolStringDouble(true, "frooky", double(1)) == double(1) ? 1 : 0 }
    static func callNineInts() -> Int {
        passNineInts(int(1), int(2), int(3), int(4), int(5), int(6), int(7), int(8), int(9)) == int(9) ? 1 : 0
    }
    static func callNineDoubles() -> Int {
        passNineDoubles(double(1), double(2), double(3), double(4), double(5), double(6), double(7), double(8), double(9)) == double(9) ? 1 : 0
    }
    static func callSevenIntsAndPair() -> Int {
        passSevenIntsAndPair(int(1), int(2), int(3), int(4), int(5), int(6), int(7), MastgTwoInts(a: int(8), b: int(9))) == int(9) ? 1 : 0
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

    // Swift language features that no Swift API of Apple's frameworks shows: Apple's APIs show optionals, generics and
    // errors
    static func increment(_ counter: inout Int) { counter += 1 }
    static func echoUser(_ user: (name: String, isAdmin: Bool)) -> (name: String, isAdmin: Bool) { user }
    static func transform(_ value: Int, with f: (Int) -> Int) -> Int { f(value) }
    static func area(of shape: any MastgShape) -> Int { shape.area() }
    static func fetchToken(user: String) async -> String {
        try? await Task.sleep(nanoseconds: 10_000_000)
        return "token-" + user
    }

    // Not called by mastgTest(), for frooky's agent tests of Swift values. Values that frida-swift-bridge can't write
    // from JS: a decoder test calls one through the bridge and decodes the value it returns.
    static func textData() -> Data { Data("frooky".utf8) }
    static func binaryData() -> Data { Data([0x00, 0xFF, 0x41]) }
    static func base64Data() -> Data { Data("ZnJvb2t5".utf8) }
    static func url() -> URL { URL(string: "https://mas.owasp.org/MASTG/")! }
    static func intSet() -> Set<Int> { [7] }
    static func dictionary() -> [String: Int] { ["port": 8080] }
    static func box() -> MastgBox { MastgBox(value: 7) }

    // Callers for the Swift hook tests, like the `call...` functions of MastgAbiCatalog: each calls one function above
    // with the values below, so that the hook sees a call from Swift code, and returns 1 if they came back unchanged.
    static func callChar() -> Int { passChar("é") == "é" ? 1 : 0 }
    static func callDecimalNumber() -> Int {
        let value = NSDecimalNumber(string: "3.141592653589793238462643383")
        return passDecimalNumber(value) == value ? 1 : 0
    }
    static func callList() -> Int { passList(["a", "b", "c"]) == ["a", "b", "c"] ? 1 : 0 }
    static func callMap() -> Int { passMap(["key": "value"]) == ["key": "value"] ? 1 : 0 }
    static func callSet() -> Int { passSet(["a"]) == ["a"] ? 1 : 0 }
    static func callEnum() -> Int { passEnum(.north) == .north ? 1 : 0 }
    static func callBoolArray() -> Int { passBoolArray([true, false]) == [true, false] ? 1 : 0 }
    static func callInt8Array() -> Int { passInt8Array([-2, .max]) == [-2, .max] ? 1 : 0 }
    static func callInt16Array() -> Int { passInt16Array([-4, .max]) == [-4, .max] ? 1 : 0 }
    static func callInt32Array() -> Int { passInt32Array([-3, .max]) == [-3, .max] ? 1 : 0 }
    static func callInt64Array() -> Int { passInt64Array([-1, .max]) == [-1, .max] ? 1 : 0 }
    static func callFloatArray() -> Int { passFloatArray([2.5, -0.5]) == [2.5, -0.5] ? 1 : 0 }
    static func callDoubleArray() -> Int { passDoubleArray([1.5, -2.25]) == [1.5, -2.25] ? 1 : 0 }
    static func callCharArray() -> Int { passCharArray(["x", "é"]) == ["x", "é"] ? 1 : 0 }
    static func callEchoUser() -> Int {
        let user = echoUser((name: "admin", isAdmin: true))
        return user.name == "admin" && user.isAdmin ? 1 : 0
    }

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
        r.add(status: .pass, message: service.format(7))
        r.add(status: .pass, message: service.format("seven"))
        r.add(status: .pass, message: String(service.authenticate(user: "admin", password: "s3cr3t")))
        r.add(status: .pass, message: service.token())
        r.add(status: .pass, message: String(MastgSwiftService.version()))
        r.add(status: .pass, message: MastgDirection.named("SOUTH").turnedRight().rawValue)

        // system APIs
        r.add(status: .pass, message: MastgSystemApis.run().joined(separator: ", "))

        // Swift APIs of Apple's frameworks and of the MastgSDK framework, nested types, value types split into registers,
        // an Objective-C method of a Swift class and a function for a native hook by offset
        r.add(status: .pass, message: MastgSwiftApis.run().joined(separator: ", "))

        // Swift language features
        var counter = 41
        increment(&counter)
        r.add(status: .pass, message: String(counter))
        r.add(status: .pass, message: echoUser((name: "admin", isAdmin: true)).name)
        r.add(status: .pass, message: String(transform(21, with: { $0 * 2 })))
        r.add(status: .pass, message: String(area(of: MastgSquare(side: 3))))

        // An async method: mastgTest() finishes once it has completed. nonisolated(unsafe) lets the Task capture the
        // results and the completion, which aren't Sendable, under Swift 6's strict concurrency checking.
        nonisolated(unsafe) let results = r
        nonisolated(unsafe) let done = completion
        Task {
            results.add(status: .pass, message: await fetchToken(user: "admin"))
            testLog.notice("mastgTest finished")
            await MainActor.run { done(results.toJson()) }
        }
    }
}

// The benchmarks (frooky/agent/benchmarks/) hook these functions with more and more features. Each works for 1 us, so that
// the time of a hook can be compared with that of a function. The system wakes up a sleeping thread much later than that.
// mastgTest() doesn't call them.
enum MastgBenchmark {
    static func work() {
        let end = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + 1000
        while clock_gettime_nsec_np(CLOCK_UPTIME_RAW) < end {}
    }

    @inline(never) static func receive(_ flag: Bool, _ text: String, _ ratio: Double) -> Double {
        work()
        return ratio
    }

    // Returns 1 like the `call...` functions of MastgAbiCatalog: lfind(), which calls it in a loop, stops at 0.
    static func callReceive() -> Int { receive(true, "frooky", 1.5) == 1.5 ? 1 : 0 }
}

// A C function for native hooks, and the implementation of the Objective-C method that the benchmarks add.
@_cdecl("receive_request") func receiveRequest(_ number: Int32, _ address: UnsafeRawPointer?, _ buffer: UnsafeMutableRawPointer?) -> Int32 {
    MastgBenchmark.work()
    return number
}
