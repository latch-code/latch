import XCTest
@testable import LatchNativeCore

/** A list that names one ID twice is read with the later entry; a cached one would otherwise trap at every launch. */
final class PhoneDuplicateIdTests: XCTestCase {
    func testTerminalOutcomeReadsTheLaterTask() {
        func task(_ status: String) -> NativeJSON { .object(["id": .string("s"), "status": .string(status), "title": .string("Build")]) }
        let running = PhoneRunningSession(session: "s", activity: .working, startedAt: nil, presetAgent: nil, isPrivate: false, publicTitle: nil)
        let outcome = PhoneQuestionAttention.terminalOutcome(for: [running], in: .object(["tasks": .array([task("running"), task("idle")])]))
        XCTAssertEqual(outcome, PhoneQuestionAttention.terminalOutcome(for: [running], in: .object(["tasks": .array([task("idle")])])))
        XCTAssertNotNil(outcome)
    }

    func testNotificationsReadTheLaterWorkspaceName() {
        func workspace(_ name: String) -> NativeJSON { .object(["id": .string("w"), "name": .string(name)]) }
        let snapshot = NativeJSON.object([
            "catalog": .object(["workspaces": .array([workspace("old"), workspace("new")])]),
            "tasks": .array([.object(["id": .string("s"), "workspaceId": .string("w"), "status": .string("waiting-approval")])]),
            "approvals": .array([.object(["id": .string("a"), "sessionId": .string("s")])]),
        ])
        let summary = PhoneNotificationInbox.build(snapshot: snapshot, readIds: [], dismissedIds: [])
        XCTAssertEqual(summary.entries.map(\.projectName), ["new"])
    }
}
