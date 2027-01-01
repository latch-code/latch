import LatchNativeCore
import SwiftUI

/**
 * Native iOS/iPadOS Agent Chat Room:
 * - Zero-polling incremental `?after=` delta sync driven strictly by Host `revision`/`liveRevision`.
 * - EquatableView per message row + cached off-main-thread `MarkdownView` so streaming never jitters scroll or redraws old turns.
 * - Hybrid Chat + Code Session cards (Multi-Machine Dispatch Matrix, Diff & Delivery Card, native `DiffTextView` sheet, inline approvals).
 */
struct AgentRoomView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let roomId: String

    private struct RoomDerivedRow {
        let replyPreview: PhoneRoomReplyPreview?
        let referencedSessions: [PhoneRoomSessionCardData]
        let canInspectSideSession: Bool
        let fileScope: ReplyFileScope?
        let isRichSurface: Bool
        let isGrouped: Bool
        let timeDivider: String?
        let takesDecision: Bool
    }

    /** The timeline last derived, and what it was derived from. A box: filling it while drawing does not redraw the room. */
    private final class TimelineMemo {
        struct Key: Equatable {
            let messages: [PhoneRoomMessage]
            let openedRounds: Set<String>
            let showsEarlier: Bool
            let snapshotVersion: UInt64
            // What a reply's file scope is read from besides the snapshot: a reconnect can change it under an unchanged list.
            let fileAccess: Bool
            let confirmed: Bool
            let window: UUID
            let selection: UUID
        }
        /** What only a message's own words decide, kept while they stay the same. */
        struct Facts {
            let text: String
            let sessionRefs: [String]
            let richText: Bool
            let referenced: [String]
        }
        var key: Key?
        var display: [PhoneRoomDisplayRow] = []
        /** Loaded, and left out until the reader asks for more. */
        var earlier: [PhoneRoomDisplayRow] = []
        /** The newest message that is not folded: its actions stay out. */
        var latestId: String?
        var folds: [PhoneRoomFold] = []
        /** Those of them drawn as one row. */
        var folded: [PhoneRoomFold] = []
        var rows: [String: RoomDerivedRow] = [:]
        var facts: [String: Facts] = [:]
        var factsReferenceIds = Set<String>()

        func clear() {
            key = nil; display = []; earlier = []; latestId = nil; folds = []; folded = []; rows = [:]; facts = [:]; factsReferenceIds = []
        }
    }

    /** Where the rows and the page itself stand on screen. A box: scrolling fills it and draws nothing. */
    private final class RowPlaces {
        var page = CGRect.zero
        var byId: [String: CGRect] = [:]
        /** What stays where it is while rows above it come or go: the first of these that the list still shows. */
        var held: [HeldRow] = []
        /** Earlier rows join above, in a list that has yet to draw the held ones. */
        var prepends = false

        /** The rows in sight, from the top down. */
        func inSight(_ display: [PhoneRoomDisplayRow]) -> [HeldRow] {
            display.compactMap { row in
                guard let frame = byId[row.id], frame.maxY > page.minY, frame.minY < page.maxY else { return nil }
                return HeldRow(row: row, top: (frame.minY - page.minY) / page.height, height: frame.height / page.height)
            }
        }
    }

    private struct HeldRow {
        let row: PhoneRoomDisplayRow
        /** Where it began, as a part of the page: less than nothing above it. */
        let top: CGFloat
        let height: CGFloat
    }

    /** The upper edge of a row. A place kept by it holds while the row itself grows. */
    private struct RowTop: Hashable { let id: String }

    @State private var detail: PhoneRoomDetail?
    @State private var timeline = TimelineMemo()
    @State private var loading = false
    @State private var loadingOlder = false
    @State private var loadError: String?
    @State private var roomMissing = false
    @State private var refreshInFlight = false
    @State private var refreshDirty = false
    @State private var refreshForceFull = false
    @State private var refreshTask: Task<Void, Never>?
    @State private var nearBottom = true
    /** 回到最新 is offered once the room has stayed away from its end: a row changing height passes through that for a few frames. */
    @State private var offersLatest = false
    @State private var composerFocused = false
    @State private var scrollToBottomTick = 0
    @State private var anchoredMessageId: String?
    @State private var anchorClearTask: Task<Void, Never>?
    @State private var jumpToMessageId: String?
    @State private var jumpToMessageTick = 0
    /** The rounds the reader opened. Only a press on the row and a jump to a folded message change it. */
    @State private var openedRounds: Set<String> = []
    /** The reader went back beyond the newest rounds. Until then only these are drawn. */
    @State private var showsEarlier = false
    @State private var places = RowPlaces()
    /** The reader opened or closed a round: the end no longer holds the page until the room follows it again. */
    @State private var holdsPlace = false
    @State private var resumingHolds: Set<String> = []
    @State private var optimisticBubble: OptimisticRoomBubble?
    @State private var replyTo: PhoneRoomMessage?
    @State private var composerInsertion: ComposerInsertion?
    @State private var actionError: String?
    @State private var membersSheet = false
    @State private var filesSheet = false
    @State private var decisionTarget: RoomDecisionTarget?
    @State private var drawerTarget: DrawerTarget?
    @State private var confirmDelete = false
    @State private var renamingRoom = false
    @State private var renameDraft = ""
    @StateObject private var files = SessionFilePreview()

    fileprivate struct OptimisticRoomBubble: Equatable {
        let id = UUID()
        let requestId: String
        let at = Date()
        let text: String
        let attachmentCount: Int
        let replyPreview: PhoneRoomReplyPreview?
    }

    private struct DrawerTarget: Identifiable {
        let id = UUID()
        let sessionId: String
        let initialTab: Int
        let isCodeSession: Bool
    }

    fileprivate struct ComposerInsertion: Equatable {
        let nonce = UUID()
        enum Kind: Equatable {
            case prefixText(String)
            case replaceDraft(String)
            case attachSession(id: String, title: String)
            case decide(on: String)
        }
        let kind: Kind
    }

    private var summary: PhoneRoomSummary? { model.agentRoomSummary(roomId) }
    private var syncKey: String {
        let s = summary?.syncStamp ?? roomId
        let sseLive = model.roomLive.revision(for: roomId)
        return "\(model.generation.uuidString)|\(model.privateSnapshot.epoch.uuidString)|\(model.transportReady)|\(s)|\(sseLive)"
    }
    private var canWrite: Bool { model.canRun && model.transportReady && model.hasContentWindow }
    /** An older Host only records a decision on a question it lists itself; that one is answered from 本轮协作. */
    private var recordsDecisions: Bool {
        let features = model.snapshot["catalog"]["features"]
        return canWrite && features["roomCollaboration"].bool && !features["roomQuestionDismissal"].bool
    }

    private func localApprovalTasks(detail: PhoneRoomDetail, index: PhoneRoomSnapshotIndex) -> [NativeJSON] {
        // Members' own order, so a row never changes place under a finger.
        let sessionIds = detail.members.compactMap(\.sessionId) + detail.room.activeSpeakers.map(\.sessionId)
        var seen = Set<String>()
        var out: [NativeJSON] = []
        for sid in sessionIds where !sid.isEmpty && seen.insert(sid).inserted {
            guard let task = index.taskById[sid] else { continue }
            if index.approvalSessionIds.contains(sid)
                || task["status"].string == "waiting-approval"
                || (task["pendingQuestions"].integer ?? 0) > 0 {
                out.append(task)
            }
        }
        return out
    }

    private func buildDerivedRows(
        display: [PhoneRoomDisplayRow],
        messages: [PhoneRoomMessage],
        byId: [String: PhoneRoomMessage],
        index: PhoneRoomSnapshotIndex
    ) -> [String: RoomDerivedRow] {
        var rows: [String: RoomDerivedRow] = [:]
        rows.reserveCapacity(messages.count)
        var groupedById: [String: Bool] = [:]
        var dividerById: [String: String] = [:]
        var prevBlockMsg: PhoneRoomMessage?
        let now = Date()
        for row in display {
            switch row {
            case .fold, .block(.dispatch, _):
                prevBlockMsg = nil
            case let .block(.message(msg), _):
                if case .system = msg.author {
                    prevBlockMsg = nil
                    continue
                }
                let showDivider = PhoneAgentRooms.shouldShowTimeDivider(previousAt: prevBlockMsg?.at, currentAt: msg.at)
                if showDivider {
                    if let label = PhoneAgentRooms.formatTimeDivider(msg.at, now: now) {
                        dividerById[msg.id] = label
                    }
                    groupedById[msg.id] = false
                } else {
                    groupedById[msg.id] = PhoneAgentRooms.isGroupedContinuation(previous: prevBlockMsg, current: msg)
                }
                prevBlockMsg = msg
            }
        }
        // Only resolve live file-reference RPC probes for the newest 6 settled agent messages (or messages with code delivery)
        // so opening a room with 20+ technical reviews never floods Relay with background `knownFileReferences` calls.
        let recentFileScopeIds: Set<String> = {
            var ids = Set<String>()
            var count = 0
            for msg in messages.reversed() {
                guard case .agent = msg.author else { continue }
                if msg.delivery != nil {
                    ids.insert(msg.id)
                    continue
                }
                if count < 6 {
                    ids.insert(msg.id)
                    count += 1
                }
            }
            return ids
        }()
        let decided = PhoneAgentRooms.decidedReplyIds(messages)
        let known = timeline.factsReferenceIds == index.codeReferenceIds ? timeline.facts : [:]
        var facts: [String: TimelineMemo.Facts] = [:]
        facts.reserveCapacity(messages.count)
        for msg in messages {
            let replySnippet: PhoneRoomReplyPreview? = msg.replyToId.flatMap { rid in
                guard let ref = byId[rid] else { return nil }
                let refAuthor: String
                switch ref.author {
                case .person: refAuthor = "我"
                case let .agent(aid, name, _, _): refAuthor = index.agentById[aid]?.name ?? name ?? "Agent"
                case .system: refAuthor = "系统"
                }
                let refText = !ref.text.isEmpty
                    ? ref.text
                    : ref.attachments.count == 1
                        ? "[附件] \(ref.attachments[0].name)"
                        : ref.attachments.isEmpty ? "" : "[\(ref.attachments.count) 个附件]"
                return PhoneRoomReplyPreview(id: ref.id, author: refAuthor, text: refText)
            }
            let own: TimelineMemo.Facts
            if let kept = known[msg.id], kept.text == msg.text, kept.sessionRefs == msg.sessionRefs {
                own = kept
            } else {
                own = TimelineMemo.Facts(
                    text: msg.text,
                    sessionRefs: msg.sessionRefs,
                    richText: PhoneAgentRooms.isRichSurface(msg.text),
                    referenced: PhoneAgentRooms.extractReferencedSessionIds(
                        in: msg.text,
                        explicit: msg.sessionRefs,
                        validIds: index.codeReferenceIds
                    )
                )
            }
            facts[msg.id] = own
            let referencedSessions: [PhoneRoomSessionCardData] = own.referenced.compactMap { sid in
                guard let task = index.taskById[sid] else { return nil }
                let wsId = task["workspaceId"].string
                let proj = wsId.flatMap { index.workspaceNameById[$0] }
                return PhoneRoomSessionCardData(
                    id: sid,
                    title: task["title"].string ?? sid,
                    status: task["status"].string ?? "idle",
                    pendingQuestions: Int(task["pendingQuestions"].integer ?? 0),
                    projectName: proj,
                    branch: task["worktree"]["branch"].string
                )
            }
            let canInspectSideSession = msg.sideSessionId.map { !$0.isEmpty && index.taskById[$0] != nil } ?? false
            let rowFileScope = (canInspectSideSession && recentFileScopeIds.contains(msg.id))
                ? msg.sideSessionId.flatMap { ReplyFileScope.forKnownSession(model, session: $0) }
                : nil
            let isRichSurface: Bool
            if case .agent = msg.author {
                // Full width for as long as the reply is being written, so its bubble never changes width mid-sentence.
                isRichSurface = msg.isReplying || own.richText
            } else {
                isRichSurface = false
            }
            rows[msg.id] = RoomDerivedRow(
                replyPreview: replySnippet,
                referencedSessions: referencedSessions,
                canInspectSideSession: canInspectSideSession,
                fileScope: rowFileScope,
                isRichSurface: isRichSurface,
                isGrouped: groupedById[msg.id] ?? false,
                timeDivider: dividerById[msg.id],
                takesDecision: msg.takesDecision && !decided.contains(msg.id)
            )
        }
        timeline.facts = facts
        timeline.factsReferenceIds = index.codeReferenceIds
        return rows
    }

    private func timelineDerived(for detail: PhoneRoomDetail, index: PhoneRoomSnapshotIndex) -> (display: [PhoneRoomDisplayRow], rows: [String: RoomDerivedRow]) {
        let key = TimelineMemo.Key(
            messages: detail.messages,
            openedRounds: openedRounds,
            showsEarlier: showsEarlier,
            snapshotVersion: model.snapshotVersion,
            fileAccess: model.currentFileAccess != nil,
            confirmed: model.privateSnapshot.confirmed,
            window: model.privateSnapshot.epoch,
            selection: model.contentGeneration
        )
        if timeline.key == key { return (timeline.display, timeline.rows) }
        let folding = PhoneAgentRooms.folding(detail.messages)
        let all = PhoneAgentRooms.displayRows(detail.messages, folding: folding, opened: openedRounds)
        let byId = Dictionary(detail.messages.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let rows = buildDerivedRows(display: all, messages: detail.messages, byId: byId, index: index)
        let wentBack = timeline.key?.showsEarlier == true
        var start = 0
        if !showsEarlier {
            start = PhoneAgentRooms.recentStart(all, after: wentBack ? places.held.first?.row.id : timeline.display.first?.id, atEnd: nearBottom)
            if wentBack { start = min(start, PhoneAgentRooms.recentStart(all, after: nil, atEnd: true)) }
        }
        let display = Array(all[start...])
        timeline.key = key
        timeline.display = display
        timeline.earlier = Array(all[..<start])
        timeline.latestId = detail.messages.last { all.fold(of: $0.id) == nil }?.id
        timeline.folds = folding.folds
        timeline.folded = all.folded
        timeline.rows = rows
        return (display, rows)
    }

    /** Draws what the model holds by now: a newer reading may have landed while the response in `next` was on its way here. */
    private func show(_ next: PhoneRoomDetail) {
        let latest = model.cachedAgentRoom(roomId) ?? next
        places.prepends = showsEarlier && latest.messages.first?.id != detail?.messages.first?.id
        places.held = nearBottom && !places.prepends ? [] : places.inSight(timeline.display)
        if showsEarlier, !places.prepends, readsNewest, PhoneAgentRooms.folding(latest.messages).folds != timeline.folds {
            // A round folds in sight, which takes rows of known height.
            showsEarlier = false
        }
        detail = latest
    }

    private var readsNewest: Bool {
        if nearBottom { return true }
        guard let first = places.held.first?.row.id, let row = timeline.display.firstIndex(where: { $0.id == first }) else { return false }
        return row >= PhoneAgentRooms.recentStart(timeline.display, after: nil, atEnd: true)
    }

    private func consumePendingRoomSessionRef() {
        if let incoming = model.takePendingRoomSessionRef(roomId: roomId) {
            composerInsertion = ComposerInsertion(kind: .attachSession(id: incoming.id, title: incoming.title))
        }
    }

    private func requestRefresh(incremental: Bool) {
        guard model.agentAccess == .ready, model.hasContentWindow else {
            refreshTask?.cancel()
            refreshTask = nil
            refreshInFlight = false
            refreshDirty = false
            refreshForceFull = false
            detail = nil
            timeline.clear()
            return
        }
        if detail == nil, let cached = model.cachedAgentRoom(roomId) {
            detail = cached
        }
        if refreshInFlight {
            refreshDirty = true
            if !incremental { refreshForceFull = true }
            return
        }
        refreshInFlight = true
        refreshDirty = false
        refreshForceFull = false
        let initialIncremental = incremental && detail != nil
        refreshTask = Task {
            await drainRefreshLoop(initialIncremental: initialIncremental)
        }
    }

    private func drainRefreshLoop(initialIncremental: Bool) async {
        var nextIncremental = initialIncremental
        defer {
            refreshInFlight = false
            refreshTask = nil
        }
        while !Task.isCancelled {
            await refreshRoom(incremental: nextIncremental)
            guard !Task.isCancelled else { return }
            if refreshDirty {
                let forceFull = refreshForceFull
                refreshDirty = false
                refreshForceFull = false
                nextIncremental = !forceFull && detail != nil
            } else {
                return
            }
        }
    }

    private func resolveMemberAvatars(_ detail: PhoneRoomDetail?, index: PhoneRoomSnapshotIndex) -> [PhoneAgentAvatar] {
        let memberIds = detail?.members.map(\.agentId) ?? summary?.memberIds ?? []
        return memberIds.prefix(4).map { index.agentById[$0]?.avatar ?? .unknown }
    }

    private func resolveProjectName(_ detail: PhoneRoomDetail?, index: PhoneRoomSnapshotIndex) -> String? {
        guard let wsId = detail?.room.workspaceId ?? summary?.workspaceId else { return nil }
        return index.workspaceNameById[wsId]
    }

    var body: some View {
        let index = model.roomSnapshotIndex()
        let activeDetail = detail ?? model.cachedAgentRoom(roomId)
        let activeRoom = activeDetail?.room ?? summary
        let localActiveSpeakers = (activeRoom?.activeSpeakers ?? []).filter { $0.remoteHostId == nil }
        let memberAvatars = resolveMemberAvatars(activeDetail, index: index)
        let projectName = resolveProjectName(activeDetail, index: index)

        Group {
            switch model.agentAccess {
            case .loading:
                LoadingAgents()
            case .locked:
                LockedAgents()
            case .confirming:
                ConfirmingAgents()
            case .closed:
                ClosedAgents()
            case .hidden where !model.connected:
                AgentsAway()
            default:
                if let activeDetail {
                    let approvals = localApprovalTasks(detail: activeDetail, index: index)
                    let motion = RoomDockMotion(
                        notice: model.hostNotice != nil, reconnecting: model.showsReconnectingBanner,
                        control: model.controlPending != .null && model.controlsInFlight.isEmpty,
                        approvals: approvals.compactMap { $0["id"].string }.sorted()
                    )
                    roomTimeline(activeDetail, index: index, motion: motion)
                        // A dock row takes its height from the timeline, which the dock's own animation does not reach.
                        .animation(PhoneMotion.moving(.sheet, reduce: reduceMotion), value: motion)
                        .returnUpdatingMark(model.returnUpdating)
                        .conversationDock(followsKeyboard: true) {
                            VStack(spacing: 0) {
                                VStack(spacing: 0) {
                                    if let notice = model.hostNotice {
                                        ConversationHostNotice(notice: notice)
                                            .padding(.bottom, 6)
                                            .frame(maxWidth: 760)
                                            .frame(maxWidth: .infinity)
                                    } else if model.showsReconnectingBanner {
                                        ConversationReconnectingBanner()
                                            .padding(.bottom, 6)
                                            .frame(maxWidth: 760)
                                            .frame(maxWidth: .infinity)
                                            .transition(PhoneMotion.rise(reduce: reduceMotion))
                                    }
                                    ControlPendingBar()
                                        .frame(maxWidth: 760)
                                        .frame(maxWidth: .infinity)
                                    if !approvals.isEmpty {
                                        approvalStrip(approvals)
                                            .frame(maxWidth: 760)
                                            .frame(maxWidth: .infinity)
                                            // Like the approval it leads to, it neither slides nor fades (DESIGN.md).
                                            .transition(.identity)
                                    }
                                }
                                .animation(PhoneMotion.fading(.sheet, reduce: reduceMotion), value: motion)
                                AgentRoomComposerView(
                                    roomId: roomId,
                                    detail: activeDetail,
                                    index: index,
                                    canWrite: canWrite,
                                    focused: $composerFocused,
                                    replyTo: $replyTo,
                                    insertion: $composerInsertion,
                                    externalError: $actionError,
                                    onRetryRefresh: { requestRefresh(incremental: false) },
                                    onOptimisticSend: { bubble in
                                        optimisticBubble = bubble
                                        if bubble != nil { scrollToBottomTick &+= 1 }
                                    },
                                    onDetailUpdated: { next in
                                        optimisticBubble = nil
                                        show(next)
                                    },
                                    onStopAll: { Task { await runControl("stop") } }
                                )
                                .frame(maxWidth: 760)
                                .frame(maxWidth: .infinity)
                            }
                            .background(PhoneTheme.canvas)
                        }
                } else if loading || (loadError == nil && !roomMissing) {
                    PhoneLoadingSkeleton(
                        style: .conversation,
                        label: "正在加载聊天室…",
                        immediate: true,
                        slowHint: "读取耗时较长",
                        slowAction: model.connected ? ("重试", { requestRefresh(incremental: false) }) : nil
                    )
                    .conversationDock(followsKeyboard: false) {
                        HStack(spacing: 10) {
                            Image(systemName: "plus")
                                .font(.body.weight(.medium))
                                .foregroundStyle(PhoneTheme.faint)
                                .frame(width: 32, height: 32)
                            Text("正在加载聊天室…")
                                .font(PhoneTheme.body)
                                .foregroundStyle(PhoneTheme.faint)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.dock, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.dock, style: .continuous).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                        .padding(.horizontal, 12)
                        .padding(.top, 6)
                        .padding(.bottom, 8)
                        .frame(maxWidth: 760)
                        .frame(maxWidth: .infinity)
                        .background(PhoneTheme.canvas)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                    }
                } else if roomMissing {
                    PhoneStateView(
                        title: "聊天室已不存在",
                        detail: "它可能已在其他设备上删除。",
                        symbol: "bubble.left.and.exclamationmark.bubble.right",
                        action: ("回到列表", { model.selectAgentRoom(nil) })
                    )
                } else {
                    PhoneStateView(
                        title: "无法加载聊天室",
                        detail: loadError,
                        symbol: "bubble.left.and.exclamationmark.bubble.right",
                        action: model.connected ? ("重试", { requestRefresh(incremental: false) }) : nil,
                        tone: .failure
                    )
                }
            }
        }
        .background(PhoneTheme.canvas)
        .background {
            PhoneKeyCommand(
                title: "停止回应",
                key: ".",
                modifiers: .command,
                enabled: canWrite && !localActiveSpeakers.isEmpty
            ) {
                Task { await runControl("stop") }
            }
        }
        .environment(\.phoneModel, PhoneModelReference(model: model))
        .sessionFilePreview(files)
        .syncTabBar(hidden: width == .compact)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarRole(.editor)
        .toolbar {
            if let activeRoom, model.agentAccess == .ready {
                let title = RoomFrameTitle(
                    room: activeRoom,
                    memberAvatars: memberAvatars,
                    memberCount: activeDetail?.members.count ?? activeRoom.memberIds.count,
                    projectName: projectName,
                    agentById: index.agentById,
                    connected: model.connected,
                    compact: width == .compact,
                    openMembers: { if activeDetail != nil { membersSheet = true } }
                )
                if #available(iOS 26, *) {
                    ToolbarItem(placement: .principal) { title }.sharedBackgroundVisibility(.hidden)
                } else {
                    ToolbarItem(placement: .principal) { title }
                }
            }
            if !model.connected && model.offline && activeDetail != nil && model.agentAccess == .ready {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { model.retryConnection() } label: {
                        Text("重试")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(PhoneTheme.ink)
                    }
                    .disabled(model.busy)
                    .accessibilityLabel("重新连接")
                }
            }
            if let activeDetail, model.agentAccess == .ready {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { filesSheet = true } label: {
                        Label("群文件", systemImage: "folder").labelStyle(.iconOnly)
                    }
                    .accessibilityIdentifier("agent-room.files")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button {
                            membersSheet = true
                        } label: {
                            Label("管理成员（\(activeDetail.members.count)）", systemImage: "person.2")
                        }

                        Button {
                            let nextPinned = activeDetail.room.pinnedAt == nil
                            Task {
                                do {
                                    try await model.setRoomPinned(roomId: roomId, baseRevision: activeDetail.room.revision, pinned: nextPinned)
                                    if let cached = model.cachedAgentRoom(roomId) { show(cached) }
                                } catch {
                                    actionError = error.localizedDescription
                                }
                            }
                        } label: {
                            Label(activeDetail.room.pinnedAt != nil ? "取消置顶" : "置顶", systemImage: activeDetail.room.pinnedAt != nil ? "pin.slash" : "pin")
                        }
                        .disabled(!canWrite)

                        Button {
                            renameDraft = activeDetail.room.title
                            renamingRoom = true
                        } label: {
                            Label("重命名", systemImage: "pencil")
                        }
                        .disabled(!canWrite)

                        Button {
                            Task { await runControl(activeDetail.room.autoRelay ? "pause" : "resume") }
                        } label: {
                            Label(activeDetail.room.autoRelay ? "暂停自动回应" : "恢复自动回应", systemImage: activeDetail.room.autoRelay ? "pause.circle" : "play.circle")
                        }
                        .disabled(!canWrite)

                        if let wsId = activeDetail.room.workspaceId, !wsId.isEmpty {
                            let ws = model.snapshot["catalog"]["workspaces"].array.first { $0["id"].string == wsId }
                            if ws != nil, PhoneProject.valid(wsId) {
                                Button {
                                    guard model.privateSnapshot.confirmed, model.hasContentWindow,
                                          model.agentRoomSummary(roomId)?.workspaceId == wsId else { return }
                                    model.showWorkItems(false)
                                    model.tab = .code
                                    model.requestedProject = PhoneProjectRoute(id: wsId, host: model.generation,
                                        window: model.privateSnapshot.epoch, scope: model.snapshot["device"]["dataScope"].string)
                                } label: {
                                    Label("打开项目「\(PhoneConversation.visible(index.workspaceNameById[wsId] ?? wsId))」", systemImage: "folder")
                                }
                            }
                            let gitRepos = ws.map { PhoneWorktreeSlots.gitRepoCount($0).git } ?? 0
                            let nextWt = !activeDetail.room.worktree
                            Button {
                                Task {
                                    do {
                                        let updated = try await model.patchAgentRoom(
                                            roomId: roomId,
                                            baseRevision: activeDetail.room.revision,
                                            fields: ["worktree": .bool(nextWt)]
                                        )
                                        show(updated)
                                        model.notify(nextWt ? "已开启独立工作树（下轮生效）" : "已切换为共享项目目录（下轮生效）")
                                    } catch {
                                        actionError = error.localizedDescription
                                    }
                                }
                            } label: {
                                Label(
                                    activeDetail.room.worktree
                                        ? "切换为共享项目目录"
                                        : (gitRepos > 1 ? "开启独立工作树（\(gitRepos) 仓）" : "开启独立工作树"),
                                    systemImage: activeDetail.room.worktree ? "folder" : "arrow.triangle.branch"
                                )
                            }
                            .disabled(!canWrite || (nextWt && gitRepos == 0))
                        }

                        Divider()

                        Button(role: .destructive) {
                            confirmDelete = true
                        } label: {
                            Label("删除聊天室", systemImage: "trash")
                        }
                        .disabled(!canWrite)
                    } label: {
                        Label("更多", systemImage: "ellipsis").labelStyle(.iconOnly)
                    }
                }
            }
        }
        .onChange(of: syncKey, initial: true) { _, _ in
            consumePendingRoomSessionRef()
            requestRefresh(incremental: detail != nil || model.cachedAgentRoom(roomId) != nil)
        }
        .onChange(of: model.agentAccess) { _, access in
            if access == .ready {
                requestRefresh(incremental: detail != nil || model.cachedAgentRoom(roomId) != nil)
            } else {
                refreshTask?.cancel()
                refreshTask = nil
                refreshInFlight = false
                refreshDirty = false
                detail = nil
                timeline.clear()
                membersSheet = false
                filesSheet = false
                decisionTarget = nil
                drawerTarget = nil
            }
        }
        .onAppear {
            consumePendingRoomSessionRef()
        }
        .onDisappear {
            refreshTask?.cancel()
            refreshTask = nil
            refreshInFlight = false
            refreshDirty = false
        }
        .onChange(of: model.roomHandoffTick) { _, _ in
            consumePendingRoomSessionRef()
        }
        .onChange(of: model.contentGeneration) { _, _ in
            if !model.hasContentWindow {
                refreshTask?.cancel()
                refreshTask = nil
                refreshInFlight = false
                refreshDirty = false
                detail = nil
                timeline.clear()
                optimisticBubble = nil
                membersSheet = false
                filesSheet = false
                decisionTarget = nil
                drawerTarget = nil
            }
        }
        .onChange(of: model.decisionFocus?.target, initial: true) { _, _ in
            guard let focus = model.decisionFocus, !focus.target.isSettlement, model.selectedRoomId == roomId,
                  index.taskById[focus.target.session]?["roomOf"]["roomId"].string == roomId else { return }
            model.decisionFocus = nil
            decisionTarget = RoomDecisionTarget(sessionId: focus.target.session, push: focus.target, intent: focus.intent)
        }
        .sheet(item: $decisionTarget) { target in
            RoomDecisionSheet(roomId: roomId, target: target)
        }
        .sheet(isPresented: $filesSheet) {
            AgentRoomFilesSheet(roomId: roomId, locate: locateFileMessage)
        }
        .sheet(isPresented: $membersSheet) {
            if let sheetDetail = detail ?? model.cachedAgentRoom(roomId) {
                AgentRoomMembersSheet(
                    detail: sheetDetail,
                    allAgents: index.allAgents,
                    canWrite: canWrite,
                    onToggleMember: { agentId, inRoom in
                        await toggleMember(detail: sheetDetail, agentId: agentId, inRoom: inRoom)
                    },
                    onOpenSession: { sid in
                        membersSheet = false
                        drawerTarget = DrawerTarget(sessionId: sid, initialTab: 0, isCodeSession: false)
                    },
                    onOpenRemote: { hostId in
                        membersSheet = false
                        Task { await model.openRemoteRoomComputer(hostId: hostId, sessionId: nil) }
                    }
                )
            }
        }
        .sheet(item: $drawerTarget) { target in
            AgentRoomDrawerSheet(
                roomId: roomId,
                sessionId: target.sessionId,
                initialTab: target.initialTab,
                isCodeSession: target.isCodeSession,
                canWrite: canWrite,
                onOpenFullSession: {
                    drawerTarget = nil
                    model.openAppOriginSession(target.sessionId)
                }
            )
        }
        .alert("重命名聊天室", isPresented: $renamingRoom) {
            TextField("聊天室名称", text: $renameDraft)
            Button("取消", role: .cancel) {}
            Button("保存") {
                guard let current = detail else { return }
                let next = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !next.isEmpty, next != current.room.title else { return }
                Task {
                    do {
                        let updated = try await model.renameAgentRoom(roomId: roomId, baseRevision: current.room.revision, title: next)
                        show(updated)
                    } catch {
                        actionError = error.localizedDescription
                    }
                }
            }
            .disabled(renameDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .sheet(isPresented: $confirmDelete) {
            let roomTitle = detail?.room.title ?? summary?.title ?? "聊天室"
            let defaultClean = model.snapshot["catalog"]["worktreeCleanup"]["autoCleanPristineOnDelete"] != .bool(false)
            AgentRoomDeleteSheet(
                roomId: roomId,
                roomTitle: roomTitle,
                defaultClean: defaultClean,
                onDeleted: { released in
                    model.dropAttachments(PhoneModel.roomTray(roomId))
                    if released > 0 {
                        model.notify("已删除聊天室 · 释放 \(released) 个工作树")
                    }
                }
            )
        }
    }

    @ViewBuilder
    private func renderTimelineLeaf(
        _ block: PhoneRoomTimelineBlock,
        detail: PhoneRoomDetail,
        rows: [String: RoomDerivedRow],
        index: PhoneRoomSnapshotIndex
    ) -> some View {
        switch block {
        case let .dispatch(_, groupMessages):
            let remoteInfoByHost: [String: RoomRemoteDisplayInfo] = {
                var map: [String: RoomRemoteDisplayInfo] = [:]
                for msg in groupMessages {
                    if let hostId = msg.remote?.hostId, map[hostId] == nil {
                        let info = model.roomRemoteComputerInfo(hostId: hostId)
                        map[hostId] = RoomRemoteDisplayInfo(name: info.name, online: info.online, paired: info.host != nil)
                    }
                }
                return map
            }()
            EquatableView(
                content: AgentRoomDispatchCardView(
                    messages: groupMessages,
                    waitingIds: Set(detail.room.activeSpeakers.filter { $0.waitingApproval && $0.remoteHostId == nil }.compactMap(\.messageId))
                        .intersection(groupMessages.map(\.id)),
                    agentById: index.agentById,
                    remoteInfoByHostId: remoteInfoByHost,
                    validTaskIds: index.validTaskIds,
                    canWrite: canWrite,
                    onInspect: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 0, isCodeSession: false) },
                    onOpenDiff: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 1, isCodeSession: false) },
                    onStopAll: { Task { await runControl("stop") } },
                    onStopMember: { aid in Task { await runControl("stop", agentId: aid) } },
                    onOpenRemote: { hostId, sid in
                        Task { await model.openRemoteRoomComputer(hostId: hostId, sessionId: sid) }
                    }
                )
            )
        case let .message(msg):
            let row = rows[msg.id]
            let isLatest = msg.id == timeline.latestId
            let grouped = row?.isGrouped ?? false
            VStack(alignment: .leading, spacing: 10) {
                if let divider = row?.timeDivider {
                    timeDivider(divider)
                }
                EquatableView(
                    content: AgentRoomMessageRowView(
                        message: msg,
                        agent: msg.agentId.flatMap { index.agentById[$0] },
                        remoteLabel: msg.remote.map { model.roomRemoteComputerInfo(hostId: $0.hostId).name },
                        replyPreview: row?.replyPreview,
                        referencedSessions: row?.referencedSessions ?? [],
                        mentionAgents: index.mentionAgents,
                        agentById: index.agentById,
                        roomMentionChips: index.roomMentionChips,
                        fileScope: row?.fileScope,
                        isRichSurface: row?.isRichSurface ?? false,
                        isGrouped: grouped,
                        isLatest: isLatest,
                        isAnchored: anchoredMessageId == msg.id,
                        canInspectSideSession: row?.canInspectSideSession ?? false,
                        canDecide: recordsDecisions && !detail.room.archived && row?.takesDecision == true,
                        canResumeHold: detail.room.held.contains(msg.id),
                        isResuming: resumingHolds.contains(msg.id),
                        canWrite: canWrite,
                        onInspect: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 0, isCodeSession: false) },
                        onOpenDiff: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 1, isCodeSession: false) },
                        onOpenCodeDiff: { sid in drawerTarget = DrawerTarget(sessionId: sid, initialTab: 1, isCodeSession: true) },
                        onOpenSession: { sid in model.openAppOriginSession(sid) },
                        onOpenFile: { ref, root, sid in files.open(model, reference: ref, root: root, session: sid) },
                        onOpenAttachment: { chip in files.open(model, reference: chip.id, root: PreviewFiles.attachmentRoot, session: roomId) },
                        onJumpToMessage: { targetId in
                            jumpToMessageId = targetId
                            jumpToMessageTick &+= 1
                        },
                        onReply: { replyTo = msg },
                        onDecide: { composerInsertion = ComposerInsertion(kind: .decide(on: msg.id)) },
                        onRetry: {
                            if case let .agent(aid, _, _, _) = msg.author {
                                Task { await runControl("retry", agentId: aid, messageId: msg.id) }
                            }
                        },
                        onStop: {
                            if case let .agent(aid, _, _, _) = msg.author {
                                Task { await runControl("stop", agentId: aid) }
                            }
                        },
                        onResumeHold: { Task { await resumeHold(msg.id) } }
                    )
                )
            }
            .padding(.top, grouped ? -9 : 0)
        }
    }

    private func displayRow(
        _ row: PhoneRoomDisplayRow,
        detail: PhoneRoomDetail,
        rows: [String: RoomDerivedRow],
        index: PhoneRoomSnapshotIndex
    ) -> some View {
        Group {
            switch row {
            case let .fold(fold, isOpen):
                foldRow(fold, isOpen: isOpen, index: index)
            case let .block(block, isStep):
                // One view either way, so a message keeps its state as its round folds.
                renderTimelineLeaf(block, detail: detail, rows: rows, index: index)
                    .padding(.leading, isStep ? 11 : 0)
                    .overlay(alignment: .leading) {
                        Rectangle().fill(PhoneTheme.lineStrong).frame(width: 1).opacity(isStep ? 1 : 0)
                            .accessibilityHidden(true)
                    }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        // A reply eases as it ends. Where its row goes when the round folds is no part of that.
        .geometryGroup()
        .overlay(alignment: .top) { Color.clear.frame(height: 0).id(RowTop(id: row.id)) }
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { [places] in places.byId[row.id] = $0 }
        .onDisappear { [places] in places.byId[row.id] = nil }
    }

    private func foldRow(_ fold: PhoneRoomFold, isOpen: Bool, index: PhoneRoomSnapshotIndex) -> some View {
        let names = fold.agentIds.compactMap { index.agentById[$0]?.name }.map { PhoneConversation.visible($0) }
        let summaryText = names.isEmpty
            ? "经过 \(fold.stepCount) 步协作"
            : "经过 \(fold.stepCount) 步协作 · \(names.joined(separator: "、"))"
        let shape = RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous)
        return Button {
            holdsPlace = true
            places.held = places.inSight(timeline.display).filter { $0.row.id == fold.id }
            withAnimation(PhoneMotion.moving(.micro, reduce: reduceMotion)) {
                if isOpen { openedRounds.remove(fold.roundId) } else { openedRounds.insert(fold.roundId) }
            }
        } label: {
            HStack(spacing: 8) {
                if !fold.agentIds.isEmpty {
                    HStack(spacing: -4) {
                        ForEach(Array(fold.agentIds.prefix(4)), id: \.self) { aid in
                            AgentFace(avatar: index.agentById[aid]?.avatar ?? .unknown, size: 18, still: true)
                        }
                    }
                    .accessibilityHidden(true)
                }
                Text(summaryText)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(PhoneTheme.ink2)
                    .lineLimit(1)
                if fold.changedFiles > 0 {
                    Text("修改了 \(fold.changedFiles) 个文件")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(PhoneTheme.muted)
                }
                Spacer(minLength: 4)
                HStack(spacing: 3) {
                    Text(isOpen ? "收起过程" : "查看过程").font(.caption2)
                    Image(systemName: isOpen ? "chevron.down" : "chevron.right").font(PhoneIcon.mark).accessibilityHidden(true)
                }
                .foregroundStyle(PhoneTheme.muted)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .frame(minHeight: 44)
            .background(PhoneTheme.raised, in: shape)
            .overlay { shape.strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border) }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(isOpen ? "已展开" : "已收起")
    }

    /** Leaves the held row where it was. One that folded gives its place to its round's row, which has to be in sight. */
    private func keepPlace(in display: [PhoneRoomDisplayRow], proxy: ScrollViewProxy) {
        let held = places.held, prepends = places.prepends
        places.held = []
        places.prepends = false
        for place in held {
            let stays = display.first { $0.continues(place.row) }
            guard let id = stays?.id ?? place.row.messageId.flatMap(display.fold(of:))?.fold.id else { continue }
            // Down the page only: the middle of a row stays in the middle of the page.
            let top = UnitPoint(x: 0.5, y: stays == nil ? max(0, place.top) : place.top)
            guard prepends else { return proxy.scrollTo(RowTop(id: id), anchor: top) }
            // Nothing inside a row that is not drawn can be scrolled to. Its height says which point of it belongs at which of the page.
            let rest = 1 - place.height
            proxy.scrollTo(id, anchor: abs(rest) < 0.01 ? .top : UnitPoint(x: 0.5, y: place.top / rest))
            Task { await bring(id, in: display, proxy: proxy) { proxy.scrollTo(RowTop(id: id), anchor: top) } }
            return
        }
    }

    /**
     * Gets a row drawn and puts it in its place. A lazy list only guesses where a row far away stands, and keeps to its guess
     * however often it is asked. So it is asked for rows on the way there, half of what is left at a time.
     */
    private func bring(_ id: String, in display: [PhoneRoomDisplayRow], proxy: ScrollViewProxy, place: () -> Void) async {
        guard let target = display.firstIndex(where: { $0.id == id }) else { return }
        var reached: Int?, settled: CGRect?
        for _ in 0 ..< 30 {
            try? await Task.sleep(for: .milliseconds(16))
            guard !Task.isCancelled else { return }
            if let frame = places.byId[id] {
                if frame == settled { return }
                settled = frame
                place()
                continue
            }
            let drawn = display.indices.filter { places.byId[display[$0].id] != nil }
            guard let first = drawn.first, let last = drawn.last else { continue }
            let isAbove = target < first, edge = isAbove ? first : last
            let next = reached == edge ? edge + (isAbove ? -1 : 1) : (target + edge + (isAbove ? 0 : 1)) / 2
            reached = edge
            proxy.scrollTo(display[next].id, anchor: isAbove ? .top : .bottom)
        }
    }

    /** Goes where a jump leads, once nothing hides the message: neither its folded round nor being among the earlier ones. */
    private func seek(_ targetId: String, in display: [PhoneRoomDisplayRow], proxy: ScrollViewProxy) {
        places.held = []
        let earlier = timeline.earlier
        let isEarlier = earlier.contains { $0.shows(targetId) } || earlier.fold(of: targetId) != nil
        let round = isEarlier ? earlier.fold(of: targetId) : display.fold(of: targetId)
        guard isEarlier || round?.isOpen == false else { return reveal(targetId, in: display, proxy: proxy) }
        if isEarlier { showsEarlier = true }
        if let round, !round.isOpen {
            holdsPlace = true
            openedRounds.insert(round.fold.roundId)
        }
    }

    /** Shows the message a jump leads to. */
    private func reveal(_ targetId: String, in display: [PhoneRoomDisplayRow], proxy: ScrollViewProxy) {
        jumpToMessageId = nil
        // A local reply stands under its orchestration card as well: its own words are the better place.
        guard let row = display.last(where: { $0.shows(targetId) }) else { return }
        nearBottom = false
        let isLaidOut = !showsEarlier || places.byId[row.id] != nil
        withAnimation(isLaidOut ? PhoneMotion.moving(.micro, reduce: reduceMotion) : nil) {
            proxy.scrollTo(row.id, anchor: .center)
        }
        anchorClearTask?.cancel()
        withAnimation(PhoneMotion.moving(.micro, reduce: reduceMotion)) {
            anchoredMessageId = targetId
        }
        anchorClearTask = Task {
            if !isLaidOut { await bring(row.id, in: display, proxy: proxy) { proxy.scrollTo(row.id, anchor: .center) } }
            try? await Task.sleep(for: .milliseconds(1600))
            guard !Task.isCancelled else { return }
            await MainActor.run {
                withAnimation(PhoneMotion.moving(.micro, reduce: reduceMotion)) {
                    if anchoredMessageId == targetId { anchoredMessageId = nil }
                }
            }
        }
    }

    @ViewBuilder
    private func roomTimeline(_ detail: PhoneRoomDetail, index: PhoneRoomSnapshotIndex, motion: RoomDockMotion) -> some View {
        let derived = timelineDerived(for: detail, index: index)
        let display = derived.display
        let rows = derived.rows
        let streamingPulse = "\(detail.messages.last?.id ?? "")|\(detail.messages.last?.text.count ?? 0)"
        ScrollViewReader { proxy in
            GeometryReader { bounds in
                ScrollView {
                    RoomColumn(lazily: showsEarlier) {
                        if detail.hasOlder || !timeline.earlier.isEmpty {
                            HStack {
                                Spacer()
                                Button {
                                    if timeline.earlier.isEmpty {
                                        Task { await loadOlder() }
                                    } else {
                                        places.held = places.inSight(display)
                                        places.prepends = true
                                        showsEarlier = true
                                    }
                                } label: {
                                    if loadingOlder { ProgressView().controlSize(.small).frame(minWidth: 44, minHeight: 44) }
                                    else {
                                        Text("加载更早消息")
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(PhoneTheme.muted)
                                            .padding(.horizontal, 14)
                                            .frame(minHeight: 44)
                                            .contentShape(Rectangle())
                                    }
                                }
                                .buttonStyle(.plain)
                                .disabled(loadingOlder || (timeline.earlier.isEmpty && !model.transportReady))
                                Spacer()
                            }
                            .padding(.top, 4)
                        }

                    if display.isEmpty && optimisticBubble == nil {
                        emptyState(detail, index: index)
                    } else {
                        ForEach(display) { displayRow($0, detail: detail, rows: rows, index: index) }
                    }

                    // A live update can deliver the message before its own request returns: from then on only that one is drawn.
                    if let pending = optimisticBubble, !detail.messages.contains(where: { $0.requestId == pending.requestId }) {
                        let place = PhoneAgentRooms.outgoingPlacement(after: display.last?.block, at: pending.at, isReply: pending.replyPreview != nil)
                        VStack(alignment: .leading, spacing: 10) {
                            if let divider = place.divider { timeDivider(divider) }
                            VStack(alignment: .trailing, spacing: 4) {
                                VStack(alignment: .leading, spacing: 8) {
                                    if let reply = pending.replyPreview {
                                        RoomReplyQuoteStrip(preview: reply)
                                    }
                                    if !pending.text.isEmpty {
                                        RoomPersonBodyView(
                                            text: pending.text,
                                            mentionAgents: index.mentionAgents,
                                            agentById: index.agentById,
                                            sessionTitles: [:]
                                        )
                                    } else if pending.attachmentCount > 0 {
                                        Text("正在发送 \(pending.attachmentCount) 个附件…")
                                            .font(PhoneTheme.body)
                                            .foregroundStyle(PhoneTheme.muted)
                                    }
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 9)
                                .background(PhoneTheme.bubble, in: personBubbleShape(grouped: place.grouped))
                                .opacity(0.75)
                                .containerRelativeFrame(.horizontal, alignment: .trailing) { width, _ in width * 0.86 }
                                // The spinner is drawn beside the words, not laid out: the line is as tall as the time that replaces it.
                                Text("发送中…")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(PhoneTheme.faint)
                                    .padding(.leading, 21)
                                    .overlay(alignment: .leading) {
                                        ProgressView().controlSize(.mini).tint(PhoneTheme.muted).accessibilityHidden(true)
                                    }
                            }
                            .frame(maxWidth: .infinity, alignment: .trailing)
                        }
                        .padding(.top, place.grouped ? -9 : 0)
                    }

                    if detail.room.stoppedByRelayLimit {
                        HStack(spacing: 10) {
                            Image(systemName: "pause.circle.fill").foregroundStyle(PhoneTheme.amberIcon)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Agent 已连续回应 \(detail.room.relayLimit) 轮").font(.footnote.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                                Text("已暂停自动回应，发消息或点右侧继续。").font(.caption).foregroundStyle(PhoneTheme.muted)
                            }
                            Spacer()
                            Button("继续") { Task { await runControl("continue-limit") } }
                                .buttonStyle(PhoneActionStyle(.primary))
                                .disabled(!canWrite)
                        }
                        .padding(12)
                        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).stroke(PhoneTheme.amber.opacity(0.4), lineWidth: PhoneSurface.border))
                    }

                    Color.clear
                        .frame(height: 1)
                        .id("room-bottom")
                        .onGeometryChange(for: Bool.self) { $0.frame(in: .global).minY - bounds.frame(in: .global).maxY <= 120 } action: { isNear in
                            if #unavailable(iOS 18) { nearBottom = isNear }
                        }
                        .onDisappear {
                            if #unavailable(iOS 18) { nearBottom = false }
                        }
                }
                .padding(.horizontal, 16)
                .padding(.top, 20)
                .padding(.bottom, 14)
                .frame(maxWidth: 760, alignment: .leading)
                .frame(maxWidth: .infinity, minHeight: bounds.size.height, alignment: .top)
                // Messages that arrive with a dock row are placed at once: only the viewport's edge eases.
                .transaction(value: motion) { $0.animation = nil }
                .transaction(value: showsEarlier) { $0.animation = nil }
                }
                .modifier(RoomBottomAnchorModifier(follows: !holdsPlace))
                .onGeometryChange(for: CGRect.self) { _ in bounds.frame(in: .global) } action: { [places] in places.page = $0 }
                .modifier(RoomBottomProximityObserver(nearBottom: $nearBottom))
                .task(id: nearBottom) {
                    guard !nearBottom else { offersLatest = false; return }
                    do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
                    withAnimation(PhoneMotion.fading(.micro, reduce: reduceMotion)) { offersLatest = true }
                }
            }
            .overlay(alignment: .bottom) {
                if offersLatest && !nearBottom && !display.isEmpty {
                    PhoneFloatingPill {
                        Button {
                            nearBottom = true
                            holdsPlace = false
                            showsEarlier = false
                            let lastBlockId = display.last?.id
                            withAnimation(PhoneMotion.moving(.micro, reduce: reduceMotion)) {
                                if let lastBlockId { proxy.scrollTo(lastBlockId, anchor: .bottom) }
                                proxy.scrollTo("room-bottom", anchor: .bottom)
                            }
                        } label: { PhoneFloatingPillLabel(title: "回到最新", systemImage: "arrow.down") }
                    }
                    .background(KeyboardDismissExclusion())
                    .padding(.bottom, 6)
                    .transition(.opacity)
                }
            }
            .onChange(of: detail.messages.first?.id) { old, _ in
                // The page began inside a round. The older messages can name it: what was opened stays open.
                if let old, openedRounds.remove(PhoneAgentRooms.headRound) != nil,
                   let round = PhoneAgentRooms.roundId(of: old, in: detail.messages) {
                    openedRounds.insert(round)
                }
            }
            .onChange(of: [detail.messages.first?.id, display.first?.id]) { _, _ in
                if places.prepends { keepPlace(in: display, proxy: proxy) }
            }
            .onChange(of: timeline.folded) { _, _ in keepPlace(in: display, proxy: proxy) }
            .onChange(of: openedRounds) { _, _ in
                // The jump that opened the round.
                if let target = jumpToMessageId { seek(target, in: display, proxy: proxy) }
            }
            .onChange(of: showsEarlier) { _, shows in
                if let target = jumpToMessageId {
                    seek(target, in: display, proxy: proxy)
                } else if !shows, nearBottom {
                    proxy.scrollTo("room-bottom", anchor: .bottom)
                } else if !shows {
                    keepPlace(in: display, proxy: proxy)
                }
            }
            .onChange(of: detail.messages.last?.id, initial: true) { old, _ in
                guard old == nil || nearBottom else { return }
                holdsPlace = false
                let lastBlockId = display.last?.id
                if old == nil {
                    if let lastBlockId { proxy.scrollTo(lastBlockId, anchor: .bottom) }
                    proxy.scrollTo("room-bottom", anchor: .bottom)
                } else {
                    withAnimation(PhoneMotion.moving(.micro, reduce: reduceMotion)) {
                        if let lastBlockId { proxy.scrollTo(lastBlockId, anchor: .bottom) }
                        proxy.scrollTo("room-bottom", anchor: .bottom)
                    }
                }
            }
            .onChange(of: streamingPulse) { _, _ in
                guard nearBottom else { return }
                holdsPlace = false
                proxy.scrollTo("room-bottom", anchor: .bottom)
            }
            .onChange(of: scrollToBottomTick) { _, _ in
                nearBottom = true
                holdsPlace = false
                showsEarlier = false
                let lastBlockId = display.last?.id
                withAnimation(PhoneMotion.moving(.micro, reduce: reduceMotion)) {
                    if let lastBlockId { proxy.scrollTo(lastBlockId, anchor: .bottom) }
                    proxy.scrollTo("room-bottom", anchor: .bottom)
                }
            }
            .onChange(of: jumpToMessageTick) { _, _ in
                if let target = jumpToMessageId { seek(target, in: display, proxy: proxy) }
            }
            .onDisappear {
                anchorClearTask?.cancel()
                anchorClearTask = nil
            }
        }
    }

    private func timeDivider(_ words: String) -> some View {
        HStack {
            Spacer()
            Text(words)
                .font(.caption2.monospacedDigit())
                .foregroundStyle(PhoneTheme.muted)
                .padding(.horizontal, 10)
                .padding(.vertical, 3)
                .background(PhoneTheme.sunken.opacity(0.75), in: Capsule())
            Spacer()
        }
        .padding(.top, 2)
        .accessibilityLabel("时间分隔 \(words)")
    }

    private func emptyState(_ detail: PhoneRoomDetail, index: PhoneRoomSnapshotIndex) -> some View {
        VStack(spacing: 16) {
            HStack(spacing: -10) {
                ForEach(Array(detail.members.prefix(5).enumerated()), id: \.element.id) { idx, member in
                    let avatar = index.agentById[member.agentId]?.avatar ?? PhoneAgentAvatar.unknown
                    AgentFace(avatar: avatar, size: 42, still: true)
                        .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).stroke(PhoneTheme.canvas, lineWidth: 2.5))
                        .zIndex(Double(5 - idx))
                }
            }
            VStack(spacing: 6) {
                Text(PhoneConversation.visible(detail.room.title))
                    .font(.headline)
                    .foregroundStyle(PhoneTheme.ink)
                Text("直接发消息开始聊，或轻点下方成员 @ 它；输入 # 可随时引用代码会话。")
                    .font(.subheadline)
                    .foregroundStyle(PhoneTheme.muted)
                    .multilineTextAlignment(.center)
            }
            FlowChipsView(members: detail.members, agentById: index.agentById) { name in
                composerInsertion = ComposerInsertion(kind: .prefixText("@\(name) "))
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 52)
        .padding(.horizontal, 12)
    }

    private func approvalStrip(_ tasks: [NativeJSON]) -> some View {
        VStack(spacing: 6) {
            ForEach(tasks, id: \.id) { task in
                let sid = task["id"].string ?? ""
                let name = task["roomOf"]["agentId"].string.flatMap { model.roomSnapshotIndex().agentById[$0]?.name }
                let title = PhoneConversation.visible(name ?? "成员") + ((task["pendingQuestions"].integer ?? 0) > 0 ? " 等你回答" : " 等你审批")
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(PhoneTheme.amberIcon).accessibilityHidden(true)
                    Text(title).font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                    Spacer()
                    Button("去处理") {
                        decisionTarget = RoomDecisionTarget(sessionId: sid)
                    }
                    .accessibilityLabel("去处理，" + title)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(PhoneTheme.amber)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .padding(.horizontal, 14).padding(.vertical, 2)
                .background(PhoneTheme.amber.opacity(0.10))
                .transition(.identity)
            }
        }
        // With an identity of their own the rows would otherwise slide as one of them settles.
        .animation(nil, value: tasks.map(\.id))
        .overlay(alignment: .top) { Divider() }
    }

    private func refreshRoom(incremental: Bool) async {
        guard model.transportReady else { return }
        if detail == nil {
            if let diskCached = await model.hydrateCachedAgentRoom(roomId) {
                show(diskCached)
            } else {
                loading = true
            }
        }
        let res = await model.loadAgentRoom(roomId, incremental: incremental || detail != nil)
        loading = false
        switch res {
        case let .success(next):
            show(next)
            loadError = nil
            actionError = nil
            roomMissing = false
        case let .failure(err):
            if let refusal = err as? NativeHostRefusal, refusal.status == 404 {
                detail = nil
                timeline.clear()
                roomMissing = true
                loadError = nil
            } else if !(err is CancellationError) {
                if detail == nil {
                    loadError = err.localizedDescription
                } else if model.transportReady {
                    actionError = "未能同步最新消息：\(err.localizedDescription)"
                }
            }
        }
    }

    private func locateFileMessage(_ messageId: String) async -> Bool {
        let host = model.generation, window = model.privateSnapshot.epoch
        var previous: String?
        // Native pages can be clipped for size. A progress check bounds the walk even with short pages.
        for _ in 0...400 {
            guard !Task.isCancelled, filesSheet, model.generation == host, model.privateSnapshot.accepts(window),
                  model.selectedRoomId == roomId, let current = model.cachedAgentRoom(roomId) ?? detail else { return false }
            if current.messages.contains(where: { $0.id == messageId }) {
                detail = current
                nearBottom = false
                jumpToMessageId = messageId
                jumpToMessageTick &+= 1
                return true
            }
            guard current.hasOlder, let first = current.messages.first?.id, previous != first else { return false }
            previous = first
            guard case .success = await model.loadOlderRoomMessages(roomId) else { return false }
        }
        return false
    }

    private func loadOlder() async {
        guard !loadingOlder else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        switch await model.loadOlderRoomMessages(roomId) {
        case let .success(next):
            showsEarlier = true
            show(next)
        case let .failure(err):
            if !(err is CancellationError) {
                actionError = err.localizedDescription
            }
        }
    }

    private func runControl(_ action: String, agentId: String? = nil, messageId: String? = nil) async {
        actionError = nil
        do {
            let next = try await model.controlAgentRoom(roomId: roomId, action: action, agentId: agentId, messageId: messageId)
            show(next)
        } catch {
            actionError = error.localizedDescription
        }
    }

    /** Begins the step a stop line is about. A refusal means the line is out of date, so the room is read again. */
    private func resumeHold(_ messageId: String) async {
        guard resumingHolds.insert(messageId).inserted else { return }
        defer { resumingHolds.remove(messageId) }
        actionError = nil
        do {
            show(try await model.controlAgentRoom(roomId: roomId, action: "resume", messageId: messageId))
        } catch {
            // Not `requestRefresh`: it reads nothing while the list agrees with the copy this phone holds.
            if case let .success(latest) = await model.loadAgentRoom(roomId, incremental: false) { show(latest) }
            actionError = error.localizedDescription
        }
    }

    private func toggleMember(detail: PhoneRoomDetail, agentId: String, inRoom: Bool) async -> String? {
        let key = inRoom ? "removeMemberId" : "addMemberId"
        do {
            let next = try await model.patchAgentRoom(roomId: roomId, baseRevision: detail.room.revision, fields: [key: .string(agentId)])
            show(next)
            return nil
        } catch let refusal as NativeHostRefusal where refusal.status == 409 && refusal.code == "room-conflict" {
            do {
                let latest = try await model.loadAgentRoom(roomId, incremental: false).get()
                let next = try await model.patchAgentRoom(roomId: roomId, baseRevision: latest.room.revision, fields: [key: .string(agentId)])
                show(next)
                return nil
            } catch {
                return error.localizedDescription
            }
        } catch {
            return error.localizedDescription
        }
    }
}

/**
 * The rows of a room. The newest rounds fold while somebody reads them, and a lazy stack only guesses the height of what it
 * has not drawn: with tall rows gone, the end it scrolls to is empty. So they are laid out in full, and only the way back
 * through a long room is lazy.
 */
private struct RoomColumn<Content: View>: View {
    let lazily: Bool
    @ViewBuilder let content: Content

    var body: some View {
        if lazily {
            LazyVStack(alignment: .leading, spacing: 16) { content }
        } else {
            VStack(alignment: .leading, spacing: 16) { content }
        }
    }
}

/** Anchors the room timeline natively to the bottom on open. While the reader holds a place, nothing below it may move the page. */
private struct RoomBottomAnchorModifier: ViewModifier {
    let follows: Bool

    func body(content: Content) -> some View {
        content.defaultScrollAnchor(follows ? .bottom : nil)
    }
}

private extension PhoneRoomDisplayRow {
    var block: PhoneRoomTimelineBlock? {
        if case let .block(block, _) = self { return block }
        return nil
    }

    /** One of the messages it stands for. */
    var messageId: String? {
        switch block {
        case let .message(message): message.id
        case let .dispatch(_, group): group.first?.id
        case nil: nil
        }
    }

    func shows(_ messageId: String) -> Bool {
        switch self {
        case .fold: false
        case let .block(.message(message), _): message.id == messageId
        case let .block(.dispatch(_, group), _): group.contains { $0.id == messageId }
        }
    }

    /** The same place after older messages arrived. The round of a fold row can have its own name only by then. */
    func continues(_ earlier: Self) -> Bool {
        if case let .fold(fold, _) = self, case let .fold(old, _) = earlier, let first = old.messageIds.first {
            return fold.messageIds.contains(first)
        }
        return id == earlier.id
    }
}

private extension [PhoneRoomDisplayRow] {
    /** The rounds drawn as one row. */
    var folded: [PhoneRoomFold] {
        compactMap { if case let .fold(fold, isOpen: false) = $0 { fold } else { nil } }
    }

    func fold(of messageId: String) -> (fold: PhoneRoomFold, isOpen: Bool)? {
        for case let .fold(fold, isOpen) in self where fold.messageIds.contains(messageId) { return (fold, isOpen) }
        return nil
    }
}

/** The rows above the room's input that take their height from its timeline. */
private struct RoomDockMotion: Equatable {
    let notice: Bool
    let reconnecting: Bool
    let control: Bool
    let approvals: [String]
}

/** Tracks whether the room timeline ScrollView is within 120 pt of the bottom without stealing scroll inertia. */
private struct RoomBottomProximityObserver: ViewModifier {
    @Binding var nearBottom: Bool

    func body(content: Content) -> some View {
        if #available(iOS 18, *) {
            content.onScrollGeometryChange(for: Bool.self) { geo in
                // `visibleRect` is the viewport itself. `containerSize` leaves out the bar's inset, which made this 116 pt
                // stricter than it reads: a room scrolled to its last message counted as having left the bottom.
                if geo.contentSize.height - geo.visibleRect.height <= 24 { return true }
                return geo.contentSize.height - geo.visibleRect.maxY <= 120
            } action: { _, isNear in
                if nearBottom != isNear { nearBottom = isNear }
            }
        } else {
            content
        }
    }
}

/** The room's title: its members' faces, its name, who is answering, and what it belongs to. A tap opens the members. */
private struct RoomFrameTitle: View {
    let room: PhoneRoomSummary
    let memberAvatars: [PhoneAgentAvatar]
    let memberCount: Int
    let projectName: String?
    let agentById: [String: PhoneAgentEntry]
    let connected: Bool
    let compact: Bool
    let openMembers: () -> Void

    private var answering: String? {
        guard !room.activeSpeakers.isEmpty else { return nil }
        let names = room.activeSpeakers.prefix(2).map { PhoneConversation.visible(agentById[$0.agentId]?.name ?? "Agent") }
        return names.joined(separator: "、") + (room.activeSpeakers.count > 2 ? " 等 \(room.activeSpeakers.count) 位正在回应…" : " 正在回应…")
    }

    var body: some View {
        let limited = connected && room.stoppedByRelayLimit
        let answering = connected && !limited ? answering : nil
        let state: AgentBarState? = limited ? AgentBarState(words: "等你继续", face: .waiting)
            : answering.map { AgentBarState(words: $0, face: .running) }
        let facts = [
            projectName.flatMap { $0.isEmpty ? nil : PhoneConversation.visible($0) },
            "\(memberCount) 位成员",
            !room.autoRelay && !limited ? "自动回应已暂停" : nil,
        ].compactMap { $0 }.joined(separator: " · ")
        AgentBarTitle(
            name: PhoneConversation.visible(room.title), state: state, detail: answering == nil ? facts : nil, compact: compact,
            spoken: "\(PhoneConversation.visible(room.title))，\(memberCount) 位成员", action: openMembers
        ) { RoomAvatarCollageView(avatars: memberAvatars, size: compact ? 28 : 32) }
    }
}

/**
 * Isolated composer subview owning `draft`, `sessionRefs`, `sending`, dictation, and attachments so typing never
 * re-evaluates `AgentRoomView`'s timeline `LazyVStack` or `groupTimeline`.
 */
private struct AgentRoomComposerView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let roomId: String
    let detail: PhoneRoomDetail
    let index: PhoneRoomSnapshotIndex
    let canWrite: Bool
    @Binding var focused: Bool
    @Binding var replyTo: PhoneRoomMessage?
    @Binding var insertion: AgentRoomView.ComposerInsertion?
    @Binding var externalError: String?
    let onRetryRefresh: () -> Void
    let onOptimisticSend: (AgentRoomView.OptimisticRoomBubble?) -> Void
    let onDetailUpdated: (PhoneRoomDetail) -> Void
    let onStopAll: () -> Void

    @State private var draft = ""
    @State private var sessionRefs: [(id: String, title: String)] = []
    @State private var sending = false
    @State private var showSpinner = false
    @State private var spinnerTask: Task<Void, Never>?
    @State private var pendingSendRequestId: String?
    @State private var unknownOutcomePayload: (requestId: String, text: String, replyTo: PhoneRoomMessage?, refs: [(id: String, title: String)], round: PhoneRoomRound?, attachments: [String])?
    @State private var planningRoom: PhoneRoomSummary?
    @State private var round: PhoneRoomRound?

    private var localPeople: [PhoneAgentEntry] {
        detail.room.memberIds.compactMap { index.agentById[$0] }.filter { $0.available && $0.destination == .local }
    }

    private var roundAvailable: Bool {
        model.snapshot["catalog"]["features"]["roomCollaboration"].bool && model.hasContentWindow && canWrite
    }

    private var acceptsRound: Bool {
        guard let round else { return true }
        return roundAvailable && round.matches(detail.room) && replyTo == nil && sessionRefs.isEmpty && !model.hasAttachments(attachKey)
            && round.responders.allSatisfy { id in localPeople.contains { $0.id == id } }
    }

    /** What the draft refers to: a quoted reply, or the one a decision is recorded on. */
    private var quoted: PhoneRoomMessage? {
        replyTo ?? round?.replyTo.flatMap { id in detail.messages.first { $0.id == id } }
    }

    @ViewBuilder private var roundControl: some View {
        if unknownOutcomePayload == nil, roundAvailable, (round != nil || replyTo == nil && sessionRefs.isEmpty && !model.hasAttachments(attachKey)) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    Button {
                        focused = false
                        planningRoom = detail.room
                    } label: {
                        Label(round?.mode.roomLabel ?? "选择回应人", systemImage: "person.2").frame(minHeight: 44)
                    }
                    .disabled(sending)
                    Spacer(minLength: 0)
                    if let round {
                        let names = round.responders.compactMap { index.agentById[$0]?.name }.joined(separator: round.mode == .relay ? " → " : "、")
                        Text(!acceptsRound ? "请重选或移除本轮安排" : round.mode == .decision ? "全室可见，只记录" : PhoneConversation.visible(names)).lineLimit(2)
                        Button { chooseRound(nil) } label: {
                            Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44)
                        }.accessibilityLabel("移除本轮安排").disabled(sending)
                    } else { Text("全室可见") }
                }
            }
            .font(.caption)
            .foregroundStyle(PhoneTheme.ink2)
            .padding(.horizontal, 12)
            .sheet(item: $planningRoom) { frozen in
                RoomRoundPicker(room: frozen, people: localPeople, round: round?.matches(frozen) == true ? round : nil) { next in
                    chooseRound(next)
                    focused = true
                }
            }
        }
    }
    @State private var openedHost: UUID?
    @State private var openedWindow: UUID?
    @State private var editorSelection = NSRange(location: 0, length: 0)
    @State private var editorComposing = false
    @State private var editorSelectionRequest: EditorSelectionRequest?
    @State private var dismissedQueryRange: NSRange?
    @State private var highlightedIndex = 0
    @State private var attachSource: AttachSource?
    @StateObject private var dictation = LocalDictation()

    private var attachKey: String { PhoneModel.roomTray(roomId) }
    private var draftKey: String { round?.draftKey(attachKey) ?? attachKey }

    private func chooseRound(_ next: PhoneRoomRound?) {
        guard !sending, unknownOutcomePayload == nil, model.generation == openedHost,
              model.privateSnapshot.epoch == openedWindow, model.hasContentWindow else { return }
        guard next == nil || next?.matches(detail.room) == true else {
            externalError = "提问或参与成员已变化，请重新选择。"
            return
        }
        let key = next?.draftKey(attachKey) ?? attachKey
        if key != draftKey {
            dictation.cancel()
            model.holdDraft(draft, for: draftKey)
            let text = model.takeDraft(for: key) ?? ""
            let caret = NSRange(location: (text as NSString).length, length: 0)
            editorSelection = caret
            editorSelectionRequest = EditorSelectionRequest(text: text, range: caret)
            draft = text
        }
        round = next
        pendingSendRequestId = nil
    }

    private func resolveLocalAttachmentTarget() -> (harnessId: String, model: PhoneModelChoice?, hasLocal: Bool) {
        let memberById = Dictionary(detail.members.map { ($0.agentId, $0) }, uniquingKeysWith: { _, latest in latest })
        func makeTarget(agentId: String, member: PhoneRoomMember) -> (String, PhoneModelChoice?, Bool) {
            let record = PhoneAgents.record(model.snapshot, id: agentId)
            let hid = member.harnessOverride ?? record["harnessId"].string ?? "standard"
            let modelChoice: PhoneModelChoice? = {
                guard let pid = record["model"]["providerId"].string,
                      let mid = record["model"]["model"].string else { return nil }
                return PhoneModelChoice(providerId: pid, providerName: pid, model: mid, effort: record["model"]["effort"].string)
            }()
            return (hid, modelChoice, true)
        }
        // Prefer the latest local Agent who spoke in this room, falling back to the first local member.
        for msg in detail.messages.reversed() {
            if case let .agent(aid, _, _, _) = msg.author,
               let member = memberById[aid],
               let entry = index.agentById[aid],
               entry.destination == .local {
                return makeTarget(agentId: aid, member: member)
            }
        }
        for member in detail.members {
            if let entry = index.agentById[member.agentId], entry.destination == .local {
                return makeTarget(agentId: member.agentId, member: member)
            }
        }
        return ("standard", nil, false)
    }

    private func resolveDefaultResponderName() -> String? {
        for msg in detail.messages.reversed() {
            if case let .agent(aid, name, _, _) = msg.author {
                return index.agentById[aid]?.name ?? name
            }
        }
        if let first = detail.members.first {
            return index.agentById[first.agentId]?.name
        }
        return nil
    }

    private func makeImagePasteHandler(hasLocal: Bool, selection: NativeJSON?, harness: NativeJSON) -> (@MainActor ([NSItemProvider]) async -> Void)? {
        guard canWrite, hasLocal else { return nil }
        let key = attachKey
        let host = model.generation, reading = model.contentGeneration, window = model.privateSnapshot.epoch
        return { providers in
            guard model.generation == host, model.contentGeneration == reading, model.privateSnapshot.accepts(window) else { return }
            model.pasteAttachments(providers, key: key, selection: selection, harness: harness)
        }
    }

    private func replaceRange(_ range: NSRange, with replacement: String) {
        let ns = draft as NSString
        guard range.location >= 0, NSMaxRange(range) <= ns.length else { return }
        let updated = ns.replacingCharacters(in: range, with: replacement)
        let nextCaret = NSRange(location: range.location + (replacement as NSString).length, length: 0)
        draft = updated
        editorSelection = nextCaret
        editorSelectionRequest = EditorSelectionRequest(text: updated, range: nextCaret)
        dismissedQueryRange = nil
        highlightedIndex = 0
    }

    private func insertAtCaret(_ symbol: String, existingHit: (range: NSRange, query: String)?) {
        if let hit = existingHit, hit.query.isEmpty {
            replaceRange(hit.range, with: "")
            focused = true
            return
        }
        let ns = draft as NSString
        let loc = min(max(0, editorSelection.location), ns.length)
        let sel = NSRange(location: loc, length: min(editorSelection.length, ns.length - loc))
        let needsLeadingSpace: Bool = {
            guard loc > 0, let prevRange = Range(NSRange(location: loc - 1, length: 1), in: draft) else { return false }
            let ch = draft[prevRange].first
            return ch.map { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") } ?? false
        }()
        replaceRange(sel, with: (needsLeadingSpace ? " " : "") + symbol)
        focused = true
    }

    private func selectMention(_ entry: PhoneAgentEntry, replacing range: NSRange) {
        replaceRange(range, with: "@\(entry.name) ")
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    private func selectSession(_ task: NativeJSON, replacing range: NSRange) {
        let sid = task["id"].string ?? ""
        let rawTitle = task["title"].string ?? sid
        let label = String(rawTitle.replacingOccurrences(of: "\\s+", with: "-", options: .regularExpression).prefix(24))
        if !sessionRefs.contains(where: { $0.id == sid }) {
            sessionRefs.append((id: sid, title: label))
        }
        replaceRange(range, with: "@#\(label) ")
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    var body: some View {
        let attachTarget = resolveLocalAttachmentTarget()
        let resolvedHarness = PhoneStart.harness(model.snapshot["catalog"], attachTarget.harnessId)
        let resolvedSelection: NativeJSON? = attachTarget.hasLocal
            ? PhoneAttachments.selection(harnessId: attachTarget.harnessId, workspaceId: detail.room.workspaceId, model: attachTarget.model)
            : nil
        let queryAllowed = focused && !editorComposing && !dictation.isActive
        let rawSessionHit = queryAllowed ? PhoneAgentRooms.sessionQuery(in: draft, selection: editorSelection) : nil
        let sessionHit = rawSessionHit.flatMap { $0.range == dismissedQueryRange ? nil : $0 }
        let rawMentionHit = (queryAllowed && sessionHit == nil) ? PhoneAgentRooms.mentionQuery(in: draft, selection: editorSelection) : nil
        let mentionHit = rawMentionHit.flatMap { $0.range == dismissedQueryRange ? nil : $0 }
        let memberSet = Set(detail.members.map(\.agentId))
        let suggestions: [PhoneAgentEntry] = {
            guard let hit = mentionHit else { return [] }
            let q = hit.query.lowercased()
            return index.allAgents
                .filter {
                    q.isEmpty
                        || $0.name.lowercased().contains(q)
                        || $0.duty.lowercased().contains(q)
                }
                .sorted { lhs, rhs in
                    let lm = memberSet.contains(lhs.id), rm = memberSet.contains(rhs.id)
                    if lm != rm { return lm }
                    return lhs.name < rhs.name
                }
                .prefix(8)
                .map { $0 }
        }()
        let sessionSuggestions: [NativeJSON] = {
            guard let hit = sessionHit else { return [] }
            return PhoneAgentRooms.eligibleCodeSessions(
                from: index.eligibleCodeTasks,
                query: hit.query,
                preferWorkspaceId: detail.room.workspaceId
            )
        }()
        let composerMentionMarkers: [PromptMentionChip] = {
            if sessionRefs.isEmpty { return index.roomMentionChips }
            return index.roomMentionChips + sessionRefs.map {
                PromptMentionChip(marker: "@#\($0.title)", name: $0.title, icon: .session)
            }
        }()
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasDraft = !trimmed.isEmpty
        let hasAttachments = model.hasAttachments(attachKey)
        let hasContent = hasDraft || hasAttachments
        let canDictate = canWrite && !sending && unknownOutcomePayload == nil && attachSource == nil
        let canSend = dictation.phase == .idle
            && acceptsRound && unknownOutcomePayload == nil
            && !editorComposing
            && canWrite
            && !sending
            && hasContent
            && (!hasAttachments || model.canBeginAttachmentSend(attachKey))
        let localActiveSpeakers = detail.room.activeSpeakers.filter { $0.remoteHostId == nil }
        let showsStop = !hasContent && !localActiveSpeakers.isEmpty && canWrite && dictation.phase == .idle
        let showsRunningStrip = hasContent && !localActiveSpeakers.isEmpty && canWrite && dictation.phase == .idle
        let expandedComposer = focused || !draft.isEmpty || hasAttachments || !sessionRefs.isEmpty
        let placeholder: String = {
            if !model.transportReady {
                if model.offline {
                    return "\(model.currentComputerName) 暂时离线，重连后可继续发消息"
                }
                if !model.showsReconnectingBanner {
                    return "正在恢复连接，稍后可发消息…"
                }
            }
            if let round { return round.mode == .decision ? "回复你的决定，不会派发任务" : "输入要发给聊天室的消息" }
            if let responder = resolveDefaultResponderName(), !responder.isEmpty {
                return "发给 \(PhoneConversation.visible(responder))，@ 成员或 # 会话…"
            }
            return "发消息，@ 成员或 # 引用代码会话…"
        }()
        let activePickerCount = sessionHit != nil ? sessionSuggestions.count : (mentionHit != nil ? suggestions.count : 0)
        let hasActivePicker = sessionHit != nil || (mentionHit != nil && !suggestions.isEmpty)
        let commandKeys: [String] = {
            var keys: [String] = []
            if hasActivePicker {
                keys.append(UIKeyCommand.inputEscape)
                if activePickerCount > 0 {
                    keys += [UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow, "\r", "\t"]
                }
            } else if canSend {
                keys.append("submit")
            }
            return keys
        }()

        VStack(spacing: 8) {
            roundControl
            if let unknown = unknownOutcomePayload {
                PendingWriteCard(title: "上次发送结果待确认", detail: "重试沿用原请求，不会重复发送") {
                    Button("放弃等待", role: .destructive) {
                        unknownOutcomePayload = nil
                        pendingSendRequestId = nil
                        externalError = nil
                    }
                    .buttonStyle(PhoneChipStyle())
                    .disabled(sending)
                    Button("重试同一请求") {
                        Task {
                            draft = unknown.text
                            replyTo = unknown.replyTo
                            sessionRefs = unknown.refs
                            pendingSendRequestId = unknown.requestId
                            round = unknown.round
                            await sendMessage(retry: true)
                        }
                    }
                    .buttonStyle(PhoneChipStyle(.amber))
                    .disabled(sending || !canWrite)
                }
                .padding(.horizontal, 12)
            } else if let actionError = externalError {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.circle").font(.caption).foregroundStyle(PhoneTheme.red).accessibilityHidden(true)
                    Text(actionError).font(.caption).foregroundStyle(PhoneTheme.red)
                    Spacer()
                    if actionError.hasPrefix("未能同步最新消息") {
                        Button("重试") {
                            externalError = nil
                            onRetryRefresh()
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PhoneTheme.accentText)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                        .buttonStyle(.plain)
                    }
                    Button { externalError = nil } label: {
                        Image(systemName: "xmark")
                            .font(PhoneIcon.action)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .foregroundStyle(PhoneTheme.muted)
                    .buttonStyle(.plain)
                    .accessibilityLabel("关闭错误提示")
                }
                .padding(.horizontal, 16)
            }

            if showsRunningStrip {
                let speakerNames = localActiveSpeakers.prefix(2).map { sp in
                    PhoneConversation.visible(index.agentById[sp.agentId]?.name ?? "Agent")
                }.joined(separator: "、")
                HStack(spacing: 8) {
                    ProgressView().controlSize(.mini).tint(PhoneTheme.muted).accessibilityHidden(true)
                    Text("\(speakerNames) 正在回应…")
                        .font(.caption)
                        .foregroundStyle(PhoneTheme.muted)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    Button {
                        onStopAll()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "stop.fill").scaledFont(9, weight: .bold).accessibilityHidden(true)
                            Text("停止")
                        }
                    }
                    .buttonStyle(PhoneChipStyle())
                    .disabled(sending)
                }
                .padding(.horizontal, 16)
            }

            if let hit = sessionHit {
                roomSessionPopover(hit: hit, items: sessionSuggestions)
            } else if let hit = mentionHit, !suggestions.isEmpty {
                roomMentionPopover(hit: hit, items: suggestions, memberSet: memberSet)
            }

            if let quoted {
                let refName: String = {
                    switch quoted.author {
                    case .person: return "我"
                    case let .agent(aid, name, _, _): return index.agentById[aid]?.name ?? name ?? "Agent"
                    case .system: return "系统"
                    }
                }()
                let refExcerpt = !quoted.text.isEmpty
                    ? PhoneAgentRooms.plainQuotePreview(quoted.text)
                    : quoted.attachments.count == 1
                        ? "[附件] \(quoted.attachments[0].name)"
                        : quoted.attachments.isEmpty ? "" : "[\(quoted.attachments.count) 个附件]"
                HStack(spacing: 8) {
                    RoundedRectangle(cornerRadius: 1.5)
                        .fill(PhoneTheme.accent)
                        .frame(width: 2.5, height: 26)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("回复 \(PhoneConversation.visible(refName))")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink2)
                        Text(PhoneConversation.visible(refExcerpt))
                            .font(.caption)
                            .foregroundStyle(PhoneTheme.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    // A decision is taken back as a whole, with its own button above.
                    if replyTo != nil {
                        Button { replyTo = nil } label: {
                            Image(systemName: "xmark")
                                .font(PhoneIcon.action)
                                .foregroundStyle(PhoneTheme.muted)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("取消引用")
                        .disabled(sending || unknownOutcomePayload != nil)
                    }
                }
                .frame(minHeight: 44)
                .padding(.leading, 12)
                .padding(.trailing, 6)
                .padding(.vertical, 5)
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                .padding(.horizontal, 12)
            }

            AttachmentRows(key: attachKey, selection: resolvedSelection)
                .disabled(sending || unknownOutcomePayload != nil)

            DictationInputSurface(dictation: dictation, focused: $focused, expandedLayout: expandedComposer) {
                HStack(spacing: 0) {
                    ComposerMenu(
                        key: attachTarget.hasLocal ? attachKey : nil,
                        harness: resolvedHarness,
                        selection: resolvedSelection,
                        source: $attachSource
                    ) {
                        Section {
                            Button("提及成员 (@)", systemImage: "at") { insertAtCaret("@", existingHit: mentionHit) }
                            Button("引用代码会话 (#)", systemImage: "number") { insertAtCaret("#", existingHit: sessionHit) }
                        }
                        DictationLanguageMenu()
                    }
                    .disabled(!canWrite || sending || unknownOutcomePayload != nil)

                    if expandedComposer {
                        Button {
                            insertAtCaret("@", existingHit: mentionHit)
                        } label: {
                            Image(systemName: "at")
                                .scaledFont(16, weight: .medium)
                                .foregroundStyle(mentionHit != nil ? PhoneTheme.accentText : PhoneTheme.ink2)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!canWrite || sending || unknownOutcomePayload != nil)
                        .accessibilityLabel("提及成员")

                        Button {
                            insertAtCaret("#", existingHit: sessionHit)
                        } label: {
                            Image(systemName: "number")
                                .scaledFont(15, weight: .medium)
                                .foregroundStyle(sessionHit != nil ? PhoneTheme.accentText : PhoneTheme.ink2)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!canWrite || sending || unknownOutcomePayload != nil)
                        .accessibilityLabel("引用代码会话")
                    }
                }
            } editor: {
                DictationEditor(state: dictation, empty: draft.isEmpty, placeholder: placeholder) {
                    LocalTextEditor(
                        text: $draft,
                        placeholder: placeholder,
                        maximumLines: hasActivePicker ? 3 : 6,
                        focused: $focused,
                        selection: $editorSelection,
                        composing: $editorComposing,
                        selectionRequest: $editorSelectionRequest,
                        mentionMarkers: composerMentionMarkers,
                        commandKeys: commandKeys,
                        onCommand: { key in
                            if hasActivePicker {
                                if key == UIKeyCommand.inputEscape {
                                    dismissedQueryRange = sessionHit?.range ?? mentionHit?.range
                                    return
                                }
                                guard activePickerCount > 0 else { return }
                                let clamped = min(max(0, highlightedIndex), activePickerCount - 1)
                                if key == UIKeyCommand.inputUpArrow {
                                    highlightedIndex = max(0, clamped - 1)
                                } else if key == UIKeyCommand.inputDownArrow {
                                    highlightedIndex = min(activePickerCount - 1, clamped + 1)
                                } else if key == "\r" || key == "\t" {
                                    if let hit = sessionHit, sessionSuggestions.indices.contains(clamped) {
                                        selectSession(sessionSuggestions[clamped], replacing: hit.range)
                                    } else if let hit = mentionHit, suggestions.indices.contains(clamped) {
                                        selectMention(suggestions[clamped], replacing: hit.range)
                                    }
                                }
                            } else if key == "submit" && canSend {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                Task { await sendMessage() }
                            }
                        },
                        onPasteImages: makeImagePasteHandler(hasLocal: attachTarget.hasLocal, selection: resolvedSelection, harness: resolvedHarness)
                    )
                    .disabled(!canWrite || sending || unknownOutcomePayload != nil)
                }
            } microphone: {
                if canWrite {
                    let host = model.generation, reading = model.contentGeneration, opening = model.privateSnapshot.epoch
                    DictationControl(
                        state: dictation,
                        draft: $draft,
                        selection: { focused ? editorSelection : nil },
                        selectionRequest: $editorSelectionRequest,
                        enabled: canDictate
                    ) {
                        canDictate && !editorComposing && model.generation == host && model.contentGeneration == reading
                            && model.privateSnapshot.accepts(opening)
                    }
                }
            } action: {
                Button {
                    if showsStop {
                        onStopAll()
                    } else {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        Task { await sendMessage() }
                    }
                } label: {
                    Group {
                        if showSpinner {
                            ProgressView().controlSize(.small).tint(PhoneTheme.ink2)
                        } else if showsStop {
                            Image(systemName: "stop.fill")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(PhoneTheme.canvas)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(canSend ? Color.white : PhoneTheme.faint)
                        }
                    }
                    .frame(width: 36, height: 36)
                    .background(
                        showsStop ? PhoneTheme.ink : (canSend ? PhoneTheme.accent : PhoneTheme.bubble),
                        in: Circle()
                    )
                    .padding(4)
                    .contentShape(.interaction, Rectangle())
                    .contentShape(.hoverEffect, Circle().inset(by: 4))
                }
                .buttonStyle(.plain)
                .disabled(showsStop ? sending : !canSend)
                .accessibilityLabel(showsStop ? "停止回应" : round?.mode == .decision ? "只记录决定" : "发送消息")
            }
        }
        .padding(.top, 6)
        .padding(.bottom, 8)
        .background(PhoneTheme.canvas)
        .modifier(AttachSupport(key: attachKey, selection: resolvedSelection, harness: resolvedHarness, source: $attachSource))
        .onAppear {
            openedHost = model.generation
            openedWindow = model.privateSnapshot.epoch
            if draft.isEmpty, let held = model.takeDraft(for: draftKey) {
                draft = held
            }
        }
        .onChange(of: draft) { _, next in
            if !sending && unknownOutcomePayload == nil { pendingSendRequestId = nil }
            dismissedQueryRange = nil
            highlightedIndex = 0
            if !sessionRefs.isEmpty {
                sessionRefs.removeAll { !next.contains("@#\($0.title)") }
            }
            if !sending, model.generation == openedHost, model.privateSnapshot.epoch == openedWindow, model.hasContentWindow {
                if next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    model.clearHeldDraft(for: draftKey)
                } else {
                    model.holdDraft(next, for: draftKey)
                }
            }
        }
        .onChange(of: replyTo?.id) { _, next in
            if next != nil { focused = true }
            if !sending && unknownOutcomePayload == nil { pendingSendRequestId = nil }
        }
        .onChange(of: model.contentGeneration) { _, _ in dictation.cancel() }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in
            dictation.cancel()
            planningRoom = nil
            round = nil
            draft = ""
            sessionRefs = []
            editorSelectionRequest = nil
            pendingSendRequestId = nil
            unknownOutcomePayload = nil
        }
        .onDisappear {
            dictation.cancel()
            spinnerTask?.cancel()
            spinnerTask = nil
            let sameWindow = model.generation == openedHost && model.privateSnapshot.epoch == openedWindow && model.hasContentWindow
            if !sending && sameWindow && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                model.holdDraft(draft, for: draftKey)
            }
        }
        .onChange(of: insertion, initial: true) { _, next in
            guard !sending, unknownOutcomePayload == nil, let next else { return }
            switch next.kind {
            case let .prefixText(token):
                if !draft.hasPrefix(token) {
                    let updated = token + draft
                    draft = updated
                    let caret = NSRange(location: (updated as NSString).length, length: 0)
                    editorSelection = caret
                    editorSelectionRequest = EditorSelectionRequest(text: updated, range: caret)
                }
            case let .replaceDraft(text):
                draft = text
                let caret = NSRange(location: (text as NSString).length, length: 0)
                editorSelection = caret
                editorSelectionRequest = EditorSelectionRequest(text: text, range: caret)
            case let .attachSession(id, title):
                let labelStr = String(title.replacingOccurrences(of: "\\s+", with: "-", options: .regularExpression).prefix(24))
                if !sessionRefs.contains(where: { $0.id == id }) {
                    sessionRefs.append((id: id, title: labelStr))
                }
                let token = "@#\(labelStr) "
                if !draft.contains(token) {
                    let updated = token + draft
                    draft = updated
                    let caret = NSRange(location: (updated as NSString).length, length: 0)
                    editorSelection = caret
                    editorSelectionRequest = EditorSelectionRequest(text: updated, range: caret)
                }
            case let .decide(on):
                guard let decision = PhoneRoomRound(room: detail.room, mode: .decision, responders: [], questionId: on) else { break }
                guard sessionRefs.isEmpty, !model.hasAttachments(attachKey) else {
                    externalError = "决定只带文字。请先发送或移除附件和会话引用。"
                    break
                }
                // The draft for the room waits until the decision is sent or taken back.
                replyTo = nil
                chooseRound(decision)
            }
            focused = true
            insertion = nil
        }
    }

    /** Clean elevated vertical popover for `@` member completion (matches `AgentMentions` & PC ergonomics). */
    private func roomMentionPopover(hit: (range: NSRange, query: String), items: [PhoneAgentEntry], memberSet: Set<String>) -> some View {
        let activeIdx = min(max(0, highlightedIndex), max(0, items.count - 1))
        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("提及成员")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PhoneTheme.muted)
                Spacer()
                Button { dismissedQueryRange = hit.range } label: {
                    Image(systemName: "xmark")
                        .font(PhoneIcon.action)
                        .foregroundStyle(PhoneTheme.muted)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("关闭成员建议")
            }
            .padding(.leading, 12)
            .padding(.trailing, 6)
            .padding(.top, 4)

            ScrollViewReader { reader in
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { idx, entry in
                            let inRoom = memberSet.contains(entry.id)
                            let hue = PhoneTheme.agentHue(entry.avatar.hue)
                            Button {
                                selectMention(entry, replacing: hit.range)
                            } label: {
                                HStack(spacing: 10) {
                                    AgentFace(avatar: entry.avatar, size: 30, still: true)
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(PhoneConversation.visible(entry.name))
                                                .font(.subheadline.weight(.semibold))
                                                .foregroundStyle(PhoneTheme.ink)
                                                .lineLimit(1)
                                            if case let .remote(hostId, _) = entry.destination {
                                                Text(PhoneConversation.visible(model.roomRemoteComputerInfo(hostId: hostId).name))
                                                    .font(.caption2)
                                                    .foregroundStyle(PhoneTheme.muted)
                                                    .lineLimit(1)
                                            }
                                        }
                                        if !entry.duty.isEmpty {
                                            Text(PhoneConversation.visible(entry.duty))
                                                .font(.caption)
                                                .foregroundStyle(PhoneTheme.muted)
                                                .lineLimit(1)
                                        }
                                    }
                                    Spacer(minLength: 6)
                                    Text(inRoom ? "已在房内" : "提及后加入")
                                        .phoneMark(inRoom ? hue : nil)
                                }
                                .padding(.horizontal, 12)
                                .frame(height: 48)
                                .contentShape(Rectangle())
                                .background(idx == activeIdx ? PhoneTheme.bubble : Color.clear)
                            }
                            .buttonStyle(.plain)
                            .id(idx)
                        }
                    }
                }
                .onChange(of: highlightedIndex) { _, next in reader.scrollTo(next) }
            }
            .frame(height: min(192, CGFloat(items.count) * 48))
        }
        .padding(.bottom, 4)
        .background { RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).fill(PhoneTheme.raised).phoneLift(.control) }
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.floatLine, lineWidth: PhoneSurface.border).allowsHitTesting(false))
        .padding(.horizontal, 12)
    }

    /** Clean elevated vertical popover for `#` Code session completion. */
    private func roomSessionPopover(hit: (range: NSRange, query: String), items: [NativeJSON]) -> some View {
        let activeIdx = min(max(0, highlightedIndex), max(0, items.count - 1))
        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("引用代码会话")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PhoneTheme.muted)
                Spacer()
                Button { dismissedQueryRange = hit.range } label: {
                    Image(systemName: "xmark")
                        .font(PhoneIcon.action)
                        .foregroundStyle(PhoneTheme.muted)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("关闭代码会话建议")
            }
            .padding(.leading, 12)
            .padding(.trailing, 6)
            .padding(.top, 4)

            if items.isEmpty {
                Text(hit.query.isEmpty ? "暂无可引用的代码会话" : "没有匹配「\(hit.query)」的代码会话")
                    .font(.subheadline)
                    .foregroundStyle(PhoneTheme.muted)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
            } else {
                ScrollViewReader { reader in
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            ForEach(items.indices, id: \.self) { idx in
                                let task = items[idx]
                                let sid = task["id"].string ?? ""
                                let rawTitle = task["title"].string ?? sid
                                let wsId = task["workspaceId"].string
                                let projectName = wsId.flatMap { index.workspaceNameById[$0] }
                                let branch = task["worktree"]["branch"].string
                                let status = task["status"].string ?? "idle"
                                let waiting = status == "waiting-approval" || (task["pendingQuestions"].integer ?? 0) > 0
                                let dotColor: Color = waiting ? PhoneTheme.amber : status == "running" ? PhoneTheme.accent : status == "failed" ? PhoneTheme.red : PhoneTheme.muted
                                Button {
                                    selectSession(task, replacing: hit.range)
                                } label: {
                                    HStack(spacing: 10) {
                                        Circle().fill(dotColor).frame(width: 8, height: 8)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(PhoneConversation.visible(rawTitle))
                                                .font(.subheadline.weight(.medium))
                                                .foregroundStyle(PhoneTheme.ink)
                                                .lineLimit(1)
                                            HStack(spacing: 6) {
                                                if let projectName, !projectName.isEmpty {
                                                    Text(PhoneConversation.visible(projectName))
                                                        .font(.caption)
                                                        .foregroundStyle(PhoneTheme.muted)
                                                        .lineLimit(1)
                                                }
                                                if let branch, !branch.isEmpty {
                                                    Text(PhoneConversation.visible(branch))
                                                        .phoneTag(code: true)
                                                }
                                            }
                                        }
                                        Spacer(minLength: 6)
                                        Text(waiting ? "等你处理" : PhoneAgentRooms.statusWords(status))
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(dotColor)
                                    }
                                    .padding(.horizontal, 12)
                                    .frame(height: 50)
                                    .contentShape(Rectangle())
                                    .background(idx == activeIdx ? PhoneTheme.bubble : Color.clear)
                                }
                                .buttonStyle(.plain)
                                .id(idx)
                            }
                        }
                    }
                    .onChange(of: highlightedIndex) { _, next in reader.scrollTo(next) }
                }
                .frame(height: min(200, CGFloat(items.count) * 50))
            }
        }
        .padding(.bottom, 4)
        .background { RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).fill(PhoneTheme.raised).phoneLift(.control) }
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.floatLine, lineWidth: PhoneSurface.border).allowsHitTesting(false))
        .padding(.horizontal, 12)
    }

    private func sendMessage(retry: Bool = false) async {
        guard retry ? unknownOutcomePayload != nil : unknownOutcomePayload == nil && acceptsRound else { return }
        let current = model.generation, window = model.privateSnapshot.epoch
        func isCurrent() -> Bool {
            model.generation == current && model.hasContentWindow && model.privateSnapshot.accepts(window)
        }
        guard isCurrent() else { return }
        let original = retry ? unknownOutcomePayload : nil
        let savedRound = retry ? original?.round : round
        let clean = original?.text ?? draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachmentCount = original?.attachments.count ?? model.attachmentCount(attachKey)
        let hasAttachments = attachmentCount > 0
        guard (!clean.isEmpty || hasAttachments), !sending, canWrite, dictation.phase == .idle else { return }
        dictation.cancel()
        let savedReply = retry ? original?.replyTo : replyTo
        let replyId = savedRound?.replyTo ?? savedReply?.id
        // Prune any sessionRefs whose `@#<title>` marker the user already deleted from the draft.
        let savedRefs = original?.refs ?? sessionRefs
        let refs = savedRefs.filter { clean.contains("@#\($0.title)") }.map(\.id)
        let requestId = original?.requestId ?? pendingSendRequestId ?? UUID().uuidString.lowercased()
        pendingSendRequestId = requestId
        let replyPreview: PhoneRoomReplyPreview? = savedReply.map { ref in
            let authorName: String
            switch ref.author {
            case .person: authorName = "我"
            case let .agent(aid, name, _, _): authorName = index.agentById[aid]?.name ?? name ?? "Agent"
            case .system: authorName = "系统"
            }
            let excerpt = !ref.text.isEmpty ? ref.text : ref.attachments.first.map { "[附件] \($0.name)" } ?? ""
            return PhoneRoomReplyPreview(id: ref.id, author: authorName, text: excerpt)
        }

        sending = true
        spinnerTask?.cancel()
        spinnerTask = Task {
            try? await Task.sleep(for: .milliseconds(450))
            if !Task.isCancelled && sending { showSpinner = true }
        }
        externalError = nil

        defer {
            spinnerTask?.cancel()
            spinnerTask = nil
            showSpinner = false
            sending = false
        }
        var attachmentIds = original?.attachments ?? []
        var sendOwner: UUID?
        if hasAttachments && !retry {
            let owner = UUID()
            guard model.beginFirstAttachments(attachKey, owner: owner, prompt: clean) else {
                spinnerTask?.cancel()
                spinnerTask = nil
                showSpinner = false
                sending = false
                externalError = "请等待附件准备完成后再试。"
                return
            }
            sendOwner = owner
            let result = await model.attachmentsToSend(attachKey, target: nil, owner: owner, expected: attachmentCount)
            guard isCurrent() else { return }
            switch result {
            case let .success(ids):
                attachmentIds = ids
            case let .failure(block):
                model.endAttachmentSend(attachKey, owner: owner)
                switch block {
                case let .reason(words): externalError = words
                case .waiting: externalError = "请等待附件准备完成后再试。"
                }
                spinnerTask?.cancel()
                spinnerTask = nil
                showSpinner = false
                sending = false
                return
            }
        }

        draft = ""
        model.clearHeldDraft(for: draftKey)
        replyTo = nil
        sessionRefs = []
        unknownOutcomePayload = nil
        onOptimisticSend(AgentRoomView.OptimisticRoomBubble(requestId: requestId, text: clean, attachmentCount: attachmentCount, replyPreview: replyPreview))
        do {
            let next = try await model.postAgentRoomMessage(
                roomId: roomId,
                text: clean,
                replyToId: replyId,
                round: savedRound,
                sessionRefs: refs,
                attachmentIds: attachmentIds,
                requestId: requestId
            )
            guard isCurrent() else { return }
            pendingSendRequestId = nil
            unknownOutcomePayload = nil
            round = nil
            if savedRound?.replyTo != nil, draft.isEmpty, let previous = model.takeDraft(for: attachKey) { draft = previous }
            if let owner = sendOwner { model.endAttachmentSend(attachKey, owner: owner) }
            if hasAttachments { model.attachmentsSent(attachKey) }
            onDetailUpdated(next)
        } catch {
            guard isCurrent() else { return }
            if let owner = sendOwner {
                model.endAttachmentSend(attachKey, owner: owner)
            }
            onOptimisticSend(nil)
            draft = clean
            if model.hasContentWindow { model.holdDraft(clean, for: savedRound?.draftKey(attachKey) ?? attachKey) }
            replyTo = savedReply
            sessionRefs = savedRefs
            if retry || (error as? NativeFailure) == .resultUnknown {
                unknownOutcomePayload = (requestId: requestId, text: clean, replyTo: savedReply, refs: savedRefs, round: savedRound, attachments: attachmentIds)
                externalError = nil
            } else {
                pendingSendRequestId = nil
                externalError = error.localizedDescription
            }
        }
    }
}

private extension PhoneRoomMessage {
    var agentId: String? {
        if case let .agent(id, _, _, _) = author { return id }
        return nil
    }
}

private struct FlowChipsView: View {
    let members: [PhoneRoomMember]
    let agentById: [String: PhoneAgentEntry]
    let onTap: (String) -> Void

    var body: some View {
        FlowChips(spacing: 8) {
            ForEach(members) { m in
                if let entry = agentById[m.agentId] {
                    let hue = PhoneTheme.agentHue(entry.avatar.hue)
                    let plate = PhoneTheme.agentPlate(entry.avatar.hue)
                    Button { onTap(entry.name) } label: {
                        HStack(spacing: 6) {
                            AgentFace(avatar: entry.avatar, size: 18, still: true)
                            Text(PhoneConversation.visible(entry.name))
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(hue)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(plate, in: Capsule())
                        .overlay(Capsule().stroke(hue.opacity(0.28), lineWidth: PhoneSurface.border))
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("提及 \(PhoneConversation.visible(entry.name))")
                }
            }
        }
    }
}

private struct PhoneRoomReplyPreview: Equatable {
    let id: String
    let author: String
    let text: String
}

private struct PhoneRoomSessionCardData: Equatable, Identifiable {
    let id: String
    let title: String
    let status: String
    let pendingQuestions: Int
    let projectName: String?
    let branch: String?
}

/** A person's bubble, sent or still sending. */
private func personBubbleShape(grouped: Bool) -> UnevenRoundedRectangle {
    UnevenRoundedRectangle(
        topLeadingRadius: 16,
        bottomLeadingRadius: 16,
        bottomTrailingRadius: 5,
        topTrailingRadius: grouped ? 10 : 16,
        style: .continuous
    )
}

/** Equatable message row so SwiftUI skips redrawing untouched earlier bubbles during active streaming. */
private struct AgentRoomMessageRowView: View, Equatable {
    let message: PhoneRoomMessage
    let agent: PhoneAgentEntry?
    let remoteLabel: String?
    let replyPreview: PhoneRoomReplyPreview?
    let referencedSessions: [PhoneRoomSessionCardData]
    let mentionAgents: [(id: String, name: String)]
    let agentById: [String: PhoneAgentEntry]
    let roomMentionChips: [PromptMentionChip]
    let fileScope: ReplyFileScope?
    let isRichSurface: Bool
    let isGrouped: Bool
    let isLatest: Bool
    let isAnchored: Bool
    let canInspectSideSession: Bool
    let canDecide: Bool
    let canResumeHold: Bool
    let isResuming: Bool
    let canWrite: Bool
    let onInspect: (String) -> Void
    let onOpenDiff: (String) -> Void
    let onOpenCodeDiff: (String) -> Void
    let onOpenSession: (String) -> Void
    let onOpenFile: (String, String?, String) -> Void
    let onOpenAttachment: (PhoneAttachChip) -> Void
    let onJumpToMessage: (String) -> Void
    let onReply: () -> Void
    let onDecide: () -> Void
    let onRetry: () -> Void
    let onStop: () -> Void
    let onResumeHold: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var copied = false
    @State private var copyTask: Task<Void, Never>?
    @State private var actionsRevealed = false
    @ScaledMetric(relativeTo: .caption) private var actionRowHeight: CGFloat = 44

    private var sessionTitlesById: [String: String] {
        referencedSessions.isEmpty ? [:] : Dictionary(referencedSessions.map { ($0.id, $0.title) }, uniquingKeysWith: { _, latest in latest })
    }

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.message == rhs.message
            && lhs.agent?.id == rhs.agent?.id
            && lhs.agent?.name == rhs.agent?.name
            && lhs.agent?.avatar == rhs.agent?.avatar
            && lhs.remoteLabel == rhs.remoteLabel
            && lhs.replyPreview == rhs.replyPreview
            && lhs.referencedSessions == rhs.referencedSessions
            && lhs.roomMentionChips == rhs.roomMentionChips
            && lhs.fileScope == rhs.fileScope
            && lhs.isRichSurface == rhs.isRichSurface
            && lhs.isGrouped == rhs.isGrouped
            && lhs.isLatest == rhs.isLatest
            && lhs.isAnchored == rhs.isAnchored
            && lhs.canInspectSideSession == rhs.canInspectSideSession
            && lhs.canDecide == rhs.canDecide
            && lhs.canResumeHold == rhs.canResumeHold
            && lhs.isResuming == rhs.isResuming
            && lhs.canWrite == rhs.canWrite
    }

    private var formattedTime: String? {
        PhoneTime.parse(.string(message.at)).map { PhoneTime.message($0) }
    }

    private var formattedMetaLine: String? {
        let dur = PhoneAgentRooms.formatDuration(message.durationMs)
        let parts = [formattedTime, dur].compactMap { $0 }.filter { !$0.isEmpty }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var body: some View {
        switch message.author {
        case .system:
            HStack(spacing: 8) {
                Spacer(minLength: 0)
                Text(PhoneConversation.visible(message.text))
                    .font(.caption)
                    .foregroundStyle(PhoneTheme.muted)
                    .multilineTextAlignment(.center)
                if canResumeHold {
                    Button("继续", action: onResumeHold)
                        .buttonStyle(PhoneChipStyle())
                        .disabled(!canWrite || isResuming)
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, 4)

        case .person:
            let pictures = message.attachments.filter(\.drawn)
            let fileChips = message.attachments.filter { !$0.drawn }
            VStack(alignment: .trailing, spacing: 4) {
                if !pictures.isEmpty {
                    MessagePictures(chips: pictures, alignment: .trailing) { chip in onOpenAttachment(chip) }
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
                if !message.text.isEmpty || replyPreview != nil || !fileChips.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        if let replyPreview {
                            RoomReplyQuoteStrip(preview: replyPreview) {
                                onJumpToMessage(replyPreview.id)
                            }
                        }
                        if !message.text.isEmpty {
                            RoomPersonBodyView(
                                text: message.text,
                                mentionAgents: mentionAgents,
                                agentById: agentById,
                                sessionTitles: sessionTitlesById
                            )
                        }
                        if !fileChips.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                ForEach(fileChips) { chip in
                                    SentAttachmentChip(chip: chip) { onOpenAttachment(chip) }
                                }
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(PhoneTheme.bubble, in: personBubbleShape(grouped: isGrouped))
                    .overlay(
                        personBubbleShape(grouped: isGrouped)
                            .stroke(isAnchored ? PhoneTheme.accent.opacity(0.6) : Color.clear, lineWidth: 2)
                    )
                    .containerRelativeFrame(.horizontal, alignment: .trailing) { width, _ in width * 0.86 }
                    .contextMenu {
                        if !message.text.isEmpty {
                            Button("复制", systemImage: "doc.on.doc") {
                                LocalClipboard.copy(message.text)
                            }
                        }
                        if canWrite {
                            Button("引用回复", systemImage: "arrowshape.turn.up.left", action: onReply)
                        }
                    }
                }

                if !referencedSessions.isEmpty {
                    AgentRoomSessionRefCardsView(
                        sessions: referencedSessions,
                        onOpenDiff: onOpenCodeDiff,
                        onOpenSession: onOpenSession
                    )
                    .containerRelativeFrame(.horizontal, alignment: .trailing) { width, _ in width * 0.86 }
                }

                if let time = formattedTime {
                    HStack(spacing: 6) {
                        if message.planMode == PhoneRoomRound.Mode.decision.rawValue { Text("已记录决定") }
                        Text(time).monospacedDigit()
                    }
                    .font(.caption2)
                    .foregroundStyle(PhoneTheme.faint)
                }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)

        case let .agent(_, agentName, _, _):
            let displayName = agent?.name ?? agentName ?? "Agent"
            let running = message.status == "running"
            let failed = message.status == "failed"
            let retryable = failed || message.status == "cancelled" || message.status == "unknown"
            let hasBody = !message.words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let showFullActions = running || retryable || isLatest || actionsRevealed
            let showStepBadge = canInspectSideSession && (message.toolCount > 0 || running)
            let showsActionRow = showStepBadge || showFullActions
            let agentHue = PhoneTheme.agentHue(agent?.avatar.hue ?? "neutral")
            let bubbleShape = UnevenRoundedRectangle(
                topLeadingRadius: isGrouped ? 10 : 5,
                bottomLeadingRadius: 16,
                bottomTrailingRadius: 16,
                topTrailingRadius: 16,
                style: .continuous
            )
            let bubbleBorderColor: Color = isAnchored
                ? PhoneTheme.accent.opacity(0.65)
                : running
                    ? agentHue.opacity(0.38)
                    : failed
                        ? PhoneTheme.red.opacity(0.38)
                        : PhoneTheme.line
            let bubbleBorderWidth: CGFloat = isAnchored ? 2 : (running || failed ? 1 : 0.75)

            VStack(alignment: .leading, spacing: 6) {
                if !isGrouped {
                    let header = HStack(spacing: 8) {
                        AgentFace(avatar: agent?.avatar ?? PhoneAgentAvatar.unknown, size: 22, face: running ? .running : failed ? .failed : .idle, still: !running)
                        Text(PhoneConversation.visible(displayName))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                        if running && hasBody {
                            Circle()
                                .fill(agentHue)
                                .frame(width: 6, height: 6)
                                .accessibilityHidden(true)
                        }
                        if let remoteLabel {
                            Label(remoteLabel, systemImage: "desktopcomputer")
                                .phoneMark()
                        }
                        Spacer(minLength: 6)
                        if let meta = formattedMetaLine {
                            Text(meta)
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(PhoneTheme.faint)
                                .fixedSize()
                        }
                    }

                    if !isLatest && !running && !retryable {
                        Button {
                            withAnimation(PhoneMotion.moving(.micro, reduce: reduceMotion)) {
                                actionsRevealed.toggle()
                            }
                        } label: {
                            header.contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint(actionsRevealed ? "收起消息操作" : "显示消息操作")
                    } else {
                        header
                    }
                }

                VStack(alignment: .leading, spacing: 8) {
                    let bubbleContent = VStack(alignment: .leading, spacing: 8) {
                        if let replyPreview {
                            RoomReplyQuoteStrip(preview: replyPreview) {
                                onJumpToMessage(replyPreview.id)
                            }
                        }

                        if running && !hasBody {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.mini).tint(agentHue)
                                Text(PhoneConversation.visible(message.liveActivity ?? "\(displayName) 正在回应…"))
                                    .font(.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                            }
                            .padding(.vertical, 2)
                        } else if failed && !hasBody {
                            Text(PhoneConversation.visible(message.error ?? "本轮回应失败"))
                                .font(.subheadline)
                                .foregroundStyle(PhoneTheme.red)
                        } else {
                            let displayMarkdown = sessionTitlesById.isEmpty
                                ? message.text
                                : PhoneAgentRooms.formatAgentSessionRefs(message.text, titlesById: sessionTitlesById)
                            // Chosen once per run: the session can reach the list, or the reply leave the newest six, mid-sentence.
                            if let sid = message.sideSessionId, !sid.isEmpty, fileScope != nil || message.isReplying {
                                ReplyMarkdown(
                                    session: sid,
                                    initialText: displayMarkdown,
                                    streaming: running,
                                    liveMessageId: nil,
                                    open: { ref, root in onOpenFile(ref, root, sid) }
                                )
                                .environment(\.replyFileScope, fileScope)
                                .environment(\.markdownMentionChips, roomMentionChips)
                                .environment(\.markdownHugsContent, !isRichSurface)
                            } else {
                                MarkdownView(text: displayMarkdown, streaming: running, paced: true, equatableScope: message.id)
                                    .environment(\.markdownMentionChips, roomMentionChips)
                                    .environment(\.markdownHugsContent, !isRichSurface)
                            }
                        }
                    }
                    .padding(.horizontal, isRichSurface ? 14 : 12)
                    .padding(.vertical, isRichSurface ? 12 : 10)
                    .frame(maxWidth: isRichSurface ? .infinity : nil, alignment: .leading)
                    .background {
                        ZStack {
                            bubbleShape.fill(PhoneTheme.raised)
                            if running {
                                bubbleShape.fill(agentHue.opacity(0.045))
                            } else if failed {
                                bubbleShape.fill(PhoneTheme.red.opacity(0.06))
                            }
                        }
                    }
                    .overlay(
                        bubbleShape
                            .stroke(bubbleBorderColor, lineWidth: bubbleBorderWidth)
                    )
                    .shadow(color: .black.opacity(colorScheme == .dark ? 0.18 : 0.04), radius: 2, y: 1)
                    // A short reply also narrows as its run ends, so this moves and does not only recolour.
                    .animation(PhoneMotion.moving(.enter, reduce: reduceMotion), value: [running, isRichSurface])
                    .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: isAnchored)

                    // No axis leaves the bubble the whole column. One view either way, so its Markdown keeps its state.
                    bubbleContent
                        .containerRelativeFrame(isRichSurface ? [] : .horizontal, alignment: .leading) { width, _ in width * 0.88 }

                    if let delivery = message.delivery, delivery.files > 0 {
                        AgentRoomDeliveryCardView(
                            delivery: delivery,
                            sideSessionId: canInspectSideSession ? message.sideSessionId : nil,
                            onOpenDiff: onOpenDiff
                        )
                    }

                    if !referencedSessions.isEmpty {
                        AgentRoomSessionRefCardsView(
                            sessions: referencedSessions,
                            onOpenDiff: onOpenCodeDiff,
                            onOpenSession: onOpenSession
                        )
                    }

                    // One height while it is there, whatever it holds, so a run ending moves nothing. A reply with nothing
                    // to offer holds nothing and gives the row up, eased, rather than leaving a blank band under it.
                    HStack(spacing: 4) {
                        if showsActionRow, isGrouped, let meta = formattedMetaLine {
                            Text(meta)
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(PhoneTheme.faint)
                                .padding(.trailing, 4)
                        }
                        if showsActionRow, canInspectSideSession, let sid = message.sideSessionId, !sid.isEmpty {
                            Button {
                                onInspect(sid)
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "list.bullet.rectangle")
                                        .scaledFont(11, weight: .medium)
                                        .accessibilityHidden(true)
                                    Text(message.toolCount > 0 ? "已执行 \(message.toolCount) 步" : "查看过程")
                                    Image(systemName: "chevron.forward")
                                        .scaledFont(9, weight: .semibold)
                                        .accessibilityHidden(true)
                                }
                            }
                            .buttonStyle(PhoneChipStyle())
                        }
                        if showFullActions && !running && hasBody {
                            Button {
                                LocalClipboard.copy(message.text)
                                copied = true
                                copyTask?.cancel()
                                copyTask = Task {
                                    try? await Task.sleep(for: .seconds(1.6))
                                    if !Task.isCancelled { copied = false }
                                }
                            } label: {
                                Label(copied ? "已复制" : "复制", systemImage: copied ? "checkmark" : "doc.on.doc")
                                    .font(.caption)
                                    .foregroundStyle(copied ? PhoneTheme.green : PhoneTheme.muted)
                                    .padding(.horizontal, 6)
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .transition(.opacity)
                        }
                        if showFullActions && !running && canWrite {
                            Button {
                                onReply()
                            } label: {
                                Label("引用", systemImage: "arrowshape.turn.up.left")
                                    .font(.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                                    .padding(.horizontal, 6)
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .transition(.opacity)
                        }
                        if running && canWrite {
                            Button {
                                onStop()
                            } label: {
                                Text("停止")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(PhoneTheme.muted)
                                    .padding(.horizontal, 6)
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                        if retryable && canWrite {
                            Button {
                                onRetry()
                            } label: {
                                Label("重试", systemImage: "arrow.clockwise")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PhoneTheme.accentText)
                                    .padding(.horizontal, 6)
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                        if running && hasBody {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.mini).tint(agentHue)
                                Text(PhoneConversation.visible(message.liveActivity ?? "正在回应…"))
                                    .font(.caption)
                                    .foregroundStyle(PhoneTheme.muted)
                                    .lineLimit(1)
                            }
                            .padding(.leading, 4)
                            .layoutPriority(-1)
                        }
                    }
                    .frame(height: showsActionRow ? actionRowHeight : 0, alignment: .top)
                    .clipped()
                    // Takes back the stack's own spacing above a row that is not there.
                    .padding(.top, showsActionRow ? 0 : -6)
                    .animation(PhoneMotion.fading(.micro, reduce: reduceMotion), value: showFullActions)
                    .animation(PhoneMotion.moving(.micro, reduce: reduceMotion), value: showsActionRow)
                }
            }
            .onDisappear { copyTask?.cancel() }
            .contextMenu {
                if hasBody {
                    Button("复制回复", systemImage: "doc.on.doc") {
                        LocalClipboard.copy(message.text)
                    }
                }
                if canWrite {
                    Button("引用回复", systemImage: "arrowshape.turn.up.left", action: onReply)
                }
                if canDecide {
                    Button("只记录决定", systemImage: "checkmark.seal", action: onDecide)
                }
                if canInspectSideSession, let sid = message.sideSessionId, !sid.isEmpty {
                    Button("查看执行过程", systemImage: "list.bullet.rectangle") {
                        onInspect(sid)
                    }
                }
            }
        }
    }
}

/** Interactive Code Session cards shown under room messages for 1-tap native Diff inspection or session jump. */
private struct AgentRoomSessionRefCardsView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let sessions: [PhoneRoomSessionCardData]
    let onOpenDiff: (String) -> Void
    let onOpenSession: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(sessions) { item in
                let waiting = item.status == "waiting-approval" || item.pendingQuestions > 0
                let running = item.status == "running"
                let failed = item.status == "failed"
                let dotColor: Color = waiting ? PhoneTheme.amber : running ? PhoneTheme.accent : failed ? PhoneTheme.red : PhoneTheme.muted
                let stateLabel = waiting ? "等你处理" : running ? "运行中" : failed ? "失败" : "空闲"
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 7) {
                        Circle().fill(dotColor).frame(width: 7, height: 7).accessibilityHidden(true)
                        Text(PhoneConversation.visible(item.title))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text(stateLabel)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(running ? PhoneTheme.ink2 : dotColor)
                    }
                    HStack(spacing: 6) {
                        if let proj = item.projectName, !proj.isEmpty {
                            Text(PhoneConversation.visible(proj))
                                .font(.caption2)
                                .foregroundStyle(PhoneTheme.muted)
                                .lineLimit(1)
                        }
                        if let branch = item.branch, !branch.isEmpty {
                            Text(PhoneConversation.visible(branch))
                                .phoneTag(code: true)
                        }
                        Spacer(minLength: 4)
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onOpenDiff(item.id)
                        } label: {
                            Text("查看改动")
                        }
                        .buttonStyle(PhoneChipStyle())

                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onOpenSession(item.id)
                        } label: {
                            HStack(spacing: 3) {
                                Text("在 Code 打开")
                                Image(systemName: "chevron.forward").scaledFont(9, weight: .semibold).accessibilityHidden(true)
                            }
                        }
                        .buttonStyle(PhoneChipStyle(.accent))
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
                        .stroke(waiting ? PhoneTheme.amber.opacity(0.45) : PhoneTheme.line, lineWidth: PhoneSurface.border)
                )
            }
        }
    }
}

/** Compact quote strip shown inside a room message when replying to an earlier turn (with clean Markdown stripping and tap-to-anchor). */
private struct RoomReplyQuoteStrip: View {
    let preview: PhoneRoomReplyPreview
    var onTap: (() -> Void)? = nil

    var body: some View {
        let cleanText = PhoneAgentRooms.plainQuotePreview(preview.text)
        let content = HStack(spacing: 7) {
            RoundedRectangle(cornerRadius: 1.5)
                .fill(PhoneTheme.lineStrong)
                .frame(width: 2.5)
            VStack(alignment: .leading, spacing: 2) {
                Text(PhoneConversation.visible(preview.author))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PhoneTheme.ink2)
                Text(PhoneConversation.visible(cleanText))
                    .font(.caption)
                    .foregroundStyle(PhoneTheme.muted)
                    .lineLimit(2)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneTheme.canvas.opacity(0.55), in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
        .fixedSize(horizontal: false, vertical: true)
        .contentShape(Rectangle())

        if let onTap {
            Button(action: onTap) {
                content
            }
            .buttonStyle(.plain)
            .accessibilityLabel("引用 \(PhoneConversation.visible(preview.author))：\(PhoneConversation.visible(cleanText))")
            .accessibilityHint("轻点跳转到原消息")
        } else {
            content
        }
    }
}

/** Person bubble renderer with unified Retina rounded `PromptMentionChip` pills, tappable URLs, fenced code blocks, and long-text fold. */
private struct RoomPersonBodyView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.displayScale) private var displayScale
    @Environment(\.sizeCategory) private var sizeCategory
    let text: String
    let mentionAgents: [(id: String, name: String)]
    let agentById: [String: PhoneAgentEntry]
    let sessionTitles: [String: String]

    @State private var expanded = false

    private static let foldLimit = 480

    private static func foldedText(_ raw: String) -> String {
        var prefix = String(raw.prefix(foldLimit))
        let fenceCount = prefix.components(separatedBy: "```").count - 1
        if fenceCount % 2 == 1 {
            if let lastFence = prefix.range(of: "```", options: .backwards) {
                let before = String(prefix[..<lastFence.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !before.isEmpty {
                    prefix = before
                } else {
                    prefix += "\n```"
                }
            }
        }
        return prefix + "…"
    }

    private var bodyUIFont: UIFont {
        _ = sizeCategory
        return UIFont.systemFont(ofSize: UIFontMetrics(forTextStyle: .body).scaledValue(for: 16))
    }

    private var chipTraits: UITraitCollection {
        UITraitCollection(traitsFrom: [
            UITraitCollection(userInterfaceStyle: colorScheme == .dark ? .dark : .light),
            UITraitCollection(displayScale: displayScale),
        ])
    }

    var body: some View {
        let isLong = text.count > Self.foldLimit
        let shownText = isLong && !expanded ? Self.foldedText(text) : text
        let blocks = PhoneAgentRooms.parsePersonBlocks(
            shownText,
            agents: mentionAgents,
            sessionTitles: sessionTitles,
            preSortedAgents: true
        )

        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case let .prose(segments):
                    inlineProseText(segments)
                        .font(PhoneTheme.body)
                        .foregroundStyle(PhoneTheme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                case let .code(lang, codeBody):
                    VStack(alignment: .leading, spacing: 4) {
                        if let lang, !lang.isEmpty {
                            Text(lang)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PhoneTheme.muted)
                        }
                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(PhoneConversation.visible(codeBody))
                                .font(.system(.footnote, design: .monospaced))
                                .foregroundStyle(PhoneTheme.ink)
                                .fixedSize(horizontal: true, vertical: true)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control, style: .continuous).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                }
            }

            if isLong {
                Button {
                    expanded.toggle()
                } label: {
                    HStack(spacing: 4) {
                        Text(expanded ? "收起长消息" : "展开全文（共 \(text.count) 字）")
                            .font(PhoneTheme.caption.weight(.medium))
                        Image(systemName: expanded ? "chevron.up" : "chevron.down")
                            .font(PhoneIcon.mark)
                    }
                    .foregroundStyle(PhoneTheme.ink2)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func inlineProseText(_ segments: [PhoneRoomInlineSegment]) -> Text {
        let font = bodyUIFont
        let traits = chipTraits
        var out = Text("")
        for segment in segments {
            switch segment {
            case let .text(raw):
                out = out + Text(PhoneConversation.visible(raw))
            case let .mention(name, agentId):
                let entry = agentById[agentId]
                let avatar = entry?.avatar ?? .unknown
                let hue = entry?.avatar.hue ?? "neutral"
                let chip = PromptMentionChip(marker: "@\(name)", name: name, icon: .agent(avatar, hue))
                out = out + chip.inlineText(font: font, traits: traits, maxWidth: 230)
            case let .user(label):
                let chip = PromptMentionChip(marker: "@\(label)", name: label, icon: .user)
                out = out + chip.inlineText(font: font, traits: traits, maxWidth: 160)
            case let .session(label, _):
                let chip = PromptMentionChip(marker: "@#\(label)", name: label, icon: .session)
                out = out + chip.inlineText(font: font, traits: traits, maxWidth: 230)
            case let .link(label, url):
                var link = AttributedString(PhoneConversation.visible(label))
                link.link = url
                link.foregroundColor = PhoneTheme.accentText
                link.underlineStyle = .single
                out = out + Text(link)
            }
        }
        return out
    }
}

/** Compact code-delivery summary card attached beneath a local reply that modified project files. */
private struct AgentRoomDeliveryCardView: View {
    let delivery: PhoneRoomDeliverySummary
    let sideSessionId: String?
    let onOpenDiff: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: "doc.badge.gearshape").font(.caption).foregroundStyle(PhoneTheme.ink2)
                Text("修改了 \(delivery.files) 个文件").font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                Text("+\(delivery.add)").font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.green)
                Text("-\(delivery.del)").font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.red)
                Spacer()
                if let sid = sideSessionId, !sid.isEmpty {
                    Button { onOpenDiff(sid) } label: {
                        Text("查看改动")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PhoneTheme.accentText)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            if !delivery.paths.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(delivery.paths.prefix(4), id: \.self) { path in
                            Text(path)
                                .phoneTag(code: true)
                        }
                    }
                }
            }
        }
        .padding(10)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }
}

private struct RoomRemoteDisplayInfo: Equatable {
    let name: String
    let online: Bool
    let paired: Bool
}

/** Multi-Agent / Multi-Machine Orchestration Card aligned with Web's `RoomDispatchCard`. */
private struct AgentRoomDispatchCardView: View, Equatable {
    let messages: [PhoneRoomMessage]
    /** Those of them that wait for the person on this computer. */
    let waitingIds: Set<String>
    let agentById: [String: PhoneAgentEntry]
    let remoteInfoByHostId: [String: RoomRemoteDisplayInfo]
    let validTaskIds: Set<String>
    let canWrite: Bool
    let onInspect: (String) -> Void
    let onOpenDiff: (String) -> Void
    let onStopAll: () -> Void
    let onStopMember: (String) -> Void
    let onOpenRemote: (String, String?) -> Void

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.messages == rhs.messages
            && lhs.waitingIds == rhs.waitingIds
            && lhs.remoteInfoByHostId == rhs.remoteInfoByHostId
            && lhs.canWrite == rhs.canWrite
            && lhs.messages.allSatisfy { msg in
                if case let .agent(aid, _, _, _) = msg.author {
                    return lhs.agentById[aid]?.name == rhs.agentById[aid]?.name
                        && lhs.agentById[aid]?.avatar == rhs.agentById[aid]?.avatar
                        && (msg.sideSessionId.map { lhs.validTaskIds.contains($0) == rhs.validTaskIds.contains($0) } ?? true)
                }
                return true
            }
    }

    var body: some View {
        let hosts = Set(messages.map { $0.remote?.hostId ?? "local" })
        let running = messages.filter { $0.remote?.status == .running || ($0.remote == nil && ($0.status == "running" || $0.status == "sending")) }.count
        let localRunning = messages.filter { $0.remote == nil && ($0.status == "running" || $0.status == "sending") }.count
        let remoteWaiting = messages.filter { $0.remote?.status == .waitingApproval }.count
        let completedNames: [String] = messages.compactMap { msg in
            let done = msg.remote?.status == .completed || (msg.remote == nil && msg.status == "completed")
            guard done, case let .agent(aid, name, _, _) = msg.author else { return nil }
            return PhoneConversation.visible(agentById[aid]?.name ?? name ?? "Agent")
        }

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text("并行协作 · \(messages.count) 项任务").font(.footnote.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                if hosts.count > 1 {
                    Text("跨 \(hosts.count) 台电脑")
                        .phoneMark()
                }
                Spacer()
                if remoteWaiting + waitingIds.count > 0 {
                    Text(waitingIds.isEmpty ? "\(remoteWaiting) 项待审批" : "\(remoteWaiting + waitingIds.count) 项等你处理").font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.amber)
                } else if running > 0 {
                    Text("\(running) 进行中").font(.caption).foregroundStyle(PhoneTheme.ink2)
                } else if completedNames.count == messages.count {
                    Text("全部完成").font(.caption).foregroundStyle(PhoneTheme.green)
                }
            }

            VStack(spacing: 6) {
                ForEach(messages) { msg in
                    if case .agent(let aid, let name, _, _) = msg.author {
                        let entry = agentById[aid]
                        let displayName = PhoneConversation.visible(entry?.name ?? name ?? "Agent")
                        let remoteInfo = msg.remote.flatMap { remoteInfoByHostId[$0.hostId] }
                        let isWaiting = msg.remote?.status == .waitingApproval || waitingIds.contains(msg.id)
                        let isRunning = msg.remote?.status == .running || (msg.remote == nil && (msg.status == "running" || msg.status == "sending"))
                        let inspectableSid: String? = {
                            guard let sid = msg.sideSessionId, !sid.isEmpty, validTaskIds.contains(sid) else { return nil }
                            return sid
                        }()
                        HStack(spacing: 8) {
                            AgentFace(
                                avatar: entry?.avatar ?? PhoneAgentAvatar.unknown,
                                size: 20,
                                face: isRunning ? .running : .idle,
                                still: !isRunning
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(displayName).font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                                    if let remoteInfo {
                                        HStack(spacing: 3) {
                                            Circle().fill(remoteInfo.online ? PhoneTheme.green : PhoneTheme.amber).frame(width: 6, height: 6).accessibilityHidden(true)
                                            Text(PhoneConversation.visible(remoteInfo.name)).font(.caption2).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                                        }
                                    } else {
                                        Text("这台电脑").font(.caption2).foregroundStyle(PhoneTheme.muted)
                                    }
                                }
                                HStack(spacing: 6) {
                                    if let remote = msg.remote {
                                        Text(remote.status.label(hasSession: remote.sessionId != nil))
                                            .font(.caption2)
                                            .foregroundStyle(isWaiting ? PhoneTheme.amber : remote.status == .completed ? PhoneTheme.green : PhoneTheme.muted)
                                    } else if isWaiting {
                                        Text(PhoneConversation.visible(msg.liveActivity ?? "等你处理"))
                                            .font(.caption2).foregroundStyle(PhoneTheme.amber).lineLimit(1)
                                    } else if msg.status == "running" {
                                        Text(msg.toolCount > 0 ? "已执行 \(msg.toolCount) 步" : PhoneConversation.visible(msg.liveActivity ?? "执行中"))
                                            .font(.caption2).foregroundStyle(PhoneTheme.ink2).lineLimit(1)
                                    } else if msg.status == "completed" {
                                        Text("已完成").font(.caption2).foregroundStyle(PhoneTheme.green)
                                    } else {
                                        Text(PhoneAgentRooms.statusWords(msg.status)).font(.caption2).foregroundStyle(PhoneTheme.muted)
                                    }
                                    if let d = msg.delivery, d.files > 0, let sid = inspectableSid {
                                        Button {
                                            onOpenDiff(sid)
                                        } label: {
                                            Text("\(d.files)f +\(d.add) -\(d.del)")
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(PhoneTheme.ink2)
                                                .frame(minHeight: 44)
                                                .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityLabel("查看 \(d.files) 个文件的改动")
                                    }
                                }
                            }
                            Spacer()
                            if let remote = msg.remote {
                                if remote.status == .prepared && remote.sessionId == nil {
                                    Text("需在桌面端发送").font(.caption2).foregroundStyle(PhoneTheme.muted)
                                } else if let info = remoteInfo, info.paired {
                                    Button(isWaiting ? "去审批" : "查看") {
                                        onOpenRemote(remote.hostId, remote.sessionId)
                                    }
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(isWaiting ? PhoneTheme.amber : PhoneTheme.accentText)
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                                    .buttonStyle(.plain)
                                }
                            } else {
                                HStack(spacing: 4) {
                                    if let sid = inspectableSid {
                                        Button("过程") { onInspect(sid) }
                                            .font(.caption)
                                            .foregroundStyle(PhoneTheme.accentText)
                                            .frame(minWidth: 44, minHeight: 44)
                                            .contentShape(Rectangle())
                                            .buttonStyle(.plain)
                                    }
                                    if msg.status == "running" && canWrite {
                                        Button("停止") { onStopMember(aid) }
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(PhoneTheme.muted)
                                            .frame(minWidth: 44, minHeight: 44)
                                            .contentShape(Rectangle())
                                            .buttonStyle(.plain)
                                    }
                                }
                            }
                        }
                        .padding(8)
                        .background(isWaiting ? PhoneTheme.amber.opacity(0.08) : PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                        .accessibilityElement(children: .contain)
                    }
                }
            }

            if localRunning > 0 && canWrite {
                HStack(spacing: 10) {
                    Button("停止全部", action: onStopAll)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.muted)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                        .buttonStyle(.plain)
                    Spacer()
                }
            }
        }
        .padding(12)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
    }
}

/** Sheet for managing room members (local & paired SSH/work computers). */
private struct AgentRoomMembersSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let detail: PhoneRoomDetail
    let allAgents: [PhoneAgentEntry]
    let canWrite: Bool
    let onToggleMember: (String, Bool) async -> String?
    let onOpenSession: (String) -> Void
    let onOpenRemote: (String) -> Void

    @State private var togglingId: String?
    @State private var toggleError: String?

    var body: some View {
        let memberById = Dictionary(detail.members.map { ($0.agentId, $0) }, uniquingKeysWith: { _, latest in latest })
        NavigationStack {
            List {
                if let toggleError {
                    Section {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.circle").foregroundStyle(PhoneTheme.red)
                            Text(toggleError).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
                            Spacer()
                            Button { self.toggleError = nil } label: {
                                Image(systemName: "xmark").font(PhoneIcon.action).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                            }
                            .foregroundStyle(PhoneTheme.muted)
                            .buttonStyle(.plain)
                        }
                    }
                }
                ForEach(allAgents, id: \.id) { entry in
                    let member = memberById[entry.id]
                    let inRoom = member != nil
                    let onlyOne = inRoom && detail.members.count <= 1
                    let isBusy = togglingId == entry.id
                    HStack(spacing: 10) {
                        AgentFace(avatar: entry.avatar, size: 28, still: true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(PhoneConversation.visible(entry.name)).font(PhoneTheme.row).foregroundStyle(PhoneTheme.ink)
                            if case let .remote(hostId, _) = entry.destination {
                                let info = model.roomRemoteComputerInfo(hostId: hostId)
                                HStack(spacing: 4) {
                                    Circle().fill(info.online ? PhoneTheme.green : PhoneTheme.amber).frame(width: 6, height: 6)
                                    Text(PhoneConversation.visible(info.name)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                                }
                            } else if !entry.duty.isEmpty {
                                Text(PhoneConversation.visible(entry.duty)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                            }
                        }
                        Spacer()
                        if inRoom, let sid = member?.sessionId, !sid.isEmpty {
                            Button("过程") { onOpenSession(sid) }
                                .font(.caption)
                                .foregroundStyle(PhoneTheme.accentText)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                                .buttonStyle(.plain)
                        } else if inRoom, case let .remote(hostId, _) = entry.destination,
                                  model.roomRemoteComputerInfo(hostId: hostId).host != nil {
                            Button("打开电脑") { onOpenRemote(hostId) }
                                .font(.caption)
                                .foregroundStyle(PhoneTheme.accentText)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                                .buttonStyle(.plain)
                        }
                        if isBusy {
                            ProgressView().controlSize(.small).frame(minWidth: 44, minHeight: 44)
                        } else {
                            Button(inRoom ? "移除" : "加入") {
                                guard togglingId == nil else { return }
                                togglingId = entry.id
                                toggleError = nil
                                Task {
                                    let err = await onToggleMember(entry.id, inRoom)
                                    togglingId = nil
                                    if let err { toggleError = err }
                                }
                            }
                            .disabled(!canWrite || onlyOne || togglingId != nil)
                            .buttonStyle(PhoneChipStyle(inRoom ? .neutral : .accent))
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(PhoneTheme.canvas)
            .navigationTitle("聊天室成员")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }
}

/** Native sheet for inspecting a room member's backing session or a referenced Code session's native `DiffTextView` changes. */
private struct AgentRoomDrawerSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let roomId: String
    let sessionId: String
    let isCodeSession: Bool
    let canWrite: Bool
    let onOpenFullSession: () -> Void

    private enum Pane: Equatable {
        case loading, ready(NativeJSON), failed
    }
    private struct ChangesRead: Equatable {
        let shown: Bool
        let attempt: Int
    }

    @State private var tab: Int
    @State private var sessionDetail = Pane.loading
    @State private var detailAttempt = 0
    @State private var changes = Pane.loading
    @State private var changesAttempt = 0
    @State private var expandedFile: String?
    @State private var diffLines: [String: [PhoneReviewLine]] = [:]
    @State private var steerText = ""
    @State private var steering = false
    @State private var steerFeedback: String?
    @State private var steerFailed = false
    @State private var releasingWorktrees = false

    init(roomId: String, sessionId: String, initialTab: Int, isCodeSession: Bool, canWrite: Bool, onOpenFullSession: @escaping () -> Void) {
        self.roomId = roomId
        self.sessionId = sessionId
        self.isCodeSession = isCodeSession
        self.canWrite = canWrite
        self.onOpenFullSession = onOpenFullSession
        _tab = State(initialValue: initialTab)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("视图", selection: $tab) {
                    Text(isCodeSession ? "会话概览" : "执行过程").tag(0)
                    Text("代码改动").tag(1)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16).padding(.vertical, 10)

                if tab == 0 {
                    overviewPane
                } else {
                    changesPane
                }
            }
            .background(PhoneTheme.canvas)
            .navigationTitle(isCodeSession ? "代码会话" : "执行过程")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if isCodeSession {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("在 Code 打开", action: onOpenFullSession)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("关闭") { dismiss() }
                }
            }
            .task(id: detailAttempt) {
                guard sessionDetail == .loading else { return }
                let read = await model.readRoomSessionDetail(sessionId)
                guard !Task.isCancelled else { return }
                sessionDetail = read.map(Pane.ready) ?? .failed
            }
            .task(id: ChangesRead(shown: tab == 1, attempt: changesAttempt)) {
                guard tab == 1, changes == .loading else { return }
                let read = await model.readRoomSessionChanges(sessionId)
                // Left for the other tab before it answered: read again on the way back.
                guard !Task.isCancelled else { return }
                changes = read.map(Pane.ready) ?? .failed
            }
            .sheet(isPresented: $releasingWorktrees) {
                let title = model.roomSnapshotIndex().taskById[sessionId]?["title"].string ?? "会话"
                SessionWorktreeReleaseSheet(sessionId: sessionId, title: title)
            }
        }
    }

    private var overviewPane: some View {
        let index = model.roomSnapshotIndex()
        let task = index.taskById[sessionId]
        let proj = task?["workspaceId"].string.flatMap { index.workspaceNameById[$0] }
        let branch = task.flatMap { PhoneWorktreeSlots.multiRepoBranchBadge($0) } ?? task?["worktree"]["branch"].string ?? task?["branch"].string
        let wtActive = task.map { PhoneWorktreeSlots.counts($0).active } ?? 0
        let canReleaseWt = wtActive > 0
            && canWrite
            && model.snapshot["catalog"]["features"]["worktreeLifecycle"].bool
            && model.snapshot["device"]["dataScope"].string != "work"
        let toolSteps: [NativeJSON] = {
            guard case let .ready(read) = sessionDetail else { return [] }
            return read["messages"].array.filter { $0["role"].string == "tool" }
        }()
        return List {
            if let task {
                Section("会话状态") {
                    LabeledContent("标题", value: PhoneConversation.visible(task["title"].string ?? "未命名"))
                    LabeledContent("状态", value: PhoneAgentRooms.statusWords(task["status"].string))
                    if let proj, !proj.isEmpty {
                        LabeledContent("项目", value: PhoneConversation.visible(proj))
                    }
                    if let branch, !branch.isEmpty {
                        LabeledContent("分支", value: PhoneConversation.visible(branch))
                    }
                    if canReleaseWt {
                        Button {
                            releasingWorktrees = true
                        } label: {
                            Label(wtActive > 1 ? "释放工作树（\(wtActive) 仓）…" : "释放工作树…", systemImage: "folder.badge.minus")
                                .foregroundStyle(PhoneTheme.accent)
                        }
                    }
                }
            }
            Section(toolSteps.isEmpty ? "执行步骤" : "执行步骤（\(toolSteps.count)）") {
                if sessionDetail == .loading {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("正在读取执行步骤…").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                    }
                } else if sessionDetail == .failed {
                    PhoneStateView(title: "没能读取执行步骤", action: ("重试", {
                        sessionDetail = .loading
                        detailAttempt += 1
                    }), fill: false)
                } else if toolSteps.isEmpty {
                    Text("本轮未调用工具。")
                        .font(PhoneTheme.caption)
                        .foregroundStyle(PhoneTheme.muted)
                } else {
                    ForEach(Array(toolSteps.suffix(40).enumerated()), id: \.offset) { _, step in
                        let label = PhoneConversation.toolLabel(step)
                        let state = step["state"].string ?? "done"
                        let failed = state == "failed" || state == "error"
                        let running = state == "running"
                        HStack(spacing: 8) {
                            Image(systemName: failed ? "xmark.circle.fill" : running ? "arrow.triangle.2.circlepath" : "checkmark.circle.fill")
                                .font(.caption)
                                .foregroundStyle(failed ? PhoneTheme.red : running ? PhoneTheme.accent : PhoneTheme.green)
                                .frame(width: 16)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(PhoneConversation.visible(label.verb ?? label.object))
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(PhoneTheme.ink)
                                    .lineLimit(1)
                                if label.verb != nil, !label.object.isEmpty {
                                    Text(PhoneConversation.visible(label.object))
                                        .font(.caption.monospaced())
                                        .foregroundStyle(PhoneTheme.muted)
                                        .lineLimit(2)
                                }
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
            }
            if !isCodeSession && canWrite {
                Section("只对当前成员补充说明") {
                    TextField("输入补充或纠偏要求…", text: $steerText, axis: .vertical).lineLimit(1...4)
                    Button {
                        Task { await sendSteer() }
                    } label: {
                        HStack {
                            Spacer()
                            if steering { ProgressView() } else { Text("发送补充") }
                            Spacer()
                        }
                    }
                    .disabled(steering || steerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    if let steerFeedback {
                        Text(steerFeedback)
                            .font(.caption)
                            .foregroundStyle(steerFailed ? PhoneTheme.red : PhoneTheme.green)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(PhoneTheme.canvas)
    }

    @ViewBuilder
    private var changesPane: some View {
        if changes == .loading {
            VStack { Spacer(); ProgressView("读取改动…"); Spacer() }
        } else if changes == .failed {
            PhoneStateView(title: "没能读取代码改动", action: ("重试", {
                changes = .loading
                changesAttempt += 1
            }))
        } else if case let .ready(changes) = changes, !changes["files"].array.isEmpty {
            let scope = changes["scope"].string ?? "uncommitted"
            let files = changes["files"].array
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(files.indices, id: \.self) { idx in
                        let file = files[idx]
                        let root = file["root"].string ?? ""
                        let path = file["path"].string ?? ""
                        let key = "\(root):\(path)"
                        let isOpen = expandedFile == key
                        VStack(alignment: .leading, spacing: 6) {
                            Button {
                                if isOpen {
                                    expandedFile = nil
                                } else {
                                    expandedFile = key
                                    if diffLines[key] == nil {
                                        Task {
                                            diffLines[key] = await model.readRoomSessionFileDiff(
                                                sessionId: sessionId, scope: scope, root: root, path: path
                                            )
                                        }
                                    }
                                }
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: isOpen ? "chevron.down" : "chevron.forward").font(PhoneIcon.disclosure).foregroundStyle(PhoneTheme.muted)
                                    Text(PhoneConversation.visible(path)).font(.footnote.monospaced()).foregroundStyle(PhoneTheme.ink).lineLimit(1)
                                    Spacer()
                                    if let add = file["add"].integer, add > 0 {
                                        Text("+\(add)").font(.caption2.monospacedDigit()).foregroundStyle(PhoneTheme.green)
                                    }
                                    if let del = file["del"].integer, del > 0 {
                                        Text("-\(del)").font(.caption2.monospacedDigit()).foregroundStyle(PhoneTheme.red)
                                    }
                                }
                                .padding(10)
                                .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                            }
                            .buttonStyle(.plain)

                            if isOpen {
                                if let lines = diffLines[key] {
                                    if lines.isEmpty {
                                        Text("暂无可显示的文本差异")
                                            .font(.caption)
                                            .foregroundStyle(PhoneTheme.muted)
                                            .padding(8)
                                    } else {
                                        ScrollView(.horizontal) {
                                            DiffTextView(lines: lines, selection: nil, noted: [], onTap: nil)
                                        }
                                        .padding(8)
                                        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                                    }
                                } else {
                                    ProgressView().padding(8)
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
        } else {
            VStack {
                Spacer()
                Text(isCodeSession ? "该代码会话暂未修改项目文件。" : "该成员暂未修改项目文件。")
                    .font(PhoneTheme.row)
                    .foregroundStyle(PhoneTheme.muted)
                Spacer()
            }
        }
    }

    private func sendSteer() async {
        let clean = steerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !steering else { return }
        steering = true
        steerFeedback = nil
        steerFailed = false
        do {
            try await model.steerAgentRoom(roomId: roomId, sessionId: sessionId, text: clean)
            steerText = ""
            steerFeedback = "已发给当前成员继续执行"
            steerFailed = false
        } catch {
            steerFeedback = error.localizedDescription
            steerFailed = true
        }
        steering = false
    }
}

/** Sheet for creating a new multi-Agent / multi-computer chat room on iOS. */
struct AgentRoomCreateSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let onCreated: (String) -> Void

    @State private var selected = Set<String>()
    @State private var title = ""
    @State private var workspaceId = ""
    @State private var worktree = false
    @State private var saving = false
    @State private var error: String?

    private var allAgents: [PhoneAgentEntry] { PhoneAgents.entries(model.snapshot) }
    private var workspaces: [(id: String, name: String, raw: NativeJSON)] {
        model.snapshot["catalog"]["workspaces"].array.compactMap { ws in
            guard let id = ws["id"].string, id != "default", let name = ws["name"].string else { return nil }
            return (id, name, ws)
        }
    }
    private var selectedWorkspace: NativeJSON? {
        workspaces.first(where: { $0.id == workspaceId })?.raw
    }
    private var gitInfo: (git: Int, nonGit: Int) {
        selectedWorkspace.map(PhoneWorktreeSlots.gitRepoCount) ?? (0, 0)
    }
    private var autoTitle: String {
        let names = allAgents.filter { selected.contains($0.id) }.prefix(3).map(\.name)
        return names.isEmpty ? "新聊天室" : names.joined(separator: "、")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("成员（支持这台电脑与工作电脑 Agent）") {
                    ForEach(allAgents, id: \.id) { entry in
                        let picked = selected.contains(entry.id)
                        Button {
                            if picked {
                                if selected.count > 1 { selected.remove(entry.id) }
                            } else if selected.count < 8 {
                                selected.insert(entry.id)
                            }
                        } label: {
                            HStack(spacing: 10) {
                                AgentFace(avatar: entry.avatar, size: 24, still: true)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(PhoneConversation.visible(entry.name)).foregroundStyle(PhoneTheme.ink)
                                    if case let .remote(hostId, _) = entry.destination {
                                        Text(PhoneConversation.visible(model.roomRemoteComputerInfo(hostId: hostId).name))
                                            .font(.caption).foregroundStyle(PhoneTheme.muted)
                                    }
                                }
                                Spacer()
                                Image(systemName: picked ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(picked ? PhoneTheme.accent : PhoneTheme.faint)
                            }
                        }
                    }
                }

                Section("名称（选填）") {
                    TextField(autoTitle, text: $title)
                }

                if !workspaces.isEmpty {
                    Section("关联项目") {
                        Picker("项目", selection: $workspaceId) {
                            Text("不关联项目").tag("")
                            ForEach(workspaces, id: \.id) { ws in
                                Text(PhoneConversation.visible(ws.name)).tag(ws.id)
                            }
                        }
                        .onChange(of: workspaceId) { _, next in
                            if next.isEmpty || (workspaces.first(where: { $0.id == next }).map({ PhoneWorktreeSlots.gitRepoCount($0.raw).git }) ?? 0) == 0 {
                                worktree = false
                            }
                        }
                    }

                    if !workspaceId.isEmpty {
                        Section("目录隔离方式") {
                            Button {
                                worktree = false
                            } label: {
                                HStack(alignment: .top, spacing: 10) {
                                    Image(systemName: !worktree ? "largecircle.fill.circle" : "circle")
                                        .foregroundStyle(!worktree ? PhoneTheme.accent : PhoneTheme.faint)
                                        .padding(.top, 2)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("共享项目目录").font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                                        Text("始终在原项目目录运行，不新建分支或工作树。")
                                            .font(.caption).foregroundStyle(PhoneTheme.muted)
                                    }
                                    Spacer(minLength: 0)
                                }
                            }
                            .buttonStyle(.plain)

                            Button {
                                if gitInfo.git > 0 { worktree = true }
                            } label: {
                                HStack(alignment: .top, spacing: 10) {
                                    Image(systemName: worktree ? "largecircle.fill.circle" : "circle")
                                        .foregroundStyle(worktree ? PhoneTheme.accent : (gitInfo.git > 0 ? PhoneTheme.faint : PhoneTheme.faint.opacity(0.4)))
                                        .padding(.top, 2)
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text("每位成员独立工作树")
                                                .font(.subheadline.weight(.medium))
                                                .foregroundStyle(gitInfo.git > 0 ? PhoneTheme.ink : PhoneTheme.muted)
                                            if gitInfo.git > 0 {
                                                Text("\(gitInfo.git) 仓")
                                                    .phoneMark()
                                            }
                                        }
                                        Text(
                                            gitInfo.git == 0
                                                ? "该项目暂无可用 Git 仓库，将以共享目录模式启动。"
                                                : gitInfo.git > 1
                                                    ? (gitInfo.nonGit > 0
                                                        ? "日常对话零开销启动；进入编码时按需为 \(gitInfo.git) 个 Git 仓库各建独立工作树（另 \(gitInfo.nonGit) 个非 Git 目录保持共享）。"
                                                        : "日常对话零开销启动；进入编码时按需为项目内的 \(gitInfo.git) 个 Git 仓库各建独立工作树，同成员共用同一分支名。")
                                                    : "日常对话零开销启动；进入改代码场景时按需建立独立分支与工作树。"
                                        )
                                        .font(.caption).foregroundStyle(PhoneTheme.muted)
                                    }
                                    Spacer(minLength: 0)
                                }
                            }
                            .buttonStyle(.plain)
                            .disabled(gitInfo.git == 0)
                        }
                    }
                }

                if let error {
                    Section { Text(error).foregroundStyle(PhoneTheme.red) }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("新建聊天室")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        Task { await create() }
                    } label: {
                        if saving { ProgressView().controlSize(.small) }
                        else { Text("开始聊天").fontWeight(.semibold) }
                    }
                    .disabled(saving || selected.isEmpty)
                }
            }
            .onAppear {
                if selected.isEmpty {
                    for entry in allAgents.prefix(2) { selected.insert(entry.id) }
                }
            }
        }
        .interactiveDismissDisabled(saving)
    }

    private func create() async {
        guard !selected.isEmpty, !saving else { return }
        saving = true
        error = nil
        do {
            let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
            let created = try await model.createAgentRoom(
                title: cleanTitle.isEmpty ? autoTitle : cleanTitle,
                workspaceId: workspaceId.isEmpty ? nil : workspaceId,
                worktree: gitInfo.git > 0 && worktree,
                memberIds: allAgents.filter { selected.contains($0.id) }.map(\.id)
            )
            onCreated(created.room.id)
        } catch {
            self.error = error.localizedDescription
            saving = false
        }
    }
}

/** User-controlled room deletion sheet allowing clean/keep/per-slot worktree disposition on iOS. */
struct AgentRoomDeleteSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let roomId: String
    let roomTitle: String
    let defaultClean: Bool
    let onDeleted: (Int) -> Void

    @State private var loading = true
    @State private var summary: PhoneRoomWorktreesSummary?
    @State private var mode = "clean"
    @State private var selectedKeys = Set<String>()
    @State private var discardKeys = Set<String>()
    @State private var branchKeys = Set<String>()
    @State private var busy = false
    @State private var error: String?

    private var cleanTotal: Int { summary?.cleanTotal ?? 0 }
    private var keptOnClean: Int { max(0, (summary?.total ?? 0) - cleanTotal) }
    private var releaseCount: Int {
        guard let summary, summary.total > 0 else { return 0 }
        if mode == "keep" { return 0 }
        if mode == "clean" { return cleanTotal }
        return selectedKeys.count
    }
    private var ready: Bool {
        guard mode == "selected", let summary else { return true }
        for slot in summary.slots where selectedKeys.contains(slot.id) {
            if slot.isBlocked { return false }
            if slot.tier == "dirty" && !discardKeys.contains(slot.id) { return false }
        }
        return true
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text("删除「\(PhoneConversation.visible(roomTitle))」？聊天记录与房间内的临时执行会话会一并清理。")
                        .font(.subheadline)
                        .foregroundStyle(PhoneTheme.ink2)
                }

                if loading {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text("正在检查成员工作树…").font(.subheadline).foregroundStyle(PhoneTheme.muted)
                        }
                    }
                } else if let summary, !summary.slots.isEmpty {
                    Section("成员工作树处置（共 \(summary.total) 个）") {
                        if cleanTotal > 0 {
                            modeRow(
                                id: "clean",
                                title: "清理空白与已合并工作树（推荐）",
                                detail: keptOnClean > 0
                                    ? "自动释放 \(cleanTotal) 个干净工作树，其余 \(keptOnClean) 个保留为项目残留。"
                                    : "自动释放全部 \(cleanTotal) 个干净工作树，不留磁盘残留。"
                            )
                        }
                        modeRow(
                            id: "keep",
                            title: "保留全部工作树",
                            detail: "仅删除聊天室，工作树留作项目残留供稍后沿用或清理。"
                        )
                        modeRow(
                            id: "selected",
                            title: "逐项自主选择",
                            detail: "按「成员 · 仓库」勾选释放或丢弃项。"
                        )
                    }

                    if mode == "selected" {
                        Section("选择要释放的工作树") {
                            ForEach(summary.slots) { slot in
                                let picked = selectedKeys.contains(slot.id)
                                let badge = PhoneWorktreeSlots.tierBadge(slot.tier)
                                VStack(alignment: .leading, spacing: 6) {
                                    Button {
                                        guard !slot.isBlocked else { return }
                                        if picked { selectedKeys.remove(slot.id) } else { selectedKeys.insert(slot.id) }
                                    } label: {
                                        HStack(spacing: 8) {
                                            Image(systemName: picked ? "checkmark.square.fill" : "square")
                                                .foregroundStyle(slot.isBlocked ? PhoneTheme.faint : (picked ? PhoneTheme.accent : PhoneTheme.muted))
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text("\(PhoneConversation.visible(slot.agentName)) · \(PhoneConversation.visible(slot.folderName))")
                                                    .font(.subheadline.weight(.medium))
                                                    .foregroundStyle(PhoneTheme.ink)
                                                if !slot.branch.isEmpty {
                                                    Text(PhoneConversation.visible(slot.branch))
                                                        .font(.caption.monospaced())
                                                        .foregroundStyle(PhoneTheme.muted)
                                                }
                                            }
                                            Spacer(minLength: 4)
                                            Text(badge.label)
                                                .phoneMark(tierColor(badge.tone))
                                        }
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(busy || slot.isBlocked)

                                    if picked && !slot.isBlocked {
                                        if slot.ownBranch && slot.merged != nil {
                                            Toggle("同时删除已合并/空白分支", isOn: Binding(
                                                get: { branchKeys.contains(slot.id) },
                                                set: { if $0 { branchKeys.insert(slot.id) } else { branchKeys.remove(slot.id) } }
                                            ))
                                            .font(.caption)
                                            .disabled(busy)
                                        }
                                        if slot.tier == "dirty" {
                                            let countWords = slot.files > 0 && slot.ignored > 0
                                                ? "确认丢弃 \(slot.files) 个未提交与 \(slot.ignored) 个被忽略文件"
                                                : slot.files > 0
                                                    ? "确认丢弃 \(slot.files) 个未提交文件"
                                                    : "确认丢弃 \(slot.ignored) 个被忽略文件"
                                            Toggle(countWords, isOn: Binding(
                                                get: { discardKeys.contains(slot.id) },
                                                set: { if $0 { discardKeys.insert(slot.id) } else { discardKeys.remove(slot.id) } }
                                            ))
                                            .font(.caption)
                                            .tint(PhoneTheme.red)
                                            .disabled(busy)
                                        }
                                    }
                                }
                                .padding(.vertical, 2)
                            }
                        }
                    }
                }

                if let error {
                    Section { Text(error).font(.footnote).foregroundStyle(PhoneTheme.red) }
                }
            }
            .navigationTitle("删除聊天室")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(role: .destructive) {
                        Task { await confirmDelete() }
                    } label: {
                        if busy { ProgressView().controlSize(.small) }
                        else {
                            Text(releaseCount > 0 ? "删除并释放 (\(releaseCount))" : "删除")
                                .fontWeight(.semibold)
                                .foregroundStyle(PhoneTheme.red)
                        }
                    }
                    .disabled(busy || !ready)
                }
            }
            .task(id: roomId) {
                loading = true
                mode = defaultClean ? "clean" : "keep"
                let loaded = await model.fetchAgentRoomWorktrees(roomId)
                summary = loaded
                if let loaded {
                    var initSel = Set<String>()
                    var initBr = Set<String>()
                    for slot in loaded.slots {
                        if slot.isClean { initSel.insert(slot.id) }
                        if slot.ownBranch && slot.merged != nil { initBr.insert(slot.id) }
                    }
                    selectedKeys = initSel
                    branchKeys = initBr
                    if loaded.cleanTotal == 0 && loaded.total > 0 { mode = "keep" }
                }
                loading = false
            }
        }
        .interactiveDismissDisabled(busy)
    }

    private func modeRow(id: String, title: String, detail: String) -> some View {
        Button { mode = id } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: mode == id ? "largecircle.fill.circle" : "circle")
                    .foregroundStyle(mode == id ? PhoneTheme.accent : PhoneTheme.faint)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                    Text(detail).font(.caption).foregroundStyle(PhoneTheme.muted)
                }
                Spacer(minLength: 0)
            }
        }
        .buttonStyle(.plain)
        .disabled(busy)
    }

    private func tierColor(_ tone: String) -> Color? {
        switch tone {
        case "ok": PhoneTheme.green
        case "warn": PhoneTheme.amber
        case "err": PhoneTheme.red
        default: nil
        }
    }

    private func confirmDelete() async {
        guard !busy, ready else { return }
        busy = true
        error = nil
        do {
            var picks: [[String: NativeJSON]]? = nil
            if mode == "selected", let summary {
                picks = summary.slots.filter { selectedKeys.contains($0.id) }.map { slot in
                    var item: [String: NativeJSON] = [
                        "sessionId": .string(slot.sessionId),
                        "folderId": .string(slot.folderId),
                        "deleteBranch": .bool(slot.ownBranch && slot.merged != nil && branchKeys.contains(slot.id)),
                    ]
                    let totalDiscard = slot.files + slot.ignored
                    if totalDiscard > 0 {
                        item["discard"] = .number(Double(totalDiscard))
                        item["digest"] = .string(slot.digest)
                    }
                    return item
                }
            }
            let releaseMode = (summary?.slots.isEmpty == false) ? mode : nil
            let released = try await model.deleteAgentRoom(roomId, worktreeRelease: releaseMode, slots: picks)
            onDeleted(released)
            dismiss()
        } catch {
            self.error = error.localizedDescription
            busy = false
        }
    }
}

private extension PhoneRoomRound.Mode {
    var roomLabel: String {
        switch self {
        case .single: "只问一位"
        case .parallel: "同时回应"
        case .relay: "依次接力"
        case .clarify: "先追问"
        case .decision: "回复决定"
        }
    }
}

private struct RoomRoundPicker: View {
    let room: PhoneRoomSummary
    let people: [PhoneAgentEntry]
    let onApply: (PhoneRoomRound) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var mode: PhoneRoomRound.Mode
    @State private var selected: [String]
    @State private var questionId: String?

    init(room: PhoneRoomSummary, people: [PhoneAgentEntry], round: PhoneRoomRound?, onApply: @escaping (PhoneRoomRound) -> Void) {
        self.room = room
        self.people = people
        self.onApply = onApply
        _mode = State(initialValue: round?.mode ?? .single)
        _selected = State(initialValue: round?.responders ?? [])
        _questionId = State(initialValue: round?.replyTo ?? room.decision?.id)
    }

    private var multiple: Bool { mode == .parallel || mode == .relay }
    private var planned: PhoneRoomRound? {
        guard selected.allSatisfy({ id in people.contains { $0.id == id } }) else { return nil }
        return PhoneRoomRound(room: room, mode: mode, responders: selected,
                              questionId: mode == .decision || mode == .clarify ? questionId : nil)
    }

    private var choices: [PhoneRoomRound.Mode] {
        var result: [PhoneRoomRound.Mode] = [.single]
        if room.decision != nil { result += [.clarify, .decision] } else if questionId != nil { result.append(.decision) }
        if people.count > 1 {
            result.append(.parallel)
            if room.autoRelay, room.pausedReason == nil { result.append(.relay) }
        }
        return result
    }

    var body: some View {
        NavigationStack {
            List {
                if let pending = room.decision {
                    Section("等你决定") {
                        ForEach(pending.choices) { question in
                            Button {
                                questionId = question.id
                                if mode == .clarify { selected = people.filter { $0.id == question.author }.map(\.id) }
                                else { mode = .decision }
                            } label: {
                                HStack(alignment: .top, spacing: 12) {
                                    VStack(alignment: .leading, spacing: 4) {
                                        if let person = people.first(where: { $0.id == question.author }) {
                                            Text(PhoneConversation.visible(person.name)).font(.subheadline.weight(.semibold))
                                        }
                                        Text(PhoneConversation.visible(question.preview ?? "请查看聊天室中的原问题。"))
                                            .font(.body)
                                    }
                                    Spacer(minLength: 0)
                                    if questionId == question.id { Image(systemName: "checkmark") }
                                }
                                .foregroundStyle(PhoneTheme.ink)
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                            }
                            .accessibilityAddTraits(questionId == question.id ? .isSelected : [])
                        }
                    }
                }
                Section {
                    Picker("回应方式", selection: $mode) {
                        ForEach(choices, id: \.self) { choice in Text(choice.roomLabel).tag(choice) }
                    }
                    .onChange(of: mode) { _, next in
                        if next == .decision { selected = [] }
                        else if next == .clarify {
                            let author = room.decision?.choices.first(where: { $0.id == questionId })?.author
                            selected = people.filter { $0.id == author }.map(\.id)
                        } else if next == .single { selected = Array(selected.prefix(1)) }
                    }
                } footer: {
                    Text(mode == .decision ? "只记录决定，不派发任务或批准写入。" : mode == .clarify
                         ? "本次只追问，原问题会保留。" : "消息全室可见。只由选中的本机成员回应，正文里的 @ 不会邀请其他成员。")
                }
                if mode != .decision {
                    Section(multiple ? "依次选择至少两位成员" : "选择一位成员") {
                        ForEach(people) { person in
                            let position = selected.firstIndex(of: person.id)
                            Button {
                                if let position { selected.remove(at: position) }
                                else if multiple { selected.append(person.id) }
                                else { selected = [person.id] }
                            } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(PhoneConversation.visible(person.name)).foregroundStyle(PhoneTheme.ink)
                                        if !person.duty.isEmpty {
                                            Text(PhoneConversation.visible(person.duty)).font(.caption).foregroundStyle(PhoneTheme.ink2)
                                        }
                                    }
                                    Spacer()
                                    if let position {
                                        if mode == .relay { Text("\(position + 1)").monospacedDigit() }
                                        else { Image(systemName: "checkmark") }
                                    }
                                }
                                .frame(minHeight: 44)
                            }
                            .accessibilityAddTraits(position == nil ? [] : .isSelected)
                        }
                        if people.isEmpty { Text("没有可回应的本机成员。") }
                    }
                    if mode == .relay, selected.count > 1 {
                        Section("接力顺序") {
                            Text(selected.compactMap { id in people.first { $0.id == id }?.name }.map { PhoneConversation.visible($0) }.joined(separator: " → "))
                        }
                    }
                }
            }
            .navigationTitle("本轮协作")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("应用到草稿") {
                        guard let planned else { return }
                        onApply(planned)
                        dismiss()
                    }.disabled(planned == nil)
                }
            }
        }
    }
}
