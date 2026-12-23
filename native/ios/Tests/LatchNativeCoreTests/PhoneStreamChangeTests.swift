import XCTest
@testable import LatchNativeCore

/** Which body changes may skip or wait for a publication of the whole conversation. */
final class PhoneStreamChangeTests: XCTestCase {
    private func tool(_ id: String, output: String, state: String = "running", extra: [String: NativeJSON] = [:]) -> NativeJSON {
        .object(["id": .string(id), "role": .string("tool"), "state": .string(state), "text": .string(output),
                 "tool": .object(["name": .string("bash"), "output": .string(output)].merging(extra) { $1 })])
    }
    private func body(_ messages: [NativeJSON], cursor: Double = 1, live: String? = nil, summary: [String: NativeJSON] = [:],
                      fields: [String: NativeJSON] = [:]) -> NativeJSON {
        var value: [String: NativeJSON] = ["messages": .array(messages), "cursor": .number(cursor), "approvals": .array([]),
            "summary": .object(["id": .string("s"), "status": .string("running"), "updatedAt": .number(cursor)].merging(summary) { $1 })]
        if let live { value["liveText"] = .string(live) }
        return .object(value.merging(fields) { $1 })
    }
    private let prompt = NativeJSON.object(["id": .string("u"), "role": .string("user"), "text": .string("go")])

    func testRunningOutputMayWait() {
        let before = body([prompt, tool("a", output: "one"), tool("b", output: "x")])
        XCTAssertTrue(PhoneConversation.isRunningOutputChange(from: before,
            to: body([prompt, tool("a", output: "one two"), tool("b", output: "x y")], cursor: 2)))
        // Prose streaming beside it is on its own overlay already.
        XCTAssertTrue(PhoneConversation.isRunningOutputChange(from: body([prompt, tool("a", output: "1")], live: "Read"),
            to: body([prompt, tool("a", output: "12")], cursor: 2, live: "Reading")))
    }

    func testEverythingElsePublishesAtOnce() {
        let before = body([prompt, tool("a", output: "one")])
        let grown = tool("a", output: "one two")
        let others: [(String, NativeJSON)] = [
            ("tool finished", body([prompt, tool("a", output: "one two", state: "done")])),
            ("new message", body([prompt, grown, tool("b", output: "")])),
            ("exit code", body([prompt, tool("a", output: "one two", extra: ["exitCode": .number(0)])])),
            ("clipped", body([prompt, tool("a", output: "one two", extra: ["clipped": .bool(true)])])),
            ("another row", body([.object(["id": .string("u"), "role": .string("user"), "text": .string("went")]), grown])),
            ("approval", body([prompt, grown], fields: ["approvals": .array([.object(["id": .string("p")])])])),
            ("question", body([prompt, grown], fields: ["questions": .array([.object(["id": .string("q")])])])),
            ("plan", body([prompt, grown], fields: ["plan": .array([.string("step")])])),
            ("activity", body([prompt, grown], fields: ["activity": .object(["phase": .string("tool")])])),
            ("status", body([prompt, grown], summary: ["status": .string("idle")])),
            ("summary live", body([prompt, grown], summary: ["live": .object(["activity": .string("tool")])])),
            ("prose began", body([prompt, grown], live: "Now")),
            ("nothing changed", before),
        ]
        for (name, after) in others {
            XCTAssertFalse(PhoneConversation.isRunningOutputChange(from: before, to: after), name)
        }
        XCTAssertFalse(PhoneConversation.isRunningOutputChange(from: body([prompt, tool("a", output: "1", state: "done")]),
            to: body([prompt, tool("a", output: "2", state: "done")])))
    }

    func testUsageRidesWithProseOnly() {
        func used(_ tokens: Double) -> [String: NativeJSON] { ["usage": .object(["inputTokens": .number(tokens)])] }
        XCTAssertTrue(PhoneConversation.isBodyOnlyChange(from: body([prompt], live: "a", summary: used(1)),
            to: body([prompt], cursor: 2, live: "ab", summary: used(2))))
        XCTAssertFalse(PhoneConversation.isBodyOnlyChange(from: body([prompt], summary: used(1)), to: body([prompt], summary: used(2))))
    }
}
