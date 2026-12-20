import Foundation
import SwiftUI
import os

// The integration tests wait for these lines of mastgTest() in the simulator's log (subsystem frooky-target).
let testLog = Logger(subsystem: "frooky-target", category: "mastgTest")

// `@objc dynamic` makes Swift call the method through objc_msgSend, so a script can replace its implementation.
@objc(MastgSelfCheck) class MastgSelfCheck: NSObject {
    @objc dynamic func isTampered() -> Bool { true }
}

struct MastgTest {
    // Functions of their own, so stack traces name them.
    @inline(never)
    static func endWithKill() {
        kill(getpid(), SIGKILL)
    }

    @inline(never)
    static func endWithExit() {
        exit(1)
    }

    static func mastgTest(completion: @escaping (String) -> Void) {
        testLog.notice("mastgTest started")
        endWithKill()
        if MastgSelfCheck().isTampered() {
            endWithExit()
        }
        let r = DemoResults(demoId: "self-terminating")
        r.add(status: .pass, message: "The app survived its checks.")
        testLog.notice("mastgTest finished")
        completion(r.toJson())
    }
}
