import Foundation

/** One entry of a start menu. */
public struct PhoneStartEntry: Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String
}

public struct PhoneModelChoice: Equatable, Hashable, Sendable, Identifiable {
    public let providerId: String
    public let providerName: String
    public let model: String
    public let effort: String?
    public var id: String { providerId + "\u{0}" + model }
    public init(providerId: String, providerName: String, model: String, effort: String? = nil) {
        self.providerId = providerId; self.providerName = providerName; self.model = model; self.effort = effort
    }
    /** Matches provider and model ID regardless of thinking effort, for picker selection and group state. */
    public func sameModel(as other: PhoneModelChoice?) -> Bool {
        guard let other else { return false }
        return providerId == other.providerId && model == other.model
    }
    public func withEffort(_ effort: String?) -> PhoneModelChoice {
        PhoneModelChoice(providerId: providerId, providerName: providerName, model: model, effort: effort)
    }
}

public struct PhoneStartChoice: Equatable, Sendable {
    public var harnessId: String? {
        didSet { if oldValue != harnessId { ownModel = nil; ownThinking = nil; permission = nil } }
    }
    /** Nil: a conversation outside any project. */
    public var workspaceId: String?
    public var model: PhoneModelChoice?
    /** A model reported by this exact Harness instance, including its account. */
    public var ownModel: PhoneConfigPick? {
        didSet { if ownModel?.configId != oldValue?.configId || ownModel?.value != oldValue?.value { ownThinking = nil } }
    }
    public var ownThinking: PhoneConfigPick?
    /** A permission mode picked for the start, by value; sent only while the Harness still offers it (`PhoneStart.permission`). */
    public var permission: String?
    public init(harnessId: String? = nil, workspaceId: String? = nil, model: PhoneModelChoice? = nil) { self.harnessId = harnessId; self.workspaceId = workspaceId; self.model = model }
}

/** The sheet's 权限 row before a session starts, as the web's draft shows it (`draftPermission`). */
public struct PhoneStartPermission: Equatable, Sendable {
    public let label: String
    /** The modes in the session menu's order and words; nil when nothing can be chosen before the start. */
    public let control: PhoneConfigControl?
    /** Modes the Harness's own policy forbids, with its reason: listed, never chosen. */
    public let unavailable: [String: String]
    public let amber: Bool
    /** Said when the mode shown is the one the Harness's own CLI is configured to start in (`cliStartMode`). */
    public let ownSetting: String?
    /** The picked mode the start may carry: offered, not forbidden, and one this device may choose. */
    public let chosen: String?
    /** The option a pick is sent as: the reported mode's ID, or `~mode` for the modes the Harness declares. */
    let configId: String?
    /** The Harness's own configured mode, sent as `startMode` while nothing is picked; the Host reads it back itself. */
    let startMode: String?
}

/** What a new session can run on. The Host enforces every rule again; this only keeps a choice from looking possible when it is not. */
public enum PhoneStart {
    enum ServiceRoute: Equatable { case passthrough, translate }
    private static let presetNames = ["codex": "Codex", "claude-agent": "Claude Agent", "pi": "pi", "opencode": "OpenCode",
        "dsh": "DeepSeek Harness", "qwen": "Qwen Code", "goose": "goose", "cursor": "Cursor", "antigravity": "Antigravity", "grok": "Grok Build",
        "copilot": "GitHub Copilot"]
    private static let wires = ["openai-compatible": "chat-completions", "openai-responses": "responses", "anthropic": "anthropic-messages"]
    private static let translations = ["responses:chat-completions", "anthropic-messages:chat-completions", "anthropic-messages:responses", "responses:anthropic-messages"]
    static func serviceRoute(_ harness: NativeJSON, provider: NativeJSON) -> ServiceRoute? {
        guard let kind = provider["kind"].string, let wire = wires[kind] else { return nil }
        let accepted = harness["capabilities"]["models"]["wires"].array.compactMap(\.string)
        if accepted.contains(wire) { return .passthrough }
        return accepted.contains { translations.contains($0 + ":" + wire) } ? .translate : nil
    }
    public static func engineName(_ harness: NativeJSON) -> String {
        harness["capabilities"]["display"]["label"].string ?? harness["id"].string ?? "Harness"
    }
    public static func presetName(_ id: String) -> String? { presetNames[id] }
    /** The key of its icon, from the Host; nil draws the neutral glyph. */
    public static func mark(_ harness: NativeJSON) -> String? { harness["capabilities"]["display"]["mark"].string }
    /** The icon of a session whose engine is no longer listed: the Host derives a harness's identifier from its preset, as in codex-2. */
    public static func removedMark(_ harnessId: String) -> String {
        harnessId.range(of: "-[0-9]+$", options: .regularExpression).map { String(harnessId[..<$0.lowerBound]) } ?? harnessId
    }
    public static func usesServices(_ harness: NativeJSON) -> Bool { harness["capabilities"]["models"]["owner"].string == "latch" }
    /** Ready engines with the built-in first; an engine that is not installed or not ready is not offered at all. */
    public static func engines(_ catalog: NativeJSON) -> [PhoneStartEntry] {
        let ready = catalog["harnesses"].array.filter { $0["status"].string == "ready" }
        let enforced = { (harness: NativeJSON) in harness["capabilities"]["permission"]["enforcement"].string == "latch" }
        let ordered = ready.filter(enforced) + ready.filter { !enforced($0) }
        return ordered.compactMap { harness in
            guard let id = harness["id"].string else { return nil }
            return PhoneStartEntry(id: id, name: engineName(harness))
        }
    }
    /**
     * The new-session Harness menu: a preset with another account is one row, standing for the account already chosen or
     * else its default, because the account is chosen on the model page. Its words are the brand.
     */
    public static func engineMenu(_ catalog: NativeJSON, current: String?) -> [PhoneStartEntry] {
        let all = engines(catalog)
        let preset = { (id: String) in harness(catalog, id)["presetId"].string }
        let isAccount = { (id: String) in harness(catalog, id)["account"].bool }
        let grouped = Set(all.compactMap { isAccount($0.id) ? preset($0.id) : nil })
        var listed = Set<String>()
        return all.compactMap { entry in
            guard let key = preset(entry.id), grouped.contains(key) else { return entry }
            guard listed.insert(key).inserted else { return nil }
            let members = all.filter { preset($0.id) == key }
            let chosen = members.first { $0.id == current } ?? members.first { !isAccount($0.id) } ?? entry
            return PhoneStartEntry(id: chosen.id, name: presetName(key) ?? chosen.name)
        }
    }
    public static func projects(_ catalog: NativeJSON) -> [PhoneStartEntry] {
        catalog["workspaces"].array.compactMap { project in
            guard let id = project["id"].string, project["unavailable"].string == nil else { return nil }
            return PhoneStartEntry(id: id, name: project["name"].string ?? id)
        }
    }
    public static func models(_ catalog: NativeJSON) -> [PhoneModelChoice] {
        catalog["providers"].array.flatMap { provider -> [PhoneModelChoice] in
            guard let id = provider["id"].string else { return [] }
            let name = provider["name"].string ?? id
            return provider["models"].array.compactMap { $0.string.map { PhoneModelChoice(providerId: id, providerName: name, model: $0) } }
        }
    }
    /** The values of a reported model or thinking setting that can be chosen now, in the Harness's order and under its headings. */
    public static func picks(_ option: NativeJSON) -> [PhoneConfigPick] {
        guard let id = option["id"].string else { return [] }
        let kind: PhoneConfigControl.Kind = option["category"].string == "model" ? .model : .thinking
        var seen = Set<String>()
        return option["options"].array.compactMap { row in
            guard let value = row["value"].string, seen.insert(value).inserted, row["unavailable"] == .null else { return nil }
            return PhoneConfigPick(kind: kind, configId: id, value: value, name: row["name"].string ?? value, group: PhoneOptionGroups.title(row))
        }
    }
    public static func ownModels(_ harness: NativeJSON) -> [PhoneConfigPick] {
        guard !usesServices(harness),
              let option = harness["catalogue"]["options"].array.first(where: { $0["category"].string == "model" }),
              let id = option["id"].string else { return [] }
        let listed = picks(option)
        var seen = Set(option["options"].array.compactMap { $0["value"].string })
        return listed + harness["customModels"].array.compactMap { row in
            guard let value = row.string, seen.insert(value).inserted else { return nil }
            return PhoneConfigPick(kind: .model, configId: id, value: value, name: value)
        }
    }
    /** What follows the chosen model is only what that model has reported. */
    static func options(_ catalogue: NativeJSON, forModel model: String?) -> [NativeJSON] {
        let options = catalogue["options"].array
        guard let model, model != options.first(where: { $0["category"].string == "model" })?["currentValue"].string else { return options }
        return options.filter { !["thought_level", "model_config"].contains($0["category"].string ?? "") }
            + (catalogue["perModel"].array.first { $0["model"].string == model }?["options"].array ?? [])
    }
    public static func ownThinking(_ harness: NativeJSON, model: PhoneConfigPick?) -> [PhoneConfigPick] {
        guard !usesServices(harness),
              let option = options(harness["catalogue"], forModel: model?.value).first(where: { $0["category"].string == "thought_level" }) else { return [] }
        return picks(option)
    }
    /** The display name of the Harness's reported default thinking level for `model`, when available. */
    public static func ownThinkingDefaultName(_ harness: NativeJSON, model: PhoneConfigPick?) -> String? {
        guard !usesServices(harness),
              let option = options(harness["catalogue"], forModel: model?.value).first(where: { $0["category"].string == "thought_level" }),
              let current = option["currentValue"].string else { return nil }
        return ownThinking(harness, model: model).first { $0.value == current }?.name
    }
    /** Declared thinking levels for a Latch service model (`provider.modelCapabilities[model].thinking`). */
    public static func serviceThinking(_ catalog: NativeJSON, model: PhoneModelChoice?) -> [String] {
        guard let model,
              let provider = catalog["providers"].array.first(where: { $0["id"].string == model.providerId }) else { return [] }
        var seen = Set<String>()
        return provider["modelCapabilities"][model.model]["thinking"].array.compactMap { item in
            guard let value = item.string, !value.isEmpty, seen.insert(value).inserted else { return nil }
            return value
        }
    }
    public static func serviceThinkingLabel(_ effort: String) -> String {
        PhoneConversation.thinkingWords[effort] ?? effort.capitalized
    }
    /** Preserves the previous thinking effort when the newly picked service model declares the same level. */
    public static func switchServiceModel(_ catalog: NativeJSON, from: PhoneModelChoice?, to: PhoneModelChoice) -> PhoneModelChoice {
        guard let effort = from?.effort, serviceThinking(catalog, model: to).contains(effort) else {
            return to.withEffort(nil)
        }
        return to.withEffort(effort)
    }
    /** Keeps `current` when non-nil or chat is supported; otherwise falls back to the default available project. */
    public static func resolvedWorkspace(_ catalog: NativeJSON, current: String?, harnessId: String?) -> String? {
        if let current { return current }
        if acceptsChat(catalog, harnessId: harnessId) { return nil }
        let available = projects(catalog)
        return available.first { $0.id == catalog["defaults"]["workspaceId"].string }?.id ?? available.first?.id
    }
    /**
     * Switches the draft to `harnessId`: keeps the workspace (upgrading chat-only to the default project when required)
     * and restores any remembered per-Harness picks that are still offered by `catalog`.
     */
    public static func reconciledChoice(_ catalog: NativeJSON, current: PhoneStartChoice, remembered: PhoneStartChoice?, to harnessId: String?) -> PhoneStartChoice {
        let workspaceId = resolvedWorkspace(catalog, current: current.workspaceId, harnessId: harnessId)
        var next = PhoneStartChoice(harnessId: harnessId, workspaceId: workspaceId)
        let engine = harness(catalog, harnessId)
        if usesServices(engine) {
            let available = models(catalog)
            if let prevModel = remembered?.model,
               let matched = available.first(where: { $0.sameModel(as: prevModel) }) {
                let effort = prevModel.effort.flatMap { serviceThinking(catalog, model: matched).contains($0) ? $0 : nil }
                next.model = matched.withEffort(effort)
            } else {
                next.model = newSessionModel(catalog, harnessId: harnessId, workspaceId: workspaceId)
            }
        } else {
            if let prevOwn = remembered?.ownModel,
               let matched = ownModels(engine).first(where: { $0.configId == prevOwn.configId && $0.value == prevOwn.value }) {
                next.ownModel = matched
                next.model = nil
            } else {
                next.model = newSessionModel(catalog, harnessId: harnessId, workspaceId: workspaceId)
            }
            if next.model == nil, let prevThinking = remembered?.ownThinking,
               let matched = ownThinking(engine, model: next.ownModel).first(where: { $0.configId == prevThinking.configId && $0.value == prevThinking.value }) {
                next.ownThinking = matched
            }
        }
        if let prevPermission = remembered?.permission {
            var candidate = next
            candidate.permission = prevPermission
            next.permission = permission(catalog, choice: candidate).chosen
        }
        return next
    }
    public static func unreadThinkingModel(_ harness: NativeJSON, model: PhoneConfigPick?) -> String? {
        let catalogue = harness["catalogue"]
        guard let model, harness["offer"] == .null, harness["catalogueRead"]["modes"].bool,
              let current = catalogue["options"].array.first(where: { $0["category"].string == "model" }),
              current["currentValue"].string != model.value,
              !catalogue["perModel"].array.contains(where: { $0["model"].string == model.value }),
              ownModels(harness).contains(where: { $0.configId == model.configId && $0.value == model.value }) else { return nil }
        return model.value
    }
    /** The draft owns its destination. Resolve the current engine and model there, even when the project has disappeared. */
    public struct Destination: Equatable, Sendable, Codable {
        public let workspaceId: String?
        public init(workspaceId: String?) { self.workspaceId = workspaceId }
        var valid: Bool { workspaceId.map { $0 == "default" || PhoneProject.valid($0) } ?? true }
        public func choice(_ catalog: NativeJSON) -> PhoneStartChoice {
            let engine = PhoneStart.defaultHarness(catalog)
            return PhoneStartChoice(harnessId: engine, workspaceId: workspaceId,
                                    model: PhoneStart.newSessionModel(catalog, harnessId: engine, workspaceId: workspaceId))
        }
    }

    private static func defaultHarness(_ catalog: NativeJSON) -> String? {
        let engines = engines(catalog)
        return engines.first { $0.id == catalog["defaults"]["harnessId"].string }?.id ?? engines.first?.id
    }
    public static func defaults(_ catalog: NativeJSON) -> PhoneStartChoice {
        let defaults = catalog["defaults"]
        let projects = projects(catalog)
        let chat = defaults["mode"].string == "chat"
        let workspaceId = chat ? nil : projects.first { $0.id == defaults["workspaceId"].string }?.id ?? projects.first?.id
        return Destination(workspaceId: workspaceId).choice(catalog)
    }
    /** The default for starts that only use Latch's built-in model picker. */
    public static func defaultModel(_ catalog: NativeJSON, harnessId: String?) -> PhoneModelChoice? {
        guard usesServices(harness(catalog, harnessId)) else { return nil }
        let models = models(catalog), defaults = catalog["defaults"]
        let ref = defaults["model"]
        guard let model = models.first(where: { $0.providerId == ref["providerId"].string && $0.model == ref["model"].string }) else {
            return models.first
        }
        let provider = catalog["providers"].array.first { $0["id"].string == model.providerId }
        let declared = provider?["modelCapabilities"][model.model]["thinking"].array ?? []
        let effort = ref["effort"].string.flatMap { declared.contains(.string($0)) ? $0 : nil }
        return PhoneModelChoice(providerId: model.providerId, providerName: model.providerName, model: model.model, effort: effort)
    }
    /** A new conversation offers the project's usable model, then the gateway verified for this Harness. */
    public static func newSessionModel(_ catalog: NativeJSON, harnessId: String?, workspaceId: String?) -> PhoneModelChoice? {
        let engine = harness(catalog, harnessId)
        if usesServices(engine) { return defaultModel(catalog, harnessId: harnessId) }
        if engine["account"].bool { return nil }
        let choices = models(catalog)
        if let workspaceId, workspaceId != "default",
           let workspace = catalog["workspaces"].array.first(where: { $0["id"].string == workspaceId && $0["unavailable"] == .null }),
           let providerId = workspace["defaultModel"]["providerId"].string,
           let provider = catalog["providers"].array.first(where: { $0["id"].string == providerId }),
           serviceRoute(engine, provider: provider) != nil,
           let projectModel = choices.first(where: { $0.providerId == providerId && $0.model == workspace["defaultModel"]["model"].string }) {
            return projectModel
        }
        let defaults = catalog["defaults"]
        guard let harnessId, harnessId == defaults["harnessId"].string else { return nil }
        let ref = defaults["gateway"]
        return choices.first { $0.providerId == ref["providerId"].string && $0.model == ref["model"].string }
    }
    public static func harness(_ catalog: NativeJSON, _ id: String?) -> NativeJSON {
        catalog["harnesses"].array.first { $0["id"].string == id } ?? .null
    }
    /** A removed account can still be identified by the Harness ID stored on its conversations. */
    static func isBoundAccount(_ catalog: NativeJSON, _ id: String) -> Bool {
        harness(catalog, id)["account"].bool
            || LinkBytes.matches(id, "(?:account-[0-9a-f]{24}|cursor-key-[0-9a-f]{8}-[0-9a-f-]{27})")
    }
    public static func acceptsChat(_ catalog: NativeJSON, harnessId: String?) -> Bool {
        catalog["harnesses"].array.first { $0["id"].string == harnessId }?["modes"].array.contains(.string("chat")) == true
    }
    /** Why this choice cannot start, in the words the sheet shows; nil when it can. */
    public static func blocker(_ catalog: NativeJSON, choice: PhoneStartChoice) -> String? {
        guard let harnessId = choice.harnessId else {
            return "这台 Mac 现在没有能开始的 Harness。"
        }
        let harness = harness(catalog, harnessId)
        guard harness["status"].string == "ready" else {
            if isBoundAccount(catalog, harnessId) { return "原来选择的账号现在不能开始。请选择可用的 Harness。" }
            return harness == .null ? "这台 Mac 现在没有能开始的 Harness。" : engineName(harness) + " 现在不能开始。"
        }
        if let id = choice.workspaceId {
            guard let project = catalog["workspaces"].array.first(where: { $0["id"].string == id }) else { return "这个项目已不可用。" }
            if let reason = project["unavailable"].string { return reason }
        } else if !acceptsChat(catalog, harnessId: harnessId) { return "先选一个项目。" }
        if usesServices(harness) && choice.model == nil { return "还没有模型服务。在 Mac 上的 Latch 里添加。" }
        if let selected = choice.ownModel, !ownModels(harness).contains(where: { $0.configId == selected.configId && $0.value == selected.value }) {
            return "这个账号的模型列表已更新，请重新选择模型。"
        }
        if !usesServices(harness), !harness["account"].bool, choice.model == nil, choice.ownModel == nil, catalog["defaults"]["harnessId"].string == harnessId,
           catalog["defaults"]["gatewayUnavailable"].bool == true { return "原来选择的模型服务暂不可用。请在 Mac 上重新选择。" }
        return nil
    }
    /**
     * The 权限 row of a start, as the web's draft: the modes the Harness reported, else the ones its profile declares (sent
     * as `~mode`). Shown first is the pick, then `carried` (a fork's), then the Harness's own configured mode (`own`: only a
     * plain new session takes it), then where it starts by itself. Latch 内置 lists only the levels whose approvals this
     * device holds (`standard`, `elevated`), and only in a project; a session without one has no mode at all.
     */
    public static func permission(_ catalog: NativeJSON, choice: PhoneStartChoice, carried: String? = nil, own: Bool = true,
                                  standard: Bool = true, elevated: Bool = true) -> PhoneStartPermission {
        func fixed(_ label: String, amber: Bool = false) -> PhoneStartPermission {
            PhoneStartPermission(label: label, control: nil, unavailable: [:], amber: amber, ownSetting: nil, chosen: nil, configId: nil, startMode: nil)
        }
        let harness = harness(catalog, choice.harnessId)
        guard harness != .null else { return fixed("默认") }
        if choice.workspaceId == nil { return fixed("不读写文件") }
        let declared = harness["permission"], tiers = declared["modeTiers"], level = harness["level"].string
        let builtin = level != "L3" && harness["capabilities"]["permission"]["enforcement"].string == "latch"
        let external = level == "L3" && !usesServices(harness)
        let reported = harness["catalogue"]["options"].array.first { $0["category"].string == "mode" && $0["id"].string != nil }
        let ladder = declared["modes"].array.compactMap(\.string)
        var option: NativeJSON?
        if external || (builtin && !tiers.object.isEmpty) {
            if let reported, !reported["options"].array.isEmpty { option = reported }
            else if !ladder.isEmpty, let start = declared["startMode"].string {
                option = .object(["id": .string("~mode"), "category": .string("mode"), "currentValue": .string(start),
                    "options": .array(ladder.map { .object(["value": .string($0)]) })])
            }
        }
        guard case var .object(fields)? = option, let id = fields["id"]?.string else {
            if level == "L3" {
                if declared["approvals"].string == "none" { return fixed("由 " + engineName(harness) + " 决定是否询问", amber: true) }
                if declared != .null, declared["readback"].string == "none" { return fixed("权限无法确认", amber: true) }
                if declared == .null { return fixed(harness["catalogueRead"]["running"].bool ? "正在读取…" : "默认") }
            }
            return fixed(startName(declared) ?? "先问你")
        }
        let items = fields["options"]?.array ?? []
        let values = items.compactMap { $0["value"].string }
        var forbidden: [String: String] = [:]
        for item in items { if let value = item["value"].string, let reason = item["unavailable"].string, forbidden[value] == nil { forbidden[value] = reason } }
        func allowed(_ value: String) -> Bool {
            values.contains(value) && forbidden[value] == nil
                && (!builtin || PhoneSessionConfig.allowsBuiltinMode(value, standard: standard, elevated: elevated))
        }
        let chosen = choice.permission.flatMap { allowed($0) ? $0 : nil }
        let configured = own && !builtin && chosen == nil
            ? harness["catalogue"]["cliStartMode"].string.flatMap { values.contains($0) ? $0 : nil } : nil
        let current = chosen ?? carried.flatMap { values.contains($0) ? $0 : nil } ?? configured ?? fields["currentValue"]?.string
        fields["currentValue"] = current.map(NativeJSON.string) ?? .null
        // Latch 内置's levels answer approvals for the person: one this device could not approve is not listed.
        if builtin { fields["options"] = .array(items.filter { $0["value"].string == current || $0["value"].string.map(allowed) == true }) }
        guard let control = PhoneSessionConfig.permission(.object(fields), tiers: tiers, known: builtin ? .null : declared["knownModes"]) else {
            return fixed(startName(declared) ?? "先问你")
        }
        return PhoneStartPermission(label: control.rows.first(where: \.current)?.name ?? current ?? "先问你", control: control,
            unavailable: forbidden, amber: control.amber,
            ownSetting: configured != nil && current == configured ? "来自 " + engineName(harness) + " 的设置" : nil,
            chosen: chosen, configId: id, startMode: configured)
    }
    /** Where a session of this Harness starts, under its own name: its declared `startMode`, else its one mode that asks first. */
    private static func startName(_ declared: NativeJSON) -> String? {
        let tiers = declared["modeTiers"]
        guard !tiers.object.isEmpty else { return nil }
        let start = declared["startMode"].string
        if let start, tiers[start] != .null { return PhoneConversation.modeTitle(start, reported: nil, tier: tiers[start]) }
        return tiers.object.keys.sorted().compactMap { key in tiers[key]["tier"].string == "ask" ? tiers[key] : nil }.first
            .flatMap { $0["name"].string ?? PhoneConversation.tierTitles["ask"] }
    }
    /** Send what the person sees in the ordinary new session sheet, even if the Host's default has changed. */
    public static func newSessionFields(_ catalog: NativeJSON, choice: PhoneStartChoice, prompt: String) -> [String: NativeJSON] {
        var sanitized = choice
        let engine = harness(catalog, choice.harnessId)
        if let model = sanitized.model, let effort = model.effort {
            let allowed = usesServices(engine) ? serviceThinking(catalog, model: model) : []
            if !allowed.contains(effort) { sanitized.model = model.withEffort(nil) }
        }
        var result = fields(sanitized, prompt: prompt)
        var picks: [PhoneConfigPick] = []
        if sanitized.harnessId != nil, !usesServices(engine), sanitized.model == nil {
            result["ownModel"] = .bool(true)
            let thinking = sanitized.ownThinking.flatMap { pick in
                ownThinking(engine, model: sanitized.ownModel).first { $0.configId == pick.configId && $0.value == pick.value }
            }
            picks = [sanitized.ownModel, thinking].compactMap { $0 }
        }
        // A mode goes with a gateway model too, and is Latch 内置's one pick before it starts.
        let permission = permission(catalog, choice: sanitized)
        if let value = permission.chosen, let id = permission.configId {
            picks.append(PhoneConfigPick(kind: .permission, configId: id, value: value, name: permission.label))
        } else if let mode = permission.startMode { result["startMode"] = .string(mode) }
        if !picks.isEmpty { result["config"] = config(picks) }
        return result
    }
    public static func commandCatalogueFields(_ catalog: NativeJSON, choice: PhoneStartChoice) -> [String: NativeJSON] {
        // Commands do not depend on the mode; a pick must not read them again.
        var choice = choice
        choice.permission = nil
        let start = newSessionFields(catalog, choice: choice, prompt: "")
        var result: [String: NativeJSON] = [:]
        for key in ["workspaceId", "mode", "model", "config"] {
            if let value = start[key] { result[key] = value }
        }
        return result
    }
    /** A fork can forward a service named by its own plan. */
    public static func fields(_ catalog: NativeJSON, choice: PhoneStartChoice, prompt: String, forwarded: PhoneModelChoice? = nil) -> [String: NativeJSON] {
        var choice = choice
        if !usesServices(harness(catalog, choice.harnessId)) {
            choice.model = forwarded
        }
        return fields(choice, prompt: prompt)
    }
    static func config(_ picks: [PhoneConfigPick]) -> NativeJSON {
        .array(picks.map { .object(["configId": .string($0.configId), "value": .string($0.value)]) })
    }
    static func fields(_ choice: PhoneStartChoice, prompt: String) -> [String: NativeJSON] {
        var result: [String: NativeJSON] = ["prompt": .string(prompt)]
        if let harnessId = choice.harnessId { result["harnessId"] = .string(harnessId) }
        if let workspaceId = choice.workspaceId { result["workspaceId"] = .string(workspaceId); result["mode"] = .string("agent") }
        else { result["mode"] = .string("chat") }
        if let model = choice.model {
            var value: [String: NativeJSON] = ["providerId": .string(model.providerId), "model": .string(model.model)]
            if let effort = model.effort { value["effort"] = .string(effort) }
            result["model"] = .object(value)
        }
        return result
    }
}
