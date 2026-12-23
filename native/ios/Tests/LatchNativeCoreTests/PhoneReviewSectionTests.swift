import XCTest
@testable import LatchNativeCore

/** What an opened fold of a diff stays, while picked lines cut it into pieces. */
final class PhoneReviewSectionTests: XCTestCase {
    private let lines = (1...60).map { number in
        PhoneReviewLine(kind: number == 1 || number == 60 ? .add : .context, text: "line \(number)", oldLine: number, newLine: number)
    }
    private func sections(picked: Int? = nil) -> [PhoneDiffSection] {
        PhoneReview.sections(lines) { $0.newLine == picked }
    }

    func testSectionsCoverTheLinesInOrder() {
        for sections in [sections(), sections(picked: 30)] {
            XCTAssertEqual(sections.flatMap { Array($0.range) }, Array(lines.indices))
            for section in sections {
                switch section.segment {
                case let .lines(part), let .gap(part): XCTAssertEqual(part, Array(lines[section.range]))
                }
            }
        }
    }

    func testBothSidesOfAPickedLineStayOpen() {
        let whole = sections()
        XCTAssertEqual(whole.map(\.range), [0..<4, 4..<56, 56..<60])
        let opened: Set<Range<Int>> = [whole[1].range]
        let split = sections(picked: 30)
        XCTAssertEqual(split.map(\.range), [0..<4, 4..<26, 26..<33, 33..<56, 56..<60])
        XCTAssertTrue(split[1].opened(opened))
        XCTAssertTrue(split[3].opened(opened))
        // Letting the line go joins them again.
        XCTAssertTrue(sections()[1].opened(opened))
    }

    func testAnotherFoldStaysFolded() {
        let split = sections(picked: 30)
        let opened: Set<Range<Int>> = [split[3].range]
        XCTAssertFalse(split[1].opened(opened))
        XCTAssertTrue(split[3].opened(opened))
    }
}
