import XCTest
@testable import LatchNativeCore

/** Which reading of a room is kept when responses arrive out of order. */
final class PhoneAgentRoomMergeTests: XCTestCase {
    private func messageId(_ number: Int) -> String { "rmsg_" + String(format: "%016d", number) }

    private func message(_ number: Int, text: String = "", status: String? = nil, at: String = "2026-12-23T10:00:00.000Z", person: Bool = false) -> NativeJSON {
        var value: [String: NativeJSON] = [
            "id": .string(messageId(number)), "at": .string(at), "text": .string(text),
            "author": person
                ? .object(["kind": .string("person"), "deviceId": .string("d")])
                : .object(["kind": .string("agent"), "agentId": .string("a"), "harnessId": .string("codex"), "sessionId": .string("s")]),
        ]
        if let status { value["status"] = .string(status) }
        return .object(value)
    }

    private func room(_ numbers: [Int], revision: Int, live: Int = 0, members: [String] = ["a"], hasOlder: Bool = false, delta: Bool = false,
                      text: String = "") throws -> PhoneRoomDetail {
        try XCTUnwrap(PhoneAgentRooms.parseDetail(.object([
            "room": .object([
                "id": .string("rm_" + String(repeating: "r", count: 22)), "title": .string("第 \(revision) 版"),
                "revision": .number(Double(revision)), "liveRevision": .number(Double(live)),
            ]),
            "members": .array(members.map { .object(["agentId": .string($0)]) }),
            "messages": .array(numbers.map { message($0, text: text) }),
            "hasOlder": .bool(hasOlder), "delta": .bool(delta),
        ])))
    }

    func testLateResponseNeverReplacesANewerReading() throws {
        let current = try room([1, 2, 3], revision: 5, live: 4, text: "new")
        XCTAssertEqual(PhoneAgentRooms.merge(current: current, incoming: try room([1, 2], revision: 4, live: 9)), current)
        XCTAssertEqual(PhoneAgentRooms.merge(current: current, incoming: try room([1, 2, 3], revision: 5, live: 3)), current)
        XCTAssertEqual(PhoneAgentRooms.merge(current: current, incoming: try room([3], revision: 5, live: 3, delta: true)), current)
    }

    func testEqualOrNewerReadingIsTaken() throws {
        let current = try room([1, 2], revision: 5, live: 4, text: "old")
        // A new revision counts first: the live count orders only readings of the same one.
        let next = try room([1, 2, 3], revision: 6, live: 0, text: "new")
        XCTAssertEqual(PhoneAgentRooms.merge(current: current, incoming: next), next)
        let same = try room([1, 2], revision: 5, live: 4, text: "same")
        XCTAssertEqual(PhoneAgentRooms.merge(current: current, incoming: same), same)
        XCTAssertEqual(PhoneAgentRooms.merge(current: nil, incoming: next), next)
    }

    func testNewerDeltaAndFullPageKeepLoadedHistory() throws {
        let current = try room([1, 2, 3], revision: 5, hasOlder: true, text: "old")
        let delta = PhoneAgentRooms.merge(current: current, incoming: try room([3, 4], revision: 6, delta: true, text: "new"))
        XCTAssertEqual(delta.messages.map(\.id), [1, 2, 3, 4].map(messageId))
        XCTAssertEqual(delta.messages.map(\.text), ["old", "old", "new", "new"])
        let page = PhoneAgentRooms.merge(current: current, incoming: try room([2, 3, 4], revision: 6, text: "new"))
        XCTAssertEqual(page.messages.map(\.id), [1, 2, 3, 4].map(messageId))
        XCTAssertEqual(page.room.revision, 6)
        XCTAssertTrue(page.hasOlder)
    }

    func testOlderPageBringsOnlyItsMessages() throws {
        let current = try room([3, 4], revision: 6, live: 2, members: ["a", "b"], hasOlder: true)
        let combined = PhoneAgentRooms.prependOlder(current: current, older: try room([1, 2, 3], revision: 5, live: 8, members: ["a"]))
        XCTAssertEqual(combined.messages.map(\.id), [1, 2, 3, 4].map(messageId))
        XCTAssertEqual(combined.room, current.room)
        XCTAssertEqual(combined.members, current.members)
        XCTAssertFalse(combined.hasOlder)
    }

    func testReplyingFollowsTheTurnAndNotAnUnconfirmedReceipt() throws {
        for status in ["queued", "sending", "running", "waiting-approval"] {
            XCTAssertTrue(try XCTUnwrap(PhoneAgentRooms.parseMessage(message(1, status: status))).isReplying, status)
        }
        for status in ["completed", "failed", "cancelled", "unknown"] {
            XCTAssertFalse(try XCTUnwrap(PhoneAgentRooms.parseMessage(message(1, status: status))).isReplying, status)
        }
        XCTAssertFalse(try XCTUnwrap(PhoneAgentRooms.parseMessage(message(1))).isReplying)
    }

    /** The bubble that is still sending stands where the listed message will. */
    func testOutgoingPlacementMatchesTheListedMessage() throws {
        let sent = "2026-12-23T10:00:00.000Z"
        for (at, person, isReply) in [
            ("2026-12-23T10:01:00.000Z", true, false), ("2026-12-23T10:01:00.000Z", true, true),
            ("2026-12-23T10:01:00.000Z", false, false), ("2026-12-23T10:06:00.000Z", true, false),
            ("2026-12-23T10:20:00.000Z", true, false),
        ] {
            let previous = try XCTUnwrap(PhoneAgentRooms.parseMessage(message(1, at: sent, person: person)))
            var listed = message(2, at: at, person: true).object
            if isReply { listed["replyToId"] = .string(messageId(1)) }
            let current = try XCTUnwrap(PhoneAgentRooms.parseMessage(.object(listed)))
            let place = PhoneAgentRooms.outgoingPlacement(
                after: .message(previous), at: try XCTUnwrap(PhoneTime.parse(.string(at))), isReply: isReply)
            let divided = PhoneAgentRooms.shouldShowTimeDivider(previousAt: sent, currentAt: at)
            XCTAssertEqual(place.divider != nil, divided, at)
            XCTAssertEqual(place.grouped, !divided && PhoneAgentRooms.isGroupedContinuation(previous: previous, current: current), at)
        }
        XCTAssertNil(PhoneAgentRooms.outgoingPlacement(after: nil, at: Date(), isReply: false).divider)
    }

    func testFoldTimelineRoundsCollapsesIntermediateStepsAndAutoExpandsOnAttention() throws {
        func parse(_ json: [String: NativeJSON]) throws -> PhoneRoomMessage {
            try XCTUnwrap(PhoneAgentRooms.parseMessage(.object(json)))
        }
        let p1 = try parse([
            "id": .string(messageId(10)), "at": .string("2026-12-30T10:00:00.000Z"), "text": .string("@A @B 讨论"),
            "author": .object(["kind": .string("person"), "deviceId": .string("d1")]),
        ])
        let m1 = try parse([
            "id": .string(messageId(11)), "at": .string("2026-12-30T10:00:01.000Z"), "text": .string("A 初稿"),
            "status": .string("completed"), "triggerMessageId": .string(p1.id), "sideSessionId": .string("s-a"),
            "author": .object(["kind": .string("agent"), "agentId": .string("agt_a"), "harnessId": .string("std"), "sessionId": .string("s-a")]),
        ])
        let m2 = try parse([
            "id": .string(messageId(12)), "at": .string("2026-12-30T10:00:02.000Z"), "text": .string("B 初稿"),
            "status": .string("completed"), "triggerMessageId": .string(p1.id), "sideSessionId": .string("s-b"),
            "author": .object(["kind": .string("agent"), "agentId": .string("agt_b"), "harnessId": .string("std"), "sessionId": .string("s-b")]),
        ])
        let m3 = try parse([
            "id": .string(messageId(13)), "at": .string("2026-12-30T10:00:03.000Z"), "text": .string("A 收拢最终结论"),
            "status": .string("completed"), "triggerMessageId": .string(m2.id), "sideSessionId": .string("s-a"),
            "author": .object(["kind": .string("agent"), "agentId": .string("agt_a"), "harnessId": .string("std"), "sessionId": .string("s-a")]),
        ])
        let m4Silent = try parse([
            "id": .string(messageId(14)), "at": .string("2026-12-30T10:00:04.000Z"), "text": .string(PhoneAgentRooms.silentReplyDisplay),
            "status": .string("completed"), "triggerMessageId": .string(m3.id), "sideSessionId": .string("s-b"),
            "author": .object(["kind": .string("agent"), "agentId": .string("agt_b"), "harnessId": .string("std"), "sessionId": .string("s-b")]),
        ])
        let blocks = PhoneAgentRooms.groupTimeline([p1, m1, m2, m3, m4Silent])
        let folded = PhoneAgentRooms.foldTimelineRounds(blocks: blocks)
        XCTAssertEqual(folded.count, 2)
        guard case let .fold(fold) = folded[1] else {
            return XCTFail("Expected a folded round block")
        }
        XCTAssertEqual(fold.stepCount, 3)
        XCTAssertEqual(fold.participantIds, ["agt_a", "agt_b"])
        XCTAssertFalse(fold.autoExpand)
        XCTAssertEqual(fold.featuredBlocks, [.message(m3)])
        XCTAssertEqual(fold.afterBlocks, [.message(m4Silent)])

        let autoQ = PhoneAgentRooms.foldTimelineRounds(blocks: blocks, questionSessionIds: ["s-b"])
        guard case let .fold(expandedQ) = autoQ[1] else {
            return XCTFail("Expected a folded round block")
        }
        XCTAssertTrue(expandedQ.autoExpand)
        XCTAssertEqual(expandedQ.attention, .question)

        let sysHold = try parse([
            "id": .string(messageId(15)), "at": .string("2026-12-30T10:00:05.000Z"), "text": .string("你刚发了新消息，还没有开始。"),
            "triggerMessageId": .string(m2.id),
            "author": .object(["kind": .string("system")]),
        ])
        XCTAssertTrue(PhoneAgentRooms.isResumableSystemHold([p1, m2, sysHold], at: 2))
        XCTAssertFalse(PhoneAgentRooms.isResumableSystemHold([p1, m2, sysHold, m3], at: 2))
    }
}
