import Foundation
import LatchNativeCore

func phoneDictationDraftFixture(_ input: [String: Any]) throws -> [String: Any] {
    guard let draft = input["draft"] as? String, let words = input["words"] as? String else { throw NativeFailure.invalidRecord }
    let references = PhoneInputReferences(draft, collapseQuotes: true)
    let selection = (input["location"] as? Int).map { NSRange(location: $0, length: input["length"] as? Int ?? 0) }
    let writing = PhoneDictationDraft(references.display, after: selection)
    let current = (input["edited"] as? String).map { PhoneInputReferences($0, collapseQuotes: true).display } ?? references.display
    guard let updated = writing.inserting(words, in: current) else { return ["text": NSNull(), "caret": NSNull()] }
    return ["text": references.restore(updated.text), "caret": updated.caret.location]
}
