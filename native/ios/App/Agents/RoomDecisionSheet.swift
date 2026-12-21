import LatchNativeCore
import SwiftUI

struct RoomDecisionTarget: Identifiable {
    let id = UUID()
    let sessionId: String
    var push: PhonePushTarget? = nil
    var intent: PhonePushHint.Intent = .view
}

/** Read a pending decision without selecting the member's session or replacing the room's draft. */
struct RoomDecisionSheet: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let roomId: String
    let target: RoomDecisionTarget

    private struct Evidence: Equatable {
        let host: UUID
        let window: UUID
        let session: String
        let run: String?
        let approvals: [String]
        let questions: UInt64
        let updated: String?
        let connected: Bool
        let attempt: Int
    }

    @State private var attempt = 0
    @State private var result: (evidence: Evidence, detail: NativeJSON?)?
    @State private var active = false

    private var task: NativeJSON { model.roomSnapshotIndex().taskById[target.sessionId] ?? .null }
    private var visible: Bool {
        model.agentAccess == .ready && model.hasContentWindow && model.selectedRoomId == roomId
            && task["roomOf"]["roomId"].string == roomId && !task["archived"].bool
    }
    private var evidence: Evidence {
        let session = target.sessionId
        let approvals = model.snapshot["approvals"].array.compactMap { $0["sessionId"].string == session ? $0["id"].string : nil }
        return Evidence(host: model.generation, window: model.privateSnapshot.epoch, session: session,
            run: task["runId"].string ?? task["live"]["runId"].string, approvals: approvals,
            questions: task["pendingQuestions"].integer ?? 0, updated: task["updatedAt"].string,
            connected: model.transportReady, attempt: attempt)
    }

    var body: some View {
        let stamp = evidence
        let member = task["roomOf"]["agentId"].string.flatMap { model.roomSnapshotIndex().agentById[$0]?.name } ?? "成员"
        NavigationStack {
            ScrollView {
                VStack(spacing: 12) {
                    ControlPendingBar()
                    PendingWritesBar()
                    if !visible {
                        Text("此项已处理或不再可见。")
                    } else if !model.transportReady {
                        Text("重连后可查看此项。")
                    } else if let result, result.evidence == stamp {
                        if let detail = result.detail {
                            decisions(detail, member: member, stamp: stamp)
                        } else {
                            Button("读不到待处理项，重新读取") { attempt += 1 }
                        }
                    } else {
                        PhoneInlineLoadingRow(title: "正在核对待处理项")
                    }
                }
                .frame(maxWidth: 760)
                .padding(.vertical, 16)
            }
            .frame(maxWidth: .infinity)
            .background(PhoneTheme.canvas)
            .navigationTitle(PhoneConversation.visible(member) + " · 等你处理")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("关闭") { dismiss() } }
            }
            .task(id: stamp) {
                guard visible, stamp.connected else { result = nil; return }
                let detail = await model.readRoomSessionDetail(stamp.session)
                guard !Task.isCancelled, visible, stamp == evidence else { return }
                let verified = detail?["summary"]["id"].string == stamp.session
                    && detail?["summary"]["roomOf"]["roomId"].string == roomId
                result = (stamp, verified ? detail : nil)
            }
            .onAppear { active = true }
            .onDisappear { active = false }
            .onChange(of: model.privateSnapshot.epoch) { _, _ in result = nil; dismiss() }
        }
    }

    @ViewBuilder private func decisions(_ detail: NativeJSON, member: String, stamp: Evidence) -> some View {
        let approvals = detail["approvals"].array.filter { row in
            guard let id = row["id"].string else { return false }
            return target.push.map { $0.approval && $0.id == id } ?? true
        }
        let questions = detail["questions"].array.filter { row in
            guard row["state"].string == "pending", let id = row["id"].string else { return false }
            return target.push.map { !$0.approval && $0.id == id } ?? true
        }
        if approvals.isEmpty && questions.isEmpty {
            Text("此项已处理或不再等待。").foregroundStyle(PhoneTheme.muted)
        }
        let mayType = PhoneConversation.inputGate(summary: task, permission: detail["permission"],
            canRun: model.canRun, connected: model.connected) == nil
            && PhoneHistory.rebuiltFrom(model.snapshot["tasks"].array, taskId: target.sessionId) == nil
        ForEach(approvals, id: \.id) { approval in
            ApprovalDrawer(approval: approval, total: 1, context: context(stamp),
                noteHarness: mayType ? model.engineInfo(task["harnessId"].string ?? "") : nil,
                emphasis: ApprovalEmphasis(target.intent))
                .transition(.identity)
        }
        ForEach(questions, id: \.id) { question in
            QuestionDrawer(question: question, sessionId: target.sessionId, total: 1, asker: member, room: context(stamp))
        }
    }

    private func context(_ stamp: Evidence) -> PhoneDecisionContext {
        PhoneDecisionContext(sessionId: target.sessionId, runId: stamp.run) {
            active && visible && stamp == evidence && result?.evidence == stamp
        }
    }
}
