import Foundation
import LatchNativeCore

/**
 * The note a rejection carries: offered only where it can reach the model, its own text apart from the input's draft,
 * gone with its approval, and checked as the Host checks it. `notes` are run through the check as given, for the caller
 * to compare with the Host's own `rejectionNote`.
 */
func rejectionNoteFixture(_ input: Data) throws -> [String: Any] {
    // JSONSerialization drops a leading U+FEFF inside a string; the product's bounded JSONDecoder retains it.
    let request = try NativeJSON.decode(input)
    var mismatches: [String] = []
    func expect(_ ok: Bool, _ label: String) { if !ok { mismatches.append(label) } }

    let takes = NativeJSON.object(["capabilities": .object(["permission": .object(["rejectionNote": .bool(true)])])])
    let plain = NativeJSON.object(["capabilities": .object(["permission": .object([:])])])
    let approval = NativeJSON.object(["id": .string("apr_1"), "toolName": .string("bash")])
    let plan = NativeJSON.object(["id": .string("apr_plan"), "tool": .object(["plan": .string("1. 改 README")])])
    expect(PhoneRejectionNote.offered(approval, harness: takes, mayType: true), "offered where the Harness takes a note")
    expect(!PhoneRejectionNote.offered(approval, harness: plain, mayType: true), "not offered where the Harness drops it")
    expect(!PhoneRejectionNote.offered(approval, harness: .null, mayType: true), "not offered without the Harness")
    expect(!PhoneRejectionNote.offered(approval, harness: takes, mayType: false), "not offered where typing is refused")
    expect(!PhoneRejectionNote.offered(plan, harness: takes, mayType: true), "not offered for a plan")
    expect(!PhoneRejectionNote.offered(.object(["toolName": .string("bash")]), harness: takes, mayType: true), "not offered without an id")

    // Closed: 拒绝 carries nothing, whatever the text.
    var note = PhoneRejectionNote()
    note.text = "别动 main"
    expect(!note.isOpen(for: "apr_1") && note.note(rejecting: "apr_1") == nil, "closed note carries nothing")
    note.begin("apr_1")
    expect(note.text.isEmpty && note.isOpen(for: "apr_1"), "begin opens an empty note")
    expect(note.note(rejecting: "apr_1") == nil && note.problem(for: "apr_1") == nil, "an empty note is a plain 拒绝")
    note.text = "  \r\n改用 rebase\r\n  "
    expect(note.note(rejecting: "apr_1") == "改用 rebase", "the note is trimmed with line breaks normalised")
    expect(note.note(rejecting: "apr_2") == nil, "only the approval it was opened for")
    note.follow(showing: "apr_1", offered: true)
    expect(note.isOpen(for: "apr_1") && note.text == "  \r\n改用 rebase\r\n  ", "the same approval keeps the note")
    note.follow(showing: "apr_2", offered: true)
    expect(note.approvalId == nil && note.text.isEmpty, "another approval closes it")
    note.follow(showing: "apr_1", offered: true)
    expect(note.approvalId == nil, "it does not come back with the approval")
    note.begin("apr_1"); note.text = "x"
    note.follow(showing: nil, offered: true)
    expect(note.approvalId == nil && note.text.isEmpty, "no approval closes it")
    note.begin("apr_1"); note.text = "x"
    note.follow(showing: "apr_1", offered: false)
    expect(note.approvalId == nil, "no longer offered closes it")
    note.begin("apr_1"); note.text = "x"
    note.end()
    expect(note.approvalId == nil && note.text.isEmpty, "取消 closes it")

    // A note that cannot go says why, and 拒绝 then goes without it.
    note.begin("apr_1")
    note.text = String(repeating: "字", count: PhoneConversation.rejectionNoteLimit)
    expect(note.note(rejecting: "apr_1") != nil && note.problem(for: "apr_1") == nil, "500 characters go")
    note.text += "字"
    expect(note.note(rejecting: "apr_1") == nil && note.problem(for: "apr_1") == PhoneRejectionNote.tooLong, "501 characters do not")
    note.text = "a\u{202E}b"
    expect(note.note(rejecting: "apr_1") == nil && note.problem(for: "apr_1") == PhoneRejectionNote.hiddenCharacters, "hidden characters do not")
    expect(note.problem(for: "apr_2") == nil, "a problem is said only for its own approval")
    // An agent's quoted answer pasted in is never part of the note.
    note.text = "换个办法\n\n" + PhoneSideQuestions.answerHeading + "\n> 旧回答"
    expect(note.note(rejecting: "apr_1") == "换个办法", "a quoted answer is left out")

    let checked: [Any] = request["notes"].array.map { item in
        switch PhoneRejectionNote.check(item.string ?? "") {
        case let .note(text)?: ["note": text] as [String: Any]
        case .problem?: ["problem": true]
        case nil: [:]
        }
    }
    return ["mismatches": mismatches, "checked": checked]
}
