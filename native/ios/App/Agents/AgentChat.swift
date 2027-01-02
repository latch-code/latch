import LatchNativeCore
import SwiftUI
import UIKit

/** The Agent a conversation frames, and what its header does. */
struct AgentFrame {
    let owner: String
    let mentions: AgentMentionSession
    let batches: AgentBatchPage
    let entry: PhoneAgentEntry
    var larkTopic: PhoneSourceReply.Conversation? = nil
    var viewMode: AgentViewMode = .chat
    var needsYouCount: Int = 0
    var toggleViewMode: (() -> Void)? = nil
    let openProfile: () -> Void
    let openTopic: (String) -> Void
}

/** The Agent's profile button sits between Back and the conversation actions, paired with the 对话 | 主页 switch. */
struct AgentFrameItems: ToolbarContent {
    let frame: AgentFrame
    /** The open topic's summary; null on a new topic. */
    let topic: NativeJSON
    var compact = false
    var body: some ToolbarContent {
        if #available(iOS 26, *) {
            ToolbarItem(placement: .principal) { AgentFrameTitle(frame: frame, topic: topic, compact: compact) }.sharedBackgroundVisibility(.hidden)
        } else {
            ToolbarItem(placement: .principal) { AgentFrameTitle(frame: frame, topic: topic, compact: compact) }
        }
        if let toggle = frame.toggleViewMode {
            ToolbarItem(placement: .topBarTrailing) {
                AgentModeSwitchButton(
                    viewMode: frame.viewMode,
                    needsYouCount: frame.needsYouCount,
                    compact: compact,
                    toggle: toggle
                )
            }
        }
    }
}

private struct AgentModeSwitchButton: View {
    let viewMode: AgentViewMode
    let needsYouCount: Int
    let compact: Bool
    let toggle: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let isHome = viewMode == .home
        let showAmberBadge = !isHome && needsYouCount > 0
        Button(action: toggle) {
            HStack(spacing: compact ? 4 : 5) {
                Image(systemName: isHome ? "bubble.left" : "rectangle.grid.1x2")
                    .font(.caption.weight(.semibold))
                    // The same mark as on the tab: something waits there. How many is said on 主页, and to VoiceOver.
                    .overlay(alignment: .topTrailing) {
                        if showAmberBadge {
                            Circle().fill(PhoneTheme.amberIcon).frame(width: 7, height: 7).offset(x: 4, y: -4)
                        }
                    }
                // With larger text on a phone the name needs this room more; the symbol and its spoken name stay.
                if !compact || typeSize < .xxLarge {
                    Text(isHome ? "对话" : "主页")
                        .font((compact ? Font.caption : Font.footnote).weight(.semibold))
                        .lineLimit(1)
                }
            }
            .foregroundStyle(PhoneTheme.ink)
            .padding(.horizontal, compact ? 8 : 10)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // The title takes what is left; the bar must not squeeze this out of its own glass for it.
        .fixedSize()
        .accessibilityLabel(isHome ? "切到对话" : (showAmberBadge ? "切到主页，\(needsYouCount) 项需要处理" : "切到主页"))
    }
}

private struct AgentFrameTitle: View {
    @EnvironmentObject private var model: PhoneModel
    let frame: AgentFrame
    let topic: NativeJSON
    let compact: Bool
    var body: some View {
        let entry = frame.entry
        let source = frame.viewMode == .chat ? frame.larkTopic : nil
        let doing = model.connected ? PhoneHelperSpeech.activity(topic) : nil
        let face: PhoneAgentFace = doing == nil ? entry.face : topic["live"]["activity"].string == "approval" ? .waiting : .running
        let words = model.connected ? (doing ?? (topic == .null ? entry.face.words : nil)) : nil
        AgentBarTitle(
            name: PhoneConversation.visible(source?.title ?? entry.name),
            state: words.map { AgentBarState(words: $0, face: face) },
            detail: detail(source),
            compact: compact,
            spoken: (source.map { PhoneConversation.visible($0.title) + "，" + ($0.kindWords ?? "飞书") + "，" } ?? "")
                + PhoneConversation.visible(entry.name) + "的资料与设置",
            action: frame.openProfile
        ) { AgentFace(avatar: entry.avatar, size: compact ? 28 : 30, face: face) }
    }

    private func detail(_ source: PhoneSourceReply.Conversation?) -> String {
        if frame.viewMode == .home { return "主页" }
        if let source { return (source.kindWords ?? "飞书") + " · " + PhoneConversation.visible(frame.entry.name) }
        guard let title = topic["title"].string, !title.isEmpty else { return "对话" }
        return PhoneConversation.visible(title)
    }
}

/** What an Agent or a room is doing now, said before the rest of the title's second line. */
struct AgentBarState {
    let words: String
    let face: PhoneAgentFace
    var tint: Color {
        switch face {
        case .waiting: PhoneTheme.amber
        case .failed: PhoneTheme.red
        case .running, .idle, .resting: PhoneTheme.ink2
        }
    }
}

/**
 * The title of an Agent's page and of a room: a picture, the name, and one line with its state and what is open. It has
 * all the room between Back and the actions and starts at its leading edge, so a word that comes and goes, or the other
 * page's shorter actions, moves nothing.
 */
struct AgentBarTitle<Picture: View>: View {
    let name: String
    let state: AgentBarState?
    let detail: String?
    let compact: Bool
    let spoken: String
    let action: () -> Void
    @ViewBuilder let picture: Picture

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                picture
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 4) {
                        Text(name).font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                        Image(systemName: "chevron.forward").font(PhoneIcon.mark).foregroundStyle(PhoneTheme.muted).fixedSize()
                    }
                    HStack(spacing: 4) {
                        if let state {
                            Text(state.words).fontWeight(.medium).foregroundStyle(state.tint).lineLimit(1).layoutPriority(1)
                            if detail != nil { Text(verbatim: "·").foregroundStyle(PhoneTheme.muted).layoutPriority(1) }
                        }
                        if let detail { Text(detail).foregroundStyle(PhoneTheme.muted).lineLimit(1) }
                    }
                    .font(.caption)
                }
            }
        }
        .buttonStyle(AgentProfileButtonStyle(horizontalPadding: compact ? 4 : 10))
        .accessibilityLabel(spoken)
        .accessibilityValue(state?.words ?? "")
        // It asks for more than there is, so the bar gives it all that is left; its pages use the role that starts it there.
        .frame(idealWidth: 1200, maxWidth: .infinity, alignment: .leading)
    }
}

private struct AgentProfileButtonStyle: ButtonStyle {
    let horizontalPadding: CGFloat
    @Environment(\.isEnabled) private var enabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    func makeBody(configuration: Configuration) -> some View {
        let shape = Capsule()
        let pressMotion = PhoneMotion.fading(.micro, reduce: reduceMotion)
        configuration.label
            .padding(.horizontal, horizontalPadding).frame(minHeight: 44)
            .background {
                shape
                    .fill(PhoneTheme.selectedRow)
                    .animation(pressMotion) { fill in
                        fill.opacity(configuration.isPressed ? 1 : 0)
                    }
                    .allowsHitTesting(false)
            }
            .contentShape(.interaction, Rectangle())
            .contentShape(.hoverEffect, shape)
            .hoverEffect(.highlight)
            .animation(pressMotion) { view in
                view.scaleEffect(configuration.isPressed && enabled && !reduceMotion ? 0.985 : 1)
            }
            .stripButtonReleaseTransaction(isPressed: configuration.isPressed)
    }
}

struct AgentDraftDestination: Equatable {
    let owner: String
    let session: String?
}

extension PhoneModel {
    func openAgentDraft(owner: String, session: String?) {
        if selectedRoomId != nil { selectedRoomId = nil }
        agentPath = [owner]
        agentDraftDestination = AgentDraftDestination(owner: owner, session: session)
        tab = .agents
    }
}

/** Only the Host-selected session receives new messages. Older segments are folded into its read-only history. */
struct AgentChat: View {
    @EnvironmentObject private var model: PhoneModel
    let id: String
    @StateObject private var mentions = AgentMentionSession()
    @State private var picked: String?
    @State private var firstPage = false
    @State private var profile = false
    @State private var requestedProfilePart: AgentProfileSheet.Part?
    @State private var viewMode: AgentViewMode = .chat
    /** 主页 is mounted from its first visit on, so it keeps its place under the conversation. */
    @State private var homeVisited = false
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.larkInbox) private var larkInbox
    private var larkGroup: PhoneSourceReply.ConversationGroup? {
        guard let shown else { return nil }
        return larkInbox.first { $0.latest.owner == id && $0.topics.contains { $0.id == shown } }
    }
    private var tasks: [NativeJSON] { model.snapshot["tasks"].array }
    private var dashboard: PhoneAgentsDashboard { model.agentsDashboard() }
    private var workbenchSlice: PhoneAgentWorkbenchSlice? { dashboard.workbenches[id] }
    private var entry: PhoneAgentEntry? {
        workbenchSlice?.entry ?? PhoneAgents.entry(model.snapshot, id: id, windowOpen: model.verifiedUntil != nil)
    }
    /** Consumes `agentTopicToOpen` on Frame 0 so tapping a Feishu or waiting topic never flashes NewTopicView or personalChat first. */
    private var incomingTopicTarget: String? {
        guard let target = model.agentTopicToOpen,
              model.agentPath.first == id,
              PhoneAgentChat.home(tasks, session: target, owner: id) == .agents else { return nil }
        return target
    }
    private var shown: String? {
        if let incomingTopicTarget { return incomingTopicTarget }
        if let picked { return picked }
        if firstPage || model.pending.contains(where: { PhonePending.kind($0) == .topic(owner: id) }) { return nil }
        return PhoneAgentChat.session(model.snapshot, owner: id)
    }
    var body: some View {
        Group {
            switch model.agentAccess {
            case .loading: LoadingAgents()
            case .locked: LockedAgents()
            case .confirming: ConfirmingAgents()
            case .closed: ClosedAgents()
            case .hidden where !model.connected: AgentsAway()
            default:
                if let entry { chat(entry) }
                else {
                    PhoneStateView(title: "找不到这个 Agent", symbol: "person.crop.circle.badge.questionmark", action: ("回到列表", { model.agentPath = [] }))
                }
            }
        }
        .background(PhoneTheme.canvas)
        .task(id: [id, model.privateSnapshot.epoch.uuidString, String(model.agentAccess == .ready), String(model.connected),
            model.tab.rawValue, String(viewMode == .chat), String(mentions.revision), String(model.snapshot["catalog"]["features"]["agentMentions"].bool)]) {
            guard viewMode == .chat else { return }
            await mentions.observe(model, owner: id)
        }
        .task(id: [id, shown ?? "", model.sessionId ?? "", model.privateSnapshot.epoch.uuidString, model.generation.uuidString,
            String(model.agentAccess == .ready), String(model.connected), model.tab.rawValue, String(viewMode == .chat), String(mentions.batchRevision),
            String(model.snapshot["catalog"]["features"]["agentBatches"].bool), String(model.detail["questions"].array.count)]) {
            guard viewMode == .chat else { return }
            await mentions.observeBatches(model, owner: id, session: shown)
        }
        .navigationDestination(item: $mentions.visit) { visit in
            AgentMentionVisitPage(consultation: mentions, visit: visit)
        }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in mentions.visit = nil; mentions.rows = []; mentions.readError = nil; mentions.batchPage = .init() }
        .safeAreaInset(edge: .top, spacing: 0) {
            if viewMode == .chat {
                VStack(spacing: 0) {
                    if let entry, model.agentAccess == .ready, entry.destination != .local {
                        AgentWorkComputer(entry: entry)
                            .padding(.horizontal, 16).padding(.vertical, 7)
                            .background(PhoneTheme.canvas)
                            .overlay(alignment: .bottom) { Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider) }
                    } else if let entry, model.agentAccess == .ready {
                        let detail = shown != nil && model.detail["summary"]["id"].string == shown ? model.detail : .null
                        // The list already names the chat's own Harness, which its Agent may have left since.
                        let listed = shown.map { model.summary(of: $0) } ?? .null
                        let harness = model.engineInfo(detail["summary"]["harnessId"].string ?? listed["harnessId"].string ?? entry.harnessId)
                        if harness["level"].string == "L3" {
                            HelperPermissionLine(name: entry.name, note: PhoneHelperSpeech.permission(detail, harness: harness))
                                .padding(.horizontal, 16).padding(.vertical, 5)
                                .background(PhoneTheme.canvas)
                                .overlay(alignment: .bottom) { Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider) }
                        } else if PhoneAgentChat.isCurrent(model.snapshot, task: detail == .null ? listed : detail["summary"]) {
                            let controls = PhoneSessionConfig.controls(detail, harness: harness).filter { $0.kind == .permission }
                            // Every built-in session with tools has a level, so its row keeps its place while the body is read.
                            let reading = model.connected && shown.map {
                                model.isLoadingSession($0) || (model.verifiedUntil != nil && model.detailFailed != $0)
                            } == true
                            let awaited = detail == .null && reading
                                && listed["harnessId"].string == "standard" && listed["mode"].string != "chat"
                            let follows = shown != nil && shown == PhoneAgentChat.session(model.snapshot, owner: id)
                                && model.transportReady && model.hasContentWindow && PhoneSessionFollows.permitted(model.snapshot, owner: id)
                            if !controls.isEmpty || awaited || follows {
                                HStack {
                                    ConfigChips(controls: controls, chip: { AnyView($0.font(PhoneTheme.caption).frame(minHeight: 44).contentShape(Rectangle())) })
                                        .disabled(!model.canRun)
                                    Spacer(minLength: 0)
                                    if follows, let shown { AgentFollowButton(owner: id, chat: shown) }
                                }
                                .frame(minHeight: 44)
                                .padding(.horizontal, 16)
                                .background(PhoneTheme.canvas)
                                .overlay(alignment: .bottom) { Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider) }
                            }
                        }
                    }
                    if model.agentAccess == .ready, let shown,
                       let slice = workbenchSlice,
                       slice.personalSessionId != shown {
                        nonPrimaryTopicBar(currentId: shown, slice: slice)
                            .overlay(alignment: .bottom) { Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider) }
                    }
                }
            }
        }
        // A pushed conversation on a phone needs the room, a new topic as much as a topic.
        .syncTabBar(hidden: width == .compact)
        .sheet(isPresented: $profile, onDismiss: { requestedProfilePart = nil }) {
            AgentProfileSheet(
                id: id,
                initialPart: requestedProfilePart,
                openWorkbench: viewMode == .home ? nil : {
                    profile = false
                    show(.home)
                },
                openTopic: { topic in
                    profile = false
                    show(.chat)
                    reach(topic)
                }
            )
            .presentationCornerRadius(28)
        }
        // The topic shown is the one this page keeps open; a topic opened elsewhere meanwhile is replaced when it shows again.
        .task(id: [
            shown ?? "",
            model.verifiedUntil == nil ? "closed" : "open",
            mentions.visit == nil ? "source" : "visit",
            model.tab.rawValue,
            String(model.agentAccess == .ready),
            String(model.connected),
            model.generation.uuidString,
        ]) {
            if mentions.visit == nil { await follow() }
        }
        .onChange(of: model.tab == .agents ? model.agentDraftDestination : nil, initial: true) { _, target in
            guard let target, target.owner == id, model.tab == .agents, model.agentPath.first == id,
                  PhoneAgentChat.session(model.snapshot, owner: id) == target.session else { return }
            picked = nil; firstPage = false; profile = false; mentions.visit = nil; show(.chat, closingHome: true)
            model.agentDraftDestination = nil
        }
        .onChange(of: model.agentInitialMode?.token, initial: true) { old, token in
            guard let initial = model.agentInitialMode, initial.owner == id else { return }
            if model.agentTopicToOpen == nil {
                picked = nil
                firstPage = false
            }
            mentions.visit = nil
            // `old == token` only on the page's first pass: it opens on its mode, with no fade during the push.
            show(initial.mode, animated: old != token, closingHome: true)
            if let part = initial.profilePart {
                requestedProfilePart = part
                profile = true
            } else {
                profile = false
                requestedProfilePart = nil
            }
            model.agentInitialMode = nil
        }
        .onChange(of: model.agentTopicToOpen, initial: true) { _, target in
            consumePendingTopic(target)
        }
        .onChange(of: model.snapshotVersion) { _, _ in
            if let target = model.agentTopicToOpen { consumePendingTopic(target) }
        }
        .task(id: [id, PhoneProposals.signature(model.snapshot, owner: id), model.verifiedUntil == nil ? "closed" : "open"]) { await model.loadProposals(id) }
        .onChange(of: model.verifiedUntil == nil) { _, closed in if closed { profile = false; show(.chat); homeVisited = false } }
        #if LATCH_SCREENS
        .onAppear { if ScreensStage.profile { profile = true } }
        #endif
    }
    /**
     * The one place that changes `viewMode`, so every route fades as the switch does. `closingHome` is for links from
     * outside this page: what 主页 has open, a sheet or a pushed run log, closes with it.
     */
    private func show(_ mode: AgentViewMode, animated: Bool = true, closingHome: Bool = false) {
        guard viewMode != mode else { return }
        withAnimation(animated ? PhoneMotion.fading(.enter, reduce: reduceMotion) : nil) {
            viewMode = mode
            if mode == .home { homeVisited = true } else if closingHome { homeVisited = false }
        }
    }
    private func consumePendingTopic(_ target: String?) {
        guard let target, model.agentPath.first == id,
              PhoneAgentChat.home(tasks, session: target, owner: id) == .agents else { return }
        picked = target == PhoneAgentChat.session(model.snapshot, owner: id) ? nil : target
        firstPage = false
        profile = false
        show(.chat, closingHome: true)
        model.agentTopicToOpen = nil
    }
    /**
     * Opens a session from this page: one of this Agent's own stays in its conversation; any other (a run of 通用's schedule
     * names no Agent and is Code's) opens in Code, as the web's `choose` does.
     */
    private func reach(_ session: String) {
        if PhoneAgentChat.home(tasks, session: session, owner: id) == .agents {
            show(.chat)
            if session == PhoneAgentChat.session(model.snapshot, owner: id) {
                picked = nil
                firstPage = false
            } else {
                picked = session
            }
            return
        }
        Task { model.tab = .code; await model.openSession(session) }
    }
    private func follow() async {
        guard model.tab == .agents, model.agentAccess == .ready else { return }
        if let shown {
            if model.needsOpenSession(shown) { await model.openSession(shown) }
            guard !Task.isCancelled, model.tab == .agents, model.agentAccess == .ready else { return }
            model.warmAgentIfNeeded(owner: id, sessionId: shown)
        } else if model.sessionId != nil { model.closeSession() }
    }
    @ViewBuilder private func nonPrimaryTopicBar(currentId: String, slice: PhoneAgentWorkbenchSlice) -> some View {
        let currentItem = slice.openTopics.first { $0.id == currentId }
        let group = larkGroup
        HStack(spacing: 8) {
            if let group, group.topics.count > 1 {
                Menu {
                    ForEach(group.topics) { topic in
                        Button {
                            guard PhoneSourceReply.visibleSession(model.snapshot, session: topic.id) else { return }
                            reach(topic.id)
                        } label: {
                            let label = PhoneConversation.visible(String(topic.preview.prefix(48))) + " · " + PhoneTime.relative(topic.received, now: model.hostNow())
                            if topic.id == currentId { Label(label, systemImage: "checkmark") }
                            else if model.unreadLarkTopic(topic) { Label("未读 · " + label, systemImage: "circle.fill") }
                            else { Text(verbatim: label) }
                            if topic.draftCount > 0 { Text("\(topic.draftCount) 条待审") }
                            if topic.unknownCount > 0 { Text("\(topic.unknownCount) 条送达待核对") }
                        }
                    }
                } label: {
                    Label("切换话题（\(group.topics.count)）", systemImage: "text.bubble")
                        .font(PhoneTheme.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink2)
                        .frame(minHeight: 44)
                }
            } else {
                Text(group == nil ? (currentItem?.kind.words ?? "历史话题") : "飞书对话")
                    .font(PhoneTheme.caption.weight(.medium))
                    .foregroundStyle(PhoneTheme.muted)
            }
            Spacer(minLength: 6)
            if group == nil && slice.openTopics.count > 1 {
                Menu {
                    if let personal = slice.personalSessionId {
                        Button {
                            picked = nil; firstPage = false
                            if model.needsOpenSession(personal) { Task { await model.openSession(personal) } }
                        } label: {
                            Label("固定聊天", systemImage: "bubble.left")
                        }
                    } else if slice.entry.destination == .local && slice.entry.available && model.canRun {
                        Button {
                            picked = nil; firstPage = true
                        } label: {
                            Label("开始固定聊天", systemImage: "plus.bubble")
                        }
                    }
                    Divider()
                    ForEach(slice.openTopics.prefix(12)) { topic in
                        Button {
                            reach(topic.id)
                        } label: {
                            let label = PhoneConversation.visible(topic.title) + " · " + topic.kind.words
                            if topic.id == currentId { Label(label, systemImage: "checkmark") }
                            else { Text(label) }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text("切换话题")
                        Image(systemName: "chevron.up.chevron.down").font(PhoneIcon.mark)
                    }
                    .font(PhoneTheme.caption.weight(.medium))
                    .foregroundStyle(PhoneTheme.ink2)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
            }
            if let personal = slice.personalSessionId {
                Button {
                    picked = nil; firstPage = false
                    if model.needsOpenSession(personal) { Task { await model.openSession(personal) } }
                } label: {
                    Text("回固定聊天")
                }
                .buttonStyle(PhoneChipStyle())
            } else if slice.entry.destination == .local && slice.entry.available && model.canRun {
                Button {
                    picked = nil; firstPage = true
                } label: {
                    Text("开始固定聊天")
                }
                .buttonStyle(PhoneChipStyle())
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 4)
        .background(PhoneTheme.canvas)
    }
    @ViewBuilder private func chat(_ entry: PhoneAgentEntry) -> some View {
        let needsCount = workbenchSlice?.needsYouCount ?? 0
        let frame = AgentFrame(
            owner: id,
            mentions: mentions,
            batches: mentions.batchPage,
            entry: entry,
            larkTopic: larkGroup?.topics.first { $0.id == shown },
            viewMode: viewMode,
            needsYouCount: needsCount,
            toggleViewMode: {
                PhoneKeyboard.dismiss()
                show(viewMode == .chat ? .home : .chat)
            },
            openProfile: { requestedProfilePart = nil; profile = true },
            openTopic: { reach($0) }
        )
        ZStack {
            Group {
                if let shown {
                    AgentConversationPage(sessionId: shown, owner: id, frame: frame)
                } else if entry.destination != .local && !model.pending.contains(where: { PhonePending.topicOwner($0) == id }) {
                    Color.clear.navigationBarTitleDisplayMode(.inline).toolbar { AgentFrameItems(frame: frame, topic: .null, compact: width == .compact) }
                } else {
                    NewTopicView(frame: frame, started: { sessionId in
                        firstPage = false
                        picked = sessionId == PhoneAgentChat.session(model.snapshot, owner: id) ? nil : sessionId
                    }).onAppear { firstPage = true }
                }
            }
            .opacity(viewMode == .chat ? 1 : 0)
            .allowsHitTesting(viewMode == .chat)
            .accessibilityHidden(viewMode != .chat)

            if homeVisited {
                AgentWorkbenchView(
                    owner: id,
                    frame: frame,
                    switchToChat: { targetTopic in
                        if let targetTopic {
                            reach(targetTopic)
                        } else {
                            picked = nil
                            firstPage = false
                            show(.chat)
                        }
                    },
                    openProfilePart: { part in
                        requestedProfilePart = part
                        profile = true
                    },
                    fillDraftAndChat: { starterText in
                        let targetKey = PhoneAgentChat.session(model.snapshot, owner: id) ?? PhoneModel.topicTray(id)
                        model.addToDraft(starterText, session: targetKey)
                        picked = nil
                        firstPage = false
                        show(.chat)
                    }
                )
                .opacity(viewMode == .home ? 1 : 0)
                .allowsHitTesting(viewMode == .home)
                .accessibilityHidden(viewMode != .home)
            }
        }
        // Centred, the title would slide each time 主页 and 对话 change the room their actions leave.
        .toolbarRole(.editor)
    }
}

/** Keep the conversation mounted below its review, inside this Agent's stack. */
struct AgentConversationPage: View {
    @EnvironmentObject private var model: PhoneModel
    let sessionId: String
    let owner: String
    var frame: AgentFrame? = nil
    @State private var review: PhoneReviewTarget?

    private var canReview: Bool {
        model.tab == .agents && model.agentPath.first == owner && model.agentAccess == .ready
            && model.connected && model.hasContentWindow && model.sessionId == sessionId
            && PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: sessionId)
    }

    var body: some View {
        ConversationView(id: sessionId, frame: frame, openChanges: openChanges)
            .modifier(SourceReplyTopicEntry(session: sessionId))
            .navigationDestination(item: $review) { target in
                if target.sessionId == sessionId, canReview { ReviewView(target: target) }
            }
            .onChange(of: canReview) { _, allowed in if !allowed { review = nil } }
            .onChange(of: sessionId) { _, _ in review = nil }
            .onChange(of: model.privateSnapshot.epoch) { _, _ in review = nil }
    }

    private func openChanges() -> Bool {
        guard canReview else { return false }
        review = PhoneReviewTarget(sessionId: sessionId)
        return true
    }
}

/**
 * A new topic: the Agent's face, name and duty, and an input whose first message starts its session with `customAgentId`
 * (通用's `general`) on the Agent's current Harness, with a model and project chosen for this topic. A start whose result is
 * unknown keeps its request: 重试同一请求, or 放弃这次提交 to have the text back.
 */
private struct NewTopicView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    let frame: AgentFrame
    let started: (String) -> Void
    @State private var choice = PhoneStartChoice()
    @State private var prompt = ""
    @State private var sending = false
    @State private var sendingPrompt = ""
    @State private var sendingAttachments = 0
    @State private var focused = false
    @StateObject private var slash = SlashComposerState()
    @StateObject private var mentionState = MentionState()
    @StateObject private var dictation = LocalDictation()
    @State private var slashSpace: CGFloat = 198
    @State private var modelPicker = false
    @State private var modelQuery = ""
    @State private var autoTeamAgents: [String] = []
    @State private var openedHost: UUID?
    @State private var openedContent: UUID?
    @State private var delivered = false
    /** The picker the ＋ opened. */
    @State private var attachSource: AttachSource?
    @StateObject private var files = SessionFilePreview()
    private var attachKey: String { PhoneModel.topicTray(frame.owner) }
    /** Checked against this one topic's Harness, project and model, as the start will send them. */
    private var attachSelection: NativeJSON? {
        (try? model.topicFields(owner: frame.owner, agent: agent, choice: choice, prompt: "")).flatMap { PhoneAttachments.selection(startFields: $0) }
    }
    private var general: Bool { frame.owner == PhoneAgents.generalId }
    private var catalog: NativeJSON { model.snapshot["catalog"] }
    private var agent: NativeJSON { PhoneAgents.record(model.snapshot, id: frame.owner) }
    private var harness: NativeJSON { PhoneStart.harness(catalog, choice.harnessId) }
    private var slashContext: PhoneSlashContext {
        var value = PhoneSlashContext(bodyOpen: model.agentAccess == .ready && model.connected && model.verifiedUntil.map { $0 > Date() } == true, canRun: model.canRun, harness: harness)
        value.pending = sending || model.busy || !model.pending.isEmpty
        value.firstTurn = true; value.harnessId = choice.harnessId; value.projectId = choice.workspaceId
        if PhoneStart.usesServices(harness), !PhoneStart.models(catalog).isEmpty { value.actions.insert(.model) }
        value.actionReasons[.new] = "每个 Agent 只有一条聊天"
        return value
    }
    private var hasCodeQuote: Bool { PhoneSideQuestions.firstChatQuoteLine(prompt) != nil }
    private var canAddress: Bool { PhoneAgentMentions.supports(model.snapshot, owner: frame.owner) && (mine.isEmpty || sendingAttachments > 0) }
    private var mentions: MentionComposer {
        let scope = attachSelection?["mode"].string == "agent" ? MentionComposer.project(choice) : nil
        return MentionComposer(model: model, state: mentionState, editor: slash, text: $prompt,
            context: MentionContext(model, scope: scope, owner: frame.owner),
            enabled: focused && slashSpace >= 44 && slashContext.bodyOpen && !slashContext.pending && readyChat == nil)
    }
    private var slashMenu: PhoneSlashMenu? { slashSpace < 44 ? nil : slash.menu(prompt, commands: nil, context: slashContext, focused: focused) }
    private var slashRead: SlashReadKey { SlashReadKey(model: model, enabled: focused && slashContext.bodyOpen, retry: slash.retry) }
    private var slashReason: String? { if case let .unavailable(reason) = PhoneSlash.action(prompt, context: slashContext) { reason } else { nil } }
    private var mine: [NativePendingWrite] { model.pending.filter { PhonePending.kind($0) == .topic(owner: frame.owner) } }
    private var readyChat: String? { PhoneAgentChat.session(model.snapshot, owner: frame.owner) }
    private var blocker: String? {
        if !mine.isEmpty { return nil }
        if !model.pending.isEmpty { return "上一项提交结果待确认" }
        if !catalog["features"]["singleAgentChat"].bool { return "Mac 需要更新后才能开始聊天" }
        let chat = PhoneAgentChat.slot(model.snapshot, owner: frame.owner)
        if chat["state"].string != "empty" { return readyChat == nil ? "正在确认聊天" : nil }
        if PhoneSlash.actionOf(prompt, harness: harness) == nil, let issue = PhoneConversation.promptLengthIssue(prompt) { return issue }
        return PhoneAgents.blocker(catalog, agent: agent, choice: choice, connected: model.connected, canRun: model.canRun, computerName: model.currentComputerName)
    }
    private var canSend: Bool { sendHighlighted && !slash.composing }
    private var sendHighlighted: Bool {
        guard dictation.phase == .idle, model.canBeginAttachmentSend(attachKey),
              PhoneAgentChat.slot(model.snapshot, owner: frame.owner)["state"].string == "empty" else { return false }
        if PhoneSlash.actionOf(prompt, harness: harness) != nil {
            if case .open = PhoneSlash.action(prompt, context: slashContext) { return true }; return false
        }
        return model.transportReady && blocker == nil && mine.isEmpty && !sending && !model.busy && (!phonePromptTrim(prompt).isEmpty || model.hasAttachments(attachKey))
    }
    private var canDictate: Bool {
        slashContext.bodyOpen && model.canRun && readyChat == nil && mine.isEmpty && !sending
            && !modelPicker && attachSource == nil
    }
    private var supportsAutoTeam: Bool {
        let fields = try? model.topicFields(owner: frame.owner, agent: agent, choice: choice, prompt: "")
        return PhoneAutoTeam.supports(model.snapshot, harnessId: fields?["harnessId"]?.string, mode: fields?["mode"]?.string)
            && PhoneAutoTeam.supportsProject(model.snapshot, workspaceId: fields?["workspaceId"]?.string)
            && PhoneAutoTeam.allowsOwner(model.snapshot, owner: frame.owner)
    }
    private var autoTeamSpecialists: [PhoneAutoTeam.Specialist] {
        PhoneAutoTeam.specialists(model.snapshot, privateLead: true, owner: frame.owner)
    }
    private var canSendWithAutoTeam: Bool {
        supportsAutoTeam && canSend && !phonePromptTrim(prompt).isEmpty && PhoneSlash.actionOf(prompt, harness: harness) == nil
            && !model.hasAttachments(attachKey) && mentions.references.isEmpty && !prompt.contains("[conversation-ref:") && !hasCodeQuote
    }
    /** Cards of runs that settled while the Agent had no topic: here until the next topic keeps them. */
    private var waiting: [PhoneScheduleResult] { model.agentResults[frame.owner] ?? [] }
    private var history: [PhoneAgentChat.RetiredChat] { PhoneAgentChat.history(model.snapshot, owner: frame.owner) }
    var body: some View {
        ScrollView {
            if !history.isEmpty {
                AgentChatHistory(owner: frame.owner, segments: history, open: frame.openTopic)
                    .frame(maxWidth: 760).padding(.horizontal, 16).padding(.vertical, 20).frame(maxWidth: .infinity)
            }
            if sendingAttachments > 0 {
                SendingAttachmentMessage(key: attachKey, text: sendingPrompt, status: "正在开始聊天…", count: sendingAttachments)
                    .frame(maxWidth: 760).padding(.horizontal, 16).padding(.vertical, 20).frame(maxWidth: .infinity)
            } else if sending && !sendingPrompt.isEmpty {
                VStack(alignment: .leading, spacing: 14) {
                    UserBubble(message: .object(["text": .string(sendingPrompt)]), delivery: nil)
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini).tint(PhoneTheme.muted).accessibilityHidden(true)
                        Text("正在开始聊天…")
                    }
                    .font(PhoneTheme.caption.weight(.medium))
                    .foregroundStyle(PhoneTheme.muted)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(PhoneTheme.raised, in: Capsule())
                    .overlay(Capsule().strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
                }
                .frame(maxWidth: 760, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 20)
                .frame(maxWidth: .infinity)
            } else if waiting.isEmpty, PhoneResults.waiting(model.snapshot, owner: frame.owner),
               model.agentResults[frame.owner] == nil, model.verifiedUntil != nil {
                PhoneStateView.loading("正在加载…", fill: false)
                    .frame(maxWidth: 760).padding(.horizontal, 20).padding(.vertical, 28).frame(maxWidth: .infinity)
            } else if history.isEmpty, !sending, !delivered, waiting.isEmpty, frame.mentions.rows.isEmpty, frame.entry.destination == .local, frame.entry.available, model.canRun, mine.isEmpty,
               PhoneAgentChat.slot(model.snapshot, owner: frame.owner)["state"].string == "empty" {
                let starters = PhoneAgentOpening.starters(snapshot: model.snapshot, owner: frame.owner)
                let caps = model.agentsDashboard().workbenches[frame.owner]?.capabilities ?? []
                VStack(alignment: .leading, spacing: 14) {
                    AgentFace(avatar: frame.entry.avatar, size: 44, face: frame.entry.face)
                    VStack(alignment: .leading, spacing: 6) {
                        Text("想让\(frame.entry.name)先帮你做什么？")
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink)
                        if !frame.entry.duty.isEmpty {
                            Text(frame.entry.duty)
                                .font(PhoneTheme.body)
                                .foregroundStyle(PhoneTheme.muted)
                        }
                    }
                    if !caps.isEmpty {
                        FlowChips {
                            ForEach(caps, id: \.self) { cap in
                                Text(cap)
                                    .phoneMark(PhoneTheme.ink2, .header)
                            }
                        }
                    }
                    if !starters.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(starters) { starter in
                                Button {
                                    prompt = PhoneAgentOpening.fillDraft(prompt, with: starter.text)
                                    focused = true
                                } label: {
                                    HStack(spacing: 8) {
                                        Text(starter.label)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(PhoneTheme.ink)
                                            .multilineTextAlignment(.leading)
                                        Spacer(minLength: 4)
                                        Image(systemName: "arrow.up.left")
                                            .font(PhoneIcon.disclosure)
                                            .foregroundStyle(PhoneTheme.muted)
                                            .accessibilityHidden(true)
                                    }
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 10)
                                    .frame(minHeight: 44)
                                    .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
                                            .stroke(PhoneTheme.line, lineWidth: PhoneSurface.border)
                                    )
                                }
                                .buttonStyle(.plain)
                                .disabled(sending)
                            }
                        }
                        .padding(.top, 2)
                    }
                }
                .frame(maxWidth: 760, alignment: .leading)
                .padding(.horizontal, 20)
                .padding(.vertical, 24)
                .frame(maxWidth: .infinity)
            } else if !waiting.isEmpty {
                ResultStack(results: waiting, openActivity: frame.openProfile, openRun: frame.openTopic,
                    openFile: { file, run in files.open(model, reference: file.path, root: file.root, session: run) })
                    .frame(maxWidth: 760).padding(.horizontal, 16).padding(.vertical, 20).frame(maxWidth: .infinity)
            }
            AgentConsultations(consultation: frame.mentions).padding(.horizontal, 16).frame(maxWidth: 760)
        }
        .defaultScrollAnchor(history.isEmpty ? nil : .bottom)
        .sessionFilePreview(files)
        .task(id: [frame.owner, PhoneResults.signature(model.snapshot, owner: frame.owner), model.verifiedUntil == nil ? "closed" : "open"]) {
            await model.loadResults(frame.owner)
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { AgentFrameItems(frame: frame, topic: .null, compact: width == .compact) }
        .conversationDock { dock.frame(maxWidth: 760).frame(maxWidth: .infinity) }
        .task(id: frame.owner + "\(agent["revision"].integer ?? 0)") {
            choice = PhoneAgents.choice(catalog, agent: agent)
        }
        .modifier(AttachSupport(key: attachKey, selection: attachSelection, harness: harness, source: $attachSource))
        .sheet(isPresented: $modelPicker) {
            NavigationStack { ModelList(models: PhoneStart.models(catalog), chosen: $choice.model, initialQuery: modelQuery) }.presentationCornerRadius(28)
        }
        .onChange(of: prompt) { _, value in
            slash.changed(value)
            if !sending && !delivered && sendingAttachments == 0
                && model.generation == openedHost && model.privateSnapshot.epoch == openedContent && model.hasContentWindow {
                if phonePromptTrim(value).isEmpty {
                    model.clearHeldDraft(for: attachKey)
                } else {
                    model.holdDraft(value, for: attachKey)
                }
            }
        }
        .onChange(of: model.draftInserts[attachKey]) { _, _ in insertDraft() }
        .onChange(of: model.contentGeneration) { _, _ in dictation.cancel() }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            slash.clear(); modelPicker = false; dictation.cancel()
            sendingPrompt = ""; sendingAttachments = 0
        }
        .onChange(of: mentions.context) { _, _ in mentionState.clearSearch() }
        .task(id: slashRead) { await slash.load(model, key: slashRead) }
        .onAppear {
            openedHost = model.generation; openedContent = model.privateSnapshot.epoch
            if model.attachLocked(attachKey) {
                prompt = model.heldDrafts.text(for: attachKey, visible: model.hasContentWindow)
            } else if let held = model.takeDraft(for: attachKey) { prompt = held }
            insertDraft()
            #if LATCH_SCREENS
            if ScreensStage.scene == "agent-mentions" {
                prompt = "@"; slash.selection = NSRange(location: 1, length: 0); focused = true
            }
            #endif
        }
        // Not delivered, for certain: the text comes back into this input.
        .onChange(of: model.returnedText[attachKey], initial: true) { _, value in if let value { delivered = false; prompt = PhonePending.joined(prompt, value); model.returnedText[attachKey] = nil } }
        // Keep unsent text and attachments when switching away from this Agent within the same host & content window.
        .onDisappear {
            dictation.cancel()
            slash.clear(); mentionState.clearSearch()
            let sameWindow = model.generation == openedHost && model.privateSnapshot.epoch == openedContent
                && model.verifiedUntil.map({ $0 > Date() }) == true
            if !delivered, sendingAttachments == 0, sameWindow { model.holdDraft(prompt, for: attachKey) }
            if !sameWindow, PhoneAttachments.dropsOnClose(key: attachKey, pending: model.pending, starting: sending, verifying: model.verifying, covered: false) { model.dropAttachments(attachKey) }
        }
    }
    private func insertDraft() {
        guard model.tab == .agents, model.agentPath.first == frame.owner, model.hasContentWindow,
              let added = model.takeInsert(for: attachKey) else { return }
        prompt = PhonePending.joined(prompt, added)
    }
    private var dock: some View {
        let suppressPending = sending || delivered || sendingAttachments > 0
        return VStack(spacing: 8) {
            if !suppressPending, mine.isEmpty, model.canRun, !history.isEmpty {
                AgentCarryControl(owner: frame.owner).padding(.horizontal, 16)
            }
            ForEach(suppressPending ? [] : mine, id: \.requestId) { pending in
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 4) {
                        Label("第一条消息结果待确认", systemImage: "clock").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber)
                        InfoHint(text: "放弃只会结束此设备的等待。文字会保留。如果 Mac 已收到第一条消息，可以打开聊天继续。")
                    }
                    HStack(spacing: 8) {
                        Button("放弃这次提交", role: .destructive) {
                            Task { if case let .text(back, _) = await model.abandonPrompt(pending) { delivered = false; prompt = PhonePending.joined(prompt, back) } }
                        }.buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy)
                        Button("重试同一请求") { retry(pending) }.buttonStyle(PhoneActionStyle(.secondary)).disabled(model.busy || !model.transportReady)
                    }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
            }
            if let readyChat, mine.isEmpty, !suppressPending {
                Button(phonePromptTrim(prompt).isEmpty ? "打开聊天" : "带上草稿打开聊天") {
                    let prior = model.takeDraft(for: readyChat) ?? ""
                    model.holdDraft(PhonePending.joined(prior, prompt), for: readyChat)
                    prompt = ""
                    started(readyChat)
                }.buttonStyle(PhoneActionStyle(.primary)).disabled(model.hasAttachments(attachKey))
                if model.hasAttachments(attachKey) {
                    Text("打开聊天前请先在此移除附件，再到聊天中添加。")
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.amber)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 16)
                }
            }
            if let blocker { Text(blocker).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.amber).lineLimit(2).padding(.horizontal, 16).frame(maxWidth: .infinity, alignment: .leading) }
            if sendingAttachments == 0 { AttachmentRows(key: attachKey, selection: attachSelection) }
            if let slashReason { Text(slashReason).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16) }
            if !dictation.isActive && !canAddress { MentionSuggestions(input: mentions, maximumHeight: slashSpace).padding(.horizontal, 12) }
            if !dictation.isActive, let menu = slashMenu {
                SlashSuggestions(menu: menu, active: slash.active(menu, text: prompt), engine: PhoneStart.engineName(harness), mark: PhoneStart.mark(harness),
                    loading: slash.loading, failure: slash.failure, maximumHeight: slashSpace, retry: { slash.retry += 1 },
                    choose: { slash.complete(menu, option: $0, text: $prompt, enabled: slashContext.bodyOpen && slashContext.canRun && !slashContext.pending) }).padding(.horizontal, 12)
            }
            if readyChat == nil || !prompt.isEmpty || model.hasAttachments(attachKey) || !mine.isEmpty || sendingAttachments > 0 {
                if canAddress {
                    AgentMentionField(consultation: frame.mentions, editor: slash, owner: frame.owner, text: $prompt, focused: $focused,
                        hasMaterial: sendingAttachments > 0 || model.hasAttachments(attachKey) || !mentions.references.isEmpty || hasCodeQuote, mentions: mentions, maximumHeight: slashSpace) { field }
                } else { field }
            }
        }.padding(.bottom, 8).padding(.top, 4)
    }
    /** This topic's project (not for a kept 通用, which works in none) and model; the Harness remains the owner's. */
    @ViewBuilder
    private var picks: some View {
        Section {
                if !general {
                    Menu("在项目里做") {
                        ForEach(PhoneHelperCreate.projects(catalog, harnessId: choice.harnessId ?? "")) { project in
                            Button { choice.workspaceId = project.id } label: { check(project.name, on: project.id == choice.workspaceId) }.disabled(project.unavailable != nil)
                        }
                    }
                }
                if PhoneStart.usesServices(harness) {
                    Menu("这次用的模型") {
                        Button { choice.model = nil } label: { check("默认模型", on: choice.model == nil) }
                        ForEach(PhoneStart.models(catalog)) { item in Button { choice.model = item } label: { check(item.model + " · " + item.providerName, on: item == choice.model) } }
                    }
                }
        }
        .disabled(sending || !mine.isEmpty)
    }
    private var imagePasteHandler: (@MainActor ([NSItemProvider]) async -> Void)? {
        guard model.canRun, model.hasContentWindow, readyChat == nil, mine.isEmpty else { return nil }
        let key = attachKey, selection = attachSelection, currentHarness = harness
        let host = model.generation, reading = model.contentGeneration, window = model.privateSnapshot.epoch
        return { providers in
            guard model.generation == host, model.contentGeneration == reading, model.privateSnapshot.accepts(window) else { return }
            model.pasteAttachments(providers, key: key, selection: selection, harness: currentHarness)
        }
    }
    private var field: some View {
        let placeholder = PhoneAgentChat.placeholder(frame.entry.name)
        let expanded = focused || !prompt.isEmpty || model.hasAttachments(attachKey)
        return DictationInputSurface(dictation: dictation, focused: $focused, expandedLayout: expanded) {
            ComposerMenu(key: attachKey, harness: harness, selection: attachSelection, source: $attachSource) {
                if supportsAutoTeam {
                    AutoTeamComposerAction(available: autoTeamSpecialists, canSend: canSendWithAutoTeam,
                        canAllowEdits: PhoneAutoTeam.allowsEdits(model.snapshot), chosen: $autoTeamAgents) { edits in
                        send(autoTeam: true, autoTeamEdits: edits)
                    }
                }
                SlashMenuItem(slash: slash, text: $prompt, focused: $focused, context: slashContext)
                DictationLanguageMenu()
                if PhoneAgentMentions.supports(model.snapshot, owner: frame.owner), model.canRun {
                    AgentMentionMenuItem(editor: slash, text: $prompt, focused: $focused)
                }
                picks
            }
        } editor: {
            DictationEditor(state: dictation, empty: prompt.isEmpty, placeholder: placeholder) {
                LocalTextEditor(text: model.firstMessageEditor($prompt, key: attachKey), placeholder: placeholder, maximumLines: slashMenu == nil && !mentions.isOpen ? 6 : 3, focused: $focused,
                    selection: $slash.selection, composing: $slash.composing, selectionRequest: $slash.selectionRequest,
                    mentionMarkers: mentions.markers, commandKeys: slashKeys, onCommand: slashKey, suffixHint: slash.hint(prompt, commands: [], harness: harness, enabled: slashContext.bodyOpen && slashContext.canRun && !slashContext.pending),
                    onPasteImages: imagePasteHandler)
            }
        } microphone: {
            if slashContext.bodyOpen && model.canRun {
                let host = model.generation, reading = model.contentGeneration, opening = model.privateSnapshot.epoch
                DictationControl(state: dictation, draft: $prompt, selection: { focused ? slash.selection : nil },
                    selectionRequest: $slash.selectionRequest, enabled: canDictate) {
                    canDictate && !slash.composing && model.generation == host && model.contentGeneration == reading
                        && model.privateSnapshot.accepts(opening)
                }
            }
        } action: {
            let highlighted = sendHighlighted, progress = sending && sendingAttachments == 0
            Button { send() } label: {
                Group {
                    if progress { ProgressView().controlSize(.small).tint(.white) }
                    else { Image(systemName: "arrow.up").font(.system(size: 15, weight: .semibold)) }
                }
                .foregroundStyle(highlighted || progress ? Color.white : PhoneTheme.faint)
                .frame(width: 36, height: 36)
                .background(highlighted || progress ? PhoneTheme.accent : PhoneTheme.bubble, in: Circle())
                .padding(4)
                .contentShape(.interaction, Rectangle())
                .contentShape(.hoverEffect, Circle().inset(by: 4))
                .hoverEffect(.highlight)
            }.buttonStyle(PhonePressStyle()).disabled(!highlighted || slash.composing).accessibilityLabel("发送")
        }
        .background(GeometryReader { proxy in
            Color.clear.onChange(of: proxy.frame(in: .global).minY, initial: true) { _, value in
                let next = max(0, (value - proxy.safeAreaInsets.top - 12).rounded())
                if abs(next - slashSpace) >= 2 { slashSpace = next }
            }
        })
        .disabled(!mine.isEmpty && sendingAttachments == 0)
        .onChange(of: autoTeamSpecialists.map(\.id)) { _, ids in autoTeamAgents.removeAll { !ids.contains($0) } }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in autoTeamAgents = [] }
        .onDisappear { autoTeamAgents = [] }
    }
    private func check(_ name: String, on: Bool) -> some View {
        Group { if on { Label(name, systemImage: "checkmark") } else { Text(name) } }
    }
    private func send(autoTeam: Bool = false, autoTeamEdits: Bool = false) {
        guard !autoTeam || canSendWithAutoTeam else { return }
        guard canSend, !slash.composing else { return }
        dictation.cancel()
        switch PhoneSlash.action(prompt, context: slashContext) {
        case .text: break
        case .unavailable: return
        case let .open(action, argument):
            guard action == .model else { return }
            modelQuery = argument; modelPicker = true; prompt = ""; slash.clear(); return
        }
        let refs = mentions.references
        let originalPrompt = prompt
        let text = phonePromptTrim(prompt)
        let host = model.generation, content = model.privateSnapshot.epoch, reading = model.contentGeneration
        let owner = frame.owner, chosenAgent = agent, chosen = choice, key = attachKey
        let specialists = autoTeam ? autoTeamAgents : []
        let submission = UUID(), count = model.attachmentCount(key)
        let preview = PhoneStartingSessionPreview(
            prompt: text,
            attachmentCount: count,
            engineName: PhoneStart.engineName(harness)
        )
        if count > 0 {
            guard host == openedHost,
                  model.beginFirstAttachments(key, owner: submission, prompt: prompt) else { return }
            openedContent = content
            sendingPrompt = text
            sendingAttachments = count
            prompt = ""
        } else {
            sendingPrompt = text
            prompt = ""
        }
        model.startingSessionPreview = preview
        sending = true
        Task {
            var accepted = false
            var settled = false
            defer {
                model.endAttachmentSend(key, owner: submission)
                if !settled, model.startingSessionPreview == preview {
                    model.startingSessionPreview = nil
                }
                if count > 0, !accepted, model.generation == host, model.privateSnapshot.accepts(content), model.hasContentWindow {
                    prompt = model.heldDrafts.text(for: key, visible: true)
                }
                sendingPrompt = ""
                sendingAttachments = 0
                sending = false
            }
            var ids: [String] = []
            if count > 0 {
                guard model.attachSending[key] == submission,
                      case let .success(value) = await model.attachmentsToSend(key, target: nil, owner: submission, expected: count),
                      model.tab == .agents, model.agentPath.first == owner else { return }
                ids = value
            }
            guard model.generation == host, model.privateSnapshot.accepts(content), model.contentGeneration == reading else { return }
            let done = await model.startTopic(owner: owner, agent: chosenAgent, choice: chosen, prompt: text, attachments: ids, fileRefs: refs,
                                              autoTeam: autoTeam, autoTeamAgents: specialists, autoTeamEdits: autoTeamEdits)
            guard model.generation == host, model.privateSnapshot.accepts(content) else { return }
            if done { mentionState.clear(); model.clearHeldMentions(for: frame.owner); autoTeamAgents = [] }
            accepted = done || !mine.isEmpty
            delivered = accepted
            if count == 0 {
                prompt = PhoneAgentChat.promptAfterStart(originalPrompt, pending: model.pending, owner: frame.owner, started: done)
            }
            if done, let id = model.sessionId {
                settled = true
                if model.startingSessionPreview == preview {
                    model.startingSessionPreview?.sessionId = id
                }
                started(id)
            }
        }
    }
    private var slashKeys: [String] {
        var keys = mentions.keys + (canSend ? ["submit"] : [])
        guard let menu = slashMenu else { return keys }
        keys.append(UIKeyCommand.inputEscape)
        if menu.options.contains(where: { $0.unavailable == nil }) { keys += [UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow] }
        if slash.active(menu, text: prompt) != nil { keys += ["\t", "\r"] }
        return keys
    }
    private func slashKey(_ key: String) {
        guard !slash.composing else { return }
        if mentions.handle(key) { return }
        if key == "submit" { if canSend { send() }; return }
        guard let menu = slashMenu else { return }
        if key == UIKeyCommand.inputEscape { slash.dismiss(prompt); return }
        if key == UIKeyCommand.inputUpArrow || key == UIKeyCommand.inputDownArrow { slash.move(menu, text: prompt, down: key == UIKeyCommand.inputDownArrow); return }
        guard let selected = slash.active(menu, text: prompt), menu.options.indices.contains(selected) else { return }
        let option = menu.options[selected]
        guard slash.complete(menu, option: option, text: $prompt, enabled: slashContext.bodyOpen && slashContext.canRun && !slashContext.pending) else { return }
        if key == "\r", menu.opensOnReturn(option) { send() }
    }
    private func retry(_ pending: NativePendingWrite) {
        let host = model.generation, content = model.privateSnapshot.epoch
        sending = true
        Task {
            defer { sending = false }
            let done = await model.finishTopic(pending)
            guard model.generation == host, model.privateSnapshot.accepts(content) else { return }
            if done, let id = model.sessionId {
                delivered = true
                mentionState.clear()
                model.clearHeldMentions(for: frame.owner)
                autoTeamAgents = []
                prompt = ""
                started(id)
            }
        }
    }
}

/** The warning's words sit in a mark; ordinary words stand as plain text. */
private struct WarningMark: ViewModifier {
    let shown: Bool
    func body(content: Content) -> some View {
        if shown { content.phoneMark(PhoneTheme.amber, .header) } else { content }
    }
}

private struct HelperPermissionLine: View {
    let name: String
    let note: PhoneHelperPermission?
    var body: some View {
        let warn = note?.warning == true
        HStack(spacing: 6) {
            HStack(spacing: 4) {
                if warn {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(PhoneIcon.mark)
                        .foregroundStyle(PhoneTheme.amberIcon)
                        .accessibilityHidden(true)
                }
                Text(note?.words ?? "Latch 不隔离" + name)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(warn ? PhoneTheme.amber : PhoneTheme.muted)
            }
            .modifier(WarningMark(shown: warn))
            HintButton(label: "做事前与本机能力", text: (note?.words == "权限没确认" ? "Latch 说不准它动手前会不会问你。" : note?.words == "不先问你" ? "它动手前不问你。" : note?.words == "不一定先问你" ? "它按自己的规则决定要不要问你。" : "") + "它能读写本机文件、运行命令，Latch 不隔离它。")
            Spacer(minLength: 0)
        }
    }
}
