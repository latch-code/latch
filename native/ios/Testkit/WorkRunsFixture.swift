import Foundation
import LatchNativeCore

/**
 * The web's run rule on the phone (`PhoneWorkRuns`): each case's work rows as the web test writes them (`run[c1,~t1,c2]`,
 * `~` for a thought), a run's words and glyph, and an opened list cut by `cap`.
 */
func phoneWorkRunsFixture(_ input: Data) throws -> [String: Any] {
    let value = try NativeJSON.decode(input)
    func row(_ item: PhoneWorkItem) -> String {
        switch item {
        case let .tool(message): message["id"].string ?? ""
        case let .thinking(message): "~" + (message["id"].string ?? "")
        case let .run(items): "run[" + items.map(row).joined(separator: ",") + "]"
        }
    }
    func steps(_ messages: [NativeJSON]) -> [PhoneWorkItem] {
        messages.map { $0["role"].string == "tool" ? .tool($0) : .thinking($0) }
    }
    let user: NativeJSON = .object(["id": .string("u"), "role": .string("user"), "text": .string("u")])
    let cases = value["cases"].array.map { entry -> [Any] in
        let turn = PhoneConversation.turns([user] + entry["replies"].array)[0]
        return PhoneConversation.blocks(turn, settled: !entry["live"].bool).map { block -> Any in
            switch block {
            case let .work(_, items): items.map(row)
            case let .prose(message), let .note(message): message["id"].string ?? ""
            }
        }
    }
    let caps = value["caps"].array.map { entry -> [String: Any] in
        let capped = PhoneWorkRuns.cap(steps(entry["items"].array), liveId: entry["liveId"].string)
        return ["shown": capped.shown.map(row), "rest": capped.rest.map(row), "tail": capped.tail.map(row), "count": capped.count]
    }
    return [
        "cases": cases,
        "words": value["words"].array.map { PhoneWorkRuns.words($0.array) },
        "glyphs": value["glyphs"].array.map { PhoneWorkRuns.glyph($0.array).rawValue },
        "caps": caps,
    ]
}
