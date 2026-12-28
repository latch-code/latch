import Foundation

public struct PhoneHelperCandidate: Sendable, Identifiable {
    public let id: String
    public let name: String
    public let mark: String?
    public let card: NativeJSON
    public let abilities: [String]
    public let unasked: Bool
    public let reason: String?
}

/** A local draft only. A request is allocated once, when the person chooses Create. */
public struct PhoneHelperDraft: Sendable {
    public var harnessId: String
    public var name = ""
    public var description = ""
    public var instructions = ""
    public var avatar = NativeJSON.null
    public var model: NativeJSON?
    public var engineOptions: [String: String] = [:]
    public var defaultProjectId: String?
    public init(harnessId: String) { self.harnessId = harnessId }
}

public struct PhoneHelperModel: Sendable, Identifiable {
    public let choice: PhoneModelChoice
    public let experimental: Bool
    public var id: String { LinkBytes.base64url(Data(choice.id.utf8)) }
}

public enum PhoneHelperCreate {
    private static let base = "/link/api/custom-agents"
    private static let abilities = ["files", "commands", "mcp", "ask", "memory", "schedule"]
    public static func permissionModes(_ harness: NativeJSON) -> [String] {
        let modes = harness["permission"]["modes"].array.compactMap(\.string)
        if harness["level"].string == "L3" { return modes }
        guard harness["id"].string == "standard", harness["modes"].array.contains(.string("agent")) else { return [] }
        return modes.filter { PhoneSessionConfig.allowsBuiltinMode($0, standard: true, elevated: true) }
    }
    public static func selectedPermission(_ options: [String: String], harnessId: String) -> String? {
        (harnessId == "standard" ? options["mode"] : nil) ?? options["~mode"]
    }
    public static func selectPermission(_ mode: String?, harnessId: String, options: inout [String: String]) {
        if harnessId == "standard" {
            options["~mode"] = nil
            options["mode"] = mode
        } else { options["~mode"] = mode }
    }
    private static func same(_ left: String?, _ right: String?) -> Bool {
        guard let left, let right else { return false }; return left.utf8.elementsEqual(right.utf8)
    }
    private static func supported(_ harness: NativeJSON) -> Bool {
        ["private", "first-turn"].contains(harness["agentContext"].string ?? "") && harness["offer"] == .null
    }
    private static func builtin(_ harness: NativeJSON) -> Bool { harness["capabilities"]["permission"]["enforcement"].string == "latch" }
    private static func harness(_ catalog: NativeJSON, id: String) -> NativeJSON? {
        guard LinkBytes.matches(id, "[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}") else { return nil }
        return catalog["harnesses"].array.first { same($0["id"].string, id) && supported($0) && $0["status"].string == "ready" }
    }
    public static func candidates(_ catalog: NativeJSON) -> (ready: [PhoneHelperCandidate], waiting: [PhoneHelperCandidate]) {
        let all = catalog["harnesses"].array.filter(supported)
        let sorted = all.filter(builtin) + all.filter { !builtin($0) }
        func entry(_ value: NativeJSON) -> PhoneHelperCandidate? {
            guard let id = value["id"].string, LinkBytes.matches(id, "[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}") else { return nil }
            let card = value["helperCard"], proposes = value["agentContext"].string == "private" || value["skills"].string == "server"
            var seen = Set<String>()
            let tags = card["abilities"].array.compactMap(\.string).filter {
                abilities.contains($0) && seen.insert($0).inserted && ($0 != "commands" || value["capabilities"]["tools"]["shell"].bool)
                    && (!["memory", "schedule"].contains($0) || proposes)
            }
            return PhoneHelperCandidate(id: id, name: PhoneStart.engineName(value), mark: PhoneStart.mark(value), card: card,
                abilities: tags, unasked: value["permission"]["approvals"].string == "none",
                reason: value["status"] == .string("ready") ? nil : value["statusMessage"].string ?? (value["statusReason"].string == "outdated" ? "需要升级" : "没准备好"))
        }
        return (sorted.filter { $0["status"].string == "ready" }.compactMap(entry), sorted.filter { $0["status"].string != "ready" }.compactMap(entry))
    }
    public static func firstFace(_ card: NativeJSON, agents: [NativeJSON]) -> NativeJSON {
        let usedHues = Set(agents.compactMap { $0["avatar"]["hue"].string })
        let usedIcons = Set(agents.compactMap { agent -> String? in
            let parsed = PhoneAgentAvatar.parse(agent["avatar"])
            return parsed.icon ?? PhoneAgentMatrix.fallbackIcon(bracket: parsed.bracket, eyes: parsed.eyes)
        })
        let hue = PhoneAgentAvatar.hues.first { !usedHues.contains($0) } ?? PhoneAgentAvatar.hues[agents.count % PhoneAgentAvatar.hues.count]
        let bracket = card["face"]["bracket"].string.flatMap { PhoneAgentAvatar.brackets.contains($0) ? $0 : nil } ?? "round"
        let eyes = card["face"]["eyes"].string.flatMap { PhoneAgentAvatar.eyeKinds.contains($0) ? $0 : nil } ?? "dot"
        let preferred = PhoneAgentMatrix.fallbackIcon(bracket: bracket, eyes: eyes)
        let icon = !usedIcons.contains(preferred)
            ? preferred
            : (PhoneAgentMatrix.defaultIcons.first { !usedIcons.contains($0) }
                ?? PhoneAgentMatrix.defaultIcons[agents.count % PhoneAgentMatrix.defaultIcons.count])
        return .object([
            "kind": .string("matrix"),
            "bracket": .string(bracket),
            "eyes": .string(eyes),
            "hue": .string(hue),
            "icon": .string(icon),
            "tone": .string("spark"),
        ])
    }
    public static func choose(_ catalog: NativeJSON, harnessId: String, agents: [NativeJSON], previous: PhoneHelperDraft? = nil) throws -> PhoneHelperDraft {
        guard let selected = harness(catalog, id: harnessId) else { throw NativeFailure.invalidRecord }
        var draft = previous ?? PhoneHelperDraft(harnessId: harnessId)
        if !same(draft.harnessId, harnessId) {
            draft.model = nil
            draft.engineOptions = [:]
            if let projectId = draft.defaultProjectId, projectId != "default",
               !projects(catalog, harnessId: harnessId).contains(where: { $0.id == projectId && $0.unavailable == nil }) {
                draft.defaultProjectId = nil
            }
        }
        draft.harnessId = harnessId
        if draft.avatar == .null { draft.avatar = firstFace(selected["helperCard"], agents: agents) }
        return draft
    }
    /** The shared location rules include folder limits; the default row denotes the helper's own home. */
    public static func projects(_ catalog: NativeJSON, harnessId: String) -> [PhoneScheduleLocation] {
        guard let selected = harness(catalog, id: harnessId) else { return [] }
        return PhoneScheduleProposals.locations(catalog, harness: selected)
    }
    private static func modelKey(_ value: String) -> String {
        let leaf = value.lowercased().split(separator: "/", omittingEmptySubsequences: false).last.map(String.init) ?? ""
        return leaf.replacingOccurrences(of: "-(?:[0-9]{8}|[0-9]{4}-[0-9]{2}-[0-9]{2})$", with: "", options: .regularExpression)
    }
    /** Only supported service routes and, where required, models this Harness itself knows. No default is selected here. */
    public static func services(_ catalog: NativeJSON, harnessId: String) -> [PhoneHelperModel] {
        guard let selected = harness(catalog, id: harnessId) else { return [] }
        let capabilities = selected["capabilities"]["models"], direct = PhoneStart.usesServices(selected)
        let known = selected["catalogue"]["options"].array.filter { $0["category"].string == "model" }
            .flatMap { $0["options"].array.compactMap { $0["value"].string.map(modelKey) } }
        return catalog["providers"].array.flatMap { provider -> [PhoneHelperModel] in
            guard let id = provider["id"].string else { return [] }
            let route = PhoneStart.serviceRoute(selected, provider: provider)
            guard direct || route != nil else { return [] }
            return provider["models"].array.compactMap { value in
                guard let model = value.string, direct || !capabilities["knownOnly"].bool || known.contains(where: { same($0, modelKey(model)) }) else { return nil }
                return PhoneHelperModel(choice: PhoneModelChoice(providerId: id, providerName: provider["name"].string ?? id, model: model),
                    experimental: !direct && (capabilities["experimental"].bool || route != .passthrough))
            }
        }
    }
    private static func printable(_ value: String, newline: Bool = false) -> Bool {
        value.unicodeScalars.allSatisfy { scalar in
            (newline && scalar == "\n") || ![Unicode.GeneralCategory.control, .format].contains(scalar.properties.generalCategory)
        }
    }
    private static func validateModel(_ model: NativeJSON, catalog: NativeJSON, harnessId: String) throws {
        guard case .object = model, Set(model.object.keys).isSubset(of: ["providerId", "model", "effort"]),
              let provider = model["providerId"].string, let id = model["model"].string,
              LinkBytes.matches(provider, "[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}"), !id.isEmpty, id.utf16.count <= 256,
              services(catalog, harnessId: harnessId).contains(where: { same($0.choice.providerId, provider) && same($0.choice.model, id) }) else { throw NativeFailure.invalidRecord }
        if let effort = model.object["effort"] {
            guard let level = effort.string, LinkBytes.matches(level, "[a-z][a-z0-9_-]{0,31}"),
                  catalog["providers"].array.first(where: { same($0["id"].string, provider) })?["modelCapabilities"][id]["thinking"].array.contains(.string(level)) == true else { throw NativeFailure.invalidRecord }
        }
    }
    /** Offered values only. A creation never imports Code's last mode or guesses a permissive default. */
    private static func validateOptions(_ options: [String: String], harness: NativeJSON, service: Bool) throws {
        if harness["id"].string == "standard" {
            guard options.allSatisfy({ ["mode", "~mode"].contains($0.key) && permissionModes(harness).contains($0.value) }) else {
                throw NativeFailure.invalidRecord
            }
            return
        }
        guard options.count <= 8, !PhoneStart.usesServices(harness) || options.isEmpty else { throw NativeFailure.invalidRecord }
        var offered = harness["catalogue"]["options"].array
        if let model = offered.first(where: { $0["category"].string == "model" }), let key = model["id"].string, let selected = options[key],
           !same(selected, model["currentValue"].string) {
            offered = offered.filter { !["thought_level", "model_config"].contains($0["category"].string ?? "") }
                + (harness["catalogue"]["perModel"].array.first { same($0["model"].string, selected) }?["options"].array ?? [])
        }
        for (key, value) in options {
            guard !key.isEmpty, key.utf16.count <= 128, value.utf16.count <= 1024 else { throw NativeFailure.invalidRecord }
            if key == "~mode" {
                guard harness["permission"]["modes"].array.contains(.string(value)) else { throw NativeFailure.invalidRecord }
            } else {
                guard let option = offered.first(where: { same($0["id"].string, key) }),
                      !(service && ["model", "thought_level", "model_config"].contains(option["category"].string ?? "")),
                      option["options"].array.contains(where: { same($0["value"].string, value) })
                        || option["category"].string == "model" && harness["customModels"].array.contains(where: { same($0.string, value) }) else { throw NativeFailure.invalidRecord }
            }
        }
    }
    public static func create(_ catalog: NativeJSON, draft: PhoneHelperDraft, requestId: String = UUID().uuidString) throws -> NativePendingWrite {
        guard let selected = harness(catalog, id: draft.harnessId) else { throw NativeFailure.invalidRecord }
        let name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let description = draft.description.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.utf16.count <= 80, printable(name), description.utf16.count <= 200,
              printable(description, newline: true), draft.instructions.utf16.count <= 32_000 else { throw NativeFailure.invalidRecord }
        let modes = selected["modes"].array.compactMap(\.string)
        guard let mode = modes.contains("agent") ? "agent" : modes.first(where: { $0 == "chat" }) else { throw NativeFailure.invalidRecord }
        var fields: [String: NativeJSON] = ["name": .string(name), "description": .string(description), "instructions": .string(draft.instructions),
            "harnessId": .string(draft.harnessId), "mode": .string(mode), "skills": .array([])]
        if draft.avatar != .null {
            try validateAvatar(draft.avatar)
            fields["avatar"] = draft.avatar
        }
        if let model = draft.model { try validateModel(model, catalog: catalog, harnessId: draft.harnessId); fields["model"] = model }
        try validateOptions(draft.engineOptions, harness: selected, service: draft.model != nil)
        if !draft.engineOptions.isEmpty { fields["engineOptions"] = .object(draft.engineOptions.mapValues(NativeJSON.string)) }
        if let project = draft.defaultProjectId, project != "default" {
            guard LinkBytes.matches(project, "[a-z0-9][a-z0-9_-]{0,63}"), projects(catalog, harnessId: draft.harnessId).contains(where: { $0.id == project && $0.unavailable == nil }) else { throw NativeFailure.invalidRecord }
            fields["defaultProjectId"] = .string(project)
        }
        return try NativePendingWrite(method: .post, path: base, fields: fields, requestId: requestId)
    }
    /** True when a pending write modifies this Agent's defaults (model, engineOptions, or defaultProjectId), not avatar/pin/notifications. */
    public static func isDefaultsWrite(_ write: NativePendingWrite, agentId: String, general: Bool) -> Bool {
        if general && write.method == "PATCH" && write.path == "/link/api/general-agent" { return true }
        guard write.method == "PATCH", write.path == "\(base)/\(agentId)",
              let fields = (try? NativeJSON.decode(write.body))?.object else { return false }
        return fields["harnessId"] != nil || fields["model"] != nil || fields["engineOptions"] != nil || fields["defaultProjectId"] != nil
    }

    /** Validates an avatar payload before creating or patching an Agent (strict keys, known icon/tone/hue). */
    public static func validateAvatar(_ avatar: NativeJSON) throws {
        let keys = Set(avatar.object.keys)
        guard PhoneAgentAvatar.brackets.contains(avatar["bracket"].string ?? ""),
              PhoneAgentAvatar.eyeKinds.contains(avatar["eyes"].string ?? ""),
              PhoneAgentAvatar.hues.contains(avatar["hue"].string ?? "") else { throw NativeFailure.invalidRecord }
        switch avatar["kind"].string {
        case "face":
            guard keys == Set(["kind", "bracket", "eyes", "hue"]) else { throw NativeFailure.invalidRecord }
        case "matrix":
            let required = Set(["kind", "bracket", "eyes", "hue", "icon"])
            let allowed = required.union(["tone"])
            guard keys.isSuperset(of: required), keys.isSubset(of: allowed),
                  let icon = avatar["icon"].string, PhoneAgentMatrix.spec(for: icon) != nil else { throw NativeFailure.invalidRecord }
            if let tone = avatar["tone"].string {
                guard PhoneAgentMatrix.tones.contains(tone) else { throw NativeFailure.invalidRecord }
            } else if avatar.object["tone"] != nil {
                throw NativeFailure.invalidRecord
            }
        default:
            throw NativeFailure.invalidRecord
        }
    }
    /** Patches only an Agent's avatar (including 通用), requiring its current revision. */
    public static func changeAvatar(agent: NativeJSON, avatar: NativeJSON, requestId: String = UUID().uuidString) throws -> NativePendingWrite {
        guard let id = agent["id"].string, PhoneAgents.validId(id),
              let revision = agent["revision"].integer, revision > 0 else { throw NativeFailure.invalidRecord }
        try validateAvatar(avatar)
        return try NativePendingWrite(
            method: .patch,
            path: base + "/" + id,
            fields: ["baseRevision": .number(Double(revision)), "avatar": avatar],
            requestId: requestId
        )
    }
    /** Patches only an Agent's pinned state in the unified IM top bar (including 通用), requiring its current revision. */
    public static func setPinned(agent: NativeJSON, pinned: Bool, requestId: String = UUID().uuidString) throws -> NativePendingWrite {
        guard let id = agent["id"].string, PhoneAgents.validId(id),
              let revision = agent["revision"].integer, revision > 0 else { throw NativeFailure.invalidRecord }
        return try NativePendingWrite(
            method: .patch,
            path: base + "/" + id,
            fields: ["baseRevision": .number(Double(revision)), "pinned": .bool(pinned)],
            requestId: requestId
        )
    }
    public static func isCreation(_ write: NativePendingWrite) -> Bool { write.method == "POST" && write.path == base }
    public static func defaults(_ agent: NativeJSON, general: Bool = false) -> PhoneHelperDraft {
        var draft = PhoneHelperDraft(harnessId: agent["harnessId"].string ?? (general ? "standard" : ""))
        draft.model = agent["model"] == .null ? nil : agent["model"]
        draft.engineOptions = agent["engineOptions"].object.compactMapValues(\.string)
        draft.defaultProjectId = agent["defaultProjectId"].string
        return draft
    }
    /** Model-dependent settings belong to the old model, including when the person returns to the default. */
    public static func selectNativeModel(_ catalog: NativeJSON, draft: PhoneHelperDraft, value: String?) throws -> PhoneHelperDraft {
        guard let selected = harness(catalog, id: draft.harnessId), draft.model == nil,
              let option = selected["catalogue"]["options"].array.first(where: { $0["category"].string == "model" }),
              let key = option["id"].string else { throw NativeFailure.invalidRecord }
        if let value {
            guard option["options"].array.contains(where: { same($0["value"].string, value) })
                || selected["customModels"].array.contains(where: { same($0.string, value) }) else { throw NativeFailure.invalidRecord }
        }
        let all = selected["catalogue"]["options"].array + selected["catalogue"]["perModel"].array.flatMap { $0["options"].array }
        let dependent = Set(all.filter { ["thought_level", "model_config"].contains($0["category"].string ?? "") }.compactMap { $0["id"].string })
        var next = draft
        next.engineOptions = next.engineOptions.filter { !dependent.contains($0.key) }
        next.engineOptions[key] = value
        return next
    }
    /** Account changes can reuse a session only when both stores are known to be the same. */
    public static func sharesStore(_ catalog: NativeJSON, from: String, to: String) -> Bool {
        let source = PhoneStart.harness(catalog, from), target = PhoneStart.harness(catalog, to)
        return target["capabilities"]["models"]["accountSwitch"].bool
            && same(source["presetId"].string, target["presetId"].string)
            && same(source["sessionStore"].string, target["sessionStore"].string)
    }

    /** Starting over on a different runner must never carry a prior CLI's model or permission flags. */
    public static func runnerDraft(_ catalog: NativeJSON, agent: NativeJSON, target: String) throws -> PhoneHelperDraft {
        guard catalog["features"]["agentHarnessSwitch"].bool, agent["workComputer"] == .null,
              let selected = harness(catalog, id: target) else { throw NativeFailure.invalidRecord }
        var draft = PhoneHelperDraft(harnessId: target)
        draft.defaultProjectId = agent["defaultProjectId"].string
        let modes = permissionModes(selected)
        if target == "standard", agent["mode"].string == "chat" { return draft }
        let preferred = switchPermission(selected)
        if let preferred, modes.contains(preferred) {
            selectPermission(preferred, harnessId: target, options: &draft.engineOptions)
        }
        return draft
    }

    public static func switchPermission(_ harness: NativeJSON) -> String? {
        if harness["id"].string == "standard" { return "ask" }
        let permission = harness["permission"], modes = permissionModes(harness)
        return modes.first { permission["modeTiers"][$0]["tier"].string == "ask" } ?? modes.first ?? permission["startMode"].string
    }

    /** One revision-checked write for an explicit switch. All other Agent settings and the project stay in place. */
    public static func changeRunner(_ catalog: NativeJSON, agent: NativeJSON, draft: PhoneHelperDraft, keepConsultations: Bool,
                                    requestId: String = UUID().uuidString) throws -> NativePendingWrite {
        guard catalog["features"]["agentHarnessSwitch"].bool,
              let id = agent["id"].string, PhoneAgents.validId(id), agent["workComputer"] == .null,
              let revision = agent["revision"].integer, revision > 0,
              let original = agent["harnessId"].string, !same(original, draft.harnessId),
              let selected = harness(catalog, id: draft.harnessId) else { throw NativeFailure.invalidRecord }
        if let model = draft.model { try validateModel(model, catalog: catalog, harnessId: draft.harnessId) }
        try validateOptions(draft.engineOptions, harness: selected, service: draft.model != nil)
        var fields: [String: NativeJSON] = [
            "baseRevision": .number(Double(revision)), "harnessId": .string(draft.harnessId),
            "model": draft.model ?? .null, "engineOptions": draft.engineOptions.isEmpty ? .null : .object(draft.engineOptions.mapValues(NativeJSON.string)),
        ]
        if !sharesStore(catalog, from: original, to: draft.harnessId) {
            fields["switchHarness"] = .bool(true)
            let mode = PhoneAgents.mode(catalog, harnessId: draft.harnessId, agentMode: agent["mode"].string)
            if mode != agent["mode"].string { fields["mode"] = .string(mode) }
            if keepConsultations, agent["useOwnPermissionsForConsultations"].bool, draft.harnessId != "standard",
               !selected["textOnlyConsultations"].bool {
                fields["useOwnPermissionsForConsultations"] = .bool(true)
            }
        }
        return try NativePendingWrite(method: .patch, path: base + "/" + id, fields: fields, requestId: requestId)
    }

    /** A narrow defaults patch never changes the helper's identity, instructions, tools or Harness. */
    public static func changeDefaults(_ catalog: NativeJSON, agent: NativeJSON, draft: PhoneHelperDraft, general: Bool = false,
        requestId: String = UUID().uuidString) throws -> NativePendingWrite {
        guard let id = agent["id"].string, (id == PhoneAgents.generalId) == general, PhoneAgents.validId(id),
              !general || (catalog["features"]["agentHarnessSwitch"].bool && draft.defaultProjectId == nil),
              let revision = agent["revision"].integer, revision > 0, same(agent["harnessId"].string, draft.harnessId),
              let selected = harness(catalog, id: draft.harnessId) else { throw NativeFailure.invalidRecord }
        if let model = draft.model { try validateModel(model, catalog: catalog, harnessId: draft.harnessId) }
        let savedOptions = agent["engineOptions"].object.compactMapValues(\.string)
        let preserveBuiltin = draft.harnessId == "standard" && !savedOptions.isEmpty && draft.engineOptions == savedOptions
        if !preserveBuiltin { try validateOptions(draft.engineOptions, harness: selected, service: draft.model != nil) }
        let project = draft.defaultProjectId == "default" ? nil : draft.defaultProjectId
        if let project {
            guard projects(catalog, harnessId: draft.harnessId).contains(where: { $0.id == project && $0.unavailable == nil }) else { throw NativeFailure.invalidRecord }
        }
        var fields: [String: NativeJSON] = ["baseRevision": .number(Double(revision)), "model": draft.model ?? .null]
        if !general { fields["defaultProjectId"] = project.map(NativeJSON.string) ?? .null }
        if !preserveBuiltin { fields["engineOptions"] = draft.engineOptions.isEmpty ? .null : .object(draft.engineOptions.mapValues(NativeJSON.string)) }
        return try NativePendingWrite(method: .patch, path: base + "/" + id, fields: fields, requestId: requestId)
    }
    /** 通用 has its own permission default. This editor writes only that setting. */
    public static func changeGeneralPermission(_ catalog: NativeJSON, general: NativeJSON, draft: PhoneHelperDraft,
        requestId: String = UUID().uuidString) throws -> NativePendingWrite {
        guard draft.harnessId == "standard", (general["harnessId"].string ?? "standard") == draft.harnessId,
              let revision = general["revision"].integer, revision > 0, let selected = harness(catalog, id: draft.harnessId) else {
            throw NativeFailure.invalidRecord
        }
        try validateOptions(draft.engineOptions, harness: selected, service: false)
        return try NativePendingWrite(method: .patch, path: base + "/" + PhoneAgents.generalId,
            fields: ["baseRevision": .number(Double(revision)),
                "engineOptions": draft.engineOptions.isEmpty ? .null : .object(draft.engineOptions.mapValues(NativeJSON.string))], requestId: requestId)
    }
    /** A held request is returned unchanged; none of today's catalog or defaults rewrites its bytes. */
    public static func pending(_ writes: [NativePendingWrite]) throws -> NativePendingWrite? {
        let held = writes.filter(isCreation)
        guard held.count <= 1 else { throw NativeFailure.storageUnavailable }; return held.first
    }
    /** Only the successful response to this exact write supplies its new identity; a list or matching name does not. */
    public static func createdId(_ response: NativeJSON, for write: NativePendingWrite) throws -> String {
        guard isCreation(write), let fields = try? NativeJSON.decode(write.body), fields["requestId"].string == write.requestId,
              let id = response["id"].string, id != PhoneAgents.generalId, PhoneAgents.validId(id), (response["revision"].integer ?? 0) > 0,
              same(fields["harnessId"].string, response["harnessId"].string) else { throw NativeFailure.invalidRecord }
        return id
    }
}
