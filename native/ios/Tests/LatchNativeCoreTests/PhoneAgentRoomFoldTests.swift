import XCTest
@testable import LatchNativeCore

/** What a room folds, how the folded room is laid out, and which stop lines can still be continued. */
final class PhoneAgentRoomFoldTests: XCTestCase {
    private let roomId = "rm_" + String(repeating: "r", count: 22)

    private func id(_ name: String) -> String { "rmsg_" + name.padding(toLength: 16, withPad: "-", startingAt: 0) }

    private func person(_ name: String) throws -> PhoneRoomMessage {
        try XCTUnwrap(PhoneAgentRooms.parseMessage(.object([
            "id": .string(id(name)), "at": .string("2026-12-30T10:00:00.000Z"), "text": .string("请处理。"),
            "author": .object(["kind": .string("person"), "deviceId": .string("d")]),
        ])))
    }

    private func reply(_ name: String, to trigger: String, group: String? = nil, remote: String? = nil, status: String = "completed") throws -> PhoneRoomMessage {
        let agent = String(name.prefix(1))
        var value: [String: NativeJSON] = [
            "id": .string(id(name)), "at": .string("2026-12-30T10:00:00.000Z"), "text": .string("\(name) 的回答。"),
            "author": .object(["kind": .string("agent"), "agentId": .string(agent), "harnessId": .string("fake"), "sessionId": .string("s-\(agent)")]),
            "triggerMessageId": .string(id(trigger)),
        ]
        if let group { value["dispatchGroupId"] = .string(group) }
        if let remote {
            value["remote"] = .object(["customAgentId": .string(agent), "hostId": .string("host"), "agentId": .string(agent), "status": .string(remote)])
        } else {
            value["status"] = .string(status)
        }
        return try XCTUnwrap(PhoneAgentRooms.parseMessage(.object(value)))
    }

    private func rows(_ messages: [PhoneRoomMessage], opened: Set<String> = []) -> [PhoneRoomDisplayRow] {
        PhoneAgentRooms.displayRows(messages, folding: PhoneAgentRooms.folding(messages), opened: opened)
    }

    private func steps(_ rows: [PhoneRoomDisplayRow]) -> [String] {
        rows.compactMap { row in
            if case let .block(block, isStep: true) = row { return block.id }
            return nil
        }
    }

    // MARK: Rule

    func testFoldsEveryRoomOfTheSharedVectors() throws {
        let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../..").standardized
        let data = try Data(contentsOf: repository.appendingPathComponent("packages/testkit/vectors/room-fold-v1.json"))
        let cases = try JSONDecoder().decode(NativeJSON.self, from: data)["cases"].array
        XCTAssertEqual(cases.count, 41)
        for test in cases {
            let name = test["name"].string ?? ""
            let messages = test["messages"].array.compactMap(PhoneAgentRooms.parseMessage)
            XCTAssertEqual(messages.count, test["messages"].array.count, name)
            let folding = PhoneAgentRooms.folding(messages)
            XCTAssertEqual(folding.folds, test["folds"].array.map { fold in
                PhoneRoomFold(
                    roundId: fold["round"].string ?? "", messageIds: fold["messages"].array.compactMap(\.string),
                    stepCount: Int(fold["steps"].integer ?? 99), agentIds: fold["agents"].array.compactMap(\.string),
                    changedFiles: Int(fold["files"].integer ?? 99)
                )
            }, name)
            XCTAssertEqual(folding.hidden, test["hidden"].array.compactMap(\.string), name)

            // Folding only leaves rows out: opened, every message is where it stood before anything was folded.
            let plain = PhoneAgentRooms.groupTimeline(messages.filter { !folding.hidden.contains($0.id) }).map(\.id)
            let folds = Set(folding.folds.map(\.id))
            let opened = rows(messages, opened: Set(folding.folds.map(\.roundId)))
            XCTAssertEqual(opened.map(\.id).filter { !folds.contains($0) }, plain, name)
            let folded = Set(folding.folds.flatMap(\.messageIds).map { "m:\($0)" })
            XCTAssertEqual(rows(messages).map(\.id).filter { !folds.contains($0) }, plain.filter { !folded.contains($0) }, name)
            XCTAssertEqual(Set(steps(opened)), folded, name)
        }
    }

    // MARK: Rows

    func testRowStandsWhereTheFirstStepWasAndTheAnswerKeepsItsIdentity() throws {
        let messages = [try person("you"), try reply("a1", to: "you"), try reply("b1", to: "you"), try reply("a2", to: "b1")]
        let fold = "f:\(id("you"))"
        XCTAssertEqual(rows(Array(messages.prefix(3))).map(\.id), ["you", "a1", "b1"].map { "m:\(id($0))" })
        XCTAssertEqual(rows(messages).map(\.id), ["m:\(id("you"))", fold, "m:\(id("a2"))"])
        let opened = rows(messages, opened: [id("you")])
        XCTAssertEqual(opened.map(\.id), ["m:\(id("you"))", fold, "m:\(id("a1"))", "m:\(id("b1"))", "m:\(id("a2"))"])
        XCTAssertEqual(steps(opened), ["m:\(id("a1"))", "m:\(id("b1"))"])
    }

    func testOrchestrationCardFoldsOnlyAsAWhole() throws {
        let done = [
            try person("you"), try reply("a1", to: "you", group: "g"), try reply("b1", to: "you", group: "g", remote: "completed"),
            try reply("a2", to: "b1"),
        ]
        XCTAssertEqual(rows(done).map(\.id), ["m:\(id("you"))", "f:\(id("you"))", "m:\(id("a2"))"])
        XCTAssertEqual(steps(rows(done, opened: [id("you")])), ["d:g", "m:\(id("a1"))"])

        // One member is still out: the card stays, and only the reply under it folds.
        let waiting = [
            try person("you"), try reply("a1", to: "you", group: "g"), try reply("b1", to: "you", group: "g", remote: "offline"),
            try reply("a2", to: "a1"),
        ]
        XCTAssertEqual(rows(waiting).map(\.id), ["m:\(id("you"))", "d:g", "f:\(id("you"))", "m:\(id("a2"))"])
    }

    func testOpenedHeadRoundIsFoundAgainOnceOlderMessagesNameIt() throws {
        let page = [try reply("b1", to: "a1"), try reply("a2", to: "b1")]
        XCTAssertEqual(PhoneAgentRooms.roundId(of: id("b1"), in: page), PhoneAgentRooms.headRound)
        let all = [try person("you"), try reply("a1", to: "you")] + page
        XCTAssertEqual(PhoneAgentRooms.roundId(of: id("b1"), in: all), id("you"))
        XCTAssertNil(PhoneAgentRooms.roundId(of: id("gone"), in: all))
    }

    func testRoomShowsItsNewestRoundsUntilTheReaderGoesBack() throws {
        // Three messages a round, drawn as three rows: the last answer uses nothing of the two before it.
        func rounds(_ count: Int) throws -> [PhoneRoomMessage] {
            try (1...count).flatMap { [try person("you\($0)"), try reply("a\($0)", to: "you\($0)"), try reply("b\($0)", to: "you\($0)")] }
        }
        func begins(_ messages: [PhoneRoomMessage], after last: String? = nil, atEnd: Bool = true) -> String {
            let rows = rows(messages)
            return rows[PhoneAgentRooms.recentStart(rows, after: last, atEnd: atEnd)].id
        }
        func you(_ number: Int) -> String { "m:\(id("you\(number)"))" }

        XCTAssertEqual(PhoneAgentRooms.recentStart([], after: nil, atEnd: true), 0)
        XCTAssertEqual(begins(try rounds(6)), you(1))
        XCTAssertEqual(begins(try rounds(7)), you(1))
        XCTAssertEqual(begins(try rounds(8)), you(2))

        // More rounds join under the same first row, wherever somebody reads. Only a reader at the end lets the old ones go.
        XCTAssertEqual(begins(try rounds(21), after: you(2)), you(2))
        XCTAssertEqual(begins(try rounds(22), after: you(2), atEnd: false), you(2))
        XCTAssertEqual(begins(try rounds(22), after: you(2)), you(16))

        // A first page can begin inside a round and is shown as it is. Somebody back in the middle of a round gets all of it.
        XCTAssertEqual(begins(Array(try rounds(7).dropFirst())), "m:\(id("a1"))")
        XCTAssertEqual(begins(try rounds(9), after: "m:\(id("b2"))", atEnd: false), you(2))
        XCTAssertEqual(begins(try rounds(9), after: "gone", atEnd: false), you(3))
    }

    // MARK: Words

    func testStandInOfTheHostGivesWayToTheReason() throws {
        func failed(_ text: String, error: String?, status: String = "failed") throws -> PhoneRoomMessage {
            var value: [String: NativeJSON] = [
                "id": .string(id("a1")), "at": .string("2026-12-30T10:00:00.000Z"), "text": .string(text), "status": .string(status),
                "author": .object(["kind": .string("agent"), "agentId": .string("a"), "harnessId": .string("fake"), "sessionId": .string("s")]),
            ]
            if let error { value["error"] = .string(error) }
            return try XCTUnwrap(PhoneAgentRooms.parseMessage(.object(value)))
        }
        XCTAssertEqual(try failed("（本轮未完成：failed）", error: "额度用完了。").words, "")
        XCTAssertEqual(try failed("（本轮未完成：failed）", error: nil).words, "（本轮未完成：failed）")
        XCTAssertEqual(try failed("写到一半", error: "额度用完了。").words, "写到一半")
        XCTAssertEqual(try failed("（本轮未完成：cancelled）", error: nil, status: "cancelled").words, "（本轮未完成：cancelled）")
    }

    // MARK: Stops

    private func room(_ extra: [String: NativeJSON]) -> NativeJSON {
        .object(["id": .string(roomId), "title": .string("发布"), "revision": .number(4)].merging(extra) { _, new in new })
    }

    func testHeldKeepsOnlyBoundedMessageIdsAndMovesTheSyncStamp() throws {
        let plain = try XCTUnwrap(PhoneAgentRooms.parseSummary(room([:])))
        XCTAssertEqual(plain.held, [])
        let one = try XCTUnwrap(PhoneAgentRooms.parseSummary(room(["held": .array([.string("../x"), .number(1), .string(id("hold"))])])))
        XCTAssertEqual(one.held, [id("hold")])
        XCTAssertNotEqual(one.syncStamp, plain.syncStamp)
        let many = try XCTUnwrap(PhoneAgentRooms.parseSummary(room(["held": .array((0..<500).map { .string(id("hold\($0)")) })])))
        XCTAssertEqual(many.held.count, 64)
        XCTAssertEqual(many.held.last, id("hold499"))
    }

    func testARoomIsStoppedAsAWholeOnlyWithoutHeldLines() throws {
        let limit: [String: NativeJSON] = ["pausedReason": .string("relay-limit")]
        XCTAssertTrue(try XCTUnwrap(PhoneAgentRooms.parseSummary(room(limit))).stoppedByRelayLimit)
        let held = limit.merging(["held": .array([.string(id("hold"))])]) { _, new in new }
        XCTAssertFalse(try XCTUnwrap(PhoneAgentRooms.parseSummary(room(held))).stoppedByRelayLimit)
        XCTAssertFalse(try XCTUnwrap(PhoneAgentRooms.parseSummary(room(["pausedReason": .string("manual")]))).stoppedByRelayLimit)
    }

    func testAStoppedRoomIsListedOnceHoweverTheHostSaysIt() {
        func snapshot(_ extra: [String: NativeJSON], feed: [NativeJSON] = []) -> NativeJSON {
            .object([
                "tasks": .array([]), "agentRooms": .array([room(extra)]),
                "notifications": .object(["items": .array(feed), "activeIds": .array(feed.map { $0["eventId"] })]),
            ])
        }
        func entries(_ snapshot: NativeJSON) -> [PhoneNotificationEntry] {
            PhoneNotificationInbox.build(snapshot: snapshot, readIds: [], dismissedIds: []).entries
        }
        let relayLimit: [String: NativeJSON] = ["pausedReason": .string("relay-limit")]
        let attention: [String: NativeJSON] = [
            "attention": .object(["kind": .string("limit"), "count": .number(1), "messageId": .string(id("hold"))]),
            "held": .array([.string(id("hold"))]),
        ]
        let both = relayLimit.merging(attention) { _, new in new }
        let event = NativeJSON.object([
            "eventId": .string("lim:room:\(roomId):r1"), "category": .string("decision"), "kind": .string("room-limit"),
            "roomId": .string(roomId), "at": .string("2026-12-30T10:00:00.000Z"), "active": .bool(true),
        ])
        for (extra, feed) in [(relayLimit, []), (attention, []), (both, []), (both, [event])] {
            let listed = entries(snapshot(extra, feed: feed))
            XCTAssertEqual(listed.map(\.kind), ["room-limit"])
            XCTAssertEqual(listed.first?.headline, "停住了，等你继续")
            XCTAssertEqual(PhoneTabs.waitingCount(snapshot(extra, feed: feed), space: .agents), 1)
        }
        // A Host that lists its stop lines says with `attention` whether one waits, and the old reason counts for nothing.
        let ignored = relayLimit.merging(["held": .array([.string(id("hold"))])]) { _, new in new }
        XCTAssertEqual(entries(snapshot(ignored)), [])
        XCTAssertEqual(PhoneTabs.waitingCount(snapshot(ignored), space: .agents), 0)
        XCTAssertNotEqual(PhoneNotificationInbox.cacheSignature(snapshot: snapshot(ignored)),
                          PhoneNotificationInbox.cacheSignature(snapshot: snapshot(relayLimit)))
    }

    func testAStoppedRoomSaysThatItWaits() throws {
        let stopped = try XCTUnwrap(PhoneAgentRooms.parseSummary(room(["attention": .object(["kind": .string("limit"), "count": .number(1)])])))
        XCTAssertEqual(stopped.attention?.label, "等你继续")
        let row = try XCTUnwrap(PhoneAgentsDashboard.unifiedChats(rows: [], rooms: [stopped], connected: true).feed.first)
        XCTAssertEqual(row.previewText, "停住了，等你继续")
        XCTAssertEqual(row.face, .waiting)
    }
}
