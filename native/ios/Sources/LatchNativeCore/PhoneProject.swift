import Foundation

/** Only a saved workspace ID can be a destination. A name, path or suggested start location is not ownership. */
public struct PhoneProject: Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let summary: NativeJSON
    public let available: Bool

    public static func valid(_ id: String) -> Bool {
        id != "default" && LinkBytes.matches(id, "[a-z0-9][a-z0-9_-]{0,63}")
    }

    public static func all(_ snapshot: NativeJSON) -> [PhoneProject] {
        var seen = Set<String>()
        let summaries = Dictionary(snapshot["projectCoordinators"].array.compactMap { item -> (String, NativeJSON)? in
            guard let id = item["projectId"].string else { return nil }
            return (id, item)
        }, uniquingKeysWith: { first, _ in first })
        return snapshot["catalog"]["workspaces"].array.compactMap { workspace in
            guard let id = workspace["id"].string, valid(id), seen.insert(id).inserted else { return nil }
            let name = workspace["name"].string?.trimmingCharacters(in: .whitespacesAndNewlines)
            return Self(id: id, name: name.flatMap { $0.isEmpty ? nil : $0 } ?? id, summary: summaries[id] ?? .null,
                        available: workspace["unavailable"] == .null)
        }
    }

    /** Only the current catalog resolves a shortcut. Index once per snapshot, including projects without sessions. */
    public struct Directory: Sendable {
        public let ordered: [PhoneProject]
        public let byShelf: [String: PhoneProject]

        public init(_ snapshot: NativeJSON) {
            ordered = PhoneProject.all(snapshot)
            byShelf = Dictionary(uniqueKeysWithValues: ordered.map { ("project:" + $0.id, $0) })
        }

        public subscript(_ id: String) -> PhoneProject? { byShelf["project:" + id] }

        public func remaining(shelves: [PhoneShelf], query: String) -> [PhoneProject] {
            let shown = Set(shelves.map(\.id))
            let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
            return ordered.filter {
                !shown.contains("project:" + $0.id) && (needle.isEmpty || $0.name.localizedCaseInsensitiveContains(needle))
            }
        }
    }

    /** Ordered IDs only. Names and the right to open them always come from the selected computer. */
    public struct Pins: Equatable, Sendable {
        public let ids: [String]
        public init(_ raw: [String] = []) {
            // A lazy collection may traverse the predicate more than once to establish its prefix.
            var seen = Set<String>(), kept: [String] = []
            for id in raw where !seen.contains(id) && PhoneProject.valid(id) {
                seen.insert(id)
                kept.append(id)
                if kept.count == 128 { break }
            }
            ids = kept
        }

        public func setting(_ project: String, enabled: Bool) -> Pins {
            Pins((enabled ? [project] : []) + ids.filter { $0 != project })
        }

        public func available(in directory: Directory) -> [PhoneProject] {
            ids.compactMap { directory[$0] }
        }
    }

    public static func offered(_ snapshot: NativeJSON) -> Bool {
        snapshot["catalog"]["features"]["projectCoordinators"].bool
            && ["all", "files"].contains(snapshot["device"]["dataScope"].string ?? "")
            && snapshot["device"]["scopes"].array.contains(.string("view"))
    }

    public func accepts(_ value: NativeJSON, full: Bool) -> Bool {
        guard value["projectId"].string == id, let revision = value["revision"].integer, revision >= (summary["revision"].integer ?? 0),
              let milestone = value["milestone"].integer, case .array = value["messages"], case .array = value["memories"],
              full || !value["coordinator"]["sharePersonalMemory"].bool else { return false }
        if summary == .null { return revision == 0 && value["coordinator"] == .null }
        if revision > (summary["revision"].integer ?? 0) { return true }
        let session = summary["coordinator"]["sessionId"].string
        return summary["milestone"].integer == milestone
            && summary["coordinator"]["sharePersonalMemory"].bool == value["coordinator"]["sharePersonalMemory"].bool
            && summary["coordinator"]["agentId"] == value["coordinator"]["agentId"]
            && (session == nil || session == value["coordinator"]["sessionId"].string)
    }

    /** A coordinator can be stopped without seeing its private backing session. Never stop an unnamed run. */
    public struct StopTarget: Equatable, Sendable {
        public let session: String
        public let run: String
        public init?(_ lead: NativeJSON) {
            guard ["running", "waiting-approval"].contains(lead["status"].string ?? ""),
                  let session = lead["sessionId"].string, LinkBytes.matches(session, "[A-Za-z0-9_-]{1,160}"),
                  let run = lead["runId"].string, LinkBytes.matches(run, "[A-Za-z0-9][A-Za-z0-9_-]{0,127}") else { return nil }
            self.session = session
            self.run = run
        }
    }

    static func tag(_ detail: NativeJSON) -> String? {
        guard let tag = detail["readTag"].string,
              LinkBytes.matches(tag, "\"pj-[a-f0-9]{32}-[a-f0-9]{32}\"") else { return nil }
        return tag
    }

    /** Progress may replace only the provisional reply of an unchanged authorized projection. */
    public static func resolved(_ incoming: NativeJSON, previous: NativeJSON?) throws -> NativeJSON {
        guard incoming["progress"].bool else { return incoming }
        guard let previous, let tag = tag(incoming), let old = Self.tag(previous),
              tag.prefix(36) == old.prefix(36),
              ["projectId", "milestone", "revision"].allSatisfy({ previous[$0] == incoming[$0] }),
              let session = incoming["coordinator"]["sessionId"].string, !session.isEmpty,
              ["agentId", "sessionId", "sharePersonalMemory", "runId"].allSatisfy({
                  previous["coordinator"][$0] == incoming["coordinator"][$0]
              }),
              case let .array(tail) = incoming["messages"], tail.count <= 1,
              tail.allSatisfy({ $0["role"].string == "assistant" && $0["streaming"].bool })
        else { throw NativeFailure.changedElsewhere }
        var updated = previous.object
        var rows = previous["messages"].array
        if rows.last?["streaming"].bool == true { rows.removeLast() }
        updated["messages"] = .array(rows + tail)
        updated["readTag"] = .string(tag)
        updated["coordinator"] = incoming["coordinator"]
        return .object(updated)
    }

    /** The reader retains only cursors. Every page must still be named by this window's current project. */
    public struct Page: Sendable, Identifiable, Equatable {
        public let project: String
        public let revision: UInt64
        public let milestone: UInt64
        public let session: String
        public let agent: String
        public let personal: Bool
        public let retiredAt: String?
        public let before: String?
        public let end: UInt64?
        public var id: String { "\(project):\(milestone):\(before ?? ""):\(end ?? 0)" }

        fileprivate init?(detail: NativeJSON, retired: NativeJSON? = nil, before: String? = nil, end: UInt64? = nil) {
            let owner = retired ?? detail["coordinator"]
            guard let project = detail["projectId"].string, PhoneProject.valid(project),
                  let revision = detail["revision"].integer,
                  let milestone = (retired ?? detail)["milestone"].integer, milestone > 0,
                  let session = owner["sessionId"].string, !session.isEmpty,
                  let agent = owner["agentId"].string, PhoneAgents.validId(agent),
                  before.map({ LinkBytes.matches($0, "[A-Za-z0-9_-]{1,256}") }) ?? (end == nil),
                  end.map({ $0 > 0 }) ?? true else { return nil }
            self.project = project
            self.revision = revision
            self.milestone = milestone
            self.session = session
            self.agent = agent
            self.personal = owner["sharePersonalMemory"].bool
            self.retiredAt = retired?["retiredAt"].string
            self.before = before
            self.end = end
        }

        var query: String {
            var value = "?milestone=\(milestone)"
            if let before { value += "&before=" + before }
            if let end { value += "&end=\(end)" }
            return value
        }

        public func accepts(_ value: NativeJSON, full: Bool) -> Bool {
            let lead = value["coordinator"]
            guard full || !personal, case .array = value["messages"] else { return false }
            return value["projectId"].string == project && value["revision"].integer == revision
                && value["milestone"].integer == milestone && lead["sessionId"].string == session
                && lead["agentId"].string == agent && lead["sharePersonalMemory"].bool == personal
        }

        public static func history(_ detail: NativeJSON, full: Bool) -> [Self] {
            detail["history"].array.reversed().compactMap { origin in
                guard let page = Self(detail: detail, retired: origin), full || !page.personal,
                      page.milestone < (detail["milestone"].integer ?? 0) else { return nil }
                return page
            }
        }

        public static func older(_ detail: NativeJSON) -> Self? {
            guard detail["hasOlder"].bool, let first = detail["messages"].array.first,
                  !first["streaming"].bool, let before = first["id"].string else { return nil }
            return Self(detail: detail, before: before, end: detail["olderEnd"].integer)
        }
    }

    public func cards(_ board: PhoneBoardSnapshot, tasks: [NativeJSON]) -> [PhoneBoardCard] {
        let members = Set(tasks.compactMap { task -> String? in
            guard task["workspaceId"].string == id, !PhoneSpaces.isHiddenAuxiliary(task) else { return nil }
            return task["id"].string
        })
        return board.allCards.compactMap { card in
            switch card {
            case let .session(session, _): return members.contains(session.id) ? card : nil
            case let .item(item, _, _, _):
                let belongs = item.sessionIds.isEmpty ? item.projectId == id : item.sessionIds.contains(where: members.contains)
                return belongs ? card : nil
            case let .proposal(proposal): return proposal.scoped(to: id).map(PhoneBoardCard.proposal)
            }
        }
    }

    private static let mention = try! NSRegularExpression(pattern: "#((?:itm_|task[-_]|ses[-_])[A-Za-z0-9_-]+)")

    /** Only the Host can attach a source to outside material. A reply may point to visible cards by ID. */
    public static func references(_ row: NativeJSON, visible: [String: String]) -> (text: String, ids: [String]) {
        let text = row["text"].string ?? ""
        if row["outside"].bool {
            if let id = row["returnedSessionId"].string, visible[id] != nil { return (text, [id]) }
            return (text, [])
        }
        guard row["role"].string == "assistant", !visible.isEmpty, text.contains("#") else { return (text, []) }
        let source = text as NSString
        var ids: [String] = [], shown = "", start = 0
        for match in mention.matches(in: text, range: NSRange(location: 0, length: source.length)) {
            let id = source.substring(with: match.range(at: 1))
            guard visible[id] != nil else { continue }
            if ids.count < 8, !ids.contains(id) { ids.append(id) }
            guard let index = ids.firstIndex(of: id) else { continue }
            shown += source.substring(with: NSRange(location: start, length: match.range.location - start)) + "#\(index + 1)"
            start = NSMaxRange(match.range)
        }
        return (shown + source.substring(from: start), ids)
    }

    public func destinations(_ cards: [PhoneBoardCard]) -> [String: String] {
        var titles: [String: String] = [:]
        for card in cards {
            if case .proposal = card { continue }
            titles[card.id] = card.title
            if case let .item(_, tasks, _, _) = card {
                for task in tasks where task["workspaceId"].string == id && !PhoneSpaces.isHiddenAuxiliary(task) {
                    if let key = task["id"].string { titles[key] = task["title"].string ?? card.title }
                }
            }
        }
        return titles
    }

    public var path: String { "/link/api/workspaces/" + id + "/coordinator" }

    public struct Role: Sendable, Equatable {
        public let agent: String
        public let revision: UInt64
        public let content: String
    }
    public enum Publication: Sendable, Equatable {
        case unchanged, release(Role), withdraw
    }
    public enum Action: Sendable {
        case message(String), bind(String, personal: Bool, mode: String, publication: Publication = .unchanged)
        case requireConfirmation, goal(String), remember(String), remove(String), retire, abandonStart, unbind
    }

    public func write(_ action: Action, detail: NativeJSON, snapshot: NativeJSON) throws -> NativePendingWrite {
        let full = snapshot["device"]["dataScope"].string == "all"
        guard Self.offered(snapshot), snapshot["device"]["scopes"].array.contains(.string("run")),
              accepts(detail, full: full) else { throw NativeFailure.forbidden }
        let pending = detail["coordinator"]["startPending"].bool
        if case .abandonStart = action {
            guard pending, full, detail["coordinator"]["sessionId"] == .null else { throw NativeFailure.forbidden }
        } else if pending { throw NativeFailure.changedElsewhere }
        var method = NativeHTTPMethod.post
        var endpoint = path
        var fields = ["baseRevision": detail["revision"]]
        let memoryPath = "/link/api/workspaces/" + id + "/memories"
        switch action {
        case let .message(text):
            let prompt = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard available, !prompt.isEmpty, prompt.utf16.count <= 16_000, (detail["milestone"].integer ?? 0) > 0,
                  detail["coordinator"]["agentId"].string != nil, !detail["coordinator"]["unavailable"].bool else { throw NativeFailure.invalidRecord }
            endpoint += "/messages"
            fields["milestone"] = detail["milestone"]
            fields["prompt"] = .string(prompt)
        case let .bind(agent, personal, mode, publication):
            guard available, full, ["always", "smart", "defaults"].contains(mode), PhoneAgents.validId(agent), PhoneAgents.record(snapshot, id: agent) != .null else { throw NativeFailure.forbidden }
            method = .put
            fields["agentId"] = .string(agent)
            fields["dispatchMode"] = .string(mode)
            fields["sharePersonalMemory"] = .bool(personal)
            switch publication {
            case .unchanged: break
            case .withdraw:
                guard !personal else { throw NativeFailure.invalidRecord }
                fields["roleRevision"] = .null
            case .release(let role):
                guard !personal, role.agent == agent, role.revision == PhoneAgents.record(snapshot, id: agent)["revision"].integer else {
                    throw NativeFailure.changedElsewhere
                }
                fields["roleRevision"] = .number(Double(role.revision))
            }
        case .requireConfirmation:
            // Withdrawing automatic dispatch does not need a runnable Agent or folder.
            guard full, ["smart", "defaults"].contains(detail["coordinator"]["dispatchMode"].string ?? ""),
                  detail["coordinator"]["agentId"].string != nil else { throw NativeFailure.forbidden }
            method = .put
            fields["dispatchMode"] = .string("always")
        case let .goal(text):
            guard text.utf16.count <= 240 else { throw NativeFailure.invalidRecord }
            method = .put
            fields["goal"] = .string(text)
        case let .remember(text):
            guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= 4096 else { throw NativeFailure.invalidRecord }
            endpoint = memoryPath
            fields["text"] = .string(text)
        case let .remove(note):
            guard UUID(uuidString: note) != nil, detail["memories"].array.contains(where: { $0["id"].string == note }) else { throw NativeFailure.invalidRecord }
            method = .delete
            endpoint = memoryPath
            fields["id"] = .string(note)
        case .retire, .abandonStart:
            endpoint += "/retire"
            if pending { fields["abandonStart"] = .bool(true) }
        case .unbind:
            guard full else { throw NativeFailure.forbidden }
            method = .delete
        }
        return try NativePendingWrite(method: method, path: endpoint, fields: fields, requestId: UUID().uuidString.lowercased())
    }

    public static func projectId(_ write: NativePendingWrite) -> String? {
        let parts = write.path.split(separator: "/")
        guard parts.count >= 5, valid(String(parts[3])),
              LinkBytes.matches(write.path, "/link/api/workspaces/[a-z0-9][a-z0-9_-]{0,63}/(coordinator(/(retire|messages))?|memories)") else { return nil }
        return String(parts[3])
    }

    public static func confirms(_ write: NativePendingWrite, with receipt: NativeJSON, in snapshot: NativeJSON) -> Bool {
        guard let id = projectId(write), receipt["requestId"].string == write.requestId,
              receipt.object["auditMissing"].map({ $0 == .bool(true) }) ?? true,
              let input = try? NativeJSON.decode(write.body), let base = input["baseRevision"].integer else { return false }
        if write.path.hasSuffix("/messages") {
            guard let period = input["milestone"].integer, receipt["milestone"].integer == period,
                  let session = receipt["sessionId"].string, !session.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
            let current = snapshot["projectCoordinators"].array.first { $0["projectId"].string == id && $0["milestone"].integer == period }
            if let expected = current?["coordinator"]["sessionId"].string { return expected == session }
            return true
        }
        guard let revision = receipt["revision"].integer else { return false }
        // Recovery can confirm a first message without changing the project's settings.
        return revision > base || (revision == base && input["abandonStart"].bool && write.path.hasSuffix("/retire"))
    }

    static func permits(_ write: NativePendingWrite, in snapshot: NativeJSON) -> Bool {
        guard let id = projectId(write), offered(snapshot), snapshot["device"]["scopes"].array.contains(.string("run")),
              snapshot["catalog"]["workspaces"].array.contains(where: { $0["id"].string == id }),
              let input = try? NativeJSON.decode(write.body), input["requestId"].string == write.requestId, input["baseRevision"].integer != nil else { return false }
        let fields = Set(input.object.keys).subtracting(["requestId", "baseRevision"])
        let full = snapshot["device"]["dataScope"].string == "all"
        let prefix = "/link/api/workspaces/" + id + "/"
        switch (write.method, String(write.path.dropFirst(prefix.count))) {
        case ("POST", "coordinator/messages"):
            guard fields == ["prompt", "milestone"], let text = input["prompt"].string else { return false }
            return text.utf16.count <= 16_000 && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && (input["milestone"].integer ?? 0) > 0
        case ("PUT", "coordinator"):
            if fields == ["goal"], let goal = input["goal"].string { return goal.utf16.count <= 240 }
            if fields == ["dispatchMode"] { return full && input["dispatchMode"].string == "always" }
            guard full, fields.subtracting(["roleRevision"]) == ["agentId", "dispatchMode", "sharePersonalMemory"],
                  case let .bool(personal) = input["sharePersonalMemory"],
                  let agent = input["agentId"].string, PhoneAgents.validId(agent) else { return false }
            if fields.contains("roleRevision") {
                guard !personal, input["roleRevision"] == .null || (input["roleRevision"].integer ?? 0) > 0 else { return false }
            }
            return ["always", "smart", "defaults"].contains(input["dispatchMode"].string ?? "")
        case ("DELETE", "coordinator"): return full && fields.isEmpty
        case ("POST", "coordinator/retire"):
            return fields.isEmpty || (full && fields == ["abandonStart"] && input["abandonStart"] == .bool(true))
        case ("POST", "memories"):
            guard fields == ["text"], let text = input["text"].string else { return false }
            return text.utf16.count <= 4096 && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case ("DELETE", "memories"): return fields == ["id"] && UUID(uuidString: input["id"].string ?? "") != nil
        default: return false
        }
    }
}
