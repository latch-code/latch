import XCTest
@testable import LatchNativeCore

/** A settled turn puts its work behind one line; what a step made stays beside the answer. */
final class PhoneFoldedWorkTests: XCTestCase {
    private func turn() throws -> PhoneTurn {
        let replies = try JSONDecoder().decode(NativeJSON.self, from: Data(#"""
        [{"id":"a1","role":"assistant","state":"completed","reasoning":"Look first","text":""},
         {"id":"t1","role":"tool","state":"completed","tool":{"kind":"read"}},
         {"id":"t2","role":"tool","state":"completed","tool":{"kind":"other"},"attachments":[{"id":"p1","name":"page.png","type":"image/png"}]},
         {"id":"a2","role":"assistant","state":"completed","text":"Half way"},
         {"id":"t3","role":"tool","state":"completed","tool":{"kind":"read"}},
         {"id":"a3","role":"assistant","state":"completed","text":"Done"}]
        """#.utf8))
        return PhoneTurn(id: "u1", user: nil, replies: replies.array)
    }

    func testAPictureStaysInTheBlockItHad() throws {
        let open = PhoneConversation.blocks(try turn(), settled: true), folded = PhoneConversation.blocks(try turn(), settled: true, includeWork: false)
        XCTAssertEqual(folded.map(\.key), ["work:a1", "prose:a2", "prose:a3"])
        XCTAssertEqual(folded.first?.key, open.first?.key, "The picture is not drawn anew when the work unfolds")
        guard case let .work(_, items) = try XCTUnwrap(folded.first) else { return XCTFail("Expected the step with the picture") }
        XCTAssertEqual(items.map(\.key), ["tool:t2"])
    }
}
