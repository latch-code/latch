import XCTest
@testable import LatchNativeCore

final class PhoneOptionGroupsTests: XCTestCase {
    private let options = #"""
    [{"value":"auto","name":"Auto"},
     {"value":"a1","name":"Large","group":"Alpha"},{"value":"a2","name":"Small","group":" Alpha\n"},
     {"value":"b1","name":"Large","group":"Beta","unavailable":"no key"},{"value":"b2","name":"Mini","group":"Beta"},
     {"value":"a3","name":"Old","group":"Alpha"}]
    """#
    private func json(_ text: String) throws -> NativeJSON { try JSONDecoder().decode(NativeJSON.self, from: Data(text.utf8)) }
    private func shape<Row>(_ groups: [PhoneOptionGroup<Row>], _ value: (Row) -> String) -> [String] {
        groups.map { ($0.title ?? "-") + ":" + $0.rows.map(value).joined(separator: ",") }
    }

    func testTheSessionsMenuKeepsTheOrderAndTheHeadings() throws {
        let detail = try json(#"{"summary":{"mode":"agent"},"config":[{"id":"model","category":"model","currentValue":"a2","options":\#(options)}]}"#)
        let control = try XCTUnwrap(PhoneSessionConfig.controls(detail, harness: .null).first)
        XCTAssertEqual(shape(PhoneOptionGroups.of(control.rows), \.value), ["-:auto", "Alpha:a1,a2", "Beta:b1,b2", "Alpha:a3"])
    }

    func testANewSessionsListsKeepThem() throws {
        let harness = try json(#"{"customModels":["mine"],"catalogue":{"options":[{"id":"model","category":"model","options":\#(options)},{"id":"effort","category":"thought_level","options":\#(options)}]}}"#)
        XCTAssertEqual(shape(PhoneOptionGroups.of(PhoneStart.ownModels(harness)), \.value), ["-:auto", "Alpha:a1,a2", "Beta:b2", "Alpha:a3", "-:mine"])
        XCTAssertEqual(shape(PhoneOptionGroups.of(PhoneStart.ownThinking(harness, model: nil)), \.value), ["-:auto", "Alpha:a1,a2", "Beta:b2", "Alpha:a3"])
    }

    func testPermissionHeadingsGoWhereLatchOrdersTheModes() throws {
        let option = try json(#"{"id":"mode","category":"mode","currentValue":"a1","options":\#(options)}"#)
        let own = try XCTUnwrap(PhoneSessionConfig.permission(option, tiers: .null, known: .null))
        XCTAssertEqual(PhoneOptionGroups.of(own.rows).count, 4)
        let ranked = try XCTUnwrap(PhoneSessionConfig.permission(option, tiers: json(#"{"b1":{"tier":"plan"}}"#), known: .null))
        XCTAssertEqual(PhoneOptionGroups.of(ranked.rows).map(\.title), [nil])
        XCTAssertEqual(ranked.rows.first?.value, "b1")
    }

    func testAMenuShowsMoreThanSixtyFourModels() throws {
        let many = (0..<120).map { #"{"value":"m\#($0)","name":"Model \#($0)","group":"G\#($0 / 60)"}"# }.joined(separator: ",")
        let detail = try json(#"{"summary":{"mode":"agent"},"config":[{"id":"model","category":"model","currentValue":"m119","options":[\#(many)]}]}"#)
        let control = try XCTUnwrap(PhoneSessionConfig.controls(detail, harness: .null).first)
        XCTAssertEqual(control.label, "Model 119")
        XCTAssertEqual(PhoneOptionGroups.of(control.rows).map(\.rows.count), [60, 60])
    }

    func testASearchFindsAHeading() {
        XCTAssertTrue(PhoneOptionGroups.matches("alph", "Large a1", "Alpha"))
        XCTAssertFalse(PhoneOptionGroups.matches("alph", "Large b1", nil))
        XCTAssertTrue(PhoneOptionGroups.matches("", nil))
    }
}
