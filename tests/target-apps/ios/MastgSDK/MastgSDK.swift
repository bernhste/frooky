import Foundation

// A third-party SDK as apps embed one: a dynamic framework built for distribution (library evolution) whose binary
// keeps only its exported symbols, those of its public API. An app's Release build strips the app's own symbols, not
// those a framework exports.
public final class MastgAnalytics {
    public let apiKey: String

    public init(apiKey: String) { self.apiKey = apiKey }

    // Returns true once the event is queued.
    public func track(event: String, properties: [String: String]) -> Bool {
        !payload(event: event, properties: properties).isEmpty
    }

    // Internal: its symbol isn't exported, so the framework's binary doesn't keep it.
    func payload(event: String, properties: [String: String]) -> String {
        ([event] + properties.keys.sorted().map { "\($0)=\(properties[$0] ?? "")" } + ["key=\(apiKey)"]).joined(separator: "&")
    }
}

public enum MastgTokenVault {
    // Returns the key the token is stored under.
    public static func store(token: String, account: String) -> String { "vault/\(account)/\(token.count)" }
}
