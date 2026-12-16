import LatchNativeCore
import SwiftUI
import UIKit

/**
 * Full-page new-session conversation view (matching PC's home/draft flow): pick project, Harness, model, thinking and
 * permission right in the conversation canvas & dock, then type and send to continue chatting in place.
 */
struct NewSessionConversationView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.colorScheme) private var scheme
    @Environment(\.horizontalSizeClass) private var width
    @ScaledMetric(relativeTo: .subheadline) private var roundScaled: CGFloat = 36
    @ScaledMetric(relativeTo: .subheadline) private var chipMark: CGFloat = 14
    private var round: CGFloat { min(roundScaled, 52) }

    let draft: PhoneNewSessionDraft
    /** Dismiss action on compact screens (or explicit close). Nil when shown as the iPad home detail pane. */
    var onClose: (() -> Void)? = nil

    private enum DraftSlashPicker: String, Identifiable {
        case think, permissions
        var id: String { rawValue }
    }

    @State private var choice = PhoneStartChoice()
    /** Remembers per-Harness picks within this draft so toggling Harnesses does not lose model/thinking/permission choices. */
    @State private var harnessHistory: [String: PhoneStartChoice] = [:]
    @State private var prompt = ""
    @State private var initialized = false
    @State private var isVisible = false
    @State private var starting = false
    @State private var sendingPrompt = ""
    @State private var sendingAttachments = 0
    @State private var importing: HistoryScope?
    @State private var attachSource: AttachSource?
    @State private var focused = false
    @State private var sendTaps = 0
    @State private var chipTaps = 0
    @State private var pasteID: UUID?
    @StateObject private var slash = SlashComposerState()
    @StateObject private var mentionState = MentionState()
    @StateObject private var dictation = LocalDictation()
    @State private var slashSpace: CGFloat = 198
    @State private var modelPicker = false
    @State private var modelQuery = ""
    @State private var foldedModels: Set<String> = []
    @State private var slashPicker: DraftSlashPicker?
    @State private var openedHost: UUID?
    @State private var openedContent: UUID?
    @State private var delivered = false
    @State private var draftCommandResult: (key: String, catalogue: NativeJSON?)?
    @State private var readingDraftCatalogue: String?
    @State private var askedDraftCatalogue: Set<String> = []
    @State private var declinedDraftCatalogue: Set<String> = []
    @State private var askedThinkingModels: Set<String> = []
    @State private var draftCommandsMemo = DraftCommandsKeyMemo()
    @State private var slashSpaceBox = NewSessionSlashSpaceBox()

    private let draftKey = PhoneModel.newSessionTray
    private let attachKey = PhoneModel.newSessionTray

    private var bodyOpen: Bool { model.connected && model.hasContentWindow && model.verifiedUntil.map { $0 > Date() } == true }
    private var catalog: NativeJSON { model.snapshot["catalog"] }
    private var harness: NativeJSON { catalog["harnesses"].array.first { $0["id"].string == choice.harnessId } ?? .null }
    private var usesServiceModels: Bool { PhoneStart.usesServices(harness) }
    private var engineName: String { choice.harnessId == nil ? "未选 Harness" : PhoneStart.engineName(harness) }
    private var projectName: String {
        guard let id = choice.workspaceId else { return "不用项目" }
        return catalog["workspaces"].array.first { $0["id"].string == id }?["name"].string ?? id
    }
    private var attachSelection: NativeJSON? {
        PhoneAttachments.selection(startFields: PhoneStart.newSessionFields(catalog, choice: choice, prompt: ""))
    }
    private var draftCatalogue: NativeJSON? {
        guard draftCommandResult?.key == draftCommandsKey else { return nil }
        return draftCommandResult?.catalogue
    }
    private var draftCommands: [NativeJSON]? {
        guard let draftCatalogue, case let .array(items) = draftCatalogue["commands"] else { return nil }
        return items
    }
    private var serviceThinkingOptions: [String] {
        usesServiceModels ? PhoneStart.serviceThinking(catalog, model: choice.model) : []
    }
    private var ownThinkingOptions: [PhoneConfigPick] {
        let native = !usesServiceModels && choice.model == nil
        return native ? PhoneStart.ownThinking(harness, model: choice.ownModel) : []
    }
    private var ownThinkingDefaultName: String? {
        let native = !usesServiceModels && choice.model == nil
        return native ? PhoneStart.ownThinkingDefaultName(harness, model: choice.ownModel) : nil
    }
    private var unreadThinkingValue: String? {
        let native = !usesServiceModels && choice.model == nil
        guard native, model.canRun else { return nil }
        return PhoneStart.unreadThinkingModel(harness, model: choice.ownModel)
    }
    private var canPickThinking: Bool { !serviceThinkingOptions.isEmpty || !ownThinkingOptions.isEmpty }
    private var showsThinkingChip: Bool { canPickThinking || unreadThinkingValue != nil }
    private var slashContext: PhoneSlashContext {
        var value = PhoneSlashContext(bodyOpen: bodyOpen, canRun: model.canRun, harness: harness)
        value.pending = starting || model.busy || !model.pending.isEmpty
        value.firstTurn = false
        value.commandSource = draftCatalogue?["source"].string
        let cacheLoading = !draftCommandsKey.isEmpty && draftCommandResult?.key != draftCommandsKey
        let catalogueLoading = readingDraftCatalogue?.hasPrefix(draftCatalogueScope) == true || harness["catalogueRead"]["running"].bool
        value.readingCommands = draftCommands == nil && (cacheLoading || catalogueLoading)
        value.harnessId = choice.harnessId
        value.projectId = choice.workspaceId
        if canPickModel { value.actions.insert(.model) }
        if canPickThinking { value.actions.insert(.think) } else { value.actionReasons[.think] = "这个模型没有思考档位" }
        if permission.control != nil { value.actions.insert(.permissions) }
        value.actionReasons[.new] = "已经在新会话里"
        return value
    }
    private var mentions: MentionComposer {
        let scope = MentionComposer.project(choice)
        return MentionComposer(model: model, state: mentionState, editor: slash, text: $prompt,
            context: MentionContext(model, scope: scope, owner: draftKey),
            enabled: focused && slashSpace >= 44 && slashContext.bodyOpen && !slashContext.pending)
    }
    private var slashMenu: PhoneSlashMenu? {
        slashSpace < 44 ? nil : slash.menu(prompt, commands: draftCommands, context: slashContext, focused: focused)
    }
    private var slashRead: SlashReadKey { SlashReadKey(model: model, enabled: focused && slashContext.bodyOpen, retry: slash.retry) }
    private var draftCommandsKey: String {
        draftCommandsMemo.resolve(
            snapshotVersion: model.snapshotVersion,
            generation: model.generation,
            epoch: model.privateSnapshot.epoch,
            bodyOpen: bodyOpen,
            choice: choice
        ) {
            guard bodyOpen, choice.harnessId != nil,
                  harness["status"].string == "ready", harness["commandCatalogue"] != .null else { return "" }
            let fields = PhoneStart.commandCatalogueFields(catalog, choice: choice)
            let project = choice.workspaceId ?? "default"
            let snapshot = model.snapshot
            let reports = snapshot["tasks"].array.compactMap { task -> String? in
                guard task["harnessId"].string == choice.harnessId, (task["workspaceId"].string ?? "default") == project,
                      let id = task["id"].string else { return nil }
                return "\(id)|\(task["commandsVersion"].string ?? "")"
            }.sorted()
            let inputs: NativeJSON = .array([.object(fields), harness["commandCatalogue"], snapshot["device"]["dataScope"],
                snapshot["device"]["scopes"], .array(reports.map(NativeJSON.string))])
            let encoded = (try? inputs.encoded()).flatMap { String(data: $0, encoding: .utf8) } ?? ""
            return "\(draftCatalogueScope)\(encoded)"
        }
    }
    private var draftCatalogueScope: String {
        "\(model.generation)|\(model.privateSnapshot.epoch)|\(choice.harnessId ?? "")|"
    }
    private var draftCatalogueRead: (observation: String, kind: PhoneDraftCatalogueRead)? {
        guard choice.harnessId != nil else { return nil }
        let cacheKey = draftCommandsKey
        let cacheMiss = !cacheKey.isEmpty && draftCommandResult?.key == cacheKey && draftCommandResult?.catalogue == nil
        let generation = harness["commandCatalogue"]["generation"].string ?? ""
        let list = harness["catalogue"]["reportedAt"].string ?? ""
        let last = harness["catalogueRead"]["last"]["at"].string ?? ""
        let observation = "\(draftCatalogueScope)\(generation)|\(list)|\(last)"
        if harness["catalogueRead"]["running"].bool, readingDraftCatalogue?.hasPrefix(observation + "|") != true { return nil }
        guard let kind = PhoneSlash.draftCatalogueRead(harness, context: slashContext, commandCacheMiss: cacheMiss,
                automaticAllowed: !declinedDraftCatalogue.contains(observation), menuOpen: slashMenu != nil) else { return nil }
        return (observation, kind)
    }
    private var draftCatalogueReadKey: String? { draftCatalogueRead.map { "\($0.observation)|\($0.kind == .automatic)" } }
    private var unreadThinkingPrefetchKey: String {
        let native = !usesServiceModels && choice.model == nil
        guard native, model.canRun, model.hasContentWindow, let id = choice.harnessId,
              harness["status"].string == "ready", harness["offer"] == .null,
              harness["catalogueRead"]["when"].string == "select", !harness["catalogueRead"]["running"].bool,
              let value = PhoneStart.unreadThinkingModel(harness, model: choice.ownModel) else { return "" }
        let reportedAt = harness["catalogue"]["reportedAt"].string ?? ""
        return "\(model.generation)|\(id)|\(reportedAt)|\(value)"
    }
    private var slashReason: String? {
        if case let .unavailable(reason) = PhoneSlash.action(prompt, context: slashContext) { reason } else { nil }
    }
    private var permission: PhoneStartPermission {
        PhoneStart.permission(catalog, choice: choice, carried: nil, own: true,
            standard: model.canApproveStandard, elevated: model.canApproveElevated)
    }
    private var canPickModel: Bool {
        if usesServiceModels { return !PhoneStart.models(catalog).isEmpty }
        return otherAccounts || choice.ownModel != nil || harness["catalogueRead"] != .null || !PhoneStart.ownModels(harness).isEmpty
    }
    private var otherAccounts: Bool {
        guard let preset = harness["presetId"].string else { return false }
        let accounts = catalog["harnesses"].array.filter { $0["presetId"].string == preset && $0["status"].string == "ready" && $0["offer"] == .null }
        return accounts.count > 1 && accounts.contains { $0["account"].bool }
    }
    private var blocker: String? {
        if !model.connected { return "\(model.currentComputerName) 不在线，连上后可开始会话。" }
        return PhoneStart.blocker(catalog, choice: choice) ?? (PhoneSlash.actionOf(prompt) == nil ? PhoneConversation.promptLengthIssue(prompt) : nil)
    }
    private var canStart: Bool {
        guard model.connected, dictation.phase == .idle, pasteID == nil, !model.attachLocked(attachKey) else { return false }
        if PhoneSlash.actionOf(prompt) != nil {
            if case .open = PhoneSlash.action(prompt, context: slashContext) { return !slash.composing }
            return false
        }
        let attached = !model.tray(attachKey).isEmpty || model.attachPreparingCount(attachKey) > 0
        return blocker == nil && (!phonePromptTrim(prompt).isEmpty || attached) && model.canRun && !starting && model.pending.isEmpty
    }
    private var canDictate: Bool {
        bodyOpen && model.canRun && !starting && importing == nil && !modelPicker && slashPicker == nil && attachSource == nil
    }
    private var supportsAutoTeam: Bool {
        PhoneAutoTeam.supports(model.snapshot, harnessId: choice.harnessId, mode: choice.workspaceId == nil ? "chat" : "agent")
            && PhoneAutoTeam.supportsProject(model.snapshot, workspaceId: choice.workspaceId)
    }
    private var canStartWithAutoTeam: Bool {
        supportsAutoTeam && canStart && !phonePromptTrim(prompt).isEmpty && PhoneSlash.actionOf(prompt) == nil
            && model.tray(attachKey).isEmpty && mentions.references.isEmpty && !prompt.contains("[conversation-ref:")
    }
    private var defaultExternalModelLabel: String {
        let option = harness["catalogue"]["options"].array.first { $0["category"].string == "model" }
        let current = option?["currentValue"].string
        let nativeDefault = PhoneStart.ownModels(harness).first { $0.value == current }?.name ?? "由 Harness 决定"
        if let service = PhoneStart.newSessionModel(catalog, harnessId: choice.harnessId, workspaceId: choice.workspaceId) {
            return service.providerName + " · " + service.model
        }
        return nativeDefault
    }
    private var modelDisplayName: String {
        usesServiceModels ? choice.model?.model ?? "还没有模型" : choice.ownModel?.name ?? defaultExternalModelLabel
    }
    private var placeholderText: String {
        choice.harnessId == nil ? "要做什么？" : "输入消息…"
    }

    var body: some View {
        Group {
            if starting {
                startingCanvas
            } else {
                emptyCanvas
            }
        }
        .conversationDock(followsKeyboard: true) { dock }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { header }
        .background {
            PhoneKeyCommand(title: "返回", key: "[", enabled: onClose != nil) { onClose?() }
        }
        .syncTabBar(hidden: width == .compact)
        .sensoryFeedback(.impact(weight: .light), trigger: sendTaps)
        .sensoryFeedback(.selection, trigger: chipTaps)
        .sheet(isPresented: Binding(get: { modelPicker && width == .compact }, set: { if !$0 { modelPicker = false } })) {
            modelPickerSheet
        }
        .navigationDestination(isPresented: Binding(get: { modelPicker && width != .compact }, set: { if !$0 { modelPicker = false } })) {
            modelPickerContent
        }
        .sheet(item: $slashPicker) { picker in
            slashPickerSheet(picker)
        }
        .onChange(of: PhoneStart.engines(catalog)) { _, engines in
            if initialized, choice.harnessId == nil, !engines.isEmpty {
                choice = draft.initialChoice ?? PhoneStart.defaults(catalog)
            }
        }
        .onChange(of: choice.workspaceId) { _, new in
            if choice.ownModel == nil, !usesServiceModels {
                choice.model = PhoneStart.newSessionModel(catalog, harnessId: choice.harnessId, workspaceId: new)
            }
        }
        .onChange(of: focused) { _, now in
            if now, abs(slashSpaceBox.latest - slashSpace) >= 2 { slashSpace = slashSpaceBox.latest }
        }
        .onChange(of: prompt) { _, value in
            if (value.hasPrefix("/") || value.contains("@")), abs(slashSpaceBox.latest - slashSpace) >= 2 {
                slashSpace = slashSpaceBox.latest
            }
            slash.changed(value)
            holdTyped(value)
        }
        // A start that did not go gives its text back to the field; it is held again from there.
        .onChange(of: starting) { _, now in if !now { holdTyped(prompt) } }
        .onChange(of: model.contentGeneration) { _, _ in dictation.cancel() }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            dictation.cancel()
            pasteID = nil
            draftCommandsMemo.clear(); slash.clear(); draftCommandResult = nil; readingDraftCatalogue = nil
            askedDraftCatalogue = []; declinedDraftCatalogue = []; askedThinkingModels = []
            if !model.hasContentWindow || model.generation != openedHost {
                modelPicker = false
                slashPicker = nil
            }
            // Nothing written under the old window (the iPad home canvas stays up across one): the page now goes with
            // this window, so what is typed next is held with it.
            if initialized, model.generation == openedHost, prompt.isEmpty, model.tray(attachKey).isEmpty {
                openedContent = model.privateSnapshot.epoch
            }
        }
        .onChange(of: mentions.context) { _, _ in mentionState.clearSearch() }
        .task(id: slashRead) { await slash.load(model, key: slashRead) }
        .task(id: draftCatalogueReadKey) {
            guard let (observation, kind) = draftCatalogueRead, let key = draftCatalogueReadKey,
                  !askedDraftCatalogue.contains(key), let id = choice.harnessId,
                  !harness["catalogueRead"]["running"].bool else { return }
            askedDraftCatalogue.insert(key)
            readingDraftCatalogue = key
            defer { if readingDraftCatalogue == key { readingDraftCatalogue = nil } }
            if (try? await model.refreshHarnessModels(id, automatic: kind == .automatic)) == false,
               kind == .automatic, !Task.isCancelled { declinedDraftCatalogue.insert(observation) }
        }
        .task(id: unreadThinkingPrefetchKey) {
            let key = unreadThinkingPrefetchKey
            guard !key.isEmpty, !askedThinkingModels.contains(key), let id = choice.harnessId,
                  let value = PhoneStart.unreadThinkingModel(harness, model: choice.ownModel) else { return }
            askedThinkingModels.insert(key)
            _ = try? await model.refreshHarnessModels(id, automatic: true, selectedModel: value)
        }
        .task(id: draftCommandsKey) {
            let key = draftCommandsKey
            guard !Task.isCancelled else { return }
            draftCommandResult = nil
            guard !key.isEmpty, let id = choice.harnessId else { return }
            let fields = PhoneStart.commandCatalogueFields(catalog, choice: choice)
            let loaded = await model.readHarnessCommands(id, fields: fields)
            guard !Task.isCancelled, draftCommandsKey == key else { return }
            draftCommandResult = (key, loaded)
        }
        .fullScreenCover(item: $importing, onDismiss: { model.openPendingImport() }) { scope in
            HistoryImportView(project: scope.project, sources: scope.sources) { taskId in
                model.openAfterDismiss = taskId
                importing = nil
            }
        }
        .modifier(AttachSupport(key: attachKey, selection: attachSelection, harness: harness, source: $attachSource))
        .onChange(of: model.returnedText[attachKey]) { _, value in
            if let value { prompt = PhonePending.joined(prompt, value); model.returnedText[attachKey] = nil }
        }
        .onDisappear {
            isVisible = false
            dictation.cancel()
            pasteID = nil
            slash.clear(); mentionState.clearSearch(); draftCommandResult = nil; readingDraftCatalogue = nil
            let sameWindow = model.generation == openedHost && model.privateSnapshot.epoch == openedContent
                && model.verifiedUntil.map({ $0 > Date() }) == true
            // Never stash a prompt that is already in-flight or settled into the new-session tray.
            if !delivered, !starting, sameWindow { model.holdDraft(prompt, for: draftKey) }
            if !sameWindow, PhoneAttachments.dropsOnClose(key: attachKey, pending: model.pending, starting: starting, verifying: model.verifying, covered: importing != nil) {
                model.dropAttachments(attachKey)
            }
        }
        .onAppear {
            isVisible = true
            if !initialized {
                initialized = true
                openedHost = model.generation
                openedContent = model.privateSnapshot.epoch
                choice = draft.initialChoice ?? PhoneStart.defaults(catalog)
                if let initialPrompt = draft.initialPrompt {
                    _ = model.takeDraft(for: draftKey)
                    prompt = initialPrompt
                } else if let held = model.takeDraft(for: draftKey) {
                    prompt = held
                }
                #if LATCH_SCREENS
                applyStagedScene()
                #endif
            } else if openedHost != model.generation {
                // Computer switched underneath a persistent canvas (e.g. iPad home): reset to the new computer's defaults.
                openedHost = model.generation
                openedContent = model.privateSnapshot.epoch
                harnessHistory = [:]
                choice = draft.initialChoice ?? PhoneStart.defaults(catalog)
                prompt = draft.initialPrompt ?? ""
            } else if openedContent != model.privateSnapshot.epoch {
                // Content window reopened on the same computer: keep the user's selections and draft text intact.
                openedContent = model.privateSnapshot.epoch
            }
        }
    }

    /**
     * The text goes to the held drafts as it is typed, not only when the page goes: locking the phone seals the held
     * drafts into this computer's vault and ends the window before the page disappears, so a first draft typed just
     * before a lock is kept too. Only for the window the page opened in, and never while a start is on its way.
     */
    private func holdTyped(_ value: String) {
        guard initialized, isVisible, !delivered, !starting, model.generation == openedHost, model.privateSnapshot.epoch == openedContent,
              model.verifiedUntil.map({ $0 > Date() }) == true else { return }
        model.holdDraft(value, for: draftKey)
    }

    #if LATCH_SCREENS
    private func applyStagedScene() {
        guard model.staged else { return }
        if ScreensStage.importing { importing = HistoryScope(model.snapshot, workspaceId: choice.workspaceId) }
        if ScreensStage.scene == "account-models" {
            modelQuery = "work-fast"
            modelPicker = true
        }
        if ScreensStage.scene.hasPrefix("start-") {
            switch ScreensStage.scene {
            case "start-ready": prompt = "整理这周的发布说明"
            case "start-permission":
                choice.harnessId = "codex"; choice.permission = "read-only"; prompt = "整理这周的发布说明"
            case "start-models": foldedModels = [ModelGroupHeading.key(provider: "openrouter")]; modelPicker = true
            default: break
            }
        }
        if ScreensStage.scene == "account-thinking" {
            choice.ownModel = PhoneStart.ownModels(harness).first { $0.value == "work-fast" }
            choice.ownThinking = PhoneStart.ownThinking(harness, model: choice.ownModel).first { $0.value == "high" }
        }
    }
    #endif

    // MARK: - Pickers (Sheet on compact so NavigationSplitView compact state is never disturbed; push in detail on iPad)

    @ViewBuilder private var modelPickerContent: some View {
        if usesServiceModels {
            ModelList(
                models: PhoneStart.models(catalog),
                chosen: Binding(
                    get: { choice.model },
                    set: { next in
                        guard let next else { choice.model = nil; return }
                        choice.model = PhoneStart.switchServiceModel(catalog, from: choice.model, to: next)
                        chipTaps += 1
                    }
                ),
                initialQuery: modelQuery,
                folded: $foldedModels
            )
        } else if let id = choice.harnessId {
            HarnessModelList(
                harnessId: id,
                initialQuery: modelQuery,
                selected: choice.ownModel,
                folded: $foldedModels,
                defaultLabel: defaultExternalModelLabel,
                chooseAccount: { changeHarness($0) }
            ) { pick in
                choice.ownModel = pick
                choice.model = pick == nil
                    ? PhoneStart.newSessionModel(catalog, harnessId: id, workspaceId: choice.workspaceId) : nil
                if let currentThinking = choice.ownThinking,
                   !PhoneStart.ownThinking(harness, model: pick).contains(where: { $0.configId == currentThinking.configId && $0.value == currentThinking.value }) {
                    choice.ownThinking = nil
                }
                chipTaps += 1
            }.id(id)
        }
    }

    private var modelPickerSheet: some View {
        NavigationStack {
            modelPickerContent
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { modelPicker = false }
                    }
                }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(28)
    }

    private func slashPickerSheet(_ picker: DraftSlashPicker) -> some View {
        NavigationStack {
            List {
                switch picker {
                case .think:
                    if usesServiceModels, let activeModel = choice.model, !serviceThinkingOptions.isEmpty {
                        let current = activeModel.effort.flatMap { serviceThinkingOptions.contains($0) ? $0 : nil }
                        Button {
                            choice.model = activeModel.withEffort(nil)
                            chipTaps += 1
                            slashPicker = nil
                        } label: {
                            sheetRow("模型默认", selected: current == nil)
                        }
                        ForEach(serviceThinkingOptions, id: \.self) { effort in
                            Button {
                                choice.model = activeModel.withEffort(effort)
                                chipTaps += 1
                                slashPicker = nil
                            } label: {
                                sheetRow(PhoneStart.serviceThinkingLabel(effort), selected: current == effort)
                            }
                        }
                    } else {
                        let options = ownThinkingOptions
                        let selected = options.first { $0.configId == choice.ownThinking?.configId && $0.value == choice.ownThinking?.value }
                        let defaultTitle = ownThinkingDefaultName.map { "模型默认 · \($0)" } ?? "模型默认"
                        Button {
                            choice.ownThinking = nil
                            chipTaps += 1
                            slashPicker = nil
                        } label: {
                            sheetRow(defaultTitle, selected: selected == nil)
                        }
                        ForEach(options, id: \.value) { pick in
                            Button {
                                choice.ownThinking = pick
                                chipTaps += 1
                                slashPicker = nil
                            } label: {
                                sheetRow(pick.name, selected: selected == pick)
                            }
                        }
                    }
                case .permissions:
                    let view = permission
                    if let control = view.control {
                        Section(view.ownSetting ?? "") {
                            ForEach(control.rows) { item in
                                let reason = item.current ? nil : view.unavailable[item.value]
                                Button {
                                    choice.permission = item.value
                                    chipTaps += 1
                                    slashPicker = nil
                                } label: {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(item.name).foregroundStyle(reason == nil ? PhoneTheme.ink : PhoneTheme.muted)
                                            if let reason { Text(reason).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
                                        }
                                        Spacer()
                                        if item.current { Image(systemName: "checkmark").foregroundStyle(PhoneTheme.accent) }
                                    }
                                }
                                .disabled(reason != nil)
                            }
                        }
                    }
                }
            }
            .navigationTitle(picker == .think ? "思考深度" : "权限")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { slashPicker = nil }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationCornerRadius(28)
    }

    private func sheetRow(_ title: String, selected: Bool) -> some View {
        HStack {
            Text(title).foregroundStyle(PhoneTheme.ink)
            Spacer()
            if selected { Image(systemName: "checkmark").foregroundStyle(PhoneTheme.accent) }
        }
    }

    // MARK: - Header

    @ToolbarContentBuilder private var header: some ToolbarContent {
        let placement: ToolbarItemPlacement = width == .compact ? .principal : .topBarLeading
        if #available(iOS 26, *) {
            ToolbarItem(placement: placement) { headerTitle }.sharedBackgroundVisibility(.hidden)
        } else {
            ToolbarItem(placement: placement) { headerTitle }
        }
    }

    private var headerTitle: some View {
        Menu {
            Section("项目") { projectMenuItems }
            Section("Harness") { engineMenuItems }
        } label: {
            VStack(alignment: width == .compact ? .center : .leading, spacing: 1) {
                Text("新会话").font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                HStack(spacing: 4) {
                    Text(projectName)
                    Image(systemName: "chevron.down").scaledFont(9, weight: .semibold, relativeTo: .caption2)
                }
                .font(.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
            }
            .cappedWidth(width == .compact ? 210 : 420)
        }
        .disabled(starting)
        .accessibilityLabel("新会话，\(projectName)")
        .accessibilityHint("切换项目或 Harness")
    }

    // MARK: - Canvas

    private var emptyCanvas: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: 20) {
                    Spacer(minLength: 16)

                    VStack(spacing: 14) {
                        ZStack {
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .fill(PhoneTheme.bubble)
                                .frame(width: 56, height: 56)
                            if choice.harnessId != nil {
                                EngineTile(mark: PhoneStart.mark(harness), size: 30)
                            } else {
                                Image(systemName: "bubble.left.and.bubble.right")
                                    .font(.title2).foregroundStyle(PhoneTheme.muted)
                            }
                        }
                        .accessibilityHidden(true)

                        Text("要做什么？")
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink)

                        Menu {
                            projectMenuItems
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: choice.workspaceId == nil ? "bubble.left" : "folder")
                                    .font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.muted)
                                Text(projectName)
                                    .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                                    .lineLimit(1)
                                Image(systemName: "chevron.up.chevron.down")
                                    .scaledFont(10, weight: .medium, relativeTo: .caption2)
                                    .foregroundStyle(PhoneTheme.faint)
                            }
                            .padding(.horizontal, 14)
                            .frame(minHeight: 36)
                            .background(PhoneTheme.raised, in: Capsule())
                            .overlay(Capsule().strokeBorder(PhoneTheme.lineStrong))
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(PhonePressStyle())
                        .accessibilityLabel("项目 · " + projectName)
                        .accessibilityHint("选择这个会话使用的项目")

                        if choice.workspaceId == nil {
                            Text("仅对话 · 不读写项目文件")
                                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                        }
                    }
                    .frame(maxWidth: .infinity)

                    if let blocker {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: model.connected ? "exclamationmark.triangle" : "wifi.slash")
                                .font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.amber)
                                .padding(.top, 2)
                            Text(blocker)
                                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    HistoryEntryRow(entry: PhoneHistory.entry(model.snapshot, workspaceId: choice.workspaceId)) {
                        importing = HistoryScope(model.snapshot, workspaceId: choice.workspaceId)
                    }

                    pendingWritesSection

                    Spacer(minLength: 16)
                }
                .padding(.horizontal, 20)
                .frame(maxWidth: 680)
                .frame(maxWidth: .infinity, minHeight: proxy.size.height)
            }
        }
        .accessibilityIdentifier("new-session.canvas")
    }

    private var startingCanvas: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if !sendingPrompt.isEmpty {
                    UserBubble(message: .object(["text": .string(sendingPrompt)]), delivery: nil)
                }
                if sendingAttachments > 0 {
                    AttachmentCountPill(count: sendingAttachments)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini).tint(PhoneTheme.muted).accessibilityHidden(true)
                    Text("正在开始会话…")
                }
                .font(PhoneTheme.caption.weight(.medium))
                .foregroundStyle(PhoneTheme.muted)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(PhoneTheme.raised, in: Capsule())
                .overlay(Capsule().strokeBorder(PhoneTheme.line, lineWidth: 0.5))
            }
            .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 24)
            .frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity)
        }
    }

    @ViewBuilder private var pendingWritesSection: some View {
        ForEach(model.writesAwaitingConfirmation, id: \.requestId) { pending in
            PendingWriteCard(
                title: PhonePending.words(pending),
                detail: pending.teamRound == nil ? "未收到电脑回执，重试沿用同一请求" : nil
            ) {
                pendingWriteActions(pending)
            }
        }
    }

    @ViewBuilder private func pendingWriteActions(_ pending: NativePendingWrite) -> some View {
        if pending.teamRound == nil {
            Button("重试这次提交") {
                Task {
                    if PhoneHistory.isImport(pending) { await model.retryPending(pending) }
                    else { _ = await model.submit(pending) }
                }
            }
            .buttonStyle(PendingWritePillButtonStyle(emphasis: .primary))
            .disabled(model.busy || !model.connected)
        }
        if PhonePending.prompt(pending) != nil, PhonePending.kind(pending) == .start {
            Button("放弃这次提交") {
                Task {
                    if case let .text(back, _) = await model.abandonPrompt(pending) {
                        delivered = false
                        prompt = PhonePending.joined(prompt, back)
                    }
                }
            }
            .buttonStyle(PendingWritePillButtonStyle(emphasis: .secondary)).disabled(model.busy)
            InfoHint(text: PromptComposer.abandonStartHint)
        }
    }

    // MARK: - Dock (Composer + Selector Chips)

    private var dock: some View {
        VStack(spacing: 6) {
            if !model.tray(attachKey).isEmpty || model.tray(attachKey).note != nil || model.attachPreparingCount(attachKey) > 0 {
                AttachmentRows(key: attachKey, selection: attachSelection)
            }
            if pasteID != nil {
                ProgressView("正在添加附件…")
                    .font(PhoneTheme.caption)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
            }
            if let slashReason {
                Text(slashReason)
                    .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
            }
            if !dictation.isActive {
                MentionSuggestions(input: mentions, maximumHeight: slashSpace).padding(.horizontal, 12)
            }
            if !dictation.isActive, let menu = slashMenu {
                SlashSuggestions(menu: menu, active: slash.active(menu, text: prompt),
                    engine: PhoneStart.engineName(harness) + (draftCatalogue?["source"].string == "previous-session" ? "（上次会话）" : ""),
                    mark: PhoneStart.mark(harness), loading: slash.loading, failure: slash.failure,
                    maximumHeight: slashSpace, retry: { slash.retry += 1 },
                    choose: { slash.complete(menu, option: $0, text: $prompt, enabled: slashContext.bodyOpen && slashContext.canRun && !slashContext.pending) })
                    .padding(.horizontal, 12)
            }
            DictationInputSurface(dictation: dictation, focused: $focused) {
                ComposerMenu(key: attachKey, harness: harness, selection: attachSelection, source: $attachSource) {
                    if supportsAutoTeam {
                        AutoTeamComposerAction(available: [], canSend: canStartWithAutoTeam,
                            canAllowEdits: PhoneAutoTeam.allowsEdits(model.snapshot), chosen: .constant([])) { edits in
                            start(autoTeam: true, autoTeamEdits: edits)
                        }
                    }
                    SlashMenuItem(slash: slash, text: $prompt, focused: $focused, context: slashContext)
                    DictationLanguageMenu()
                }.disabled(!model.connected || starting)
            } editor: {
                DictationEditor(state: dictation, empty: prompt.isEmpty, placeholder: placeholderText) {
                    LocalTextEditor(text: $prompt, placeholder: placeholderText,
                        maximumLines: slashMenu == nil && !mentions.isOpen ? 6 : 3, focused: $focused,
                        selection: $slash.selection, composing: $slash.composing, selectionRequest: $slash.selectionRequest,
                        mentionMarkers: mentions.markers, commandKeys: slashKeys, onCommand: slashKey,
                        suffixHint: slash.hint(prompt, commands: draftCommands ?? [], enabled: slashContext.bodyOpen && slashContext.canRun && !slashContext.pending),
                        onPasteImages: imagePasteHandler)
                        .disabled(starting)
                }
            } microphone: {
                if bodyOpen, model.canRun {
                    let host = model.generation, reading = model.contentGeneration, opening = model.privateSnapshot.epoch
                    DictationControl(state: dictation, draft: $prompt, selection: { focused ? slash.selection : nil },
                        selectionRequest: $slash.selectionRequest, enabled: canDictate) {
                        canDictate && !slash.composing && model.generation == host && model.contentGeneration == reading
                            && model.privateSnapshot.accepts(opening)
                    }
                }
            } action: {
                sendButton
            }
            .background(GeometryReader { proxy in
                Color.clear.onChange(of: proxy.frame(in: .global).minY, initial: true) { _, value in
                    let next = max(0, (value - proxy.safeAreaInsets.top - 12).rounded())
                    slashSpaceBox.latest = next
                    let popupRelevant = (next < 44) != (slashSpace < 44)
                        || (focused && (prompt.hasPrefix("/") || prompt.contains("@")))
                    if popupRelevant, abs(next - slashSpace) >= 12 { slashSpace = next }
                }
            })

            if !dictation.isActive {
                selectorChips
            }
        }
        .padding(.bottom, 8).padding(.top, 4)
    }

    private var sendButton: some View {
        let isAction = PhoneSlash.actionOf(prompt) != nil
        let ink = canStart ? Color.white : PhoneTheme.faint
        let fill = canStart ? PhoneTheme.accent : PhoneTheme.bubble
        return Button { start() } label: {
            ZStack {
                if starting {
                    ProgressView().controlSize(.small).tint(PhoneTheme.ink2)
                } else {
                    Image(systemName: isAction ? "arrow.forward" : "arrow.up")
                        .font(.subheadline.weight(.semibold)).foregroundStyle(ink)
                        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                }
            }
            .frame(width: round, height: round)
            .background(starting ? PhoneTheme.bubble : fill, in: Circle())
            .padding(4)
            .contentShape(.interaction, Rectangle())
            .contentShape(.hoverEffect, Circle().inset(by: 4))
            .hoverEffect(.highlight)
        }
        .buttonStyle(PhonePressStyle())
        .disabled(!canStart)
        .accessibilityLabel(isAction ? "打开" : "开始会话")
        .accessibilityIdentifier("new-session.send")
    }

    // MARK: - Selector Chips (Harness, Model, Thinking, Permission, Project)

    private var selectorChips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                engineChip
                modelChip
                if showsThinkingChip { thinkingChip }
                permissionChip
                projectChip
            }
            .padding(.horizontal, 12)
        }
        .disabled(starting)
    }

    private var engineMenuItems: some View {
        Picker("Harness", selection: Binding(get: { choice.harnessId }, set: changeHarness)) {
            ForEach(PhoneStart.engineMenu(catalog, current: choice.harnessId)) { engine in
                let info = catalog["harnesses"].array.first { $0["id"].string == engine.id } ?? .null
                Label { Text(engine.name) } icon: { EngineTile.menuImage(PhoneStart.mark(info), scheme: scheme) }
                    .tag(Optional(engine.id))
            }
        }
        .pickerStyle(.inline)
    }

    private var engineChip: some View {
        Menu {
            engineMenuItems
        } label: {
            chip {
                HStack(spacing: 5) {
                    if choice.harnessId != nil {
                        EngineTile(mark: PhoneStart.mark(harness), size: chipMark)
                        Text(PhoneStart.engineName(harness))
                    } else {
                        Text("无可用 Harness").foregroundStyle(PhoneTheme.muted)
                    }
                    chevronDown
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Harness · " + engineName)
        .accessibilityIdentifier("new-session.chip.harness")
    }

    @ViewBuilder private var modelChip: some View {
        if canPickModel {
            Button {
                focused = false
                modelQuery = ""
                modelPicker = true
            } label: {
                chip {
                    HStack(spacing: 5) {
                        Text(modelDisplayName)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: 168, alignment: .leading)
                        Image(systemName: "chevron.right").scaledFont(9, weight: .semibold, relativeTo: .caption2)
                            .foregroundStyle(PhoneTheme.faint)
                    }
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("模型 · " + modelDisplayName)
            .accessibilityIdentifier("new-session.chip.model")
        } else {
            chip(muted: true) {
                Text(modelDisplayName)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: 168, alignment: .leading)
            }
            .accessibilityLabel("模型 · " + modelDisplayName)
        }
    }

    @ViewBuilder private var thinkingChip: some View {
        if usesServiceModels, let activeModel = choice.model, !serviceThinkingOptions.isEmpty {
            let current = activeModel.effort.flatMap { serviceThinkingOptions.contains($0) ? $0 : nil }
            let name = current.map(PhoneStart.serviceThinkingLabel) ?? "模型默认"
            Menu {
                Button {
                    choice.model = activeModel.withEffort(nil)
                    chipTaps += 1
                } label: { menuLabel("模型默认", line: nil, on: current == nil) }
                ForEach(serviceThinkingOptions, id: \.self) { effort in
                    Button {
                        choice.model = activeModel.withEffort(effort)
                        chipTaps += 1
                    } label: { menuLabel(PhoneStart.serviceThinkingLabel(effort), line: nil, on: current == effort) }
                }
            } label: {
                chip(active: current != nil) {
                    HStack(spacing: 5) {
                        Image(systemName: "brain").scaledFont(12, relativeTo: .caption)
                        Text(name)
                        chevronDown
                    }
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("思考 · " + name)
            .accessibilityIdentifier("new-session.chip.thinking")
        } else if !ownThinkingOptions.isEmpty {
            let options = ownThinkingOptions
            let selected = options.first { $0.configId == choice.ownThinking?.configId && $0.value == choice.ownThinking?.value }
            let chipLabel = selected?.name ?? ownThinkingDefaultName.map { "默认 · \($0)" } ?? "模型默认"
            let defaultMenuTitle = ownThinkingDefaultName.map { "模型默认 · \($0)" } ?? "模型默认"
            Menu {
                Button {
                    choice.ownThinking = nil
                    chipTaps += 1
                } label: { menuLabel(defaultMenuTitle, line: nil, on: selected == nil) }
                ForEach(options, id: \.value) { pick in
                    Button {
                        choice.ownThinking = pick
                        chipTaps += 1
                    } label: { menuLabel(pick.name, line: nil, on: selected == pick) }
                }
            } label: {
                chip(active: selected != nil) {
                    HStack(spacing: 5) {
                        Image(systemName: "brain").scaledFont(12, relativeTo: .caption)
                        Text(chipLabel)
                        chevronDown
                    }
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("思考 · " + chipLabel)
            .accessibilityIdentifier("new-session.chip.thinking")
        } else if let id = choice.harnessId, let value = unreadThinkingValue {
            Button {
                let host = model.generation
                Task {
                    do { try await model.refreshHarnessModels(id, automatic: false, selectedModel: value) }
                    catch {
                        if model.generation == host, choice.harnessId == id, choice.ownModel?.value == value,
                           !(error is CancellationError), (error as? NativeFailure) != .declined { model.report(error) }
                    }
                }
            } label: {
                chip {
                    HStack(spacing: 5) {
                        if harness["catalogueRead"]["running"].bool {
                            ProgressView().controlSize(.mini).accessibilityLabel("正在读取思考档位")
                        } else {
                            Image(systemName: "brain").scaledFont(12, relativeTo: .caption)
                            Text(model.hasContentWindow ? "读取思考档位" : "解锁读取档位").foregroundStyle(PhoneTheme.accent)
                        }
                    }
                }
            }
            .buttonStyle(.plain)
            .disabled(harness["catalogueRead"]["running"].bool)
            .accessibilityIdentifier("new-session.chip.thinking")
        }
    }

    @ViewBuilder private var permissionChip: some View {
        let view = permission
        let face = HStack(spacing: 5) {
            Image(systemName: view.amber ? "exclamationmark.shield" : "shield").scaledFont(12, relativeTo: .caption)
            Text(view.label)
            if view.control != nil { chevronDown }
        }
        if let control = view.control {
            Menu {
                let main = control.rows.filter { !$0.more }, more = control.rows.filter(\.more)
                Section(view.ownSetting ?? "") { ForEach(main) { permissionItem($0, view: view) } }
                if !more.isEmpty { Menu("更多") { ForEach(more) { permissionItem($0, view: view) } } }
            } label: {
                chip(amber: view.amber) { face }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("权限 · " + view.label)
            .accessibilityIdentifier("new-session.chip.permission")
        } else {
            chip(amber: view.amber, muted: !view.amber) { face }
                .accessibilityLabel("权限 · " + view.label)
        }
    }

    private var projectChip: some View {
        Menu {
            projectMenuItems
        } label: {
            chip {
                HStack(spacing: 5) {
                    Image(systemName: choice.workspaceId == nil ? "bubble.left" : "folder").scaledFont(12, relativeTo: .caption)
                    Text(projectName)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: 156, alignment: .leading)
                    chevronDown
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("项目 · " + projectName)
        .accessibilityIdentifier("new-session.chip.project")
    }

    @ViewBuilder private var projectMenuItems: some View {
        ForEach(PhoneStart.projects(catalog)) { project in
            Button {
                choice.workspaceId = project.id
                chipTaps += 1
            } label: {
                menuLabel(project.name, line: nil, on: project.id == choice.workspaceId)
            }
        }
        if PhoneStart.acceptsChat(catalog, harnessId: choice.harnessId) {
            Button {
                choice.workspaceId = nil
                chipTaps += 1
            } label: {
                menuLabel("不用项目", line: "只对话", on: choice.workspaceId == nil)
            }
        }
    }

    private func chip<Content: View>(amber: Bool = false, active: Bool = false, muted: Bool = false, @ViewBuilder _ content: () -> Content) -> some View {
        let fg: Color = amber ? PhoneTheme.amber : muted ? PhoneTheme.muted : active ? PhoneTheme.ink : PhoneTheme.ink2
        let border: Color = amber ? PhoneTheme.amber.opacity(0.4) : active ? PhoneTheme.lineStrong : PhoneTheme.line
        return content()
            .font(.subheadline.weight(.medium))
            .foregroundStyle(fg)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 10)
            .frame(height: 32)
            .background(PhoneTheme.raised, in: Capsule())
            .overlay(Capsule().strokeBorder(border))
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .transaction { $0.animation = nil }
    }

    private var chevronDown: some View {
        Image(systemName: "chevron.down").scaledFont(9, weight: .semibold, relativeTo: .caption2)
            .foregroundStyle(PhoneTheme.faint)
    }

    private func permissionItem(_ item: PhoneConfigRow, view: PhoneStartPermission) -> some View {
        let reason = item.current ? nil : view.unavailable[item.value]
        return Button {
            choice.permission = item.value
            chipTaps += 1
        } label: {
            menuLabel(item.name, line: reason, on: item.current)
        }.disabled(reason != nil)
    }

    @ViewBuilder private func menuLabel(_ name: String, line: String?, on: Bool) -> some View {
        if on { Label(line.map { name + " · " + $0 } ?? name, systemImage: "checkmark") }
        else { Text(line.map { name + " · " + $0 } ?? name) }
    }

    // MARK: - Actions

    private func changeHarness(_ id: String?) {
        guard choice.harnessId != id else { return }
        if let old = choice.harnessId { harnessHistory[old] = choice }
        choice = PhoneStart.reconciledChoice(catalog, current: choice, remembered: id.flatMap { harnessHistory[$0] }, to: id)
        chipTaps += 1
    }

    private func start(autoTeam: Bool = false, autoTeamEdits: Bool = false) {
        guard !autoTeam || canStartWithAutoTeam else { return }
        guard canStart, !slash.composing else { return }
        dictation.cancel()
        switch PhoneSlash.action(prompt, context: slashContext) {
        case .text: break
        case .unavailable: return
        case let .open(action, argument):
            focused = false
            switch action {
            case .model:
                modelQuery = argument
                modelPicker = true
            case .think:
                slashPicker = .think
            case .permissions:
                slashPicker = .permissions
            default:
                return
            }
            prompt = ""
            slash.clear()
            return
        }
        sendTaps += 1
        starting = true
        focused = false
        let refs = mentions.references
        var sending = choice
        sending.permission = permission.chosen
        let rawPrompt = prompt
        let text = phonePromptTrim(rawPrompt)
        let chosen = sending
        let attachmentCount = model.tray(attachKey).items.count + model.attachPreparingCount(attachKey)
        sendingPrompt = text
        sendingAttachments = attachmentCount
        // Clear the composer and any previously held new-session draft immediately so `onDisappear`
        // (triggered synchronously when `model.sessionId` switches in-place) can never re-stash sent text.
        prompt = ""
        model.clearHeldDraft(for: draftKey)
        model.returnedText[attachKey] = nil
        model.startingSessionPreview = PhoneStartingSessionPreview(
            prompt: text,
            attachmentCount: attachmentCount,
            engineName: engineName,
            projectName: projectName
        )
        let host = model.generation, content = model.privateSnapshot.epoch, reading = model.contentGeneration
        Task {
            let submission = UUID()
            @MainActor func restoreUnsentDraft() {
                let sameWindow = model.generation == host && model.privateSnapshot.epoch == content
                    && model.verifiedUntil.map({ $0 > Date() }) == true
                guard sameWindow, !rawPrompt.isEmpty else { return }
                if isVisible { prompt = PhonePending.joined(rawPrompt, prompt) }
                else { model.holdDraft(rawPrompt, for: draftKey) }
            }
            var ids: [String] = []
            if !model.tray(attachKey).isEmpty || model.attachPreparingCount(attachKey) > 0 {
                guard case let .success(value) = await model.attachmentsToSend(attachKey, target: nil, owner: submission) else {
                    model.endAttachmentSend(attachKey, owner: submission)
                    model.startingSessionPreview = nil
                    restoreUnsentDraft()
                    starting = false
                    return
                }
                ids = value
            }
            guard model.generation == host, model.privateSnapshot.epoch == content, model.contentGeneration == reading else {
                model.endAttachmentSend(attachKey, owner: submission)
                model.startingSessionPreview = nil
                restoreUnsentDraft()
                starting = false
                return
            }
            let started = await model.start(chosen, prompt: text, attachments: ids, fileRefs: refs, autoTeam: autoTeam, autoTeamEdits: autoTeamEdits)
            let settled = started && model.pending.isEmpty && model.sessionId != nil
            let pendingStart = started && !model.pending.isEmpty
            if settled || pendingStart {
                delivered = true
                mentionState.clear()
                model.clearHeldMentions(for: draftKey)
                model.clearHeldDraft(for: draftKey)
                if !settled { model.startingSessionPreview = nil }
            } else {
                model.startingSessionPreview = nil
                restoreUnsentDraft()
            }
            model.endAttachmentSend(attachKey, owner: submission)
            starting = false
        }
    }

    private var imagePasteHandler: (@MainActor ([NSItemProvider]) async -> Void)? {
        guard !starting, model.connected, model.canRun, model.hasContentWindow else { return nil }
        let host = model.generation, reading = model.contentGeneration, window = model.privateSnapshot.epoch
        return { providers in
            guard model.generation == host, model.contentGeneration == reading, model.privateSnapshot.accepts(window) else { return }
            await pasteImages(providers)
        }
    }

    private func pasteImages(_ providers: [NSItemProvider]) async {
        guard pasteID == nil, let selection = attachSelection,
              model.canRun, model.hasContentWindow, model.transportReady else { return }
        guard !model.attachLocked(attachKey) else {
            model.attachTrays[attachKey, default: PhoneAttachTray()].note = PhoneAttachments.lockedWords
            return
        }
        let id = UUID(), host = model.generation, reading = model.contentGeneration, window = model.privateSnapshot.epoch, driver = harness
        pasteID = id
        defer { if pasteID == id { pasteID = nil } }
        let current = {
            pasteID == id && model.privateSnapshot.accepts(window)
                && model.acceptsAttachmentIntake(attachKey, selection: selection, host: host, reading: reading)
        }
        guard current() else { return }
        if model.attachState(attachKey).caps == nil {
            await model.loadAttachCaps(attachKey, selection: selection, harness: driver, asked: true)
        }
        guard current() else { return }
        guard let caps = model.attachState(attachKey).caps else {
            model.attachTrays[attachKey, default: PhoneAttachTray()].note = "没能读取这个会话能收的附件，请再粘贴一次。"
            return
        }
        let count = model.tray(attachKey).items.count
        guard count < PhoneAttachments.perMessage else {
            model.attachTrays[attachKey, default: PhoneAttachTray()].note = PhoneAttachments.tooMany
            return
        }
        guard caps.any else {
            model.attachTrays[attachKey, default: PhoneAttachTray()].note = caps.reason ?? "当前 Harness 不接收附件。"
            return
        }
        let remaining = PhoneAttachments.perMessage - count
        var picked: [PhonePicked] = []
        for (index, provider) in providers.prefix(remaining).enumerated() {
            guard current() else { break }
            picked.append(await pickedMedia(provider, index: index, caps: caps, paste: true))
        }
        let before = model.tray(attachKey).items.count
        guard model.finishAttachmentIntake(attachKey, selection: selection, host: host, reading: reading, window: window, pick: .files(picked.count),
            picked: picked, active: pasteID == id) else { return }
        if providers.count > remaining {
            let tray = model.tray(attachKey), added = max(0, tray.items.count - before)
            let reason = tray.note ?? PhoneAttachments.tooMany
            model.attachTrays[attachKey, default: PhoneAttachTray()].note = "已添加 \(added) 个附件，\(providers.count - added) 个未添加。\(reason)"
        }
    }

    private var slashKeys: [String] {
        var keys = mentions.keys + (canStart ? ["submit"] : [])
        guard let menu = slashMenu else { return keys }
        keys.append(UIKeyCommand.inputEscape)
        if menu.options.contains(where: { $0.unavailable == nil }) { keys += [UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow] }
        if slash.active(menu, text: prompt) != nil { keys += ["\t", "\r"] }
        return keys
    }

    private func slashKey(_ key: String) {
        guard !slash.composing else { return }
        if mentions.handle(key) { return }
        if key == "submit" { if canStart { start() }; return }
        guard let menu = slashMenu else { return }
        if key == UIKeyCommand.inputEscape { slash.dismiss(prompt); return }
        if key == UIKeyCommand.inputUpArrow || key == UIKeyCommand.inputDownArrow {
            slash.move(menu, text: prompt, down: key == UIKeyCommand.inputDownArrow)
            return
        }
        guard let selected = slash.active(menu, text: prompt), menu.options.indices.contains(selected) else { return }
        let option = menu.options[selected]
        guard slash.complete(menu, option: option, text: $prompt, enabled: slashContext.bodyOpen && slashContext.canRun && !slashContext.pending) else { return }
        if key == "\r", option.kind == .action { start() }
    }
}

/** Caches `draftCommandsKey` on snapshot version and selected start options so keystrokes in `prompt` never scan tasks or serialize JSON. */
final class DraftCommandsKeyMemo {
    private struct Key: Equatable {
        let snapshotVersion: UInt64
        let generation: UUID
        let epoch: UUID?
        let bodyOpen: Bool
        let choice: PhoneStartChoice
    }
    private var key: Key?
    private var value = ""

    func resolve(
        snapshotVersion: UInt64,
        generation: UUID,
        epoch: UUID?,
        bodyOpen: Bool,
        choice: PhoneStartChoice,
        compute: () -> String
    ) -> String {
        let nextKey = Key(snapshotVersion: snapshotVersion, generation: generation, epoch: epoch, bodyOpen: bodyOpen, choice: choice)
        if key == nextKey { return value }
        let resolved = compute()
        key = nextKey
        value = resolved
        return resolved
    }

    func clear() {
        key = nil
        value = ""
    }
}

/** Tracks keyboard-adjusted popup clearance without mutating `@State` while no `/` or `@` menu is open. */
final class NewSessionSlashSpaceBox {
    var latest: CGFloat = 198
}
