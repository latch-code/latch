import XCTest
@testable import LatchNativeCore

final class PhoneQuestionLimitsTests: XCTestCase {
    private func item(_ text: String) throws -> NativeJSON { try JSONDecoder().decode(NativeJSON.self, from: Data(text.utf8)) }
    private func accepts(_ item: NativeJSON, _ text: String, chosen: Int = 0) -> Bool {
        PhoneQuestionField.problem(item, chosen: chosen, text: text) == nil
    }

    func testCountsTheChoicesOfAMultipleAnswer() throws {
        let several = try item(#"{"id":"q","multiple":true,"minAnswers":2,"maxAnswers":3,"options":[{"id":"a"},{"id":"b"},{"id":"c"},{"id":"d"}]}"#)
        XCTAssertTrue(accepts(several, "", chosen: 0), "Nothing answered yet is not a wrong answer")
        XCTAssertEqual(PhoneQuestionField.problem(several, chosen: 1, text: " "), "还差 1 项 · 选 2–3 项")
        XCTAssertTrue(accepts(several, "own words", chosen: 1), "The person's own words count as one")
        XCTAssertEqual(PhoneQuestionField.problem(several, chosen: 3, text: "x"), "多了 1 项 · 选 2–3 项")
        let single = try item(#"{"id":"q","multiple":false,"minAnswers":2,"options":[{"id":"a"}]}"#)
        XCTAssertTrue(accepts(single, "", chosen: 1))
        let question = NativeJSON.object(["questions": .array([several])])
        XCTAssertNil(PhoneQuestionField.submission(question, choices: ["q": ["a"]], other: [:], decline: false))
        XCTAssertNotNil(PhoneQuestionField.submission(question, choices: ["q": ["a", "b"]], other: [:], decline: false))
    }

    func testLengthCountsCodePointsOfTheAnswerItself() throws {
        let field = try item(#"{"minLength":2,"maxLength":4,"options":[]}"#)
        XCTAssertEqual(PhoneQuestionField.problem(field, text: " a "), "还差 1 个字 · 2–4 个字")
        XCTAssertTrue(accepts(field, "👨‍👩"), "Three code points in one drawn character")
        XCTAssertEqual(PhoneQuestionField.problem(field, text: "👨‍👩‍👧"), "多了 1 个字 · 2–4 个字")
        XCTAssertTrue(accepts(try item(#"{"input":"note","maxLength":2,"options":[]}"#), "a longer remark"))
        XCTAssertTrue(accepts(try item(#"{"maxLength":2,"options":[{"id":"a"}]}"#), "other words"))
    }

    func testFormats() throws {
        func check(_ format: String, _ good: [String], _ bad: [String], line: UInt = #line) throws {
            let field = try item(#"{"format":"\#(format)","options":[]}"#)
            for text in good { XCTAssertTrue(accepts(field, text), text, line: line) }
            for text in bad { XCTAssertFalse(accepts(field, text), text, line: line) }
        }
        try check("email", ["a@b", "me.you+x@example.test", " a@b "], ["a", "a@", "@b", "a b@c", "a@b@c"])
        try check("uri", ["https://example.test/a?b=c", "mailto:a@b", "X-y.z+1:q"], ["example.test", "://a", "1a:b", "https:", "a: b"])
        try check("date", ["2026-12-31", "2028-02-29"], ["2026-02-29", "2026-13-01", "2026-00-10", "2026-01-00", "26-1-1", "2026-12-31T10:00Z", "２０２６-12-31"])
        try check("date-time", ["2026-12-31T09:30Z", "2026-12-31t09:30:15.250+08:00", "2026-12-31T09:30"],
                  ["2026-12-31", "2026-12-31 09:30", "2026-13-31T09:30Z", "2026-12-31T25:00Z", "2026-12-31Tnoon"])
        XCTAssertTrue(accepts(try item(#"{"format":"a-new-one","options":[]}"#), "anything"))
    }

    func testAPickedDateIsAnAnswer() throws {
        let zone = try XCTUnwrap(TimeZone(secondsFromGMT: 8 * 3600)), moment = Date(timeIntervalSince1970: 1_798_680_600)
        for (kind, format, text) in [(PhoneQuestionField.Kind.date, "date", "2026-12-31"), (.dateTime, "date-time", "2026-12-31T09:30:00+08:00")] {
            XCTAssertEqual(PhoneQuestionField.text(moment, kind: kind, zone: zone), text)
            XCTAssertTrue(accepts(try item(#"{"format":"\#(format)","options":[]}"#), text))
            let read = try XCTUnwrap(PhoneQuestionField.date(text, kind: kind, zone: zone))
            XCTAssertEqual(PhoneQuestionField.text(read, kind: kind, zone: zone), text)
        }
        for text in ["tomorrow", "2026-02-30"] { XCTAssertNil(PhoneQuestionField.date(text, kind: .date), text) }
    }

    func testHintsOnlyWhereThereIsALimit() throws {
        let hints: [(String, String?)] = [
            (#"{"options":[]}"#, nil),
            (#"{"minLength":1,"options":[]}"#, nil),
            (#"{"maxLength":40,"options":[]}"#, "最多 40 个字"),
            (#"{"minLength":8,"options":[]}"#, "至少 8 个字"),
            (#"{"format":"email","maxLength":64,"options":[]}"#, "邮箱地址 · 最多 64 个字"),
            (#"{"input":"note","maxLength":40,"options":[]}"#, nil),
            (#"{"input":"integer","minimum":1,"options":[]}"#, "整数 · 最小 1"),
            (#"{"multiple":true,"options":[{"id":"a"},{"id":"b"}]}"#, nil),
            (#"{"multiple":true,"minAnswers":2,"maxAnswers":2,"options":[{"id":"a"},{"id":"b"},{"id":"c"}]}"#, "选 2 项"),
            (#"{"multiple":true,"maxAnswers":3,"input":"options","options":[{"id":"a"},{"id":"b"},{"id":"c"}]}"#, nil),
            (#"{"multiple":true,"maxAnswers":2,"options":[{"id":"a"},{"id":"b"},{"id":"c"}]}"#, "最多选 2 项"),
            (#"{"maxLength":-3,"options":[]}"#, nil),
        ]
        for (json, hint) in hints { XCTAssertEqual(PhoneQuestionField.hint(try item(json)), hint, json) }
    }

    func testTheCardOpensWithWhatTheAgentProposed() throws {
        let question = try item(#"""
        {"questions":[
          {"id":"one","multiple":false,"initialOptionIds":["b","a"],"initialText":"dropped","options":[{"id":"a"},{"id":"b"}]},
          {"id":"many","multiple":true,"initialOptionIds":["a","gone","b"],"initialText":"kept","options":[{"id":"a"},{"id":"b"}]},
          {"id":"note","multiple":false,"input":"note","initialOptionIds":["a"],"initialText":"because","options":[{"id":"a"}]},
          {"id":"only","multiple":false,"input":"options","initialText":"ignored","options":[{"id":"a"}]},
          {"id":"words","multiple":false,"initialText":"main","options":[]}]}
        """#)
        let opening = PhoneQuestionField.opening(question)
        XCTAssertEqual(opening.choices, ["one": ["b"], "many": ["a", "b"], "note": ["a"]])
        XCTAssertEqual(opening.other, ["many": "kept", "note": "because", "words": "main"])
    }
}
