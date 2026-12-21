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
            case let .work(_, items): return items.map(row)
            case let .prose(message): return message["id"].string ?? ""
            case let .note(message): return message["id"].string ?? ""
            case let .ui(message): return message["id"].string ?? ""
            }
        }
    }
    let caps = value["caps"].array.map { entry -> [String: Any] in
        let capped = PhoneWorkRuns.cap(steps(entry["items"].array), liveId: entry["liveId"].string)
        return ["shown": capped.shown.map(row), "rest": capped.rest.map(row), "tail": capped.tail.map(row), "count": capped.count]
    }
    let disclosures = value["disclosures"].array.map { sequence -> [[[String]]] in
        var state = PhoneWorkDisclosure()
        func render(_ item: PhoneWorkItem) -> String {
            switch item {
            case let .tool(message):
                let id = message["id"].string ?? ""
                return state.isStepOpen(id) ? "\(id)*" : id
            case let .thinking(message):
                let id = message["id"].string ?? ""
                switch state.thoughtChoice(id) {
                case true: return "~\(id)*"
                case false: return "~\(id)-"
                case nil: return "~\(id)"
                }
            case let .run(items):
                let open = state.isRunOpen(items) ? "*" : ""
                let rest = state.isRestOpen(items) ? "+" : ""
                return "run\(open)\(rest)[" + items.map(render).joined(separator: ",") + "]"
            }
        }
        func sync(_ blocks: [PhoneTurnBlock]) {
            for block in blocks {
                guard case let .work(_, items) = block else { continue }
                for item in items {
                    if case let .run(children) = item {
                        state.syncOpenRun(children)
                        state.syncOpenRest(children)
                    }
                }
            }
        }
        func findRun(_ blocks: [PhoneTurnBlock], containing targetId: String) -> [PhoneWorkItem]? {
            for block in blocks {
                guard case let .work(_, items) = block else { continue }
                for item in items {
                    if case let .run(children) = item, PhoneWorkDisclosure.memberIds(children).contains(targetId) {
                        return children
                    }
                }
            }
            return nil
        }
        return sequence["frames"].array.map { frame -> [[String]] in
            let turn = PhoneConversation.turns([user] + frame["replies"].array)[0]
            let blocks = PhoneConversation.blocks(turn, settled: !frame["live"].bool)
            sync(blocks)
            for action in frame["actions"].array {
                let id = action["id"].string ?? ""
                let inRun = findRun(blocks, containing: id) != nil
                switch action["kind"].string ?? "" {
                case "toggleRun":
                    if let children = findRun(blocks, containing: id) { state.toggleRun(children) }
                case "toggleStep":
                    state.toggleStep(id, inRun: inRun)
                case "openRest":
                    if let children = findRun(blocks, containing: id) { state.setRestOpen(children, open: true) }
                case "setThought":
                    state.setThoughtChoice(id, open: action["open"].bool, keepRunOpen: !action["live"].bool, inRun: inRun)
                default:
                    break
                }
                sync(blocks)
            }
            return blocks.compactMap { block -> [String]? in
                guard case let .work(_, items) = block else { return nil }
                return items.map(render)
            }
        }
    }
    return [
        "cases": cases,
        "visibility": value["visibility"].array.map { replies -> [String: Any] in
            let turn = PhoneConversation.turns([user] + replies.array)[0]
            return ["waiting": PhoneConversation.waitingForReply(turn),
                    "folded": PhoneConversation.blocks(turn, settled: true, includeWork: false).map(\.key)]
        },
        "words": value["words"].array.map { PhoneWorkRuns.words($0.array) },
        "glyphs": value["glyphs"].array.map { PhoneWorkRuns.glyph($0.array).rawValue },
        "caps": caps,
        "disclosures": disclosures,
    ]
}
