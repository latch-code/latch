import LatchNativeCore
import SwiftUI

typealias LarkInboxRetry = @MainActor @Sendable () -> Void

extension EnvironmentValues {
    @Entry var larkInbox: [PhoneSourceReply.ConversationGroup] = []
    @Entry var retryLarkInbox: LarkInboxRetry? = nil
}

extension PhoneModel {
    func unreadLarkTopic(_ topic: PhoneSourceReply.Conversation) -> Bool {
        guard topic.id != sessionId, let task = roomSnapshotIndex().taskById[topic.id] else { return false }
        return unread(task)
    }

    func larkDestination(_ group: PhoneSourceReply.ConversationGroup, query: String = "") -> PhoneSourceReply.Conversation {
        if !query.isEmpty { return group.matchingTopic(query) ?? group.latest }
        return group.topics.first { unreadLarkTopic($0) } ?? group.latest
    }
}

struct LarkInboxFailure: View {
    let retry: LarkInboxRetry

    var body: some View {
        HStack {
            Label("飞书对话未能更新", systemImage: "exclamationmark.circle")
                .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.red)
            Spacer()
            Button("重试") { retry() }
                .buttonStyle(PhoneActionStyle(.quiet))
                .accessibilityLabel("重新读取飞书对话")
        }
    }
}

/** One window-bound read serves the list, the workbench and direct links into topics. */
struct LarkInboxReader: ViewModifier {
    @EnvironmentObject private var model: PhoneModel
    @State private var loaded: (host: UUID, window: UUID, response: NativeJSON)?
    @State private var failed = false
    @State private var attempt = 0
    private let path = "/link/api/lark-conversations"

    func body(content: Content) -> some View {
        let snapshot = model.snapshot
        let visible = model.agentAccess == .ready && model.tab == .agents && model.connected && model.hasContentWindow
            && snapshot["catalog"]["features"]["larkConversations"].bool && !snapshot["pluginTopics"].array.isEmpty
        let host = model.generation, window = model.privateSnapshot.epoch
        let signature = visible ? snapshot["pluginTopics"].array.flatMap { [$0["sessionId"].string ?? "", $0["receivedAt"].string ?? ""] } : []
        let groups: [PhoneSourceReply.ConversationGroup] = {
            guard visible else { return [] }
            if let loaded, loaded.host == host, loaded.window == window {
                return model.larkConversations(from: loaded.response)
            }
            guard let raw = model.cachedAgentPart(path) else { return [] }
            return model.larkConversations(from: raw)
        }()
        let retry: LarkInboxRetry = {
            guard failed, host == model.generation, model.privateSnapshot.accepts(window) else { return }
            failed = false
            attempt += 1
        }
        content.environment(\.larkInbox, groups)
            .environment(\.retryLarkInbox, visible && failed ? retry : nil)
            .task(id: [host.uuidString, window.uuidString, String(attempt), snapshot["sourceReplyRevision"].string ?? ""] + signature) {
                failed = false
                guard visible else { loaded = nil; return }
                let response = await model.readAgentPart(path)
                guard !Task.isCancelled, host == model.generation, model.privateSnapshot.accepts(window),
                      model.agentAccess == .ready, model.connected, model.hasContentWindow else { return }
                guard case let .ready(value) = response else { failed = true; return }
                loaded = (host, window, value)
            }
            .onChange(of: model.privateSnapshot.epoch) { _, _ in loaded = nil }
    }
}

struct LarkGroupStatus: View {
    let group: PhoneSourceReply.ConversationGroup

    var body: some View {
        if group.topics.count > 1 {
            Text("\(group.topics.count) 个话题")
        }
        if group.draftCount > 0 {
            ToneWord(word: "\(group.draftCount) 待审", tone: .warn)
        }
        if group.unknownCount > 0 {
            ToneWord(word: "\(group.unknownCount) 条送达待核对", tone: .warn)
        }
        let status = group.latest.status
        if status == .sending || status == .unavailable || status == .rejected || status == .expired {
            ToneWord(word: status.words, tone: status == .unavailable ? .failed : .neutral)
        }
    }
}
