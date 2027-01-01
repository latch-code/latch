import XCTest
@testable import LatchNativeCore

final class PhoneRunControlsTests: XCTestCase {
    private func json(_ text: String) throws -> NativeJSON { try JSONDecoder().decode(NativeJSON.self, from: Data(text.utf8)) }
    private func catalog(_ feature: String) throws -> NativeJSON {
        try json(#"{"features":{"\#(feature)":true},"harnesses":[{"id":"ext","level":"L3"},{"id":"own","level":"L1"}]}"#)
    }

    func testARunIsEndedAtOnceOnlyWhileItStopsOnAHostThatTakesIt() throws {
        let running = try json(#"{"status":"running","runId":"r1"}"#), host = try catalog("forceStop")
        XCTAssertEqual(PhoneForcedStop.offered(running, catalog: host, stopping: true), "r1")
        XCTAssertNil(PhoneForcedStop.offered(running, catalog: host, stopping: false))
        XCTAssertNil(PhoneForcedStop.offered(running, catalog: .null, stopping: true))
        XCTAssertNil(PhoneForcedStop.offered(try json(#"{"status":"idle","runId":"r1"}"#), catalog: host, stopping: true))
        XCTAssertNil(PhoneForcedStop.offered(try json(#"{"status":"running"}"#), catalog: host, stopping: true), "never a run without its name")
    }

    func testTheSameRunIsAskedWithTheSameRequestUntilAnAnswer() throws {
        var stop = PhoneForcedStop()
        let first = try XCTUnwrap(stop.begin("r1"))
        XCTAssertNil(stop.begin("r1"), "one at a time")
        stop.end(unknown: true)
        XCTAssertEqual(stop.begin("r1"), first)
        stop.end(unknown: true)
        let other = try XCTUnwrap(stop.begin("r2"))
        XCTAssertNotEqual(other, first)
        stop.end(unknown: false)
        XCTAssertNotEqual(stop.begin("r2"), other)
    }

    func testAHarnessIsStartedOnceAMinuteAndOnlyForASessionAtRest() throws {
        let host = try catalog("sessionWarm"), now = Date(timeIntervalSince1970: 1_800_000_000)
        var warmth = PhoneSessionWarmth()
        func ask(_ host: NativeJSON, _ more: String = #""harnessId":"ext","status":"idle""#, id: String = "s1", after: TimeInterval = 0) throws -> Bool {
            warmth.begin(try json(#"{"id":"\#(id)",\#(more)}"#), catalog: host, now: now.addingTimeInterval(after))
        }
        XCTAssertFalse(try ask(.null))
        XCTAssertFalse(try ask(host, #""harnessId":"own","status":"idle""#))
        XCTAssertFalse(try ask(host, #""harnessId":"ext","status":"running""#))
        XCTAssertFalse(try ask(host, #""harnessId":"ext","status":"idle","archived":true"#))
        XCTAssertTrue(try ask(host), "nothing refused above counts as asked")
        XCTAssertFalse(try ask(host, after: 59))
        XCTAssertTrue(try ask(host, id: "s2", after: 59))
        XCTAssertTrue(try ask(host, after: 60))
    }

    func testOnlyTheFirstWaitingItemStopsTheRunAndOnlyWhereItCannotBeAddedToIt() throws {
        let queue = #"{"id":"q0","state":"parked"},{"id":"q1","state":"waiting","contentRevision":2,"canSteer":true},{"id":"q2","state":"waiting"}"#
        func delivery(_ index: Int, _ summary: String = #"{"status":"running","runId":"r1"}"#, _ more: String = "", interrupts: Bool = true, stopping: Bool = false, listed: String? = nil) throws -> PhoneQueueDelivery? {
            let detail = try json(#"{"summary":\#(summary),"queue":[\#(queue)]\#(more)}"#)
            return PhoneQueueDelivery(item: detail["queue"].array[index], detail: detail, summary: try listed.map(json) ?? detail["summary"], control: true,
                stopping: stopping, interrupts: interrupts)
        }
        XCTAssertEqual(try delivery(1), .interrupt("r1"))
        XCTAssertNil(try delivery(0)); XCTAssertNil(try delivery(2))
        XCTAssertNil(try delivery(1, interrupts: false)); XCTAssertNil(try delivery(1, stopping: true))
        XCTAssertNil(try delivery(1, listed: #"{"status":"running","runId":"r2"}"#), "the list already knows another run")
        XCTAssertEqual(try delivery(1, #"{"status":"running","runId":"r1"}"#, #","steer":true"#), .steer("r1"))
        XCTAssertEqual(try delivery(1, #"{"status":"waiting-approval","runId":"r1"}"#, #","steer":false"#), .interrupt("r1"))
        let row = try XCTUnwrap(PhoneQueueEdit(session: "ses_1", item: try json(#"{"id":"q1","state":"waiting","contentRevision":2}"#)))
        let write = try XCTUnwrap(try delivery(1)).request(session: "ses_1", row: row)
        XCTAssertEqual(write.path, "/link/api/tasks/ses_1/queue/q1/interrupt")
        XCTAssertEqual(try NativeJSON.decode(write.body), try json(#"{"runId":"r1","contentRevision":2}"#))
        XCTAssertEqual(PhoneQueueControl(write), .interrupt)
    }

    func testAMessageSaysWhatBecameOfIt() throws {
        func note(_ fields: String) throws -> PhoneSteerNote? { PhoneConversation.steerNote(try json(#"{"role":"user"\#(fields)}"#)) }
        XCTAssertNil(try note(""))
        XCTAssertNil(try note(#","steerDelivery":"consumed""#))
        XCTAssertEqual(try note(#","steerDelivery":"not-delivered""#), PhoneSteerNote(words: "未送达", tone: .red))
        XCTAssertEqual(try note(#","steered":true"#), PhoneSteerNote(words: "已追加到本轮"))
        XCTAssertEqual(try note(#","steered":true,"steerDelivery":"not-delivered""#), PhoneSteerNote(words: "追加未送达", tone: .red))
        XCTAssertEqual(try note(#","steered":true,"steerDelivery":"unknown""#), PhoneSteerNote(words: "未确认是否读取", tone: .amber))
        XCTAssertEqual(try note(#","steered":true,"steerDelivery":"pending","steerWaitsFor":"command""#)?.waitsForCommand, true)
        XCTAssertEqual(try note(#","steered":true,"steerDelivery":"pending""#), PhoneSteerNote(words: "已提交，等待读取"))
        XCTAssertEqual(try note(#","steered":true,"steerDelivery":"consumed","steerWaitsFor":"command""#), PhoneSteerNote(words: "本轮已读取"))
    }
}
