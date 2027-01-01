import XCTest
@testable import LatchNativeCore

final class PhoneNextStepsTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private func json(_ text: String) throws -> NativeJSON { try JSONDecoder().decode(NativeJSON.self, from: Data(text.utf8)) }
    private func iso(_ seconds: TimeInterval) -> String { ISO8601DateFormatter().string(from: now.addingTimeInterval(seconds)) }

    private let models = #"{"id":"model","category":"model","currentValue":"a","options":[{"value":"a","name":"A"}]}"#
    private func catalog(second: Bool = false, later: Bool = true) throws -> NativeJSON {
        let account = { (id: String) in #"{"id":"\#(id)","presetId":"codex","status":"ready","level":"L3","capabilities":{"models":{"owner":"harness","accountSwitch":true}}}"# }
        return try json(#"{"features":{"sendLater":\#(later)},"harnesses":[\#(([account("codex")] + (second ? [account("codex-work")] : [])).joined(separator: ","))]}"#)
    }
    /** The words of what the last turn offers; nil where it keeps its ordinary 重试. */
    private func offered(_ replies: String, summary: String = #""status":"failed""#, config: Bool = true, queue: String = "[]", user: String = "", canSend: Bool = true,
                         canFork: Bool = true, catalog given: NativeJSON? = nil) throws -> [String]? {
        let detail = try json(#"""
        {"summary":{"id":"s","harnessId":"codex","level":"L3",\#(summary)},"config":[\#(config ? models : "")],"queue":\#(queue),
         "messages":[{"id":"u","role":"user","text":"写完它"\#(user)}\#(replies.isEmpty ? "" : "," + replies)]}
        """#)
        let end = PhoneConversation.runEnd(detail["summary"], engine: "Codex")
        let turn = try XCTUnwrap(PhoneConversation.turns(detail["messages"].array).last)
        let found = PhoneTurnActions.of(turn, latest: true, running: false, canSend: canSend, canFork: canFork,
            ended: PhoneNextSteps.Context(detail: detail, catalog: try given ?? catalog(), end: end, now: now))
        XCTAssertTrue(found.next == nil || found.retry == nil, "重试 stands in one place")
        return found.next?.open(now: now).map { PhoneNextSteps.words($0, now: now) }
    }
    private func failed(_ code: String?, _ more: String = "") -> String {
        #"{"id":"n","role":"system","state":"failed","text":"没有完成"\#(code.map { #","errorCode":"\#($0)""# } ?? "")\#(more)}"#
    }
    private let words = #"{"id":"a","role":"assistant","state":"failed","text":"先改了两处"}"#
    private let tool = #"{"id":"t","role":"tool","state":"completed","toolName":"shell","tool":{"kind":"execute"}}"#
    private func end(_ reason: String, _ more: String = "") -> String { #""status":"interrupted","runEnd":{"reason":"\#(reason)","at":"2027-01-01T00:00:00Z"\#(more)}"# }

    func testATurnThatGotSomewhereGoesOnBeforeItIsSentAgain() throws {
        XCTAssertEqual(try offered(words + "," + failed(nil)), ["继续", "重试"])
        XCTAssertEqual(try offered(tool + "," + failed("service-busy")), ["继续", "重试"])
        XCTAssertEqual(try offered(failed(nil)), ["重试"], "nothing came")
        XCTAssertEqual(try offered(#"{"id":"a","role":"assistant","state":"failed","text":" \n"},"# + failed(nil)), ["重试"])
        XCTAssertEqual(try offered(words), ["继续", "重试"], "no note of its own")
        XCTAssertNil(try offered(#"{"id":"a","role":"assistant","state":"completed","text":"好了"}"#, summary: #""status":"idle""#))
    }

    func testTheWayARunEndedDecides() throws {
        XCTAssertEqual(try offered(words, summary: end("process-exited")), ["继续", "重试", "在新会话中继续"])
        XCTAssertEqual(try offered("", summary: end("host-stopped")), ["重试", "在新会话中继续"])
        XCTAssertEqual(try offered(words, summary: end("login-required")), ["重试"])
        XCTAssertEqual(try offered(words, summary: end("forced-stop")), ["在新会话中继续"])
        XCTAssertEqual(try offered(words, summary: end("turn-ended", #","unknownResultCount":1"#)), ["在新会话中继续"])
        XCTAssertEqual(try offered(words, summary: end("process-exited"), canSend: false), ["在新会话中继续"])
        XCTAssertEqual(try offered(words, summary: end("process-exited"), canSend: false, canFork: false), [])
    }

    func testAForcedStopGoesOnOnlyOnceItsResultsAreChecked() throws {
        let left = #","unknownResultCount":2"#
        XCTAssertEqual(try offered(tool, summary: end("forced-stop", left)), ["在新会话中继续"])
        XCTAssertEqual(try offered(tool, summary: end("forced-stop", left) + #","board":{"group":"deliver","settle":"2027-01-01T00:00:00Z"}"#), ["继续", "重试", "在新会话中继续"])
    }

    func testAFailuresOwnWayOnComesInsteadOfSendingAgain() throws {
        XCTAssertEqual(try offered(words + "," + failed("context-full")), ["在新会话中继续"])
        XCTAssertEqual(try offered(words + "," + failed("context-full"), canFork: false), ["继续", "重试"])
        XCTAssertEqual(try offered(failed("model-unavailable")), ["换个模型"])
        XCTAssertEqual(try offered(failed("model-unavailable"), config: false), ["重试"])
        XCTAssertEqual(try offered(words + "," + failed("model-incomplete")), ["继续生成"])
        XCTAssertEqual(try offered(failed("workspace-changed")), [])
        XCTAssertEqual(try offered(failed("agent-start-failed")), ["重试"], "a phone cannot open the Harness's settings")
    }

    func testAUsedUpLimitOffersAnotherAccountAndAWait() throws {
        let used = failed("usage-limited", #","resetsAt":"\#(iso(3600))""#)
        let clock = PhoneTime.clock(now.addingTimeInterval(3600))
        XCTAssertEqual(try offered(words + "," + used, catalog: catalog(second: true)), ["换账号", clock + " 继续", "继续"])
        XCTAssertEqual(try offered(used), ["换个模型", clock + " 重试", "重试"])
        XCTAssertEqual(try offered(words + "," + used, config: false), [clock + " 继续", "继续", "重试"])
        XCTAssertEqual(try offered(used, catalog: catalog(later: false)), ["换个模型", "重试"])
        XCTAssertEqual(try offered(used, queue: #"[{"id":"q","state":"waiting","text":"x","sendAt":"\#(iso(60))"}]"#), ["换个模型", "重试"], "one a session")
        for seconds: TimeInterval in [-60, 9 * 86_400] {
            XCTAssertEqual(try offered(failed("usage-limited", #","resetsAt":"\#(iso(seconds))""#)), ["换个模型", "重试"])
        }
        XCTAssertEqual(try offered(used, canSend: false), [])
    }

    func testAWaitKeepsTheWarningAndGoesWithItsTime() throws {
        let detail = try json(#"{"summary":{"status":"failed"},"messages":[{"id":"u","role":"user","text":"跑一下"},\#(tool),\#(failed("usage-limited", #","resetsAt":"\#(iso(90))""#))]}"#)
        let turn = try XCTUnwrap(PhoneConversation.turns(detail["messages"].array).last)
        let next = try XCTUnwrap(PhoneTurnActions.of(turn, latest: true, running: false, canSend: true, canFork: true,
            ended: PhoneNextSteps.Context(detail: detail, catalog: catalog(), end: nil, now: now)).next)
        guard case let .send(.pickUp, message, at) = next.steps[0], case let .send(.retry, again, nil) = next.steps[2] else { return XCTFail("\(next.steps)") }
        XCTAssertEqual(at, iso(90))
        XCTAssertNil(message.warning)
        XCTAssertEqual(again.prompt, "跑一下")
        XCTAssertNotNil(again.warning)
        XCTAssertEqual(next.note, "n")
        XCTAssertEqual(next.open(now: now.addingTimeInterval(91)).count, 2)
    }

    func testNothingIsSentAgainForATurnOfTheHarnesssOwn() throws {
        XCTAssertEqual(try offered(words + "," + failed(nil), user: #","ownTurn":{"cause":"timer"}"#), [])
    }

    func testWhatWaitsForItsTimeStandsOutsideTheOrder() throws {
        let item = try json(#"{"id":"q2","state":"waiting","text":"x","sendAt":"\#(iso(3600))"}"#)
        let paused = try json(#"{"id":"q1","state":"parked","text":"y"}"#)
        func delivery(_ status: String) -> PhoneQueueDelivery? {
            PhoneQueueDelivery(item: item, detail: .object(["summary": .object(["status": .string(status)]), "queue": .array([paused, item]), "steer": .bool(true)]),
                summary: .object(["status": .string(status), "runId": .string("run")]), control: true, stopping: false)
        }
        XCTAssertEqual(delivery("idle"), .send)
        XCTAssertNil(delivery("running"))
        XCTAssertEqual(PhoneQueueControl.due(item, now: now), PhoneTime.clock(now.addingTimeInterval(3600)) + " 发送")
        XCTAssertNil(PhoneQueueControl.due(paused, now: now))
    }

    func testTimesAreSaidByTheDay() {
        var calendar = Calendar(identifier: .gregorian); calendar.timeZone = .current
        func at(_ day: Int, _ hour: Int, _ minute: Int) -> Date { calendar.date(from: DateComponents(year: 2027, month: 1, day: day, hour: hour, minute: minute))! }
        XCTAssertEqual(PhoneTime.due(at(1, 14, 31), now: at(1, 9, 0)), "14:31")
        XCTAssertEqual(PhoneTime.due(at(2, 3, 0), now: at(1, 9, 0)), "明天 03:00")
        XCTAssertEqual(PhoneTime.due(at(6, 9, 0), now: at(1, 9, 0)), "1月6日 09:00")
    }
}
