import XCTest
@testable import LatchNativeCore

final class PhoneBackgroundTests: XCTestCase {
    private func json(_ text: String) throws -> NativeJSON { try JSONDecoder().decode(NativeJSON.self, from: Data(text.utf8)) }
    private func detail(_ rows: String) throws -> NativeJSON { try json(#"{"messages":[],"background":[\#(rows)]}"#) }
    private let server = #"{"id":"b1","kind":"command","label":"pnpm dev","since":"2027-01-01T00:00:00Z","stoppable":true}"#

    func testTheListIsTheHarnesssOwnWithNoClockForATimer() throws {
        let work = PhoneBackgroundWork.list(try detail(server + #","# + #"""
        {"id":"b2","kind":"timer","label":"检查\u202e构建","since":"2027-01-01T00:00:00Z"},{"id":"b3","kind":"agent","label":"复核","stopping":true,"stoppable":true},{"kind":"task","label":"x"}
        """#), stops: PhoneSubagentStops())
        XCTAssertEqual(work.map(\.id), ["b1", "b2", "b3"])
        XCTAssertEqual(work.map(\.kind), [.command, .timer, .agent])
        XCTAssertEqual(work.map { $0.since != nil }, [true, false, false])
        XCTAssertEqual(work.map(\.stoppable), [true, false, true])
        XCTAssertEqual(work.map(\.stopping), [false, false, true])
        XCTAssertFalse(work[1].label.unicodeScalars.contains("\u{202e}"), "hidden characters are drawn")
        XCTAssertEqual(PhoneBackgroundWork.words(3), "后台 3 项")
    }

    func testAStopIsKeptUntilTheListSaysMore() throws {
        var stops = PhoneSubagentStops()
        let key = PhoneBackgroundWork.stopKey("b1")
        XCTAssertTrue(stops.begin(key)); XCTAssertFalse(stops.begin(key), "one at a time")
        stops.answered(key, ok: true)
        let running = try detail(server)
        stops.observe(running)
        XCTAssertEqual(PhoneBackgroundWork.list(running, stops: stops).map(\.stopping), [true], "answered is not ended")
        stops.observe(try detail(server.replacingOccurrences(of: #""stoppable":true"#, with: #""stoppable":true,"stopping":true"#)))
        XCTAssertFalse(stops.contains(key))
        XCTAssertTrue(stops.begin(key))
        stops.observe(try detail(""))
        XCTAssertFalse(stops.contains(key), "gone from the list")
        XCTAssertTrue(stops.begin(key)); stops.answered(key, ok: false)
        XCTAssertEqual(PhoneBackgroundWork.list(running, stops: stops).map(\.stopping), [false], "a refused stop can be pressed again")
    }

    func testOnlyASessionAtRestCarriesTheCount() throws {
        let task = try json(#"{"status":"idle","background":{"tasks":1,"commands":2}}"#)
        XCTAssertEqual(PhoneBackgroundWork.atRest(task, status: .read), 3)
        XCTAssertEqual(PhoneBackgroundWork.atRest(task, status: .failed), 3)
        for status in [PhoneRowStatus.running, .stopping, .waiting, .silent, .frozen] { XCTAssertNil(PhoneBackgroundWork.atRest(task, status: status)) }
        XCTAssertNil(PhoneBackgroundWork.atRest(try json(#"{"status":"idle"}"#), status: .read))
    }
}
