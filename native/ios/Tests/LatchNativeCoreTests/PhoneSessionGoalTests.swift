import XCTest
@testable import LatchNativeCore

final class PhoneSessionGoalTests: XCTestCase {
    private func goal(_ status: String, commands: String = #"{"pause":"/goal pause","resume":"/goal resume","clear":"/goal clear"}"#) throws -> PhoneSessionGoal? {
        PhoneSessionGoal(try JSONDecoder().decode(NativeJSON.self, from: Data(#"{"objective":" Ship the\nrelease ","status":"\#(status)","reason":" ","commands":\#(commands)}"#.utf8)))
    }

    func testEachStateOffersItsOwnCommands() throws {
        for (status, sent) in [("active", ["/goal pause", "/goal clear"]), ("paused", ["/goal resume", "/goal clear"]),
                               ("blocked", ["/goal resume", "/goal clear"]), ("limited", ["/goal resume", "/goal clear"]), ("complete", ["/goal clear"])] {
            XCTAssertEqual(try goal(status)?.actions.map(\.command), sent, status)
        }
        XCTAssertEqual(try goal("active")?.line, "Ship the release")
        XCTAssertNil(try goal("active")?.reason)
        XCTAssertNil(try goal("dreaming"))
        XCTAssertNil(PhoneSessionGoal(.null))
    }

    func testOnlyACommandOfTheHarnessIsOffered() throws {
        XCTAssertEqual(try goal("active", commands: #"{"clear":"/goal clear"}"#)?.actions.map(\.kind), [.clear])
        XCTAssertEqual(try goal("active", commands: #"{"pause":"delete it all","clear":"/goal\nclear"}"#)?.actions, [])
        XCTAssertEqual(try goal("active", commands: "null")?.actions, [])
    }

    func testItGoesIntoTheRunThatIsThere() {
        XCTAssertEqual(PhoneSessionGoal.followUp(.object(["status": .string("running")])), .steer)
        XCTAssertEqual(PhoneSessionGoal.followUp(.object(["status": .string("idle")])), .send)
    }
}
