import Foundation

/** A device-local watch carries only a version, a scope and event choices. Resolve labels from today's readable snapshot. */
public enum PhoneSessionFollows {
    static let path = "/link/api/agent-context/follows"

    public struct Source: Identifiable, Equatable, Sendable {
        public let row: PhoneProjectActivity.Row
        public let projectName: String
        public let version: NativeJSON
        public var id: String { row.id }
    }

    public struct Notice: Identifiable, Equatable, Sendable {
        public let id: String
        public let session: String
        public let run: String
        public let kind: String
        public let at: Date
    }

    public struct Follow: Identifiable, Equatable, Sendable {
        public let id: String
        public let agent: String
        public let sessions: [Source]
        public let events: String
        public let duration: String
        public let finished: Bool
        public let notices: [Notice]
    }

    public struct ListState: Sendable {
        public let follows: [Follow]
        public let available: [Source]
    }

    public static func enabled(_ snapshot: NativeJSON) -> Bool {
        let flags = snapshot["catalog"]["features"]
        return PhoneProjectActivity.readable(snapshot) && snapshot["device"]["scopes"].array.contains(.string("run"))
            && flags["sessionFollows"].bool && flags["collaborationReceipts"].bool && PhoneAgents.access(snapshot) == .ready
    }

    public static func permitted(_ snapshot: NativeJSON, owner: String) -> Bool {
        guard enabled(snapshot), PhoneAgents.validId(owner) else { return false }
        let agent = PhoneAgents.record(snapshot, id: owner)
        return agent["available"].bool && PhoneAgentDestination(agent) == .local
    }

    private static func identifier(_ value: NativeJSON) -> String? {
        guard let id = value.string, LinkBytes.matches(id, "[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,255}") else { return nil }
        return id
    }

    private static func uuid(_ value: NativeJSON) -> String? {
        guard let id = value.string, UUID(uuidString: id)?.uuidString.lowercased() == id else { return nil }
        return id
    }

    public static func list(_ snapshot: NativeJSON, owner: String) -> ListState? {
        guard permitted(snapshot, owner: owner) else { return nil }
        let approvals = PhoneSessions.listedApprovals(snapshot)
        var projects = [String: String](), sources = [Source](), indexed = [String: Source]()
        for project in PhoneProjectActivity.projects(snapshot) { projects[project.id] = project.name }
        for task in snapshot["tasks"].array {
            let project = task["workspaceId"].string ?? "default"
            guard let name = projects[project], let id = identifier(task["id"]), identifier(task["runId"]) != nil,
                  let row = PhoneProjectActivity.row(task, project: project, approvals: approvals), row.group != .archived,
                  row.updatedAt != nil, indexed[id] == nil else { continue }
            let source = Source(row: row, projectName: name, version: .object([
                "sessionId": .string(id), "updatedAt": task["updatedAt"], "runId": task["runId"],
            ]))
            indexed[id] = source
            sources.append(source)
        }
        var follows = [Follow](), seen = Set<String>(), active = Set<String>()
        let supplied = snapshot["sessionFollows"].array
        guard supplied.count <= 32 else { return nil }
        for record in supplied where record["agentId"].string == owner {
            guard let row = resolve(record, owner: owner, index: indexed) else { continue }
            guard seen.insert(row.id).inserted else { return nil }
            follows.append(row)
            if !row.finished { active.formUnion(row.sessions.map { $0.id }) }
        }
        return .init(follows: follows.sorted { !$0.notices.isEmpty && $1.notices.isEmpty },
                     available: sources.filter { !active.contains($0.id) })
    }

    private static func resolve(_ row: NativeJSON, owner: String, index: [String: Source]) -> Follow? {
        guard let id = uuid(row["id"]), let project = row["projectId"].string,
              let events = row["events"].string, ["both", "attention", "result"].contains(events),
              let duration = row["duration"].string, ["once", "manual", "task"].contains(duration),
              (row["finished"] == .null || row["finished"] == .bool(true)),
              case let .array(raw) = row["notices"] else { return nil }
        let ids = row["sessionIds"].array.compactMap { $0.string }
        guard (1...16).contains(ids.count), ids.count == row["sessionIds"].array.count, Set(ids).count == ids.count,
              (ids.count == 1 && duration != "task" || identifier(row["itemId"]) != nil), raw.count <= ids.count * 2 else { return nil }
        let sources = ids.compactMap { index[$0] }
        guard sources.count == ids.count, sources.allSatisfy({ $0.row.reference.project == project }) else { return nil }
        var notices = [Notice](), seen = Set<String>()
        for n in raw {
            guard let notice = uuid(n["id"]), seen.insert(notice).inserted, let session = n["sessionId"].string,
                  ids.contains(session), let run = identifier(n["runId"]), let at = PhoneTime.parse(n["at"]),
                  let kind = n["kind"].string, kind == "attention" || kind == "result" else { return nil }
            notices.append(.init(id: notice, session: session, run: run, kind: kind, at: at))
        }
        return .init(id: id, agent: owner, sessions: sources, events: events, duration: duration, finished: row["finished"].bool, notices: notices)
    }

    public static func start(_ source: Source, owner: String, events: String, duration: String,
                             snapshot: NativeJSON) throws -> NativePendingWrite {
        guard let state = list(snapshot, owner: owner), state.available.contains(where: {
            $0.row.reference == source.row.reference && $0.version == source.version
        }), ["result", "both", "attention"].contains(events), ["once", "manual"].contains(duration)
        else { throw NativeFailure.changedElsewhere }
        return try NativePendingWrite(method: .post, path: path, fields: [
            "op": .string("start"), "agentId": .string(owner), "projectId": .string(source.row.reference.project),
            "sources": .array([source.version]), "events": .string(events), "duration": .string(duration),
        ], requestId: UUID().uuidString.lowercased())
    }

    public static func change(_ follow: Follow, markRead notice: Notice? = nil, snapshot: NativeJSON) throws -> NativePendingWrite {
        guard list(snapshot, owner: follow.agent)?.follows.contains(follow) == true else { throw NativeFailure.changedElsewhere }
        var fields: [String: NativeJSON] = ["op": .string(notice == nil ? "stop" : "ack"), "id": .string(follow.id)]
        if let notice {
            guard follow.notices.contains(notice) else { throw NativeFailure.changedElsewhere }
            fields["noticeId"] = .string(notice.id)
        }
        return try NativePendingWrite(method: .post, path: path, fields: fields, requestId: UUID().uuidString.lowercased())
    }

    public static func recognizes(_ write: NativePendingWrite) -> Bool { write.path == path }

    static func valid(_ write: NativePendingWrite, _ body: NativeJSON) -> Bool {
        guard recognizes(write), write.method == "POST", write.teamRound == nil,
              uuid(body["requestId"]) == write.requestId else { return false }
        switch body["op"].string {
        case "start":
            guard body.object.count == 7, let owner = body["agentId"].string, PhoneAgents.validId(owner),
                  let project = body["projectId"].string, project == "default" || PhoneProject.valid(project),
                  let event = body["events"].string, ["both", "result", "attention"].contains(event),
                  let duration = body["duration"].string, ["once", "manual"].contains(duration),
                  body["sources"].array.count == 1, let source = body["sources"].array.first else { return false }
            return source.object.count == 3 && identifier(source["sessionId"]) != nil && identifier(source["runId"]) != nil
                && PhoneTime.parse(source["updatedAt"]) != nil
        case "stop": return body.object.count == 3 && uuid(body["id"]) != nil
        case "ack": return body.object.count == 4 && uuid(body["id"]) != nil && uuid(body["noticeId"]) != nil
        default: return false
        }
    }

    static func current(_ body: NativeJSON, in snapshot: NativeJSON) -> Bool {
        if let agent = body["agentId"].string {
            return list(snapshot, owner: agent)?.available.contains {
                $0.row.reference.project == body["projectId"].string && [$0.version] == body["sources"].array
            } == true
        }
        guard let grant = snapshot["sessionFollows"].array.first(where: { $0["id"] == body["id"] }),
              let agent = grant["agentId"].string,
              let row = list(snapshot, owner: agent)?.follows.first(where: { $0.id == body["id"].string }) else { return false }
        return body["op"].string == "stop" || row.notices.contains { $0.id == body["noticeId"].string }
    }

    public static func confirms(_ write: NativePendingWrite, with response: NativeJSON) -> Bool {
        guard let body = try? NativeJSON.decode(write.body), valid(write, body),
              response["requestId"].string == write.requestId, let id = uuid(response["id"]),
              response["auditMissing"] == .null || response["auditMissing"] == .bool(true) else { return false }
        return body["op"].string == "start" || id == body["id"].string
    }
}
