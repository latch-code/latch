import XCTest
@testable import LatchNativeCore

/** Turns built before a session is opened stand in for the ones opening it would build, and only for those messages. */
final class PhonePreparedTranscriptTests: XCTestCase {
    private func messages(_ session: String, count: Int = 3) -> [NativeJSON] {
        (0..<count).flatMap { index -> [NativeJSON] in
            [.object(["id": .string("\(session)-u\(index)"), "role": .string("user"), "text": .string("ask \(index)")]),
             .object(["id": .string("\(session)-a\(index)"), "role": .string("assistant"), "text": .string("answer \(index)"),
                      "model": .string("m\(index)")])]
        }
    }
    private func detail(_ session: String, _ messages: [NativeJSON], live: String? = nil) -> NativeJSON {
        var value: [String: NativeJSON] = ["summary": .object(["id": .string(session)]), "messages": .array(messages)]
        if let live { value["liveText"] = .string(live) }
        return .object(value)
    }

    func testAdoptedTurnsEqualTheOnesOpeningWouldBuild() {
        let next = messages("b"), shown = detail("b", next, live: "still going")
        var plain = PhoneTranscriptTurns()
        plain.update(shown)
        var adopted = PhoneTranscriptTurns()
        adopted.update(detail("a", messages("a", count: 5)))
        let before = adopted.settledGeneration
        let prepared = PhoneTranscriptTurns(preparing: next)
        XCTAssertTrue(prepared.holds(shown["messages"].array))
        adopted.adopt(prepared)
        let taken = adopted.settledGeneration
        XCTAssertGreaterThan(taken, before)
        adopted.update(shown)
        XCTAssertEqual(adopted.settledGeneration, taken, "adopting left nothing to rebuild")
        XCTAssertEqual(adopted.turns.map(\.id), plain.turns.map(\.id))
        XCTAssertEqual(adopted.turns.map(\.replies), plain.turns.map(\.replies))
        XCTAssertEqual(adopted.switches, plain.switches)
        XCTAssertEqual(adopted.messageCount, plain.messageCount)
        // The next commit goes on from the adopted turns as from built ones.
        let more = next + [.object(["id": .string("b-u9"), "role": .string("user"), "text": .string("more")])]
        adopted.update(detail("b", more)); plain.update(detail("b", more))
        XCTAssertEqual(adopted.turns.map(\.id), plain.turns.map(\.id))
        XCTAssertEqual(adopted.switches, plain.switches)
    }

    func testTurnsOfOtherMessagesAreRebuilt() {
        let old = messages("b"), new = messages("b", count: 4)
        let prepared = PhoneTranscriptTurns(preparing: old)
        XCTAssertFalse(prepared.holds(new))
        XCTAssertFalse(prepared.holds(messages("b")), "equal messages in another array")
        XCTAssertFalse(PhoneTranscriptTurns(preparing: []).holds([]))
        var shown = PhoneTranscriptTurns()
        shown.adopt(prepared)
        shown.update(detail("b", new))
        XCTAssertEqual(shown.turns.count, 4)
    }

    func testAnEqualBodyDecodedAgainKeepsTheTurnsAndIsHeld() {
        var shown = PhoneTranscriptTurns()
        shown.update(detail("b", messages("b")))
        let generation = shown.settledGeneration, again = messages("b")
        shown.update(detail("b", again))
        XCTAssertEqual(shown.settledGeneration, generation)
        XCTAssertTrue(shown.holds(again))
        shown.update(detail("b", again), earlier: messages("older", count: 1))
        XCTAssertFalse(shown.holds(again), "turns joined to an earlier page")
    }
}
