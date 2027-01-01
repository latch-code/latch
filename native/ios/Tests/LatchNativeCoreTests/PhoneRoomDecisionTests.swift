import XCTest
@testable import LatchNativeCore

/** Which replies a decision can be recorded on, and the round that records it. */
final class PhoneRoomDecisionTests: XCTestCase {
    private let member = "agt_00000000-0000-4000-8000-000000000001"

    private func id(_ name: String) -> String { "rmsg_" + name.padding(toLength: 16, withPad: "-", startingAt: 0) }

    private func message(_ name: String, _ extra: [String: NativeJSON]) throws -> PhoneRoomMessage {
        try XCTUnwrap(PhoneAgentRooms.parseMessage(.object([
            "id": .string(id(name)), "at": .string("2026-12-30T10:00:00.000Z"), "text": .string("用第二版。"),
            "author": .object(["kind": .string("person"), "deviceId": .string("d")]),
        ].merging(extra) { _, new in new })))
    }

    private func reply(_ name: String, _ extra: [String: NativeJSON] = ["status": .string("completed")]) throws -> PhoneRoomMessage {
        try message(name, [
            "author": .object(["kind": .string("agent"), "agentId": .string(member), "harnessId": .string("fake"), "sessionId": .string("s")]),
        ].merging(extra) { _, new in new })
    }

    private func room(_ extra: [String: NativeJSON] = [:]) throws -> PhoneRoomSummary {
        try XCTUnwrap(PhoneAgentRooms.parseSummary(.object([
            "id": .string("rm_" + String(repeating: "r", count: 22)), "title": .string("发布"), "revision": .number(4),
            "memberIds": .array([.string(member)]),
        ].merging(extra) { _, new in new })))
    }

    func testOnlyAFinishedReplyWithWordsTakesADecision() throws {
        XCTAssertTrue(try reply("done").takesDecision)
        let remote: NativeJSON = .object(["customAgentId": .string("c"), "hostId": .string("h"), "agentId": .string(member), "status": .string("completed")])
        XCTAssertTrue(try reply("remote", ["remote": remote]).takesDecision)
        for status in ["running", "failed", "cancelled"] { XCTAssertFalse(try reply(status, ["status": .string(status)]).takesDecision, status) }
        XCTAssertFalse(try reply("empty", ["status": .string("completed"), "text": .string(" \n")]).takesDecision)
        XCTAssertFalse(try message("mine", [:]).takesDecision)
    }

    func testAReplyTakesOneDecisionOrAnswer() throws {
        func post(_ name: String, _ mode: String?, on reply: String) throws -> PhoneRoomMessage {
            var extra: [String: NativeJSON] = ["replyToId": .string(id(reply))]
            if let mode { extra["plan"] = .object(["mode": .string(mode)]) }
            return try message(name, extra)
        }
        let messages = try [
            reply("a"), reply("b"), reply("c"), reply("d"),
            post("on-a", "decision", on: "a"), post("on-b", "answer", on: "b"), post("on-c", nil, on: "c"), post("on-d", "single", on: "d"),
        ]
        XCTAssertEqual(PhoneAgentRooms.decidedReplyIds(messages), [id("a"), id("b")])
    }

    func testADecisionIsRecordedOnAnyReplyUnlessTheHostListsItsQuestions() throws {
        let plain = try room()
        let decision = try XCTUnwrap(PhoneRoomRound(room: plain, mode: .decision, responders: [], questionId: id("a")))
        XCTAssertEqual(decision.replyTo, id("a"))
        XCTAssertTrue(decision.matches(plain))
        XCTAssertNil(PhoneRoomRound(room: plain, mode: .decision, responders: []))
        XCTAssertNil(PhoneRoomRound(room: plain, mode: .decision, responders: [member], questionId: id("a")))

        let question: NativeJSON = .object([
            "id": .string(id("b")), "authorAgentId": .string(member), "preview": .string("用哪一版？"),
        ])
        let listed = try room(["decision": question])
        XCTAssertNotNil(listed.decision)
        XCTAssertNotNil(PhoneRoomRound(room: listed, mode: .decision, responders: [], questionId: id("b")))
        XCTAssertNil(PhoneRoomRound(room: listed, mode: .decision, responders: [], questionId: id("a")))
    }
}
