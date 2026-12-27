import Foundation

public enum PhoneWorkPostTarget: Hashable, Sendable {
    case session(String), agent(String)

    init?(_ value: NativeJSON) {
        guard value.object.count == 1 else { return nil }
        if let id = value["sessionId"].string.flatMap(PhoneWorkItems.session) { self = .session(id) }
        else if let id = value["customAgentId"].string, PhoneAgents.validId(id) { self = .agent(id) }
        else { return nil }
    }
    var wire: NativeJSON {
        switch self {
        case let .session(id): .object(["sessionId": .string(id)])
        case let .agent(id): .object(["customAgentId": .string(id)])
        }
    }
}

/** A person's Kanban & work-item writes. Creation retries only look up the original Host receipt. */
public enum PhoneWorkChange: Equatable, Sendable {
    /** The Host binds a discussion post to its originating device, item and original request. These IDs are ASCII. */
    static func postId(device: String, item: String, request: String) throws -> String {
        let identity = NativeJSON.array([.string("work-item-post-id"), .string(device), .string(item), .string(request)])
        return "pst_" + LinkBytes.base64url(LinkBytes.hash(try identity.encoded())).prefix(22)
    }

    case creation(title: String, prompt: String, project: String?, priority: PhoneWorkPriority?, tags: [String]?)
    case completion(item: String, revision: UInt64, closed: Bool)
    case edit(item: String, revision: UInt64, fields: [String: NativeJSON])
    case delete(item: String, revision: UInt64)
    case start(item: String, revision: UInt64, fields: [String: NativeJSON])
    case joinSession(item: String, sessionId: String)
    case leaveSession(item: String, sessionId: String)
    case post(item: String, text: String, target: PhoneWorkPostTarget?)
    case acceptProposal(proposal: String, revision: UInt64, entries: [NativeJSON]?, project: String? = nil)
    case dismissProposal(proposal: String, revision: UInt64, entries: [Int]?, project: String? = nil)

    /** Backward-compatible 3-argument creation helper without optional priority/tags. */
    public static func creation(title: String, prompt: String, project: String?) -> Self {
        .creation(title: title, prompt: prompt, project: project, priority: nil, tags: nil)
    }

    public var itemId: String? {
        switch self {
        case .creation, .acceptProposal, .dismissProposal: nil
        case let .completion(item, _, _), let .edit(item, _, _), let .delete(item, _),
             let .start(item, _, _), let .joinSession(item, _), let .leaveSession(item, _),
             let .post(item, _, _): item
        }
    }

    public var proposalId: String? {
        switch self {
        case let .acceptProposal(proposal, _, _, _), let .dismissProposal(proposal, _, _, _): proposal
        default: nil
        }
    }

    public var isProposalWrite: Bool { proposalId != nil }

    public var expectedProject: String? {
        switch self {
        case let .acceptProposal(_, _, _, project), let .dismissProposal(_, _, _, project): project
        default: nil
        }
    }

    private var selectedIndexes: [Int]? {
        switch self {
        case let .acceptProposal(_, _, entries?, project):
            let indexes = entries.compactMap { row -> Int? in
                guard let index = row["index"].integer, index < 8,
                      project == nil || row["projectId"].string == project else { return nil }
                return Int(index)
            }
            return indexes.count == entries.count ? indexes : nil
        case let .dismissProposal(_, _, indexes, _): return indexes
        default: return nil
        }
    }

    private var scopedDecision: Bool {
        guard let project = expectedProject, PhoneProject.valid(project), let indexes = selectedIndexes,
              (1...8).contains(indexes.count), indexes.allSatisfy({ (0..<8).contains($0) }) else { return false }
        return Set(indexes).count == indexes.count
    }

    public var pendingWords: String {
        switch self {
        case .creation: "保存待办结果待确认"
        case .completion: "待办状态结果待确认"
        case .edit: "修改待办结果待确认"
        case .delete: "删除待办结果待确认"
        case .start: "开始待办结果待确认"
        case .joinSession: "加入会话结果待确认"
        case .leaveSession: "移出会话结果待确认"
        case .post: "讨论发言结果待确认"
        case .acceptProposal: "接受提议结果待确认"
        case .dismissProposal: "拒绝提议结果待确认"
        }
    }

    private static let patchAllowedKeys: Set<String> = [
        "title", "prompt", "projectId", "harnessId", "model", "worktree", "tags", "priority", "note", "closed"
    ]
    private static let startAllowedKeys: Set<String> = [
        "prompt", "harnessId", "workspaceId", "mode", "model", "ownModel", "worktree", "config", "fileRefs", "attachmentIds"
    ]
    private static let createAllowedKeys: Set<String> = [
        "requestId", "title", "prompt", "projectId", "harnessId", "model", "worktree", "tags", "priority"
    ]

    public func request(requestId: String = UUID().uuidString.lowercased()) throws -> NativePendingWrite {
        switch self {
        case let .creation(rawTitle, rawPrompt, project, priority, tags):
            let title = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            let prompt = rawPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty, title.unicodeScalars.count <= 120, title.rangeOfCharacter(from: .newlines) == nil,
                  prompt.utf16.count <= 16_000 else { throw NativeFailure.invalidRecord }
            var fields: [String: NativeJSON] = ["title": .string(title), "prompt": .string(prompt)]
            if let project {
                guard LinkBytes.matches(project, "[a-z0-9][a-z0-9_-]{0,63}") else { throw NativeFailure.invalidRecord }
                fields["projectId"] = .string(project)
            }
            if let priority, priority != .mid {
                fields["priority"] = .string(priority.rawValue)
            }
            if let tags, !tags.isEmpty {
                guard let normalized = PhoneWorkItems.normalizeTags(tags), !normalized.isEmpty else { throw NativeFailure.invalidRecord }
                fields["tags"] = .array(normalized.map(NativeJSON.string))
            }
            return try NativePendingWrite(method: .post, path: "/link/api/work/items", fields: fields, requestId: requestId)

        case let .completion(item, revision, closed):
            guard PhoneWorkItems.validItem(item), revision <= LinkBytes.maximumInteger else { throw NativeFailure.invalidRecord }
            return try NativePendingWrite(method: .patch, path: "/link/api/work/items/" + item,
                fields: ["baseRevision": .number(Double(revision)), "closed": .bool(closed)], requestId: requestId)

        case let .edit(item, revision, rawFields):
            guard PhoneWorkItems.validItem(item), revision <= LinkBytes.maximumInteger, !rawFields.isEmpty,
                  Set(rawFields.keys).isSubset(of: Self.patchAllowedKeys) else { throw NativeFailure.invalidRecord }
            if let titleVal = rawFields["title"]?.string {
                let clean = titleVal.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !clean.isEmpty, clean.unicodeScalars.count <= 120, clean.rangeOfCharacter(from: .newlines) == nil else {
                    throw NativeFailure.invalidRecord
                }
            }
            if let promptVal = rawFields["prompt"]?.string {
                guard promptVal.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count <= 16_000 else {
                    throw NativeFailure.invalidRecord
                }
            }
            if let projectVal = rawFields["projectId"], projectVal != .null {
                guard let id = projectVal.string, LinkBytes.matches(id, "[a-z0-9][a-z0-9_-]{0,63}") else {
                    throw NativeFailure.invalidRecord
                }
            }
            if let noteVal = rawFields["note"], noteVal != .null {
                guard let note = noteVal.string else { throw NativeFailure.invalidRecord }
                let clean = note.trimmingCharacters(in: .whitespacesAndNewlines)
                guard clean.unicodeScalars.count <= 140,
                      !clean.unicodeScalars.contains(where: { CharacterSet.newlines.contains($0) || CharacterSet.controlCharacters.contains($0) }) else {
                    throw NativeFailure.invalidRecord
                }
            }
            if let tagsVal = rawFields["tags"], tagsVal != .null {
                guard case let .array(arr) = tagsVal else { throw NativeFailure.invalidRecord }
                let strings = arr.compactMap(\.string)
                guard strings.count == arr.count, PhoneWorkItems.normalizeTags(strings) != nil else {
                    throw NativeFailure.invalidRecord
                }
            }
            if let prio = rawFields["priority"] {
                guard let s = prio.string, ["high", "mid", "low"].contains(s) else { throw NativeFailure.invalidRecord }
            }
            var body = rawFields
            body["baseRevision"] = .number(Double(revision))
            return try NativePendingWrite(method: .patch, path: "/link/api/work/items/" + item, fields: body, requestId: requestId)

        case let .delete(item, revision):
            guard PhoneWorkItems.validItem(item), revision <= LinkBytes.maximumInteger else { throw NativeFailure.invalidRecord }
            return try NativePendingWrite(method: .delete, path: "/link/api/work/items/" + item,
                fields: ["baseRevision": .number(Double(revision))], requestId: requestId)

        case let .start(item, revision, rawFields):
            guard PhoneWorkItems.validItem(item), revision <= LinkBytes.maximumInteger,
                  UUID(uuidString: requestId) != nil,
                  Set(rawFields.keys).isSubset(of: Self.startAllowedKeys) else { throw NativeFailure.invalidRecord }
            var body = rawFields
            body["baseRevision"] = .number(Double(revision))
            return try NativePendingWrite(method: .post, path: "/link/api/work/items/" + item + "/start", fields: body, requestId: requestId)

        case let .joinSession(item, sessionId):
            guard PhoneWorkItems.validItem(item), PhoneWorkItems.session(sessionId) != nil else { throw NativeFailure.invalidRecord }
            return try NativePendingWrite(method: .post, path: "/link/api/work/items/" + item + "/sessions",
                fields: ["sessionId": .string(sessionId)], requestId: requestId)

        case let .leaveSession(item, sessionId):
            guard PhoneWorkItems.validItem(item), PhoneWorkItems.session(sessionId) != nil else { throw NativeFailure.invalidRecord }
            return try NativePendingWrite(method: .delete, path: "/link/api/work/items/" + item + "/sessions/" + sessionId,
                fields: [:], requestId: requestId)

        case let .post(item, raw, target):
            let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard PhoneWorkItems.validItem(item), !text.isEmpty, text.utf16.count <= 4000 else { throw NativeFailure.invalidRecord }
            var fields = ["text": NativeJSON.string(text)]
            if let target {
                guard PhoneWorkPostTarget(target.wire) == target else { throw NativeFailure.invalidRecord }
                fields["target"] = target.wire
            }
            return try NativePendingWrite(method: .post, path: "/link/api/work/items/" + item + "/posts", fields: fields, requestId: requestId)

        case let .acceptProposal(proposal, revision, entries, project):
            guard PhoneWorkItems.validProposal(proposal), revision <= LinkBytes.maximumInteger else { throw NativeFailure.invalidRecord }
            var fields: [String: NativeJSON] = ["baseRevision": .number(Double(revision))]
            if let project {
                guard scopedDecision else { throw NativeFailure.invalidRecord }
                fields["expectedWorkspaceId"] = .string(project)
            }
            if let entries {
                guard (1...8).contains(entries.count) else { throw NativeFailure.invalidRecord }
                fields["entries"] = .array(entries)
            }
            return try NativePendingWrite(method: .post, path: "/link/api/work/proposals/" + proposal + "/accept", fields: fields, requestId: requestId)

        case let .dismissProposal(proposal, revision, entries, project):
            guard PhoneWorkItems.validProposal(proposal), revision <= LinkBytes.maximumInteger else { throw NativeFailure.invalidRecord }
            var fields: [String: NativeJSON] = ["baseRevision": .number(Double(revision))]
            if let project {
                guard scopedDecision else { throw NativeFailure.invalidRecord }
                fields["expectedWorkspaceId"] = .string(project)
            }
            if let entries {
                guard (1...8).contains(entries.count), entries.allSatisfy({ (0..<8).contains($0) }) else { throw NativeFailure.invalidRecord }
                fields["entries"] = .array(entries.map { .number(Double($0)) })
            }
            return try NativePendingWrite(method: .post, path: "/link/api/work/proposals/" + proposal + "/dismiss", fields: fields, requestId: requestId)
        }
    }

    static func isCompletion(_ method: NativeHTTPMethod, _ path: String, _ fields: [String: NativeJSON]) -> Bool {
        method == .patch && LinkBytes.matches(path, "/link/api/work/items/itm_[A-Za-z0-9_-]{22}")
            && Set(fields.keys) == ["baseRevision", "closed"] && fields["baseRevision"]?.integer != nil
            && (fields["closed"] == .bool(true) || fields["closed"] == .bool(false))
    }

    /** Routes on Host whose strict zod schema does not accept a top-level `requestId` field. */
    static func omitsRequestId(_ method: NativeHTTPMethod, _ path: String, _ fields: [String: NativeJSON]) -> Bool {
        if method == .patch, LinkBytes.matches(path, "/link/api/work/items/itm_[A-Za-z0-9_-]{22}") {
            return fields["baseRevision"]?.integer != nil && Set(fields.keys).subtracting(["baseRevision"]).isSubset(of: patchAllowedKeys)
        }
        if method == .delete, LinkBytes.matches(path, "/link/api/work/items/itm_[A-Za-z0-9_-]{22}") {
            return Set(fields.keys) == ["baseRevision"] && fields["baseRevision"]?.integer != nil
        }
        if method == .post, LinkBytes.matches(path, "/link/api/work/items/itm_[A-Za-z0-9_-]{22}/sessions") {
            return Set(fields.keys) == ["sessionId"] && fields["sessionId"]?.string.flatMap(PhoneWorkItems.session) != nil
        }
        if method == .delete, LinkBytes.matches(path, "/link/api/work/items/itm_[A-Za-z0-9_-]{22}/sessions/[A-Za-z0-9_-]{1,160}") {
            return fields.isEmpty
        }
        return false
    }

    /** DELETE /work/items/:id/sessions/:sessionId sends no HTTP body. */
    var sendsEmptyBody: Bool {
        if case .leaveSession = self { return true }
        return false
    }

    public init?(_ request: NativePendingWrite) {
        guard let method = NativeHTTPMethod(rawValue: request.method),
              let fields = try? NativeJSON.decode(request.body) else { return nil }

        if method == .post, request.path == "/link/api/work/items", fields["requestId"].string == request.requestId,
           let title = fields["title"].string, let prompt = fields["prompt"].string,
           Set(fields.object.keys).isSubset(of: Self.createAllowedKeys),
           fields.object["projectId"] == nil || fields["projectId"].string != nil {
            let prio = fields["priority"].string.flatMap(PhoneWorkPriority.init(rawValue:))
            let tags: [String]? = if case let .array(arr) = fields["tags"] { arr.compactMap(\.string) } else { nil }
            self = .creation(title: title, prompt: prompt, project: fields["projectId"].string, priority: prio, tags: tags)
            return
        }

        if request.path.hasPrefix("/link/api/work/proposals/") {
            let suffix = String(request.path.dropFirst("/link/api/work/proposals/".count))
            let parts = suffix.split(separator: "/").map(String.init)
            guard method == .post, parts.count == 2, PhoneWorkItems.validProposal(parts[0]),
                  fields["requestId"].string == request.requestId,
                  let revision = fields["baseRevision"].integer else { return nil }
            let project = fields["expectedWorkspaceId"].string
            if fields.object["expectedWorkspaceId"] != nil {
                guard let project, PhoneProject.valid(project),
                      Set(fields.object.keys) == ["requestId", "baseRevision", "expectedWorkspaceId", "entries"] else { return nil }
            }
            if parts[1] == "accept" {
                let entries: [NativeJSON]? = if case let .array(arr) = fields["entries"] { arr } else { nil }
                self = .acceptProposal(proposal: parts[0], revision: revision, entries: entries, project: project)
                if project != nil && !scopedDecision { return nil }
                return
            } else if parts[1] == "dismiss" {
                let entries: [Int]? = if case let .array(arr) = fields["entries"] { arr.compactMap { $0.integer.map(Int.init) } } else { nil }
                self = .dismissProposal(proposal: parts[0], revision: revision, entries: entries, project: project)
                if project != nil && (!scopedDecision || entries?.count != fields["entries"].array.count) { return nil }
                return
            }
            return nil
        }

        guard request.path.hasPrefix("/link/api/work/items/") else { return nil }
        let suffix = String(request.path.dropFirst("/link/api/work/items/".count))

        if Self.isCompletion(method, request.path, fields.object), let revision = fields["baseRevision"].integer {
            self = .completion(item: suffix, revision: revision, closed: fields["closed"].bool)
        } else if method == .patch, PhoneWorkItems.validItem(suffix), let revision = fields["baseRevision"].integer {
            var editFields = fields.object
            editFields.removeValue(forKey: "baseRevision")
            guard !editFields.isEmpty, Set(editFields.keys).isSubset(of: Self.patchAllowedKeys) else { return nil }
            self = .edit(item: suffix, revision: revision, fields: editFields)
        } else if method == .delete, PhoneWorkItems.validItem(suffix),
                  Set(fields.object.keys) == ["baseRevision"], let revision = fields["baseRevision"].integer {
            self = .delete(item: suffix, revision: revision)
        } else if method == .post, suffix.hasSuffix("/start") {
            let item = String(suffix.dropLast("/start".count))
            guard PhoneWorkItems.validItem(item), fields["requestId"].string == request.requestId,
                  let revision = fields["baseRevision"].integer else { return nil }
            var startFields = fields.object
            startFields.removeValue(forKey: "requestId")
            startFields.removeValue(forKey: "baseRevision")
            guard Set(startFields.keys).isSubset(of: Self.startAllowedKeys) else { return nil }
            self = .start(item: item, revision: revision, fields: startFields)
        } else if method == .post, suffix.hasSuffix("/sessions") {
            let item = String(suffix.dropLast("/sessions".count))
            guard PhoneWorkItems.validItem(item), Set(fields.object.keys) == ["sessionId"],
                  let sessionId = fields["sessionId"].string.flatMap(PhoneWorkItems.session) else { return nil }
            self = .joinSession(item: item, sessionId: sessionId)
        } else if method == .delete, suffix.contains("/sessions/") {
            let parts = suffix.split(separator: "/").map(String.init)
            guard parts.count == 3, parts[1] == "sessions", PhoneWorkItems.validItem(parts[0]),
                  let sessionId = PhoneWorkItems.session(parts[2]), fields.object.isEmpty else { return nil }
            self = .leaveSession(item: parts[0], sessionId: sessionId)
        } else {
            guard method == .post, suffix.hasSuffix("/posts") else { return nil }
            let item = String(suffix.dropLast("/posts".count))
            let target = PhoneWorkPostTarget(fields["target"])
            guard PhoneWorkItems.validItem(item), let text = fields["text"].string, fields["requestId"].string == request.requestId,
                  fields.object["target"] == nil || target != nil else { return nil }
            self = .post(item: item, text: text, target: target)
        }
    }

    public func confirmed(by value: NativeJSON, requestId: String) -> Bool {
        switch self {
        case .creation:
            guard value["requestId"].string == requestId, let id = value["item"]["id"].string else { return false }
            return (try? PhoneWorkItemDetail(value, itemId: id, privateAllowed: true)) != nil
        case let .completion(item, revision, closed):
            guard let result = try? PhoneWorkItemDetail(value, itemId: item, privateAllowed: true) else { return false }
            return result.item.revision > revision && result.closed == closed
        case let .edit(item, revision, _):
            guard let result = try? PhoneWorkItemDetail(value, itemId: item, privateAllowed: true) else { return false }
            return result.item.revision > revision
        case .delete:
            return value["deleted"] == .bool(true)
        case .start:
            return value["sessionId"].string.flatMap(PhoneWorkItems.session) != nil
        case let .joinSession(item, sessionId):
            guard let result = try? PhoneWorkItemDetail(value, itemId: item, privateAllowed: true) else { return false }
            return result.item.sessionIds.contains(sessionId)
        case let .leaveSession(item, sessionId):
            guard let result = try? PhoneWorkItemDetail(value, itemId: item, privateAllowed: true) else { return false }
            return !result.item.sessionIds.contains(sessionId)
        case let .post(_, text, target):
            let row = value["post"]
            guard let post = PhoneWorkPost(row), row["requestId"].string == requestId, post.text.utf8.elementsEqual(text.utf8) else { return false }
            if let target { return post.delivery != nil && (row["target"] == .null || post.target == target) }
            return post.delivery == nil && row["target"] == .null
        case let .acceptProposal(proposal, revision, _, project), let .dismissProposal(proposal, revision, _, project):
            let result = value["proposal"]
            guard result["id"].string == proposal else { return false }
            guard project != nil else { return true }
            guard scopedDecision, let indexes = selectedIndexes, result["kind"].string == "todo",
                  let next = result["revision"].integer, next > revision else { return false }
            let expected = if case .acceptProposal = self { "accepted" } else { "dismissed" }
            let rows = result["entries"].array
            return indexes.allSatisfy { i in
                rows.indices.contains(i) && rows[i]["index"].integer == UInt64(i) && rows[i]["state"].string == expected
            }
        }
    }
}
