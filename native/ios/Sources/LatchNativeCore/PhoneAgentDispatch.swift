import Foundation

/** The Host checks the complete ordered selection. Unchecking a prerequisite also unchecks its descendants. */
public struct PhoneDispatchReview: Sendable {
    public let tasks: [NativeJSON]
    public let consultations: [NativeJSON]
    public let canRemember: Bool
    public let offersAdditions: Bool
    public let harnesses: [NativeJSON]
    private let dependents: [String: [String]]
    private let taskNumbers: [String: Int]
    private let order: [String]
    private var worktrees = [String: Bool]()
    private var scopes = [String: String]()
    private var profiles = [String: [String: NativeJSON]]()
    public private(set) var excluded = Set<String>()
    public var remember = false { didSet { if remember { allowAdditions = false } } }
    public var allowAdditions = false { didSet { if allowAdditions { remember = false } } }

    public init?(_ plan: NativeJSON) {
        guard case let .array(tasks) = plan["tasks"] else { return nil }
        let consultations = plan["consultations"].array
        guard plan["consultations"] == .null || plan["consultations"] == .array(consultations),
              !tasks.isEmpty || !consultations.isEmpty else { return nil }
        let ids = (tasks + consultations).compactMap { $0["id"].string }
        guard Set(ids).count == tasks.count + consultations.count, !ids.contains("") else { return nil }
        var numbers: [String: Int] = [:], edges: [String: [String]] = [:], degrees: [String: Int] = [:]
        for (i, task) in tasks.enumerated() {
            let id = ids[i]
            guard let project = task["project"].string, !project.isEmpty, let goal = task["goal"].string, !goal.isEmpty,
                  case .bool = task["worktree"], case .bool = task["worktreeSupported"],
                  ["none", "summary", "summary-and-evidence"].contains(task["returnScope"].string ?? ""),
                  !task["roles"].array.isEmpty, task["roles"].array.allSatisfy({
                      $0["id"].string != nil && $0["name"].string != nil && $0["profile"]["harnessId"].string != nil
                  }) else { return nil }
            numbers[id] = i + 1
            degrees[id] = task["after"].array.count
            for prerequisite in task["after"].array {
                guard let prerequisite = prerequisite.string else { return nil }
                edges[prerequisite, default: []].append(id)
            }
        }
        // Unknown edges and cycles both leave unresolved nodes. Walk iteratively even for long chains.
        var ready = degrees.compactMap { $0.value == 0 ? $0.key : nil }, resolved = 0
        while let id = ready.popLast() {
            resolved += 1
            for child in edges[id] ?? [] {
                degrees[child, default: 0] -= 1
                if degrees[child] == 0 { ready.append(child) }
            }
        }
        guard resolved == tasks.count, consultations.allSatisfy({
            $0["agentId"].string != nil && $0["name"].string != nil && $0["question"].string != nil &&
            ["text-only", "own-permissions"].contains($0["mode"].string ?? "")
        }) else { return nil }
        self.tasks = tasks; self.consultations = consultations
        order = ids; dependents = edges; taskNumbers = numbers
        canRemember = plan["canRemember"].bool && tasks.count == 1 && consultations.isEmpty
        offersAdditions = plan["allowAdditions"].bool && !tasks.isEmpty
        harnesses = plan["catalog"]["harnesses"].array
    }

    public var selectedCount: Int { order.count - excluded.count }
    public var sessionCount: Int { tasks.reduce(0) { $0 + (selected($1) ? $1["roles"].array.count : 0) } }
    public var consultCount: Int { consultations.filter(selected).count }
    public func selected(_ row: NativeJSON) -> Bool { !excluded.contains(row["id"].string ?? "") }
    public func dependencies(_ row: NativeJSON) -> [Int] { row["after"].array.compactMap { taskNumbers[$0.string ?? ""] } }
    public func blocked(_ row: NativeJSON) -> Bool { row["after"].array.contains { excluded.contains($0.string ?? "") } }
    public mutating func toggle(_ row: NativeJSON) {
        guard let id = row["id"].string, !blocked(row) else { return }
        if excluded.remove(id) == nil {
            var pending = [id]
            while let current = pending.popLast() {
                if excluded.insert(current).inserted { pending += dependents[current] ?? [] }
            }
        }
        allowAdditions = false; remember = false
    }
    public mutating func selectAll(_ selected: Bool) {
        excluded = selected ? [] : Set(order)
        allowAdditions = false; remember = false
    }
    public func worktree(_ task: NativeJSON) -> Bool { worktrees[task["id"].string ?? ""] ?? task["worktree"].bool }
    public func scope(_ task: NativeJSON) -> String { scopes[task["id"].string ?? ""] ?? task["returnScope"].string ?? "none" }
    public mutating func setWorktree(_ enabled: Bool, for task: NativeJSON) {
        guard !task["continuation"].bool, task["team"] == .null, !enabled || task["worktreeSupported"].bool else { return }
        worktrees[task["id"].string ?? ""] = enabled
        allowAdditions = false; remember = false
    }
    public mutating func setReturn(_ enabled: Bool, for task: NativeJSON) {
        scopes[task["id"].string ?? ""] = enabled ? (task["returnScope"].string == "summary" ? "summary" : "summary-and-evidence") : "none"
        allowAdditions = false; remember = false
    }
    public struct Profile: Sendable {
        public let value: NativeJSON
        public let harness: NativeJSON
        public let model: NativeJSON
        public let efforts: [NativeJSON]
        public var valid: Bool {
            harness != .null && (value["modelId"] == .null || model != .null) &&
            (value["effort"] == .null || efforts.contains { $0["id"] == value["effort"] }) &&
            (value["permission"] == .null || harness["permissions"].array.contains { $0["id"] == value["permission"] })
        }
    }
    public func profile(_ task: NativeJSON, role: NativeJSON) -> Profile {
        let value = profiles[task["id"].string ?? ""]?[role["id"].string ?? ""] ?? role["profile"]
        let harness = harnesses.first { $0["id"] == value["harnessId"] } ?? .null
        let model = harness["models"].array.first { $0["id"] == value["modelId"] } ?? .null
        let efforts = (value["modelId"] == .null ? harness : model)["efforts"].array
        return Profile(value: value, harness: harness, model: model, efforts: efforts)
    }
    public enum Field: String, Sendable { case harnessId, modelId, permission, effort }
    public mutating func set(_ field: Field, to id: String, task: NativeJSON, role: NativeJSON) {
        guard !task["continuation"].bool, let taskId = task["id"].string, let roleId = role["id"].string else { return }
        let previous = profile(task, role: role)
        var value = previous.value.object
        guard previous.value[field.rawValue].string != id else { return }
        let options: [NativeJSON]
        switch field {
        case .harnessId:
            guard !id.isEmpty else { return }
            options = harnesses; value = [:]
        case .modelId: options = previous.harness["models"].array; value["effort"] = nil
        case .effort: options = previous.efforts
        case .permission: options = previous.harness["permissions"].array
        }
        guard id.isEmpty || options.contains(where: { $0["id"].string == id }) else { return }
        value[field.rawValue] = id.isEmpty ? nil : .string(id)
        profiles[taskId, default: [:]][roleId] = .object(value)
        allowAdditions = false; remember = false
    }
    public var canAdd: Bool {
        guard offersAdditions, let first = tasks.first(where: selected) else { return false }
        return tasks.allSatisfy { task in
            !selected(task) || (!task["continuation"].bool && task["team"] == .null &&
                worktree(task) && task["worktree"].bool && task["worktreeSupported"].bool && task["project"] == first["project"] &&
                scope(task) == task["returnScope"].string && task["returnScope"] == first["returnScope"] &&
                task["roles"].array.count == 1 && task["roles"].array.first?["profile"] == first["roles"].array.first?["profile"] &&
                task["roles"].array.first?["profile"]["permission"].string != "rule" &&
                task["roles"].array.allSatisfy { profile(task, role: $0).value == $0["profile"] })
        }
    }
    public var canConfirm: Bool {
        selectedCount > 0 && tasks.allSatisfy { task in
            guard selected(task) else { return true }
            guard !blocked(task) else { return false }
            return task["continuation"].bool || ((!worktree(task) || task["worktreeSupported"].bool) &&
                task["roles"].array.allSatisfy { profile(task, role: $0).valid })
        }
    }

    public static func isAnswer(_ request: NativePendingWrite) -> Bool {
        guard request.path.hasSuffix("/answer"), let input = try? NativeJSON.decode(request.body) else { return false }
        return input["dispatch"] != .null && input["answers"].array.first?["questionId"].string == "dispatch"
    }
    public static var cancellation: [String: NativeJSON] { ["answers": decision("cancel")] }
    private static func decision(_ option: String) -> NativeJSON {
        .array([.object(["questionId": .string("dispatch"), "optionIds": .array([.string(option)])])])
    }
    public var confirmation: [String: NativeJSON]? {
        guard canConfirm, !allowAdditions || canAdd else { return nil }
        let picked = tasks.map { task -> NativeJSON in
            let roles = task["roles"].array.enumerated().map { index, role -> NativeJSON in
                var choice = ["id": role["id"], "profile": profile(task, role: role).value]
                if index > 0, let goal = role["goal"].string { choice["goal"] = .string(goal) }
                return .object(choice)
            }
            return .object(["id": task["id"], "worktree": .bool(worktree(task)), "returnScope": .string(scope(task)), "roles": .array(roles)])
        }
        var fields: [String: NativeJSON] = ["tasks": .array(picked)]
        if !consultations.isEmpty { fields["consulted"] = .array(consultations.filter(selected).map { $0["id"] }) }
        if !excluded.isEmpty { fields["excluded"] = .array(order.filter { excluded.contains($0) }.map(NativeJSON.string)) }
        if allowAdditions { fields["allowAdditions"] = .bool(true) }
        if canRemember && remember && tasks.contains(where: selected) { fields["remember"] = .bool(true) }
        return ["answers": Self.decision("confirm"), "dispatch": .object(fields)]
    }
}
