import LatchNativeCore
import SwiftUI

struct WorkItemList: View {
    @EnvironmentObject private var model: PhoneModel
    @Binding var disclosure: PhoneShelfDisclosure
    let showsConnectionStatus: Bool

    var body: some View {
        WorkItemRows(disclosure: $disclosure, list: PhoneWorkList(items: model.workItems, snapshot: model.snapshot), showsConnectionStatus: showsConnectionStatus)
            .id(model.selectedHost?.id)
    }
}

private struct WorkItemRows: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var query = ""
    @State private var selectedProjects = Set<PhoneWorkList.Project>()
    @Binding var disclosure: PhoneShelfDisclosure
    let list: PhoneWorkList
    let showsConnectionStatus: Bool

    private var selection: Binding<String?> {
        Binding(get: { model.workItemId }, set: { if let id = $0 { model.selectWorkItem(id) } })
    }

    var body: some View {
        let projects = selectedProjects.intersection(list.projects)
        let items = list.matching(title: query, projects: projects)
        let filtering = !projects.isEmpty || !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        List(selection: selection) {
            let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6)) : AnyLayout(HStackLayout(spacing: 8))
            layout {
                InboxSearchField(query: $query, prompt: "搜索待办标题", identifier: "work.search")
                if !list.projects.isEmpty {
                    // Withdraw an open menu with the window that supplied its private project options.
                    projectFilter(projects).id(model.mayReadPrivateWork)
                }
            }
            .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
            .listRowSeparator(.hidden).listRowBackground(PhoneTheme.canvas)
            if showsConnectionStatus { CodeConnectionRow() }
            ForEach(PhoneWorkGroup.allCases, id: \.self) { group in
                groupSection(items.filter { $0.group == group }, group: group, filtering: filtering)
            }
            groupSection(items.filter { $0.group == nil }, group: nil, filtering: filtering)
            if items.isEmpty && filtering {
                PhoneStateView(title: "没有匹配的待办", symbol: "magnifyingglass", action: ("清除搜索和筛选", { query = ""; selectedProjects = [] }), fill: false)
                    .tint(PhoneTheme.ink)
                    .listRowSeparator(.hidden).listRowBackground(PhoneTheme.canvas)
            } else if items.isEmpty, model.connected {
                if model.openingWorkWindow || model.reopeningContent || model.resumingHold {
                    PhoneStateView.loading("正在读取待办", fill: false)
                        .listRowSeparator(.hidden).listRowBackground(PhoneTheme.canvas)
                } else {
                    PhoneStateView(title: model.hasContentWindow ? "还没有待办" : "没有可显示的待办", symbol: "checklist", fill: false)
                        .tint(PhoneTheme.ink)
                        .listRowSeparator(.hidden).listRowBackground(PhoneTheme.canvas)
                }
            }
            if model.connected && model.snapshot["device"]["dataScope"].string == "all" && !model.mayReadPrivateWork
                && !model.openingWorkWindow && !model.reopeningContent && !model.resumingHold {
                Button { Task { await model.openWorkWindow() } } label: {
                    Label(model.verifying ? "正在验证…" : "查看全部待办", systemImage: "lock.open")
                        .font(.subheadline).foregroundStyle(PhoneTheme.ink).frame(minHeight: 44)
                }.buttonStyle(.plain).tint(PhoneTheme.ink).disabled(model.verifying).listRowSeparator(.hidden)
            }
        }
        .listStyle(.plain).scrollContentBackground(.hidden)
        // A split-view list uses its tint for the selected row's fill. Keep the tab's ink tint out of that surface.
        .tint(PhoneTheme.selectedRow)
        .background(PhoneTheme.canvas)
        .onChange(of: list.projects) { _, available in selectedProjects.formIntersection(available) }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in query = ""; selectedProjects = [] }
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await model.refreshInbox() }
    }

    private func projectFilter(_ selected: Set<PhoneWorkList.Project>) -> some View {
        let label: String
        if selected.count == 1, let project = selected.first { label = list.name(of: project) }
        else { label = selected.isEmpty ? "项目" : "项目 · \(selected.count)" }
        return Menu {
            Button { selectedProjects = [] } label: {
                if selected.isEmpty { Label("全部项目", systemImage: "checkmark") } else { Text("全部项目") }
            }
            Divider()
            ForEach(list.projects, id: \.self) { project in
                Toggle(PhoneConversation.visible(list.name(of: project)), isOn: Binding(get: { selectedProjects.contains(project) }, set: { checked in
                    if checked { selectedProjects.insert(project) } else { selectedProjects.remove(project) }
                }))
            }
        } label: {
            HStack(spacing: 6) {
                if selected.isEmpty { Image(systemName: "line.3.horizontal.decrease") }
                Text(PhoneConversation.visible(label)).lineLimit(1).truncationMode(.middle)
                Image(systemName: "chevron.down").font(.caption2.weight(.semibold))
            }
            .font(.subheadline).foregroundStyle(PhoneTheme.ink)
            .padding(.horizontal, 10).frame(maxWidth: 160, minHeight: 44)
            .fixedSize(horizontal: true, vertical: false)
            .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 12))
        }
        .menuActionDismissBehavior(.disabled)
        .accessibilityLabel("筛选待办项目")
        .accessibilityValue(selected.isEmpty ? "全部项目" : PhoneConversation.visible(label))
        .accessibilityIdentifier("work.projects")
    }

    @ViewBuilder private func groupSection(_ rows: [PhoneWorkItemSummary], group: PhoneWorkGroup?, filtering: Bool) -> some View {
        if !rows.isEmpty {
            let key = "work.group." + (group?.rawValue ?? "unknown")
            let computer = model.selectedHost?.id ?? ""
            let collapsed = disclosure.isCollapsed(key, computer: computer, filtering: filtering)
            Section {
                FoldableListHeading(title: group?.label ?? "状态未确认", count: rows.count, noun: "待办",
                    collapsed: collapsed, filtering: filtering, identifier: key, titleColor: group == .attention ? PhoneTheme.amber : PhoneTheme.ink) {
                    disclosure.toggle(key, computer: computer)
                }
                if !collapsed {
                    ForEach(rows) { item in row(item).tag(item.id) }
                }
            }
        }
    }

    private func row(_ item: PhoneWorkItemSummary) -> some View {
        let facts = list.presentation(for: item)
        let time = PhoneTime.relative(facts.updatedAt, now: model.hostNow())
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
        return VStack(alignment: .leading, spacing: 5) {
            layout {
                Text(PhoneConversation.visible(item.title))
                    .font(.body.weight(model.workItemId == item.id ? .semibold : .medium)).foregroundStyle(PhoneTheme.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(time).font(.caption).foregroundStyle(PhoneTheme.muted)
                    .fixedSize().accessibilityLabel("最近更新，" + PhoneTime.message(facts.updatedAt, now: model.hostNow()))
            }
            if let reason = facts.reason { WorkStatus(reason: reason) }
            if let note = facts.note {
                Text(PhoneConversation.visible(note)).font(.subheadline).foregroundStyle(PhoneTheme.ink2)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
            }
            if facts.project != nil || facts.sessionCount > 0 {
                layout {
                    if let project = facts.project {
                        Label(PhoneConversation.visible(project), systemImage: "folder").lineLimit(1).truncationMode(.middle)
                    }
                    if facts.sessionCount > 0 {
                        Label("\(facts.sessionCount) 个会话", systemImage: "bubble.left.and.bubble.right")
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
                .labelStyle(TightLabel()).font(.caption).foregroundStyle(PhoneTheme.muted)
            }
            if facts.priority != nil || !facts.tags.isEmpty {
                let tagLayout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                    : AnyLayout(HStackLayout(spacing: 5))
                tagLayout {
                    if let priority = facts.priority { workPriority(priority) }
                    ForEach(facts.tags.prefix(2), id: \.self) { tag in
                        Text(PhoneConversation.visible(tag)).lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                            .padding(.horizontal, 7).padding(.vertical, 3)
                            .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 6))
                    }
                    if facts.tags.count > 2 {
                        Text("+\(facts.tags.count - 2)").fixedSize().accessibilityLabel("另有 \(facts.tags.count - 2) 个标签")
                    }
                }
                .font(.caption).foregroundStyle(PhoneTheme.ink2)
            }
        }.frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
            .listRowInsets(EdgeInsets(top: 9, leading: 20, bottom: 9, trailing: 20))
            .listRowBackground(model.workItemId == item.id ? PhoneTheme.selectedRow : PhoneTheme.canvas)
            .listRowSeparatorTint(PhoneTheme.line)
            .contentShape(Rectangle()).accessibilityElement(children: .combine)
    }
}

private func workPriority(_ priority: String) -> some View {
    Label(priority, systemImage: "flag").labelStyle(TightLabel()).font(.caption.weight(.medium))
        .foregroundStyle(PhoneTheme.ink).fixedSize(horizontal: true, vertical: false)
}

/** Saves a work item without choosing an engine or starting a session. */
struct WorkItemCreationForm: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let stamp: PhoneWorkReadStamp
    @State private var title = ""
    @State private var prompt = ""
    @State private var projectId: String?
    @State private var composingTitle = false
    @State private var composingPrompt = false
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        let projects = PhoneStart.projects(model.snapshot["catalog"]).filter { $0.id != "default" }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let projectMissing = projectId != nil && !projects.contains { $0.id == projectId }
        let invalidTitle = cleanTitle.unicodeScalars.count > 120 || cleanTitle.rangeOfCharacter(from: .newlines) != nil
        let longPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > 16_000
        NavigationStack {
            Form {
                Section("标题") {
                    LocalTextEditor(text: $title, placeholder: "待办标题", maximumLines: 2, minimumLines: 2, composing: $composingTitle)
                    if invalidTitle { Text("标题最多 120 个字，只能写一行").font(.caption).foregroundStyle(PhoneTheme.red) }
                }
                Section("要求（选填）") {
                    LocalTextEditor(text: $prompt, placeholder: "待办要求", maximumLines: 6, minimumLines: 4, composing: $composingPrompt)
                    if longPrompt { Text("要求最多 16,000 个字符").font(.caption).foregroundStyle(PhoneTheme.red) }
                }
                Section {
                    Picker("项目", selection: $projectId) {
                        Text("无项目").tag(String?.none)
                        ForEach(projects) { project in Text(PhoneConversation.visible(project.name)).tag(Optional(project.id)) }
                        if projectMissing { Text("项目不可用").tag(projectId) }
                    }
                } footer: {
                    Text("保存后列入「未开始」。")
                }
                if let error { Text(error).font(.subheadline).foregroundStyle(PhoneTheme.red) }
            }
            .disabled(saving)
            .navigationTitle("新建待办").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存待办") { Task { await save() } }
                        .disabled(saving || model.busy || !model.pending.isEmpty || cleanTitle.isEmpty || invalidTitle || longPrompt
                            || projectMissing || composingTitle || composingPrompt || model.workCreationStamp != stamp)
                }
            }
        }.interactiveDismissDisabled(saving)
    }

    private func save() async {
        guard !saving else { return }
        saving = true; defer { saving = false }
        let outcome = await model.saveWorkItem(title: title, prompt: prompt, project: projectId, stamp: stamp)
        guard model.workCreationStamp == stamp else { return }
        switch outcome {
        case .done, .unknown: dismiss()
        default: error = workChangeFailure(outcome)
        }
    }
}

enum WorkNavigationValue: Hashable {
    case item(String)
    case page(PhoneWorkDestination)

    var destination: PhoneWorkDestination? {
        if case let .page(destination) = self { return destination }
        return nil
    }
}

struct CompactWorkNavigation<Sidebar: View>: View {
    @EnvironmentObject private var model: PhoneModel
    @ViewBuilder let sidebar: Sidebar

    private var path: Binding<[WorkNavigationValue]> {
        let selection = model.workSelection
        return Binding(get: {
            guard let id = model.workItemId else { return [] }
            return [.item(id)] + model.workPath.map(WorkNavigationValue.page)
        }, set: { next in
            guard model.workSelection == selection else { return }
            guard let first = next.first else { model.selectWorkItem(nil); return }
            guard case let .item(id) = first, model.workItemId == id else { return }
            model.setWorkPath(next.dropFirst().compactMap(\.destination))
        })
    }

    var body: some View {
        NavigationStack(path: path) {
            sidebar.navigationDestination(for: WorkNavigationValue.self) { value in
                switch value {
                case let .item(id):
                    WorkItemRoot(itemId: id).id(id)
                case let .page(destination):
                    if let id = model.workItemId { WorkItemDestination(itemId: id, destination: destination) }
                }
            }
        }
    }
}

struct WorkItemStack: View {
    @EnvironmentObject private var model: PhoneModel
    let itemId: String

    var body: some View {
        NavigationStack(path: Binding(get: { model.workPath.map(WorkNavigationValue.page) },
                                      set: { model.setWorkPath($0.compactMap(\.destination)) })) {
            WorkItemRoot(itemId: itemId, usesSplitBack: true)
                .navigationDestination(for: WorkNavigationValue.self) { value in
                    if let destination = value.destination { WorkItemDestination(itemId: itemId, destination: destination) }
                }
        }
    }
}

private struct WorkItemRoot: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    let itemId: String
    var usesSplitBack = false
    @State private var anchor: String?

    var body: some View {
        Group {
            if let item = model.workItem(itemId) {
                if let stamp = model.workStamp(itemId) {
                    // Key view identity on host/window/selection (never transport/network) so silent Relay->Direct upgrades keep scroll & content intact.
                    WorkItemContents(itemId: itemId, stamp: stamp, anchor: $anchor)
                        .id("\(itemId)|\(stamp.host.uuidString)|\(stamp.window.uuidString)|\(stamp.selection.uuidString)")
                } else if model.verifying || model.openingWorkWindow || model.reopeningContent || model.resumingHold {
                    PhoneStateView.loading("正在读取待办")
                } else { locked(item) }
            } else if !model.connected {
                WorkConnectionLine()
            } else if model.verifying || model.openingWorkWindow || model.reopeningContent || model.resumingHold {
                PhoneStateView.loading("正在读取待办")
            } else if !model.hasContentWindow {
                WorkUnlock(label: "查看待办")
            } else {
                PhoneStateView(title: "待办不可用", symbol: "checklist")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity).background(PhoneTheme.canvas)
        .navigationTitle("待办").navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(usesSplitBack && width == .compact)
        .toolbar {
            if usesSplitBack && width == .compact {
                ToolbarItem(placement: .topBarLeading) {
                    Button("待办列表", systemImage: "chevron.left") { model.selectWorkItem(nil) }
                }
            }
        }
        .syncTabBar(hidden: width == .compact)
    }

    private func locked(_ item: PhoneWorkItemSummary) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            WorkItemHeading(item: item)
            if model.connected { WorkUnlock(label: "查看待办") }
            else { WorkConnectionLine(detail: "当前只显示已保存的待办摘要。打开讨论需要连接电脑。") }
            Spacer(minLength: 0)
        }.padding(20).frame(maxWidth: 720, maxHeight: .infinity, alignment: .topLeading)
    }
}

private struct WorkItemDestination: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var width
    let itemId: String
    let destination: PhoneWorkDestination

    var body: some View {
        if let stamp = model.workStamp(itemId) {
            if model.workDestinationAllowed(destination, itemId: itemId) {
                page(stamp: stamp).id("\(itemId)|\(stamp.host.uuidString)|\(stamp.window.uuidString)|\(stamp.selection.uuidString)")
            } else {
                PhoneStateView(title: model.workSourceVisibility(destination.sourceSession).notice ?? "会话不可用", symbol: "bubble.left")
                    .syncTabBar(hidden: width == .compact)
            }
        } else if model.verifying || model.openingWorkWindow || model.reopeningContent || model.resumingHold {
            PhoneStateView.loading("正在读取待办").syncTabBar(hidden: width == .compact)
        } else { WorkUnlock(label: "查看待办").syncTabBar(hidden: width == .compact) }
    }

    @ViewBuilder private func page(stamp: PhoneWorkReadStamp) -> some View {
        switch destination {
        case let .source(source):
            WorkSourceView(itemId: itemId, source: source, stamp: stamp)
        case let .session(id):
            WorkSessionPage(itemId: itemId, sessionId: id, stamp: stamp)
        case let .reply(post, message, source):
            WorkReplyView(itemId: itemId, stamp: stamp, postId: post, messageId: message, source: source)
        case let .review(session, turn):
            if PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: session) {
                ReviewView(target: PhoneReviewTarget(sessionId: session, turnId: turn, work: stamp))
            } else { PhoneStateView(title: "会话不可用", symbol: "bubble.left").syncTabBar(hidden: width == .compact) }
        case let .evidence(session):
            WorkEvidenceView(itemId: itemId, sessionId: session, stamp: stamp)
        case let .commit(session, sha):
            WorkCommitView(itemId: itemId, sessionId: session, sha: sha, stamp: stamp)
        case let .commitFile(session, sha, path):
            WorkCommitFileView(itemId: itemId, sessionId: session, sha: sha, path: path, stamp: stamp)
        case let .pullRequest(session, number):
            WorkPullRequestView(itemId: itemId, sessionId: session, number: number, stamp: stamp)
        case let .checkLog(session, number, sha, job):
            WorkCheckLogView(itemId: itemId, sessionId: session, number: number, sha: sha, job: job, stamp: stamp)
        }
    }
}

private struct WorkItemReadout {
    let detail: PhoneWorkItemDetail
    var posts: [PhoneWorkPost]
    var before: String?
    let threadRevision: UInt64
    var attention: PhoneWorkPost?

    mutating func withdrawUnreadableSources(_ snapshot: NativeJSON) {
        posts = posts.map { $0.projectingSource(snapshot) }
        attention = attention?.projectingSource(snapshot)
    }

    func currentPost(_ id: String) -> PhoneWorkPost? { attention?.id == id ? attention : posts.first { $0.id == id } }
}

private struct WorkDecisionRead: Equatable {
    let source: PhoneWorkSource
    let evidence: [String]
}

private enum WorkAttentionAction {
    case open(String, PhoneWorkDestination)
    case scroll(String, to: String)

    var title: String {
        switch self { case let .open(title, _), let .scroll(title, _): title }
    }

    var symbol: String {
        switch self { case .open: "chevron.forward"; case .scroll: "arrow.down" }
    }
}

private struct WorkAttentionLabel<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let action: WorkAttentionAction
    @ViewBuilder let content: Content

    var body: some View {
        Group {
            if typeSize.isAccessibilitySize { stacked }
            else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 12) {
                        content.fixedSize(horizontal: true, vertical: false)
                        Spacer(minLength: 0)
                        disclosure
                    }
                    stacked
                }
            }
        }.padding(14).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
    }

    private var stacked: some View {
        VStack(alignment: .leading, spacing: 8) {
            content
            disclosure.frame(maxWidth: .infinity, alignment: .trailing)
        }
    }

    private var disclosure: some View {
        HStack(spacing: 5) {
            Text(action.title).font(.footnote.weight(.medium))
            Image(systemName: action.symbol).font(.caption2.weight(.semibold)).accessibilityHidden(true)
        }.foregroundStyle(PhoneTheme.ink2).fixedSize(horizontal: true, vertical: false)
    }
}

private struct WorkItemContents: View {
    @EnvironmentObject private var model: PhoneModel
    let itemId: String
    let stamp: PhoneWorkReadStamp
    @Binding var anchor: String?
    @State private var value: WorkItemReadout?
    @State private var failure: String?
    @State private var pageFailure: String?
    @State private var loadingMore = false
    @State private var ticket = UUID()
    @State private var loadedDecision: (read: WorkDecisionRead, preview: PhoneWorkDecisionPreview?)?
    @State private var writingPost = false
    @State private var actionNotice: String?

    private var item: PhoneWorkItemSummary? { model.workItem(itemId) }
    private var attentionReason: PhoneWorkReason? { item?.group == .attention ? item?.reason : nil }

    private var currentPost: PhoneWorkPost? {
        item?.postId.flatMap { value?.currentPost($0)?.projectingSource(model.snapshot) }
    }

    private var unreadableSources: [String] {
        guard let value else { return [] }
        let sources = Set(value.posts.compactMap(\.sourceSessionId) + [value.attention?.sourceSessionId].compactMap { $0 })
        return sources.sorted().compactMap { id in
            let state = model.workSourceVisibility(id)
            return state == .readable ? nil : id + ":" + state.rawValue
        }
    }

    private var refreshKey: [String] {
        guard let item else { return [] }
        let members = item.sessionIds.flatMap { id -> [String] in
            let task = model.summary(of: id)
            return [id, task["runId"].string ?? "", task["status"].string ?? ""]
        }
        return [model.connected ? "online" : "offline", item.id, String(item.revision), String(item.threadRevision ?? 0),
                item.group?.rawValue ?? "", item.reason?.rawValue ?? "", item.postId ?? "", stamp.network.uuidString]
            + members + unreadableSources
    }

    private var decisionRead: WorkDecisionRead? {
        guard model.connected, let item, item.group == .attention, let post = currentPost, post.attention == item.reason,
              let source = post.source, source.decision != nil else { return nil }
        let task = model.summary(of: source.sessionId)
        let activeDecisions = model.snapshot["notifications"]["items"].array.compactMap { event -> String? in
            guard event["sessionId"].string == source.sessionId, event["category"].string == "decision", event["active"].bool else { return nil }
            return event["eventId"].string
        }
        let evidence = [task["runId"].string ?? "", task["status"].string ?? "", task["board"]["reason"].string ?? "",
                        task["live"]["activity"].string == "cancelling" ? "cancelling" : "", String(task["pendingQuestions"].integer ?? 0)]
            + activeDecisions
        return WorkDecisionRead(source: source, evidence: evidence)
    }

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 22) {
                    if !model.connected { WorkConnectionLine(detail: "打开讨论和交付证据需要连接电脑。") }
                    if let item {
                        WorkItemHeading(item: item, showsAttention: false, showsMetadata: attentionReason == nil).id(itemId)
                        if let reason = attentionReason {
                            attention(item, reason: reason, show: { scroll.scrollTo($0, anchor: .top) })
                        }
                    }
                    if let failure {
                        WorkReadNotice(title: failure) { await load() }
                    }
                    if let actionNotice { Text(actionNotice).font(.subheadline).foregroundStyle(PhoneTheme.amber) }
                    if let value { instructions(value.detail) }
                    if attentionReason != nil, let item, item.priority != nil || !item.tags.isEmpty {
                        VStack(alignment: .leading, spacing: 7) { workItemMetadata(item) }
                    }
                    if let value {
                        sessions()
                        discussion(value)
                    } else if failure == nil, model.connected {
                        WorkLoading(label: "正在读取待办…")
                    }
                }
                .scrollTargetLayout()
                .padding(.horizontal, 20).padding(.vertical, 18)
                .frame(maxWidth: 720, alignment: .leading).frame(maxWidth: .infinity)
            }
            .scrollPosition(id: $anchor)
            .refreshable { _ = await model.refresh(); await load() }
        }
        .toolbar {
            if model.canRun, let detail = value?.detail {
                Menu {
                    Button(detail.closed ? "重新打开待办" : "标为完成", systemImage: detail.closed ? "arrow.uturn.backward" : "checkmark") {
                        Task { _ = await perform(.completion(item: itemId, revision: detail.item.revision, closed: !detail.closed)) }
                    }.disabled(model.busy || !model.pending.isEmpty || detail.item.revision != item?.revision)
                } label: {
                    Label("待办操作", systemImage: "ellipsis").labelStyle(.iconOnly)
                }
            }
        }
        .sheet(isPresented: $writingPost) {
            WorkPostComposer(itemId: itemId, stamp: stamp) { change in await perform(change) }
                .presentationDetents([.medium, .large])
        }
        .task(id: refreshKey) { await load() }
        .task(id: model.workPath.isEmpty ? decisionRead : nil) {
            if model.workPath.isEmpty, let decisionRead { await loadDecision(decisionRead) }
        }
        .onChange(of: unreadableSources) { _, absent in
            if !absent.isEmpty {
                value?.withdrawUnreadableSources(model.snapshot)
                loadedDecision = nil
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { VStack(spacing: 6) { PendingWritesBar(); ControlPendingBar() } }
    }

    @ViewBuilder private func attention(_ item: PhoneWorkItemSummary, reason: PhoneWorkReason, show: @escaping (String) -> Void) -> some View {
        let post = currentPost
        let read = decisionRead
        let checked = read != nil && loadedDecision?.read == read
        let preview = checked ? loadedDecision?.preview : nil
        let changed = checked && preview == nil
        let blockedAnswer = reason == .question && !model.canRun
        let blockedApproval = preview?.approvalScope.map { !model.hasScope($0) } ?? false
        let action = attentionAction(item, reason: reason, post: post, read: read, changed: changed)
        let content = VStack(alignment: .leading, spacing: 7) {
            if changed {
                Label("这项请求已变化", systemImage: "clock").labelStyle(TightLabel())
                    .font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.muted)
            } else {
                WorkStatus(reason: reason, compact: true)
            }
            if let text = preview?.text {
                Text(text).font(.body.weight(.medium)).foregroundStyle(PhoneTheme.ink).lineLimit(3)
            }
            if let count = preview?.questionCount, count > 1 {
                Text("共 \(count) 个问题").font(.subheadline).foregroundStyle(PhoneTheme.muted)
            }
            if let refusal = post?.refusal, reason == .unknown || reason == .failed {
                Text(PhoneConversation.visible(refusal)).font(.subheadline).foregroundStyle(PhoneTheme.muted)
            }
            if read != nil && !changed && blockedAnswer {
                Text("回答需要运行权限").font(.subheadline).foregroundStyle(PhoneTheme.muted)
            }
            if blockedApproval { Text("这台设备没有批准权限").font(.subheadline).foregroundStyle(PhoneTheme.muted) }
        }
        Group {
            if let action {
                switch action {
                case let .open(_, destination):
                    NavigationLink(value: WorkNavigationValue.page(destination)) {
                        WorkAttentionLabel(action: action) { content }
                    }.buttonStyle(.plain).accessibilityElement(children: .combine).disabled(!model.connected)
                case let .scroll(_, id):
                    Button { show(id) } label: {
                        WorkAttentionLabel(action: action) { content }
                    }.buttonStyle(.plain).accessibilityElement(children: .combine)
                }
            } else {
                content.padding(14).frame(maxWidth: .infinity, alignment: .leading)
            }
        }
            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(PhoneTheme.line).allowsHitTesting(false))
    }

    private func attentionAction(_ item: PhoneWorkItemSummary, reason: PhoneWorkReason, post: PhoneWorkPost?,
                                 read: WorkDecisionRead?, changed: Bool) -> WorkAttentionAction? {
        if let source = post?.source {
            guard !changed, let kind = read?.source.decision?.kind else { return .open("查看原回合", .source(source)) }
            let title = kind == .approval ? "查看审批" : model.canRun ? "去回答" : "查看问题"
            return .open(title, .source(source))
        }
        if let post, value?.posts.contains(where: { $0.id == post.id }) == true { return .scroll("查看发言", to: post.id) }
        guard item.postId == nil || value != nil else { return nil }
        let sessions = item.sessionIds.filter { id in
            model.workSourceVisibility(id) == .readable && model.summary(of: id)["board"]["reason"].string == reason.rawValue
        }
        if sessions.count == 1, let session = sessions.first { return .open("查看待处理会话", .session(session)) }
        if sessions.count > 1 { return .scroll("查看待处理会话", to: "sessions") }
        return nil
    }

    private func loadDecision(_ read: WorkDecisionRead) async {
        do {
            let detail = try await model.readWork(.decisionSource(read.source.sessionId), itemId: itemId, stamp: stamp)
            guard model.workPath.isEmpty, decisionRead == read, !Task.isCancelled else { return }
            let summary = PhoneSessions.currentSummary(snapshot: model.snapshot, detail: detail, sessionId: read.source.sessionId, cached: false)
            let preview = read.source.currentDecisionPreview(detail: detail, summary: summary)
            let refreshPost = preview == nil && loadedDecision?.read != read
            if model.publishWork(stamp, itemId: itemId, { loadedDecision = (read, preview) }), refreshPost {
                await load()
            }
        } catch {
            // The exact route can retry the source. A read failure alone says nothing about its decision.
        }
    }

    @ViewBuilder private func instructions(_ detail: PhoneWorkItemDetail) -> some View {
        if !detail.prompt.isEmpty || detail.note != nil || detail.origin != nil {
            VStack(alignment: .leading, spacing: 10) {
                WorkSectionTitle(title: "要求")
                if !detail.prompt.isEmpty { MarkdownView(text: detail.prompt) }
                if let note = detail.note { Text(PhoneConversation.visible(note)).font(.subheadline).foregroundStyle(PhoneTheme.muted) }
                if let origin = detail.origin, PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: origin.sessionId) {
                    WorkRouteLink(title: "查看提议来源", icon: "arrow.turn.down.right", destination: .source(origin))
                        .disabled(!model.connected)
                }
            }
        }
    }

    @ViewBuilder private func sessions() -> some View {
        let members = model.workItem(itemId)?.sessionIds ?? []
        let summaries = members.filter { model.workSourceVisibility($0) == .readable }.map { model.summary(of: $0) }
        if !summaries.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                WorkSectionTitle(title: "关联会话")
                ForEach(summaries, id: \.id) { session in
                    WorkLinkedSession(session: session)
                }
            }.id("sessions")
        }
    }

    private func discussion(_ value: WorkItemReadout) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                WorkSectionTitle(title: "讨论")
                Spacer()
                if model.canRun {
                    Button("写发言", systemImage: "square.and.pencil") { writingPost = true }
                        .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || !model.pending.isEmpty)
                }
            }
            if value.posts.isEmpty { Text("还没有发言").font(.subheadline).foregroundStyle(PhoneTheme.muted) }
            if let before = value.before {
                Button(loadingMore ? "正在读取…" : "阅读更早的发言", systemImage: "clock.arrow.circlepath") { Task { await older(before) } }
                    .buttonStyle(PhoneActionStyle(.quiet)).disabled(loadingMore || !model.connected)
                if let pageFailure { Text(pageFailure).font(.subheadline).foregroundStyle(PhoneTheme.amber) }
            }
            ForEach(value.posts) { post in
                WorkPostRow(post: post).id(post.id)
                if post.delivery == .unknown || post.delivery == .sending {
                    Button("核对投递") { Task { await checkPost(post.id) } }.buttonStyle(PhoneActionStyle(.quiet)).disabled(!model.connected)
                }
            }
        }
    }

    private func checkPost(_ id: String) async {
        let reading = ticket
        do {
            let answer = try await model.readWork(.post(itemId, post: id), itemId: itemId, stamp: stamp)
            guard let post = PhoneWorkPost(answer["post"]), post.id == id, reading == ticket else { return }
            model.publishWork(stamp, itemId: itemId) {
                let next = post.projectingSource(model.snapshot)
                if let index = value?.posts.firstIndex(where: { $0.id == id }) { value?.posts[index] = next }
                if value?.attention?.id == id { value?.attention = next }
            }
        } catch { if reading == ticket, stamp == model.workStamp(itemId) { actionNotice = workReadWords(error, fallback: "投递结果尚未确认") } }
    }

    private func perform(_ change: PhoneWorkChange) async -> PhoneWriteOutcome {
        actionNotice = nil
        let result = await model.workChange(change, stamp: stamp)
        guard stamp == model.workStamp(itemId) else { return result }
        if case .unknown = result { actionNotice = nil } else { actionNotice = workChangeFailure(result) }
        await model.refresh(includeSelectedBody: false)
        if stamp == model.workStamp(itemId) { await load() }
        return result
    }

    private func load() async {
        guard model.connected, stamp == model.workStamp(itemId) else { return }
        let mine = UUID(); ticket = mine; loadingMore = false; pageFailure = nil
        do {
            let raw = try await model.readWork(.item(itemId), itemId: itemId, stamp: stamp)
            let detail = try PhoneWorkItemDetail(raw, itemId: itemId, privateAllowed: model.mayReadPrivateWork)
            let latest = try PhoneWorkPostPage(await model.readWork(.posts(itemId, before: nil), itemId: itemId, stamp: stamp))
            let focus: PhoneWorkPost?
            if let postId = detail.item.postId, !latest.posts.contains(where: { $0.id == postId }) {
                do {
                    let direct = try await model.readWork(.post(itemId, post: postId), itemId: itemId, stamp: stamp)
                    guard let post = PhoneWorkPost(direct["post"]), post.id == postId else { throw NativeFailure.invalidRecord }
                    focus = post
                } catch PhoneWorkReadFailure.postMissing { focus = nil }
            } else { focus = nil }
            guard mine == ticket, stamp == model.workStamp(itemId), !Task.isCancelled,
                  let current = model.workItem(itemId), detail.item.revision >= current.revision,
                  latest.revision >= (current.threadRevision ?? 0) else { return }
            let merge = value.map {
                latest.keepingEarlierPosts($0.posts, before: $0.before, revision: $0.threadRevision, snapshot: model.snapshot)
            } ?? (posts: latest.posts, before: latest.before)
            var next = WorkItemReadout(detail: detail, posts: merge.posts, before: merge.before, threadRevision: latest.revision, attention: focus)
            next.withdrawUnreadableSources(model.snapshot)
            model.publishWork(stamp, itemId: itemId) { value = next; failure = nil }
        } catch {
            guard mine == ticket, stamp == model.workStamp(itemId), !Task.isCancelled, !(error is CancellationError) else { return }
            model.publishWork(stamp, itemId: itemId) {
                failure = value == nil ? workReadWords(error, fallback: "读不到待办") : "待办未刷新 · 上次读取"
            }
        }
    }

    private func older(_ before: String) async {
        guard !loadingMore, var current = value, current.before == before, current.posts.count < 500 else { return }
        loadingMore = true; pageFailure = nil
        let mine = ticket
        defer { if mine == ticket { loadingMore = false } }
        do {
            let older = try PhoneWorkPostPage(await model.readWork(.posts(itemId, before: before), itemId: itemId, stamp: stamp))
            guard mine == ticket, stamp == model.workStamp(itemId), value?.before == before, !Task.isCancelled else { return }
            let ids = Set(current.posts.map(\.id))
            guard older.revision == current.threadRevision, older.posts.allSatisfy({ !ids.contains($0.id) }),
                  current.posts.count + older.posts.count <= 500 else {
                pageFailure = "讨论已有更新，请下拉刷新"
                return
            }
            let oldAnchor = current.posts.first?.id
            current.posts.insert(contentsOf: older.posts, at: 0)
            current.before = older.before
            current.withdrawUnreadableSources(model.snapshot)
            model.publishWork(stamp, itemId: itemId) { anchor = oldAnchor; value = current }
        } catch {
            guard mine == ticket, stamp == model.workStamp(itemId), !Task.isCancelled, !(error is CancellationError) else { return }
            model.publishWork(stamp, itemId: itemId) {
                pageFailure = workReadWords(error, fallback: "读不到更早的发言")
            }
        }
    }
}

private struct WorkItemHeading: View {
    @EnvironmentObject private var model: PhoneModel
    let item: PhoneWorkItemSummary
    var showsAttention = true
    var showsMetadata = true

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            let computer = model.selectedHost.map(model.computerName) ?? "Mac"
            let project = projectName(item.projectId, snapshot: model.snapshot)
            Label(PhoneConversation.visible([computer, project].compactMap { $0 }.joined(separator: " · ")), systemImage: "desktopcomputer")
                .font(.subheadline).foregroundStyle(PhoneTheme.muted)
            Text(PhoneConversation.visible(item.title)).font(.title2.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                .accessibilityAddTraits(.isHeader)
            if showsMetadata { workItemMetadata(item) }
            if let group = item.group {
                if group == .attention, let reason = item.reason {
                    if showsAttention { WorkStatus(reason: reason) }
                }
                else if group == .running && model.connected {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small).tint(PhoneTheme.accent)
                        Text(group.label).font(.subheadline).foregroundStyle(PhoneTheme.ink2)
                    }
                } else { Text(group.label).font(.subheadline).foregroundStyle(PhoneTheme.ink2) }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

@ViewBuilder private func workItemMetadata(_ item: PhoneWorkItemSummary) -> some View {
    if let priority = item.priority { workPriority(priority) }
    if !item.tags.isEmpty {
        Label(item.tags.map(PhoneConversation.visible).joined(separator: "、"), systemImage: "tag")
            .font(.subheadline).foregroundStyle(PhoneTheme.muted)
    }
}

private struct WorkLinkedSession: View {
    @EnvironmentObject private var model: PhoneModel
    let session: NativeJSON

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            WorkRouteLink(title: session["title"].string ?? "会话", icon: "bubble.left", destination: .session(session.id))
            if PhoneWorkItems.canReadFiles(model.snapshot) {
                VStack(alignment: .leading, spacing: 0) { evidenceLinks }.padding(.leading, 6)
            }
        }.padding(.vertical, 6).padding(.horizontal, 12)
            .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 12))
            .disabled(!model.connected)
    }

    @ViewBuilder private var evidenceLinks: some View {
        if model.snapshot["catalog"]["features"]["changes"].bool {
            WorkRouteLink(title: "改动与反馈", icon: "list.bullet.rectangle", destination: .review(session: session.id, turn: nil), subrow: true)
        }
        if model.snapshot["catalog"]["features"]["gitDelivery"].bool {
            WorkRouteLink(title: "交付证据", icon: "checkmark.seal", destination: .evidence(session: session.id), subrow: true)
        }
    }
}

private struct WorkPostRow: View {
    @EnvironmentObject private var model: PhoneModel
    let post: PhoneWorkPost

    var body: some View {
        let visible = post.projectingSource(model.snapshot)
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(post.at, format: .dateTime.month().day().hour().minute()).font(.caption).foregroundStyle(PhoneTheme.muted)
                Spacer()
                if let delivery = post.delivery {
                    Text(delivery.label).font(.caption).foregroundStyle(delivery == .failed ? PhoneTheme.red : delivery == .unknown ? PhoneTheme.amber : PhoneTheme.muted)
                }
            }
            ConversationText(text: post.text)
            if let id = visible.sourceSessionId, model.workSourceVisibility(id) == .readable {
                Label(PhoneConversation.visible(model.summary(of: id)["title"].string ?? id), systemImage: "arrow.turn.up.right")
                    .font(.caption).foregroundStyle(PhoneTheme.ink2)
                    .accessibilityLabel("接收会话，" + PhoneConversation.visible(model.summary(of: id)["title"].string ?? id))
            }
            if let refusal = visible.refusal { Text(PhoneConversation.visible(refusal)).font(.subheadline).foregroundStyle(PhoneTheme.muted) }
            if let reply = visible.reply {
                VStack(alignment: .leading, spacing: 6) {
                    Text(reply.live && model.connected ? "回复中" : "本轮回复").font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.muted)
                    MarkdownView(text: reply.text)
                    if let source = visible.source {
                        WorkRouteLink(title: "完整回复", icon: "text.alignleft", destination: .reply(post: post.id, message: reply.id, source: source), subrow: true)
                            .disabled(!model.connected)
                    }
                }.padding(10).frame(maxWidth: .infinity, alignment: .leading).background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: 10))
            }
            if let source = visible.source {
                WorkRouteLink(title: "查看原回合", icon: "arrow.turn.down.right", destination: .source(source), subrow: true)
                    .disabled(!model.connected)
            } else if let id = post.sourceSessionId, let notice = model.workSourceVisibility(id).notice {
                Text(notice).font(.caption).foregroundStyle(PhoneTheme.muted)
            }
        }.padding(12).frame(maxWidth: .infinity, alignment: .leading).background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 12))
    }
}

struct WorkRouteLink: View {
    let title: String
    let icon: String
    let destination: PhoneWorkDestination
    var subrow = false

    var body: some View {
        NavigationLink(value: WorkNavigationValue.page(destination)) {
            PhoneNavigationLabel {
                Label(PhoneConversation.visible(title), systemImage: icon)
                    .font(subrow ? .subheadline : .body.weight(.medium))
                    .foregroundStyle(subrow ? PhoneTheme.ink2 : PhoneTheme.ink)
            }
        }.buttonStyle(.plain)
    }
}

struct WorkSectionTitle: View {
    let title: String
    var body: some View { Text(title).font(.headline).foregroundStyle(PhoneTheme.ink).accessibilityAddTraits(.isHeader) }
}

struct WorkStatus: View {
    let reason: PhoneWorkReason
    var compact = false
    var body: some View {
        // A list Label leaves a wide icon column; the reason reads as one short phrase.
        Label(reason.label, systemImage: reason == .failed ? "exclamationmark.circle" : reason == .question ? "questionmark.bubble" : reason == .approval ? "shield" : "clock")
            .labelStyle(TightLabel())
            .font((compact ? Font.caption : Font.subheadline).weight(.medium))
            .foregroundStyle(reason == .failed ? PhoneTheme.red : reason == .settled ? PhoneTheme.muted : PhoneTheme.amber)
    }
}

struct WorkUnlock: View {
    @EnvironmentObject private var model: PhoneModel
    @AppStorage(PhoneFaceID.key) private var faceID = false
    let label: String
    var body: some View {
        if !model.connected { WorkConnectionLine() }
        else {
            Button(faceID ? PhoneUnlock.reopenWords(faceID: true) : label, systemImage: "lock.open") {
                Task { await model.openWorkWindow() }
            }.buttonStyle(PhoneActionStyle(.secondary)).disabled(model.verifying)
        }
    }
}

struct WorkConnectionLine: View {
    @EnvironmentObject private var model: PhoneModel
    var detail: String? = nil
    var body: some View {
        if !model.connected {
            VStack(alignment: .leading, spacing: 4) {
                if model.offline {
                    Label((model.selectedHost.map(model.computerName) ?? "Mac") + " 不在线", systemImage: "wifi.slash")
                        .font(.subheadline).foregroundStyle(PhoneTheme.amber)
                    if let detail { Text(detail).font(.subheadline).foregroundStyle(PhoneTheme.muted) }
                } else {
                    WorkLoading(label: "正在连接 \(model.selectedHost.map(model.computerName) ?? "Mac")…")
                }
            }
        }
    }
}

struct WorkReadNotice: View {
    let title: String
    var retry: (() async -> Void)? = nil
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(title, systemImage: "exclamationmark.circle").font(.subheadline).foregroundStyle(PhoneTheme.amber)
            if let retry {
                Button("重试") { Task { await retry() } }.buttonStyle(PhoneActionStyle(.quiet))
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct WorkLoading: View {
    let label: String
    @State private var shown = false
    var body: some View {
        Group {
            if shown {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(label).font(.subheadline).foregroundStyle(PhoneTheme.muted)
                }
                .transition(.opacity)
            } else {
                Color.clear.frame(height: 20)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task {
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            withAnimation(.easeOut(duration: 0.16)) { shown = true }
        }
    }
}

func workReadWords(_ error: Error, fallback: String) -> String {
    switch error as? PhoneWorkReadFailure {
    case .itemMissing: "待办不可用"
    case .postMissing: "这条发言已不可用"
    case .replyMissing: "这条回复已不可用"
    case .checkChanged: "此检查已变化，请返回刷新 PR"
    case .versionChanged: "版本已有变化，请返回重新读取"
    case nil:
        switch error as? NativeFailure {
        case .forbidden: "这台设备没有查看权限"
        case .busy: "Mac 正在读取其他内容，请稍后重试"
        default: fallback
        }
    }
}

private func projectName(_ id: String?, snapshot: NativeJSON) -> String? {
    guard let id else { return nil }
    return snapshot["catalog"]["workspaces"].array.first { $0["id"].string == id }?["name"].string
}
