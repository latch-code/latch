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

    func testRoomNotificationsHydrateWithRoomIdWhenBusyAndSettled() {
        let roomId = "rm_1234567890123456789012"
        let activeSpeaker = NativeJSON.object([
            "agentId": .string("agt_1"),
            "sessionId": .string("ses_1"),
            "startedAt": .string("2026-12-25T10:00:00.000Z"),
        ])
        let baseSnap = NativeJSON.object([
            "instanceId": .string("inst-1"),
            "tasks": .array([]),
            "agentRooms": .array([.object(["id": .string(roomId), "title": .string("架构评审群"), "revision": .number(1), "activeSpeaker": activeSpeaker])]),
            "notifications": .object(["sequence": .number(1), "activeIds": .array([]), "items": .array([])]),
        ])
        var feed = PhoneForegroundFeed()
        XCTAssertTrue(feed.observeQueue(computer: "mac-1", snapshot: baseSnap, visibleSession: nil, currentQueue: []).isEmpty)

        let mentionId = "rdy:at:\(roomId):rmsg_1234567890123456"
        let mentionSnap = NativeJSON.object([
            "instanceId": .string("inst-1"),
            "tasks": .array([]),
            "agentRooms": .array([.object(["id": .string(roomId), "title": .string("架构评审群"), "revision": .number(2), "activeSpeaker": activeSpeaker])]),
            "notifications": .object([
                "sequence": .number(2),
                "activeIds": .array([.string(mentionId)]),
                "items": .array([
                    .object([
                        "seq": .number(2),
                        "eventId": .string(mentionId),
                        "category": .string("ready"),
                        "kind": .string("room-mention"),
                        "roomId": .string(roomId),
                        "sessionTitle": .string("架构评审群"),
                        "agentName": .string("后端助手"),
                        "excerpt": .string("@用户 请确认接口字段"),
                        "active": .bool(true),
                        "private": .bool(true),
                    ]),
                ]),
            ]),
        ])
        let queue = feed.observeQueue(computer: "mac-1", snapshot: mentionSnap, visibleSession: nil, currentQueue: [])
        XCTAssertEqual(queue.map { $0.session }, [roomId])
        XCTAssertEqual(queue.map { $0.feedKind }, ["room-mention"])

        let summary = PhoneNotificationInbox.build(snapshot: mentionSnap, readIds: [], dismissedIds: [], privateConfirmed: true)
        XCTAssertEqual(summary.entries.count, 1)
        XCTAssertEqual(summary.entries.first?.sessionId, roomId)
        XCTAssertEqual(summary.entries.first?.headline, "后端助手 @ 了你")
        XCTAssertEqual(summary.entries.first?.excerpt, "@用户 请确认接口字段")
        XCTAssertEqual(summary.readyUnreadCount, 1)
    }
}
