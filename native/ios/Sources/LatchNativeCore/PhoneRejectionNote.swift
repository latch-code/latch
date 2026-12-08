import Foundation

/**
 * Refusing with a note is a mode the person opens on the approval (拒绝并说明…): only what is written after that is the
 * note, in a text of its own, so the input's draft is never a note, never sent with a rejection and never cleared by
 * one. The mode belongs to the approval it was opened for and closes when that approval stops showing or the note is no
 * longer offered; 取消 closes it too. A note that cannot go never stands in the way of refusing: 拒绝 stays 拒绝. Kept
 * in memory only, as the drawer that holds it.
 */
public struct PhoneRejectionNote: Equatable, Sendable {
    /** The approval the note is being written for; nil while the mode is closed. */
    public private(set) var approvalId: String?
    /** The note's own text. */
    public var text = ""

    public init() {}

    /**
     * Whether a rejection of this approval may carry a note: only a Harness that hands one on to its model
     * (`permission.rejectionNote`), only where this device may type into the session (a note is model input, and the
     * Host checks it as such), and never for a plan, whose 拒绝 keeps planning.
     */
    public static func offered(_ approval: NativeJSON, harness: NativeJSON, mayType: Bool) -> Bool {
        harness["capabilities"]["permission"]["rejectionNote"].bool && mayType && approval["id"].string?.isEmpty == false
            && PhoneConversation.approvalPlan(approval) == nil
    }

    public func isOpen(for approvalId: String?) -> Bool { self.approvalId != nil && self.approvalId == approvalId }

    /** Opens the mode for this approval with an empty note. */
    public mutating func begin(_ approvalId: String) {
        self.approvalId = approvalId
        text = ""
    }

    /** Closes the mode; the note goes with it. */
    public mutating func end() {
        approvalId = nil
        text = ""
    }

    /** Another approval showing, none, or the note no longer offered: the mode closes and does not come back with it. */
    public mutating func follow(showing approvalId: String?, offered: Bool) {
        if self.approvalId != nil && (self.approvalId != approvalId || !offered) { end() }
    }

    /** Why the open note cannot go, said under it; nil when it can, or there is nothing written. */
    public func problem(for approvalId: String?) -> String? {
        guard isOpen(for: approvalId), case let .problem(reason)? = Self.check(text) else { return nil }
        return reason
    }

    /** What 拒绝 carries for this approval: the note only while the mode is open for it and the Host would take it. */
    public func note(rejecting approvalId: String?) -> String? {
        guard isOpen(for: approvalId), case let .note(note)? = Self.check(text) else { return nil }
        return note
    }

    public enum Checked: Equatable, Sendable {
        case note(String)
        case problem(String)
    }

    public static let tooLong = "说明最多 \(PhoneConversation.rejectionNoteLimit) 个字"
    public static let hiddenCharacters = "说明含不可见字符"

    /**
     * The note as the Host's `rejectionNote` takes it: line breaks made `\n`, trimmed as JavaScript trims, at most 500
     * code points, and no line that its security escaping would change. Anything the Host would refuse is a problem
     * here, so 拒绝 with it open never fails for the note. Nil when nothing is left to send.
     */
    public static func check(_ text: String) -> Checked? {
        var lines = String.UnicodeScalarView()
        var afterReturn = false
        for scalar in PhoneSideQuestions.withoutAnswers(text).unicodeScalars {
            defer { afterReturn = scalar == "\r" }
            if scalar == "\n" && afterReturn { continue }
            lines.append(scalar == "\r" ? "\n" : scalar)
        }
        let scalars = Array(lines)
        guard let first = scalars.firstIndex(where: { !trimmed($0) }), let last = scalars.lastIndex(where: { !trimmed($0) }) else { return nil }
        let note = Array(scalars[first...last])
        if note.count > PhoneConversation.rejectionNoteLimit { return .problem(tooLong) }
        if note.split(separator: "\n", omittingEmptySubsequences: false).contains(where: { escapes(Array($0)) }) { return .problem(hiddenCharacters) }
        return .note(String(String.UnicodeScalarView(note)))
    }

    /** JavaScript's `trim`: its white space and line terminators, so U+FEFF goes and U+0085 stays, as on the Host. */
    private static func trimmed(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x09...0x0D, 0xFEFF, 0x2028, 0x2029: true
        default: scalar.properties.generalCategory == .spaceSeparator
        }
    }

    // The Host's escapeSecurityText, as the macOS confirmation helper ports it: whether it would change this line.
    private static let combiningRun = 4
    private nonisolated(unsafe) static let pictographic = try! NSRegularExpression(pattern: "^\\p{Extended_Pictographic}$")

    private static func escapes(_ line: [Unicode.Scalar]) -> Bool {
        var marks = 0
        for (index, scalar) in line.enumerated() {
            if invisible(scalar) && !joinsEmoji(line, index) { return true }
            switch scalar.properties.generalCategory {
            case .nonspacingMark, .spacingMark, .enclosingMark:
                marks += 1
                if marks > combiningRun { return true }
            default: marks = 0
            }
        }
        return false
    }

    private static func invisible(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .control, .format, .surrogate, .privateUse, .unassigned, .lineSeparator, .paragraphSeparator: true
        default: scalar.properties.isDefaultIgnorableCodePoint
        }
    }

    private static func shownPictograph(_ scalar: Unicode.Scalar?) -> Bool {
        guard let scalar, !invisible(scalar) else { return false }
        let text = String(Character(scalar))
        return pictographic.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    /** A zero-width joiner between two pictographs, and a presentation selector after a pictograph or in a keycap. */
    private static func joinsEmoji(_ line: [Unicode.Scalar], _ index: Int) -> Bool {
        let before = index > 0 ? line[index - 1] : nil
        let after = index + 1 < line.count ? line[index + 1] : nil
        switch line[index].value {
        case 0x200D: return shownPictograph(before) && shownPictograph(after)
        case 0xFE0E, 0xFE0F:
            if shownPictograph(before) { return true }
            guard let before, let after else { return false }
            return "0123456789#*".unicodeScalars.contains(before) && after.value == 0x20E3
        default: return false
        }
    }
}
