import LatchNativeCore
import SwiftUI
import UIKit

/** A sheet as tall as what it holds: rows for what the session runs on, then the first message. */
struct NewSessionSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    /** 从这里分叉: the same sheet, keeping the source up to the turn it was opened from. */
    var fork: PhoneForkDraft? = nil
    var initialChoice: PhoneStartChoice? = nil
    var initialPrompt: String? = nil
    @State private var choice = PhoneStartChoice()
    @State private var prompt = ""
    @State private var height: CGFloat = 520
    @State private var starting = false
    /** A model the person chose in a fork's sheet; it wins over the source's. */
    @State private var picked: PhoneModelChoice?
    /** 接入已有会话, over the sheet: the project and Harnesses as they were when it opened, so it never goes blank. */
    @State private var importing: HistoryScope?
    /** The picker the ＋ opened. */
    @State private var attachSource: AttachSource?
    @State private var focused = false
    @StateObject private var slash = SlashComposerState()
    @StateObject private var mentionState = MentionState()
    @StateObject private var dictation = LocalDictation()
    @State private var slashSpace: CGFloat = 198
    @State private var modelPicker = false
    @State private var modelQuery = ""
    /** Model groups folded on the model page, kept while the sheet is open. */
    @State private var foldedModels: Set<String> = []
    @State private var openedHost: UUID?
    @State private var openedContent: UUID?
    @State private var initialized = false
    @State private var delivered = false
    @State private var draftCommandResult: (key: String, catalogue: NativeJSON?)?
    @State private var readingDraftCatalogue: String?
    @State private var askedDraftCatalogue: Set<String> = []
    @State private var declinedDraftCatalogue: Set<String> = []
    @State private var askedThinkingModels: Set<String> = []
    @State private var draftCommandsMemo = DraftCommandsKeyMemo()
    @State private var slashSpaceBox = NewSessionSlashSpaceBox()
    private var draftKey: String { fork.map { "fork-" + $0.id } ?? PhoneModel.newSessionTray }
    private var bodyOpen: Bool { model.connected && model.hasContentWindow && model.verifiedUntil.map { $0 > Date() } == true }
    private var draftCatalogue: NativeJSON? {
        guard draftCommandResult?.key == draftCommandsKey else { return nil }
        return draftCommandResult?.catalogue
    }
    private var draftCommands: [NativeJSON]? {
        guard fork == nil, let draftCatalogue, case let .array(items) = draftCatalogue["commands"] else { return nil }
        return items
    }
    private var slashContext: PhoneSlashContext {
        var value = PhoneSlashContext(bodyOpen: bodyOpen, canRun: model.canRun, harness: harness)
        value.pending = starting || model.busy || !model.pending.isEmpty; value.firstTurn = fork != nil
        value.commandSource = fork == nil ? draftCatalogue?["source"].string : nil
        if bodyOpen && fork == nil { value.skills = draftCatalogue?["skills"].array ?? [] }
        let cacheLoading = !draftCommandsKey.isEmpty && draftCommandResult?.key != draftCommandsKey
        let catalogueLoading = readingDraftCatalogue?.hasPrefix(draftCatalogueScope) == true || harness["catalogueRead"]["running"].bool
        value.readingCommands = fork == nil && draftCommands == nil && (cacheLoading || catalogueLoading)
        value.harnessId = choice.harnessId; value.projectId = choice.workspaceId
        if canPickModel { value.actions.insert(.model) }
        value.actionReasons[.new] = "已经在新会话里"
        return value
    }
    private var mentions: MentionComposer {
        let scope = MentionComposer.project(plan?.choice ?? choice)
        return MentionComposer(model: model, state: mentionState, editor: slash, text: $prompt,
            context: MentionContext(model, scope: scope, owner: draftKey),
            enabled: focused && slashSpace >= 44 && slashContext.bodyOpen && !slashContext.pending)
    }
    private var slashMenu: PhoneSlashMenu? { slashSpace < 44 ? nil : slash.menu(prompt, commands: draftCommands, context: slashContext, focused: focused) }
    private var slashRead: SlashReadKey { SlashReadKey(model: model, enabled: focused && slashContext.bodyOpen, retry: slash.retry) }
    private var draftCommandsKey: String {
        guard fork == nil else { return "" }
        return draftCommandsMemo.resolve(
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
        let native = !PhoneStart.usesServices(harness) && choice.model == nil && plan?.forwarded == nil
        guard native, model.canRun, model.hasContentWindow, let id = choice.harnessId,
              harness["status"].string == "ready", harness["offer"] == .null,
              harness["catalogueRead"]["when"].string == "select", !harness["catalogueRead"]["running"].bool,
              let value = PhoneStart.unreadThinkingModel(harness, model: nativeModel) else { return "" }
        let reportedAt = harness["catalogue"]["reportedAt"].string ?? ""
        return "\(model.generation)|\(id)|\(reportedAt)|\(value)"
    }
    private var slashReason: String? { if case let .unavailable(reason) = PhoneSlash.action(prompt, context: slashContext) { reason } else { nil } }
    private let attachKey = PhoneModel.newSessionTray
    /** A fork carries its source's conversation; attachments go with a plain new session only. */
    private var attaches: Bool { fork == nil }
    private var attachSelection: NativeJSON? { PhoneAttachments.selection(startFields: PhoneStart.newSessionFields(catalog, choice: choice, prompt: "")) }
    private var catalog: NativeJSON { model.snapshot["catalog"] }
    /** The source's detail when it is the open session, else its list row: what a fork can carry. */
    private var source: NativeJSON {
        guard let fork else { return .null }
        return model.detail["summary"]["id"].string == fork.taskId ? model.detail : .object(["summary": model.summary(of: fork.taskId)])
    }
    private var plan: PhoneForkPlan? { fork?.plan(catalog, source: source, choice: choice, picked: picked) }
    private var shownModel: PhoneModelChoice? { plan.map { $0.choice.model ?? $0.forwarded } ?? choice.model }
    private var harness: NativeJSON { catalog["harnesses"].array.first { $0["id"].string == choice.harnessId } ?? .null }
    private var nativeModel: PhoneConfigPick? { plan?.pick(.model) ?? choice.ownModel }
    /** 权限 as this device may choose it: Latch 内置's levels follow the approvals it holds. */
    private var permission: PhoneStartPermission {
        var base = choice
        if fork != nil { base.permission = nil }
        let carried = fork == nil ? nil : fork?.plan(catalog, source: source, choice: base, picked: picked).pick(.permission)?.value
        return PhoneStart.permission(catalog, choice: choice, carried: carried, own: fork == nil,
            standard: model.canApproveStandard, elevated: model.canApproveElevated)
    }
    private var canPickModel: Bool {
        if PhoneStart.usesServices(harness) { return !PhoneStart.models(catalog).isEmpty }
        return otherAccounts || choice.ownModel != nil || harness["catalogueRead"] != .null || !PhoneStart.ownModels(harness).isEmpty
    }
    /** Another account of the preset is chosen on the model page, so it opens even before a model list is read. */
    private var otherAccounts: Bool {
        guard let preset = harness["presetId"].string else { return false }
        let accounts = catalog["harnesses"].array.filter { $0["presetId"].string == preset && $0["status"].string == "ready" && $0["offer"] == .null }
        return accounts.count > 1 && accounts.contains { $0["account"].bool }
    }
    private var blocker: String? {
        PhoneStart.blocker(catalog, choice: choice) ?? (PhoneSlash.actionOf(prompt, harness: harness) == nil ? PhoneConversation.promptLengthIssue(prompt) : nil)
    }
    private var canStart: Bool {
        guard dictation.phase == .idle, !attaches || model.canSubmitAttachments(attachKey) else { return false }
        if PhoneSlash.actionOf(prompt, harness: harness) != nil {
            if case .open = PhoneSlash.action(prompt, context: slashContext) { return !slash.composing }; return false
        }
        let attached = attaches && !model.tray(attachKey).isEmpty
        return blocker == nil && (!phonePromptTrim(prompt).isEmpty || attached) && (fork == nil ? model.canRun : model.canFork) && !starting && model.pending.isEmpty
    }
    private var canDictate: Bool {
        bodyOpen && (fork == nil ? model.canRun : model.canFork) && !starting
            && importing == nil && !modelPicker && attachSource == nil
    }
    private var supportsAutoTeam: Bool {
        fork == nil && PhoneAutoTeam.supports(model.snapshot, harnessId: choice.harnessId, mode: choice.workspaceId == nil ? "chat" : "agent")
            && PhoneAutoTeam.supportsProject(model.snapshot, workspaceId: choice.workspaceId)
    }
    private var canStartWithAutoTeam: Bool {
        supportsAutoTeam && canStart && !phonePromptTrim(prompt).isEmpty && PhoneSlash.actionOf(prompt, harness: harness) == nil
            && model.tray(attachKey).isEmpty && mentions.references.isEmpty && !prompt.contains("[conversation-ref:")
    }
    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                VStack(spacing: 0) {
                    projectRow
                    Divider().overlay(PhoneTheme.line)
                    engineRow
                    Divider().overlay(PhoneTheme.line)
                    modelRow
                    Divider().overlay(PhoneTheme.line)
                    thinkingRow
                    Divider().overlay(PhoneTheme.line)
                    permissionRow
                }
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                if let note = blocker ?? fork?.origin {
                    Text(note).font(PhoneTheme.caption).foregroundStyle(blocker == nil ? PhoneTheme.muted : PhoneTheme.amber)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
                }
                // What the fork could not keep from its source, in the web's words.
                ForEach(plan?.missed ?? [], id: \.self) { line in
                    Text(line).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 4)
                }
                // Rows above the field, as in the composer: they stay in view with the keyboard up.
                if attaches && (model.hasAttachments(attachKey) || model.tray(attachKey).note != nil) {
                    AttachmentRows(key: attachKey, selection: attachSelection, inset: 0).padding(.vertical, 2)
                }
                if let slashReason { Text(slashReason).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).frame(maxWidth: .infinity, alignment: .leading) }
                if !dictation.isActive { MentionSuggestions(input: mentions, maximumHeight: slashSpace) }
                if !dictation.isActive, let menu = slashMenu {
                    SlashSuggestions(menu: menu, active: slash.active(menu, text: prompt), engine: PhoneStart.engineName(harness) + (draftCatalogue?["source"].string == "previous-session" ? "（上次会话）" : ""), mark: PhoneStart.mark(harness),
                        loading: slash.loading, failure: slash.failure, maximumHeight: slashSpace, retry: { slash.retry += 1 },
                        choose: { slash.complete(menu, option: $0, text: $prompt, enabled: slashContext.bodyOpen && slashContext.canRun && !slashContext.pending) })
                }
                DictationInputSurface(dictation: dictation, focused: $focused, inSheet: true) {
                    ComposerMenu(key: attaches ? attachKey : nil, harness: harness, selection: attachSelection, source: $attachSource) {
                        if supportsAutoTeam {
                            AutoTeamComposerAction(available: [], canSend: canStartWithAutoTeam,
                                canAllowEdits: PhoneAutoTeam.allowsEdits(model.snapshot), chosen: .constant([])) { edits in
                                start(autoTeam: true, autoTeamEdits: edits)
                            }
                        }
                        SlashMenuItem(slash: slash, text: $prompt, focused: $focused, context: slashContext)
                        DictationLanguageMenu()
                    }
                } editor: {
                    DictationEditor(state: dictation, empty: prompt.isEmpty, placeholder: "要做什么？") {
                        LocalTextEditor(text: $prompt, placeholder: "要做什么？", maximumLines: slashMenu == nil && !mentions.isOpen ? 6 : 3, focused: $focused,
                            selection: $slash.selection, composing: $slash.composing, selectionRequest: $slash.selectionRequest,
                            mentionMarkers: mentions.markers, commandKeys: slashKeys, onCommand: slashKey, suffixHint: slash.hint(prompt, commands: draftCommands ?? [], harness: harness, enabled: slashContext.bodyOpen && slashContext.canRun && !slashContext.pending))
                    }
                } microphone: {
                    if bodyOpen, fork == nil ? model.canRun : model.canFork {
                        let host = model.generation, reading = model.contentGeneration, opening = model.privateSnapshot.epoch
                        DictationControl(state: dictation, draft: $prompt, selection: { focused ? slash.selection : nil },
                            selectionRequest: $slash.selectionRequest, enabled: canDictate) {
                            canDictate && !slash.composing && model.generation == host && model.contentGeneration == reading
                                && model.privateSnapshot.accepts(opening)
                        }
                    }
                } action: {
                    EmptyView()
                }
                    .background(GeometryReader { proxy in
                        Color.clear.onChange(of: proxy.frame(in: .global).minY, initial: true) { _, value in
                            let next = max(0, (value - proxy.safeAreaInsets.top - 12).rounded())
                            slashSpaceBox.latest = next
                            let popupRelevant = (next < 44) != (slashSpace < 44)
                                || (focused && (prompt.hasPrefix("/") || prompt.contains("@")))
                            if popupRelevant, abs(next - slashSpace) >= 2 { slashSpace = next }
                        }
                    })
                if fork == nil { HistoryEntryRow(entry: PhoneHistory.entry(model.snapshot, workspaceId: choice.workspaceId)) { importing = HistoryScope(model.snapshot, workspaceId: choice.workspaceId) } }
                ForEach(model.writesAwaitingConfirmation, id: \.requestId) { pending in
                    PendingWriteCard(
                        title: PhonePending.words(pending),
                        detail: !model.transportReady
                            ? (model.restoringTransport ? "正在恢复连接，连上后可重试" : "\(model.currentComputerName) 不在线，连上后可重试")
                            : (pending.teamRound == nil ? "未收到电脑回执，重试沿用同一请求" : nil),
                        elevated: false
                    ) {
                        sheetPendingActions(pending)
                    }
                }
            }
            .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 16)
            .background(GeometryReader { proxy in Color.clear.onChange(of: proxy.size.height, initial: true) { _, value in height = value + 72 } })
            .frame(maxHeight: .infinity, alignment: .top)
            .navigationTitle(fork == nil ? "新会话" : "从这里分叉").navigationBarTitleDisplayMode(.inline)
            .navigationDestination(isPresented: $modelPicker) {
                if PhoneStart.usesServices(harness) {
                    ModelList(models: PhoneStart.models(catalog), chosen: Binding(get: { shownModel }, set: { next in
                        let resolved = next.map { PhoneStart.switchServiceModel(catalog, from: shownModel, to: $0) }
                        choice.model = resolved
                        picked = fork == nil ? nil : resolved
                    }), initialQuery: modelQuery, folded: $foldedModels)
                } else if let id = choice.harnessId {
                    HarnessModelList(harnessId: id, initialQuery: modelQuery, selected: choice.ownModel, folded: $foldedModels,
                        defaultLabel: defaultExternalModelLabel, chooseAccount: { changeHarness($0) }) { pick in
                        choice.ownModel = pick
                        choice.model = pick == nil && fork == nil
                            ? PhoneStart.newSessionModel(catalog, harnessId: id, workspaceId: choice.workspaceId) : nil
                        if let currentThinking = choice.ownThinking,
                           !PhoneStart.ownThinking(harness, model: pick).contains(where: { $0.configId == currentThinking.configId && $0.value == currentThinking.value }) {
                            choice.ownThinking = nil
                        }
                    }.id(id)
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消", systemImage: "xmark") { dismiss() }.labelStyle(.iconOnly) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(PhoneSlash.actionOf(prompt, harness: harness) == nil ? "开始" : "打开") { start() }
                        .toolbarConfirm(enabled: canStart)
                }
            }
        }
        .onChange(of: choice.workspaceId) { _, new in
            holdTyped(prompt)
            if fork == nil, choice.ownModel == nil, !PhoneStart.usesServices(harness) {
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
        // A start that did not go leaves its text in the sheet; it is held again from there.
        .onChange(of: starting) { _, now in if !now { holdTyped(prompt) } }
        .onChange(of: model.contentGeneration) { _, _ in dictation.cancel() }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            dictation.cancel()
            draftCommandsMemo.clear(); slash.clear(); draftCommandResult = nil; readingDraftCatalogue = nil
            askedDraftCatalogue = []; declinedDraftCatalogue = []; askedThinkingModels = []
            if !model.hasContentWindow || model.generation != openedHost { modelPicker = false }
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
                  let value = PhoneStart.unreadThinkingModel(harness, model: nativeModel) else { return }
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
        // The sheet goes once the cover has; the session opens once both have (InboxView's onDismiss).
        .fullScreenCover(item: $importing, onDismiss: { if model.openAfterDismiss != nil { dismiss() } }) { scope in
            HistoryImportView(project: scope.project, sources: scope.sources) { taskId in
                model.openAfterDismiss = taskId; importing = nil
            }
        }
        .modifier(AttachSupport(key: attaches ? attachKey : nil, selection: attachSelection, harness: harness, source: $attachSource))
        // Not delivered, for certain: the text comes back into the sheet.
        .onChange(of: model.returnedText[attachKey]) { _, value in if let value { prompt = PhonePending.joined(prompt, value); model.returnedText[attachKey] = nil } }
        // Keep unsent text and attachments when dismissing the sheet within the same host & content window.
        .onDisappear {
            dictation.cancel()
            slash.clear(); mentionState.clearSearch(); draftCommandResult = nil; readingDraftCatalogue = nil
            let sameWindow = model.generation == openedHost && model.privateSnapshot.epoch == openedContent
                && model.verifiedUntil.map({ $0 > Date() }) == true
            if !delivered, !starting, sameWindow { model.holdDraft(prompt, for: draftKey, destination: .init(workspaceId: choice.workspaceId)) }
            if !sameWindow, PhoneAttachments.dropsOnClose(key: attachKey, pending: model.pending, starting: starting, verifying: model.verifying, covered: importing != nil) {
                model.dropAttachments(attachKey)
            }
        }
        .presentationDetents([.height(height), .large])
        .presentationDragIndicator(.visible)
        .onAppear {
            guard !initialized else { return }
            initialized = true
            openedHost = model.generation; openedContent = model.privateSnapshot.epoch
            if let fork {
                let source = model.detail["summary"]["id"].string == fork.taskId ? model.detail["summary"] : model.summary(of: fork.taskId)
                choice = fork.choice(catalog, source: source); if prompt.isEmpty { prompt = PhoneForkDraft.prompt }
            } else if initialChoice == nil, model.hasContentWindow, !model.heldDrafts.text(for: draftKey, visible: true).isEmpty,
                      let target = model.heldDrafts.startDestination {
                choice = target.choice(catalog)
            } else { choice = initialChoice ?? PhoneStart.defaults(catalog) }
            if let initialPrompt { _ = model.takeDraft(for: draftKey); prompt = initialPrompt }
            else if let held = model.takeDraft(for: draftKey) { prompt = held }
            #if LATCH_SCREENS
            if model.staged, ScreensStage.importing, fork == nil { importing = HistoryScope(model.snapshot, workspaceId: choice.workspaceId) }
            if model.staged, ScreensStage.scene == "account-models" {
                modelQuery = "work-fast"
                modelPicker = true
            }
            if model.staged, ScreensStage.scene.hasPrefix("start-") {
                switch ScreensStage.scene {
                case "start-ready": prompt = "整理这周的发布说明"
                case "start-permission":
                    choice.harnessId = "codex"; choice.permission = "read-only"; prompt = "整理这周的发布说明"
                case "start-models": foldedModels = [ModelGroupHeading.key(provider: "openrouter")]; modelPicker = true
                default: break
                }
            }
            if model.staged, ScreensStage.scene == "account-thinking" {
                choice.ownModel = PhoneStart.ownModels(harness).first { $0.value == "work-fast" }
                choice.ownThinking = PhoneStart.ownThinking(harness, model: choice.ownModel).first { $0.value == "high" }
            }
            #endif
        }
    }
    private func start(autoTeam: Bool = false, autoTeamEdits: Bool = false) {
        guard !autoTeam || canStartWithAutoTeam else { return }
        guard canStart, !slash.composing else { return }
        dictation.cancel()
        switch PhoneSlash.action(prompt, context: slashContext) {
        case .text: break
        case .unavailable: return
        case let .open(action, argument):
            guard action == .model else { return }
            modelQuery = argument; modelPicker = true; prompt = ""; slash.clear(); return
        }
        starting = true
        // The text on its way is no longer an unsent draft: a lock meanwhile must not seal it into the vault.
        model.clearHeldDraft(for: draftKey)
        let refs = mentions.references
        // Only a mode this device may still choose goes with the start; one it may no longer is left to the Harness's default.
        var sending = choice
        sending.permission = permission.chosen
        let text = phonePromptTrim(prompt), chosen = sending, source = fork
        let forkPlan = fork?.plan(catalog, source: self.source, choice: sending, picked: picked)
        let host = model.generation, content = model.privateSnapshot.epoch, reading = model.contentGeneration
        Task {
            let submission = UUID()
            var ids: [String] = []
            if attaches, model.hasAttachments(attachKey) {
                // Waits for uploads still on their way; one that cannot go, or rows taken away meanwhile, keep the sheet open.
                guard case let .success(value) = await model.attachmentsToSend(attachKey, target: nil, owner: submission) else { model.endAttachmentSend(attachKey, owner: submission); starting = false; return }
                ids = value
            }
            guard model.generation == host, model.privateSnapshot.epoch == content, model.contentGeneration == reading else {
                model.endAttachmentSend(attachKey, owner: submission); starting = false; return
            }
            let started: Bool
            if let source { started = if let forkPlan { await model.startFork(source, plan: forkPlan, prompt: text, fileRefs: refs) } else { false } }
            else { started = await model.start(chosen, prompt: text, attachments: ids, fileRefs: refs, autoTeam: autoTeam, autoTeamEdits: autoTeamEdits) }
            if started {
                mentionState.clear()
                model.clearHeldMentions(for: draftKey)
                model.clearHeldDraft(for: draftKey)
                prompt = ""
            }
            delivered = started
            model.endAttachmentSend(attachKey, owner: submission)
            starting = false
            if started, model.pending.isEmpty { dismiss() }
        }
    }
    /**
     * The text goes to the held drafts as it is typed, not only when the sheet goes: locking the phone seals the held
     * drafts into this computer's vault and ends the window before the sheet disappears, so a first draft typed just
     * before a lock is kept too. Only for the window the sheet opened in, and never while a start is on its way.
     */
    private func holdTyped(_ value: String) {
        guard initialized, !delivered, !starting, model.generation == openedHost, model.privateSnapshot.epoch == openedContent,
              model.verifiedUntil.map({ $0 > Date() }) == true else { return }
        model.holdDraft(value, for: draftKey, destination: .init(workspaceId: choice.workspaceId))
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
        if key == UIKeyCommand.inputUpArrow || key == UIKeyCommand.inputDownArrow { slash.move(menu, text: prompt, down: key == UIKeyCommand.inputDownArrow); return }
        guard let selected = slash.active(menu, text: prompt), menu.options.indices.contains(selected) else { return }
        let option = menu.options[selected]
        guard slash.complete(menu, option: option, text: $prompt, enabled: slashContext.bodyOpen && slashContext.canRun && !slashContext.pending) else { return }
        if key == "\r", menu.opensOnReturn(option) { start() }
    }
    private func row<Value: View>(_ label: String, @ViewBuilder value: () -> Value) -> some View {
        HStack(spacing: 8) {
            Text(label).font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
            Spacer(minLength: 8)
            value().font(.subheadline).lineLimit(2)
        }.padding(.horizontal, 16).padding(.vertical, 6).frame(minHeight: 50).contentShape(Rectangle())
    }
    private var updown: some View { Image(systemName: "chevron.up.chevron.down").font(PhoneIcon.disclosure).foregroundStyle(PhoneTheme.muted) }
    private var projectName: String {
        guard let id = choice.workspaceId else { return "不用项目" }
        return catalog["workspaces"].array.first { $0["id"].string == id }?["name"].string ?? id
    }
    private var projectRow: some View {
        Menu {
            ForEach(PhoneStart.projects(catalog)) { project in
                Button { choice.workspaceId = project.id } label: { menuLabel(project.name, line: nil, on: project.id == choice.workspaceId) }
            }
            if PhoneStart.acceptsChat(catalog, harnessId: choice.harnessId) {
                Button { choice.workspaceId = nil } label: { menuLabel("不用项目", line: "只对话", on: choice.workspaceId == nil) }
            }
        } label: { row("项目") { HStack(spacing: 6) { Image(systemName: "folder").font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted); Text(projectName).foregroundStyle(PhoneTheme.ink2); updown } } }
    }
    private func changeHarness(_ id: String?) {
        guard choice.harnessId != id else { return }
        choice.harnessId = id
        choice.model = fork == nil
            ? PhoneStart.newSessionModel(catalog, harnessId: id, workspaceId: choice.workspaceId)
            : PhoneStart.defaultModel(catalog, harnessId: id)
        picked = nil
    }
    private var engineRow: some View {
        Menu {
            Picker("Harness", selection: Binding(get: { choice.harnessId }, set: changeHarness)) {
                // Accounts of one preset are one row; the account is chosen on the model page.
                ForEach(PhoneStart.engineMenu(catalog, current: choice.harnessId)) { engine in
                    let info = catalog["harnesses"].array.first { $0["id"].string == engine.id } ?? .null
                    Label { Text(engine.name) } icon: { EngineTile.menuImage(PhoneStart.mark(info), scheme: scheme) }
                        .tag(Optional(engine.id))
                }
            }
            .pickerStyle(.inline)
        } label: {
            row("Harness") {
                HStack(spacing: 6) {
                    if choice.harnessId != nil { EngineTile(mark: PhoneStart.mark(harness), size: 18); Text(PhoneStart.engineName(harness)).foregroundStyle(PhoneTheme.ink2) }
                    else { Text("没有可用的 Harness").foregroundStyle(PhoneTheme.muted) }
                    updown
                }
            }
        }
    }
    private var defaultExternalModelLabel: String {
        let option = harness["catalogue"]["options"].array.first { $0["category"].string == "model" }
        let current = option?["currentValue"].string
        let nativeDefault = PhoneStart.ownModels(harness).first { $0.value == current }?.name ?? "由 Harness 决定"
        if let fork {
            var base = choice; base.ownModel = nil
            let carried = fork.plan(catalog, source: source, choice: base)
            if let service = carried.forwarded { return service.providerName + " · " + service.model }
            return carried.pick(.model)?.name ?? nativeDefault
        }
        if let service = PhoneStart.newSessionModel(catalog, harnessId: choice.harnessId, workspaceId: choice.workspaceId) {
            return service.providerName + " · " + service.model
        }
        return nativeDefault
    }
    @ViewBuilder private var modelRow: some View {
        let name = PhoneStart.usesServices(harness) ? shownModel?.model ?? "还没有模型" : choice.ownModel?.name ?? defaultExternalModelLabel
        if canPickModel {
            Button { modelQuery = ""; modelPicker = true } label: {
                row("模型") {
                    HStack(spacing: 6) {
                        Text(name).foregroundStyle(PhoneTheme.ink2)
                        Image(systemName: "chevron.forward").font(PhoneIcon.disclosure).foregroundStyle(PhoneTheme.muted)
                    }
                }
            }.buttonStyle(.plain)
        } else {
            row("模型") { Text(name).foregroundStyle(PhoneTheme.muted) }
        }
    }
    @ViewBuilder private var thinkingRow: some View {
        let usesService = PhoneStart.usesServices(harness)
        let serviceEfforts = usesService ? PhoneStart.serviceThinking(catalog, model: shownModel) : []
        let native = !usesService && choice.model == nil && plan?.forwarded == nil
        let options = native ? PhoneStart.ownThinking(harness, model: nativeModel) : []
        let selected = options.first { $0.configId == choice.ownThinking?.configId && $0.value == choice.ownThinking?.value }
        let name = selected?.name ?? plan?.thinkingWords ?? "模型默认"
        if usesService, let activeModel = shownModel, !serviceEfforts.isEmpty {
            let currentEffort = activeModel.effort.flatMap { serviceEfforts.contains($0) ? $0 : nil }
            let effortLabel = currentEffort.map(PhoneStart.serviceThinkingLabel) ?? "模型默认"
            Menu {
                Button {
                    let next = activeModel.withEffort(nil)
                    choice.model = next
                    if fork != nil { picked = next }
                } label: { menuLabel("模型默认", line: nil, on: currentEffort == nil) }
                ForEach(serviceEfforts, id: \.self) { effort in
                    Button {
                        let next = activeModel.withEffort(effort)
                        choice.model = next
                        if fork != nil { picked = next }
                    } label: { menuLabel(PhoneStart.serviceThinkingLabel(effort), line: nil, on: currentEffort == effort) }
                }
            } label: {
                row("思考") { HStack(spacing: 6) { Text(effortLabel).foregroundStyle(PhoneTheme.ink2); updown } }
            }
        } else if !options.isEmpty {
            Menu {
                Button { choice.ownThinking = nil } label: {
                    menuLabel(fork == nil ? "模型默认" : "沿用分叉设置", line: nil, on: selected == nil)
                }
                OptionSections(picks: options, title: nil) { pick in
                    Button { choice.ownThinking = pick } label: { menuLabel(pick.name, line: nil, on: selected == pick) }
                }
            } label: {
                row("思考") { HStack(spacing: 6) { Text(name).foregroundStyle(PhoneTheme.ink2); updown } }
            }
        } else if native, let id = choice.harnessId, let value = PhoneStart.unreadThinkingModel(harness, model: nativeModel), model.canRun {
            Button {
                let host = model.generation
                Task {
                    do { try await model.refreshHarnessModels(id, automatic: false, selectedModel: value) }
                    catch {
                        if model.generation == host, choice.harnessId == id, nativeModel?.value == value,
                           !(error is CancellationError), (error as? NativeFailure) != .declined { model.report(error) }
                    }
                }
            } label: {
                row("思考") {
                    if harness["catalogueRead"]["running"].bool { ProgressView().accessibilityLabel("正在读取思考档位") }
                    else { Text(model.hasContentWindow ? "读取档位" : "解锁并读取档位").foregroundStyle(PhoneTheme.accent) }
                }
            }.buttonStyle(.plain).disabled(harness["catalogueRead"]["running"].bool)
        } else {
            row("思考") { Text(name).foregroundStyle(plan?.thinkingWords == nil ? PhoneTheme.muted : PhoneTheme.ink2) }
        }
    }
    @ViewBuilder private var permissionRow: some View {
        let view = permission
        let face = HStack(spacing: 6) {
            Image(systemName: view.amber ? "exclamationmark.shield" : "shield").font(PhoneIcon.leading)
            Text(view.label)
        }.foregroundStyle(view.amber ? PhoneTheme.amber : view.control == nil ? PhoneTheme.muted : PhoneTheme.ink2)
        if let control = view.control {
            Menu {
                let main = control.rows.filter { !$0.more }, more = control.rows.filter(\.more)
                OptionSections(rows: main, title: view.ownSetting ?? "", prefixed: view.ownSetting != nil) { permissionItem($0, view: view) }
                if !more.isEmpty { Menu("更多") { OptionSections(rows: more, title: nil) { permissionItem($0, view: view) } } }
            } label: { row("权限") { HStack(spacing: 6) { face; updown } } }
                .accessibilityLabel("权限 · " + view.label)
        } else {
            row("权限") { face }
        }
    }
    private func permissionItem(_ item: PhoneConfigRow, view: PhoneStartPermission) -> some View {
        // A mode the Harness's own policy forbids stays listed with its reason; keep available options concise.
        let reason = item.current ? nil : view.unavailable[item.value]
        return Button { choice.permission = item.value } label: {
            menuLabel(item.name, line: reason, on: item.current)
        }.disabled(reason != nil)
    }
    @ViewBuilder private func menuLabel(_ name: String, line: String?, on: Bool) -> some View {
        if on { Label(line.map { name + " · " + $0 } ?? name, systemImage: "checkmark") }
        else { Text(line.map { name + " · " + $0 } ?? name) }
    }

    @ViewBuilder private func sheetPendingActions(_ pending: NativePendingWrite) -> some View {
        if pending.teamRound == nil {
            Button("重试这次提交") {
                Task {
                    if PhoneHistory.isImport(pending) {
                        await model.retryPending(pending)
                        if model.pending.isEmpty { dismiss() }
                    } else if await model.submit(pending), model.pending.isEmpty {
                        dismiss()
                    }
                }
            }
            .buttonStyle(PhoneChipStyle(.amber)).disabled(model.busy || !model.transportReady)
        }
        if PhonePending.prompt(pending) != nil, PhonePending.kind(pending) == .start {
            Button("放弃这次提交") {
                Task { if case let .text(back, _) = await model.abandonPrompt(pending) { prompt = PhonePending.joined(prompt, back) } }
            }.buttonStyle(PhoneChipStyle()).disabled(model.busy)
            InfoHint(text: PromptComposer.abandonStartHint)
        }
    }
}

struct HarnessModelList: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let harnessId: String
    let initialQuery: String
    let selected: PhoneConfigPick?
    @Binding var folded: Set<String>
    let defaultLabel: String
    let chooseAccount: (String) -> Void
    let choose: (PhoneConfigPick?) -> Void
    @State private var query = ""
    @State private var attempt = 0
    @State private var reading = false
    @State private var failed = false
    private var harness: NativeJSON { model.engineInfo(harnessId) }
    private var models: [PhoneConfigPick] { PhoneStart.ownModels(harness) }
    private var catalogueRead: NativeJSON { harness["catalogueRead"] }
    private var isReading: Bool { reading || catalogueRead["running"].bool }
    var body: some View {
        let matching = models.filter { PhoneOptionGroups.matches(query, $0.name + " " + $0.value, $0.group) }
        let groups = PhoneOptionGroups.of(matching)
        // Values without a heading stay with 默认; the Harness's own headings follow, each a section of the same list.
        let plain = groups.first?.title == nil ? groups.first?.rows ?? [] : []
        let headed = groups.first?.title == nil ? groups.dropFirst() : groups[...]
        let accounts = model.snapshot["catalog"]["harnesses"].array.filter {
            harness["presetId"].string != nil && $0["presetId"] == harness["presetId"] && $0["status"].string == "ready" && $0["offer"] == .null
        }
        List {
            if accounts.count > 1, accounts.contains(where: { $0["account"].bool }) {
                Picker("账号", selection: Binding(get: { harnessId }, set: chooseAccount)) {
                    ForEach(accounts, id: \.id) { account in Text(PhoneStart.engineName(account)).tag(account.id) }
                }
            }
            let key = ModelGroupHeading.key(harness: harnessId)
            // With several accounts the account row already names this group, so it stays open without a heading.
            let titled = accounts.count <= 1
            let open = !titled || !query.isEmpty || !folded.contains(key)
            // A search that finds only values under a heading needs no empty section over them.
            if query.isEmpty || !plain.isEmpty || headed.isEmpty {
                Section {
                    if open {
                        if query.isEmpty { option("默认 · " + defaultLabel, pick: nil) }
                        ForEach(plain) { pick in option(pick.name, pick: pick) }
                        if matching.isEmpty && !isReading {
                            Text(query.isEmpty ? "还没有可选模型" : "没有匹配的模型").foregroundStyle(PhoneTheme.muted)
                        }
                    }
                } header: {
                    if titled {
                        ModelGroupHeading(title: PhoneStart.engineName(harness), count: matching.count + (query.isEmpty ? 1 : 0), folded: !open,
                            holdsChoice: true, filtering: !query.isEmpty) { folded.formSymmetricDifference([key]) }
                    }
                }
            }
            if open {
                ForEach(headed) { group in
                    Section {
                        ForEach(group.rows) { pick in option(pick.name, pick: pick) }
                    } header: { if let title = group.title { Text(title).textCase(nil) } }
                }
            }
            if catalogueRead != .null, model.canRun {
                Section {
                    if isReading { ProgressView("正在读取模型") }
                    else { Button(model.hasContentWindow ? "刷新模型列表" : "解锁并刷新模型") { attempt += 1 } }
                } footer: {
                    if failed || catalogueRead["last"]["ok"] == .bool(false) {
                        Text(catalogueRead["last"]["loginRequired"].bool ? "请先在 Mac 上登录这个账号。" : "读取失败，可重试。")
                    }
                }
            }
        }
        .navigationTitle("模型").navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索模型")
        // The group holding the current choice opens with the page; any other stays as it was left.
        .onAppear { query = initialQuery; folded.remove(ModelGroupHeading.key(harness: harnessId)) }
        .task(id: attempt) {
            let automatic = attempt == 0
            guard model.canRun, catalogueRead != .null, !catalogueRead["running"].bool else { return }
            if automatic {
                guard model.hasContentWindow, catalogueRead["when"].string == "select",
                      harness["catalogue"] == .null, catalogueRead["last"] == .null else { return }
            }
            reading = true; failed = false
            defer { reading = false }
            do { try await model.refreshHarnessModels(harnessId, automatic: automatic) }
            catch { if !Task.isCancelled, (error as? NativeFailure) != .declined { failed = true } }
        }
    }
    private func option(_ name: String, pick: PhoneConfigPick?) -> some View {
        Button { choose(pick); dismiss() } label: {
            HStack {
                Text(name).foregroundStyle(PhoneTheme.ink)
                Spacer()
                if selected?.value == pick?.value { Image(systemName: "checkmark").foregroundStyle(PhoneTheme.accent) }
            }
        }
    }
}

struct ModelList: View {
    @Environment(\.dismiss) private var dismiss
    let models: [PhoneModelChoice]
    @Binding var chosen: PhoneModelChoice?
    @State private var query: String
    /** Folded groups for a list that is its own sheet; a page pushed in a sheet keeps them in the sheet instead. */
    @State private var ownFolded: Set<String> = []
    private let sheetFolded: Binding<Set<String>>?
    private var folded: Binding<Set<String>> { sheetFolded ?? $ownFolded }
    init(models: [PhoneModelChoice], chosen: Binding<PhoneModelChoice?>, initialQuery: String = "", folded: Binding<Set<String>>? = nil) {
        self.models = models; _chosen = chosen; _query = State(initialValue: initialQuery); sheetFolded = folded
    }
    var body: some View {
        let filtered = models.filter { query.isEmpty || ($0.model + " " + $0.providerName).localizedCaseInsensitiveContains(query) }
        let providers = Array(Dictionary(grouping: filtered, by: \.providerId).values).sorted { ($0.first?.providerName ?? "") < ($1.first?.providerName ?? "") }
        List {
            if providers.isEmpty { Text("没有匹配的模型").foregroundStyle(PhoneTheme.muted) }
            ForEach(providers, id: \.first?.providerId) { group in
                let key = ModelGroupHeading.key(provider: group.first?.providerId ?? "")
                // Search shows every match; the folds come back once it is cleared.
                let open = !query.isEmpty || !folded.wrappedValue.contains(key)
                Section {
                    if open {
                        ForEach(group) { item in
                            Button { chosen = item; dismiss() } label: {
                                HStack {
                                    Text(item.model).scaledFont(15, relativeTo: .subheadline).foregroundStyle(PhoneTheme.ink)
                                    Spacer()
                                    if item.sameModel(as: chosen) { Image(systemName: "checkmark").foregroundStyle(PhoneTheme.accent) }
                                }
                            }
                        }
                    }
                } header: {
                    ModelGroupHeading(title: group.first?.providerName ?? "", count: group.count, folded: !open,
                        holdsChoice: group.contains { $0.sameModel(as: chosen) }, filtering: !query.isEmpty) { folded.wrappedValue.formSymmetricDifference([key]) }
                }
            }
        }.navigationTitle("模型").navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索模型")
            .onAppear { if let chosen { folded.wrappedValue.remove(ModelGroupHeading.key(provider: chosen.providerId)) } }
    }
}

/** A model group's title that folds it: the count, and a check when the choice is inside, say what it holds while folded. */
struct ModelGroupHeading: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection
    let title: String
    let count: Int
    let folded: Bool
    let holdsChoice: Bool
    let filtering: Bool
    let toggle: () -> Void
    static func key(provider: String) -> String { "provider\u{0}" + provider }
    static func key(harness: String) -> String { "harness\u{0}" + harness }
    var body: some View {
        let label = HStack(spacing: 7) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink).lineLimit(2)
            if folded {
                Text(count, format: .number).font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.faint)
                if holdsChoice { Image(systemName: "checkmark").font(PhoneIcon.mark).foregroundStyle(PhoneTheme.ink).accessibilityHidden(true) }
            }
            Spacer(minLength: 4)
            if !filtering {
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.faint).frame(width: 12)
                    .rotationEffect(.degrees(folded ? (layoutDirection == .rightToLeft ? 90 : -90) : 0))
                    .accessibilityHidden(true)
            }
        }.textCase(nil).frame(minHeight: 44).contentShape(Rectangle())
        if filtering {
            label.accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
        } else {
            Button { withAnimation(PhoneMotion.moving(.panel, reduce: reduceMotion)) { toggle() } } label: { label }
                .buttonStyle(.plain)
                .accessibilityLabel(title)
                .accessibilityAddTraits(.isHeader)
                .accessibilityValue("\(count) 个模型，" + (folded ? "已折叠" : "已展开") + (folded && holdsChoice ? "，含当前模型" : ""))
                .accessibilityHint(folded ? "展开模型" : "折叠模型")
        }
    }
}

extension View {
    /**
     * A sheet's confirm in its navigation bar, drawn by the bar: the primary ink when it can go, the bar's own quiet glass
     * with muted words when it cannot, at the height of the close button beside it.
     */
    @ViewBuilder func toolbarConfirm(enabled: Bool) -> some View {
        if #available(iOS 26.0, *) {
            if enabled {
                self.buttonStyle(.glassProminent).tint(PhoneTheme.ink).foregroundStyle(PhoneTheme.canvas).fontWeight(.semibold)
            } else {
                self.foregroundStyle(PhoneTheme.faint).fontWeight(.semibold).disabled(true)
            }
        } else {
            self.tint(PhoneTheme.ink).fontWeight(.semibold).disabled(!enabled)
        }
    }
}

/** What 接入已有会话 lists from, taken when it opens. */
struct HistoryScope: Identifiable {
    let project: NativeJSON
    let sources: [PhoneHistorySource]
    var id: String { project["id"].string ?? "" }
    init?(_ snapshot: NativeJSON, workspaceId: String?) {
        guard case let .open(sources) = PhoneHistory.entry(snapshot, workspaceId: workspaceId),
              let project = snapshot["catalog"]["workspaces"].array.first(where: { $0["id"].string == workspaceId }) else { return nil }
        self.project = project; self.sources = sources
    }
}
