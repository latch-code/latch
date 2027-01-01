import ActivityKit
import Foundation
import LatchNativeCore
import SwiftUI
import UIKit

/**
 * Canned scenes for screenshots, compiled only into the LatchScreens target. There is no network, no key and no secret
 * here: a launch argument picks the scene (`-LatchScene agents`), and the data below stands in for a Host's answers.
 * Live mode (`LiveKeys.swift`) skips the scenes and talks to a real test Host.
 */
@MainActor enum ScreensStage {
    static let marker = "LatchScreens fixture state"
    /** The Agent scenes: the profile sheet opens on a chosen tab. */
    static var profile = false
    static var profilePart: AgentProfileSheet.Part?
    static var scanning = false
    /** The list's search field, for the 内容中包含 scene. */
    static var query = ""
    static var scene: String { UserDefaults.standard.string(forKey: "LatchScene") ?? "code" }
    private static let pausedQueue: NativeJSON = .array([.object([
        "id": .string("queue_paused"), "state": .string("parked"), "canSteer": .bool(true),
        "text": .string("这个入口还需要保留吗？"), "attachmentCount": .number(1), "reason": .string("上轮已停止"),
    ])])
    static var queueSize = CGSize.zero
    static var queueHeaderSize = CGSize.zero
    static var toggleQueue: (() -> Void)?
    /** Exercise the installed SwiftUI button, including its real action and disclosure state. */
    struct QueueButtonProbe: PrimitiveButtonStyle {
        func makeBody(configuration: Configuration) -> some View {
            Button(configuration)
                .onGeometryChange(for: CGSize.self) { $0.size } action: { ScreensStage.queueHeaderSize = $0 }
                .onAppear { ScreensStage.toggleQueue = configuration.trigger }
                .onDisappear { ScreensStage.toggleQueue = nil }
        }
    }
    private static func measureQueue(_ model: PhoneModel, proof: URL) async {
        var checks = [String: Bool]()
        defer { try? JSONEncoder().encode(checks).write(to: proof, options: .atomic) }
        for _ in 0..<100 {
            if toggleQueue != nil, queueSize.height > 0, queueHeaderSize.height > 0 { break }
            try? await Task.sleep(for: .milliseconds(50))
        }
        try? await Task.sleep(for: .milliseconds(650))
        guard let session = model.sessionId, toggleQueue != nil else { return }
        let original = model.detail
        if let request = try? PhoneQueueControl.steer(session: session, item: "first", run: "run_fixture", contentRevision: 0) {
            model.beginSubmission(request, promptSession: nil, control: PhoneQueueControl(request), retry: false)
            checks["submitting"] = model.pending.count == 1 && model.writesAwaitingConfirmation.isEmpty
            model.submittingRequestId = nil
            checks["unconfirmed"] = model.writesAwaitingConfirmation.map(\.requestId) == [request.requestId]
            model.pending = []
        }
        func update(_ status: Int, _ code: String) -> String? {
            PhoneModel.queueUpdate(NativeHostRefusal(status: status, code: code, message: "冲突", details: .null))
        }
        checks["conflict"] = update(409, "queue-paused") != nil && update(409, "queue-order") != nil
            && update(409, "queue-content-changed") != nil && update(403, "scope-required") == nil
            && update(409, "steer-unknown") == nil && update(503, "queue-send-unknown") == nil
        let folded = queueSize
        checks["compact"] = folded.height >= 44 && folded.height <= 48
        checks["wholeRow"] = abs(folded.width - queueHeaderSize.width) < 1 && abs(folded.height - queueHeaderSize.height) < 1
        try? Data().write(to: proof.appendingPathExtension("collapsed"))
        for _ in 0..<300 {
            if FileManager.default.fileExists(atPath: proof.appendingPathExtension("continue").path) { break }
            try? await Task.sleep(for: .milliseconds(50))
        }
        toggleQueue?()
        try? await Task.sleep(for: .milliseconds(450))
        let rows = queueSize.height - folded.height
        checks["expanded"] = rows >= 44 && rows <= 185
        let updated = patched(original) { detail in
            detail["queue"] = .array(original["queue"].array + [.object([
                "id": .string("queue_more"), "state": .string("waiting"), "text": .string("下一条"),
            ])])
        }
        model.stagePublishedDetail(updated, session: session)
        try? await Task.sleep(for: .milliseconds(450))
        checks["keptExpanded"] = queueSize.height > folded.height + 40
        toggleQueue?()
        try? await Task.sleep(for: .milliseconds(450))
        checks["collapsed"] = queueSize == folded
        model.stagePublishedDetail(original, session: session)
        try? await Task.sleep(for: .milliseconds(450))
        checks["keptCollapsed"] = queueSize == folded
        toggleQueue?()
        try? await Task.sleep(for: .milliseconds(450))
        model.stagePublishedDetail(patched(original) { $0["queue"] = .array([]) }, session: session)
        try? await Task.sleep(for: .milliseconds(550))
        checks["empty"] = toggleQueue == nil
        model.stagePublishedDetail(original, session: session)
        try? await Task.sleep(for: .milliseconds(550))
        checks["reset"] = toggleQueue != nil && queueSize == folded
        toggleQueue?()
        guard scene == "prompt-queue-updated" || scene == "prompt-queue-finished" else { return }
        // Capture the real expanded row before publishing a desktop edit or the end of the current run.
        try? await Task.sleep(for: .milliseconds(450))
        try? Data().write(to: proof.appendingPathExtension("before"))
        for _ in 0..<300 {
            if FileManager.default.fileExists(atPath: proof.appendingPathExtension("publish").path) { break }
            try? await Task.sleep(for: .milliseconds(50))
        }
        let revised = patched(original) { detail in
            detail["sync"] = patched(original["sync"]) { $0["revision"] = .number(43) }
            if scene == "prompt-queue-updated" {
                detail["queue"] = .array([patched(original["queue"].array[0]) { item in
                    item["contentRevision"] = .number(1)
                    item["text"] = .string("检查新版布局")
                    item["attachmentCount"] = .number(2)
                }])
            } else {
                @MainActor func finished(_ summary: NativeJSON) -> NativeJSON {
                    patched(summary) { fields in
                        fields["status"] = .string("completed")
                        fields["live"] = nil
                    }
                }
                model.snapshot = patched(model.snapshot) { root in
                    root["tasks"] = .array(model.snapshot["tasks"].array.map { $0["id"].string == session ? finished($0) : $0 })
                }
                detail["summary"] = finished(original["summary"])
                detail["steer"] = .bool(false)
            }
        }
        model.stagePublishedDetail(revised, session: session)
    }
    static var microphoneFrame = CGRect.zero
    static var actionFrame = CGRect.zero
    static var composerProbe: URL? {
        guard let id = UserDefaults.standard.string(forKey: "LatchComposerProbe"), UUID(uuidString: id) != nil else { return nil }
        return FileManager.default.temporaryDirectory.appendingPathComponent("composer-\(id).json")
    }
    private static var promptMode: Binding<PhoneFollowUpDefault?>?
    static func measureFollowUp(_ preference: Binding<PhoneFollowUpDefault?>) async {
        if scene == "prompt-inflight" { promptMode = preference; return }
        guard scene == "steer", let composerProbe else { return }
        var positions = [[CGFloat]]()
        for mode in [PhoneFollowUpDefault.steer, .queue, .steer] {
            preference.wrappedValue = mode
            do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
            positions.append([microphoneFrame.midX, microphoneFrame.midY, actionFrame.midX, actionFrame.midY, actionFrame.width])
        }
        try? JSONEncoder().encode(positions).write(to: composerProbe, options: .atomic)
    }

    private static func find(in view: UIView, matching: (UIView) -> Bool) -> UIView? {
        if matching(view) { return view }
        for child in view.subviews {
            if let found = find(in: child, matching: matching) { return found }
        }
        return nil
    }
    static func focusComposer() async -> LocalPromptView? {
        for _ in 0..<100 {
            if let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).flatMap(\.windows).first(where: \.isKeyWindow),
               let editor = find(in: window, matching: { $0 is LocalPromptView }) as? LocalPromptView, editor.becomeFirstResponder() {
                return editor
            }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return nil
    }
    /** Delay the staged answer until the next draft and its delivery choice are on screen. */
    static func acceptPrompt(_ model: PhoneModel, session: String, owner: UUID, text: String, proof: URL) async -> Bool {
        for _ in 0..<600 {
            if FileManager.default.fileExists(atPath: proof.appendingPathExtension("continue").path) {
                return model.heldDrafts.claim(for: session, owner: owner) == text
            }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return false
    }
    private static func measurePlainPrompt(_ model: PhoneModel, key: String, proof: URL) async {
        var checks = [String: Bool]()
        defer {
            promptMode = nil
            try? JSONEncoder().encode(checks).write(to: proof, options: .atomic)
        }
        guard let input = await focusComposer() else { return }
        let text = "下一条草稿"
        input.insertText(text)
        for _ in 0..<100 {
            if promptMode != nil, input.completionKeys.contains("submit") { break }
            try? await Task.sleep(for: .milliseconds(50))
        }
        guard let mode = promptMode else { return }
        mode.wrappedValue = .queue
        try? await Task.sleep(for: .milliseconds(250))
        input.completionCommand?("submit")
        try? await Task.sleep(for: .milliseconds(450))
        let held = model.heldDrafts.preparingPrompt(for: key, requestId: model.submittingRequestId)
        checks["reserved"] = held?.text == text && held?.status == "正在排队…"
        checks["cleared"] = input.text.isEmpty && input.isFirstResponder
        checks["resetMode"] = mode.wrappedValue == nil
        input.insertText(text)
        try? await Task.sleep(for: .milliseconds(450))
        mode.wrappedValue = .queue
        try? await Task.sleep(for: .milliseconds(250))
        checks["editable"] = input.text == text && model.heldDrafts.text(for: key, visible: true) == text
        checks["blockedDuplicate"] = !input.completionKeys.contains("submit") && model.pending.isEmpty
        try? Data().write(to: proof.appendingPathExtension("focused"))
        for _ in 0..<600 {
            if model.submittingRequestId == nil, input.completionKeys.contains("submit") { break }
            try? await Task.sleep(for: .milliseconds(50))
        }
        checks["settled"] = model.submittingRequestId == nil && model.pending.isEmpty && input.completionKeys.contains("submit")
        checks["keptNext"] = input.text == text && model.heldDrafts.text(for: key, visible: true) == text && input.isFirstResponder
        checks["retainedMode"] = mode.wrappedValue == .queue
    }
    private static func measureAttachmentMessage(_ model: PhoneModel, key: String, proof: URL) async {
        var checks = [String: Bool]()
        defer { try? JSONEncoder().encode(checks).write(to: proof, options: .atomic) }
        guard let input = await focusComposer() else { return }
        let original = scene == "attach-upload-queue" ? "" : "请对照设计稿检查", next = "下一条草稿"
        let release = proof.appendingPathExtension("continue")
        let gate = Task {
            for _ in 0..<600 {
                if FileManager.default.fileExists(atPath: release.path) { break }
                try? await Task.sleep(for: .milliseconds(50))
            }
        }
        let file = model.tray(key).items.last
        if let file {
            model.uploadJobs[file.id] = Task { @MainActor in
                await gate.value
                model.attachTrays[key]?.set(file.id, .failed("上传中断，请重试。"))
                model.uploadJobs[file.id] = nil
            }
        } else {
            model.beginAttachmentPrep(key: key, selection: model.attachSelection(key), harness: .null, host: model.generation,
                                      reading: model.contentGeneration, window: model.privateSnapshot.epoch, count: 2) { emit in
                await gate.value
                let staged = try? PhoneAttachStage.write(Data("example".utf8))
                await emit(PhonePicked(name: "notes.txt", kind: .text, file: staged, size: 7))
                await emit(PhonePicked(name: "layout.pdf", kind: .file, file: nil, size: 1, failure: "文件无法读取，请重新选择。"))
            }
        }
        if !original.isEmpty { input.insertText(original) }
        try? await Task.sleep(for: .milliseconds(500))
        checks["enabled"] = input.completionKeys.contains("submit")
        input.completionCommand?("submit")
        try? await Task.sleep(for: .milliseconds(450))
        checks["reserved"] = model.uploadingPrompt(for: key)?.text == original
        checks["cleared"] = input.text.isEmpty && input.isFirstResponder
        checks["blockedDuplicate"] = !input.completionKeys.contains("submit") && model.pending.isEmpty
        input.insertText(next)
        try? await Task.sleep(for: .milliseconds(600))
        checks["editable"] = input.text == next && model.heldDrafts.text(for: key, visible: true) == next
        try? Data().write(to: proof.appendingPathExtension("focused"))
        await gate.value
        try? await Task.sleep(for: .milliseconds(550))
        checks["recovered"] = input.text == (original.isEmpty ? next : original + "\n\n" + next) && model.attachSending[key] == nil
        let kept = file.map { model.tray(key).items.last?.id == $0.id } ?? (model.tray(key).items.map(\.name) == ["notes.txt"])
        checks["retryable"] = kept && model.pending.isEmpty && model.canSubmitAttachments(key)
    }
    private static func measureKeyboardDismiss(_ model: PhoneModel, session: String, proof: URL) async {
        var checks = [String: Bool]()
        defer { try? JSONEncoder().encode(checks).write(to: proof, options: .atomic) }
        guard let input = await focusComposer(), let window = input.window else { return }
        let attachment = model.tray(session).items.first?.id
        input.insertText("保留草稿")
        try? await Task.sleep(for: .milliseconds(650))
        let folded = queueSize
        toggleQueue?()
        try? await Task.sleep(for: .milliseconds(450))
        checks["expandedWithKeyboard"] = queueSize.height > folded.height + 40 && input.isFirstResponder && input.text == "保留草稿"
        toggleQueue?()
        try? await Task.sleep(for: .milliseconds(450))
        checks["collapsedWithKeyboard"] = queueSize == folded && input.isFirstResponder && input.text == "保留草稿"
        checks["transcriptRecognizesInput"] = PhoneKeyboard.activeInput(in: window) === input
        guard let button = find(in: window, matching: { $0.accessibilityIdentifier == "composer.dismiss-keyboard" }) as? UIButton else { return }
        let buttonFrame = button.convert(button.bounds, to: window)
        if let microphone = find(in: window, matching: { $0.accessibilityIdentifier == "dictation.microphone" }) {
            checks["separateControls"] = input.convert(input.bounds, to: window).maxX <= buttonFrame.minX + 0.5
                && buttonFrame.maxX <= microphone.convert(microphone.bounds, to: window).minX + 0.5
        }
        let center = button.convert(CGPoint(x: button.bounds.midX, y: button.bounds.midY), to: window)
        checks["hittable"] = button.bounds.width >= 44 && button.bounds.height >= 44 && window.hitTest(center, with: nil)?.isDescendant(of: button) == true
        try? Data().write(to: proof.appendingPathExtension("focused"))
        for _ in 0..<100 {
            if FileManager.default.fileExists(atPath: proof.appendingPathExtension("continue").path) { break }
            try? await Task.sleep(for: .milliseconds(50))
        }
        button.sendActions(for: .primaryActionTriggered)
        try? await Task.sleep(for: .milliseconds(500))
        checks["dismissed"] = !input.isFirstResponder
        checks["refocused"] = input.becomeFirstResponder()
        input.selectedRange = NSRange(location: input.textStorage.length, length: 0)
        input.insertText("，继续写")
        try? await Task.sleep(for: .milliseconds(500))
        _ = PhoneKeyboard.activeInput(in: window)?.resignFirstResponder()
        try? await Task.sleep(for: .milliseconds(500))
        checks["dismissedAgain"] = !input.isFirstResponder
        checks["keptDraft"] = model.heldDrafts.text(for: session, visible: true) == "保留草稿，继续写"
        checks["keptAttachment"] = attachment != nil && model.tray(session).items.first?.id == attachment
    }
    /** Work rows a scene shows opened: counted runs by their key, or single steps. */
    static func opensWork(_ item: PhoneWorkItem) -> Bool {
        var run = false
        if case .run = item { run = true }
        switch scene {
        case "conversation-steps-open": return run && ["tool:c1", "tool:c8"].contains(item.key)
        case "conversation-patch": return !run && ["tool:e1", "tool:e3"].contains(item.key)
        default: return false
        }
    }
    static var conversationFindQuery: String? {
        switch scene {
        case "conversation-find": "项目"
        case "conversation-find-start": ""
        case "conversation-find-none": "发布说明"
        default: nil
        }
    }
    static var producedFilesDefaultOpen: Bool { scene == "conversation-outputs-open" }
    static var pinnedShelfCollapsed: Bool { scene == "inbox-pinned-collapsed" }
    /** The 额度与用量 scenes: the sheet opened from 设置 on this tab. */
    static var usageTab: UsageTab?
    private static var locked = false
    private static var pendingActivityBusy = false

    private struct PendingActivityFixture: Decodable {
        let attributes: LatchQuestionAttributes
        let contentState: LatchQuestionAttributes.ContentState
    }

    /** Simulator visual check of the real Widget renderer, independent of signed APNs delivery. */
    static func showPendingActivity() async {
        let arguments = ProcessInfo.processInfo.arguments
        guard scene == "push-approval", arguments.contains("-LatchShowPendingActivity"),
              UIApplication.shared.applicationState == .active, !pendingActivityBusy else { return }
        pendingActivityBusy = true
        defer { pendingActivityBusy = false }
        typealias Live = Activity<LatchQuestionAttributes>
        let variant = UserDefaults.standard.string(forKey: "LatchPendingActivityVariant")
        // Replay the Host's attributes with their matching content state so the preview uses the same routing context.
        let fixture = arguments.firstIndex(of: "-LatchPendingActivityFixture").flatMap {
            arguments.dropFirst($0 + 1).first
        }.flatMap { try? JSONDecoder().decode(PendingActivityFixture.self, from: Data($0.utf8)) }
        #if targetEnvironment(simulator)
        if arguments.contains("-LatchInstallScreenshotPreviewKey"), let route = fixture?.attributes.route {
            let receipt = ApprovalPreviewFixture.install(route: route)
            try? Data(receipt.utf8).write(to: FileManager.default.temporaryDirectory.appendingPathComponent("LatchScreensPreviewKeyStatus"))
        }
        #endif
        let companionVariant = ["running-single", "running-single-stage", "running-multi", "approval-with-running"].contains(variant ?? "")
        let isApproval = fixture?.attributes.approval ?? (variant == "approval-with-running" || (!companionVariant && variant != "question"))
        let contentState: LatchQuestionAttributes.ContentState = {
            if let fixture { return fixture.contentState }
            switch variant {
            case "running-single":
                return LatchQuestionAttributes.ContentState(
                    companionPhase: "running",
                    runningCount: 1,
                    runningActivity: "command",
                    runningStartedAt: Date().addingTimeInterval(-84),
                    runningAgent: "codex",
                    runningPlanDone: 3,
                    runningPlanTotal: 5,
                    companionSession: ApprovalSessionPreview.sealCompanionTitle("修复登录重定向与缓存刷新")
                )
            case "running-single-stage":
                return LatchQuestionAttributes.ContentState(
                    companionPhase: "running",
                    runningCount: 1,
                    runningActivity: "model",
                    runningStartedAt: Date().addingTimeInterval(-42),
                    runningAgent: "claude-agent"
                )
            case "running-multi":
                return LatchQuestionAttributes.ContentState(
                    companionPhase: "running",
                    runningCount: 3,
                    runningStartedAt: Date().addingTimeInterval(-156),
                    runningModelCount: 2,
                    runningCommandCount: 1
                )
            case "approval-with-running":
                return LatchQuestionAttributes.ContentState(
                    companionPhase: "approval",
                    runningCount: 2,
                    approvalCount: 2
                )
            default:
                return .init()
            }
        }()
        let content = ActivityContent(state: contentState, staleDate: Date().addingTimeInterval(variant == "stale" ? 1 : 600))
        let activities = Live.activities
        let existing = activities.first { activity in
            if companionVariant { return activity.attributes.route == nil && activity.attributes.approval == (variant == "approval-with-running" ? true : nil) }
            guard activity.attributes.approval == isApproval else { return false }
            guard let fixture else { return true }
            return activity.attributes.route == fixture.attributes.route && activity.attributes.ticket == fixture.attributes.ticket
        }
        for previous in activities where previous.id != existing?.id {
            await endPendingActivity(previous.id)
        }
        if let existing {
            await refreshPendingActivity(existing.id, content: content)
            return
        }
        guard UIApplication.shared.applicationState == .active else { return }
        let attributes = fixture?.attributes ?? (companionVariant
            ? LatchQuestionAttributes(approval: variant == "approval-with-running" ? true : nil)
            : LatchQuestionAttributes(
                route: UUID().uuidString.lowercased(), ticket: String(repeating: "a", count: 32), approval: isApproval
            ))
        let result: String
        do {
            _ = try Live.request(attributes: attributes, content: content, pushType: nil)
            result = "started"
        } catch { result = "unavailable" }
        try? Data(result.utf8).write(to: FileManager.default.temporaryDirectory.appendingPathComponent("LatchScreensActivityResult"))
    }

    static func notePendingLink(_ hint: PhonePushHint) {
        guard scene == "push-approval", ProcessInfo.processInfo.arguments.contains("-LatchShowPendingActivity") else { return }
        let matches = Activity<LatchQuestionAttributes>.activities.contains { $0.attributes.route == hint.route && $0.attributes.ticket == hint.ticket }
        let result = (matches ? "same-activity-" : "unknown-activity-") + hint.intent.pathComponent
        try? Data(result.utf8).write(to: FileManager.default.temporaryDirectory.appendingPathComponent("LatchScreensActivityLink"))
    }

    private nonisolated static func refreshPendingActivity(_ id: String, content: ActivityContent<LatchQuestionAttributes.ContentState>) async {
        await Activity<LatchQuestionAttributes>.activities.first { $0.id == id }?.update(content)
    }

    private nonisolated static func endPendingActivity(_ id: String) async {
        await Activity<LatchQuestionAttributes>.activities.first { $0.id == id }?.end(nil, dismissalPolicy: .immediate)
    }

    /**
     * The read behind 「更早的消息」 in `conversation-window*`: fixture ranges of 30 numbered messages after 400 ms, so
     * scrolling up loads through the product's join, prepend and anchor. `failing` fails the second read once.
     */
    private static func earlierRead(failing: Bool) -> PhoneModel.EarlierRead {
        var reads = 0
        return { before, following in
            reads += 1
            try await Task.sleep(for: .milliseconds(400))
            if failing && reads == 2 { throw NativeFailure.unavailable }
            let start = max(0, before - 30)
            let value: NativeJSON = .object([
                "bodyFormat": .string("messages-v1"), "sessionId": .string("ses_review"),
                "messages": .array((start..<before).map(numbered)),
                "messageWindow": .object(["start": .number(Double(start)), "total": .number(Double(windowTotal))]),
                "following": following.map(NativeJSON.string) ?? .null,
                "sync": .object(["instanceId": .string("screen"), "revision": .number(12)]),
            ])
            let range = try NativeMessageRange(value, session: "ses_review", instance: "screen", before: before, following: following)
            return { publish in publish(range) }
        }
    }

    private static let windowStart = 150, windowTotal = 160

    /** A room of two: a settled rich reply, a settled short one, and one still being written. */
    private static func stageAgentRoom(_ model: PhoneModel) {
        let room = "rm_screensroom00000000000"
        let detail = json(#"""
        {"room":{"id":"\#(room)","title":"发布前核对","workspaceId":"latch","memberIds":["\#(review)","\#(daily)"],"autoRelay":true,"relayLimit":6,
          "activeSpeakers":[{"agentId":"\#(review)","sessionId":"ses_room_review","messageId":"rmsg_screens000000005","startedAt":"{{-20}}","activity":"正在读取 RelayClient.swift","toolCount":3}],
          "decision":{"id":"rmsg_screens000000003","authorAgentId":"\#(daily)","preview":"发布说明沿用现有版本吗？","count":1},
          "messageCount":5,"revision":7,"liveRevision":4,"createdAt":"{{-900}}","updatedAt":"{{-10}}"},
         "members":[{"agentId":"\#(review)","addedAt":"{{-900}}","sessionId":"ses_room_review"},{"agentId":"\#(daily)","addedAt":"{{-900}}","sessionId":"ses_room_daily"}],
         "messages":[
          {"id":"rmsg_screens000000001","at":"{{-600}}","author":{"kind":"person","deviceId":"dev_screens0000000000000000"},"text":"发布前核对一下重连的退避时间，再看看 CI。"},
          {"id":"rmsg_screens000000002","at":"{{-540}}","author":{"kind":"agent","agentId":"\#(review)","agentName":"代码审阅","harnessId":"codex","sessionId":"ses_room_review"},"sideSessionId":"ses_room_review","status":"completed","toolCount":6,"durationMs":42000,
           "text":"重连的退避时间写在一处，但没有上限。连续失败十次后要等十七分钟才会再试，手机回到前台时看起来就像一直离线。\n\n```swift\nlet delay = min(pow(2, Double(attempt)), 30)\ntry await Task.sleep(for: .seconds(delay))\n```\n\n建议把上限设为三十秒，并在网络恢复或回到前台时把次数清零。这样最坏的情况下，恢复网络后半分钟内一定会重试一次，也不会在离线时频繁唤醒。改动只涉及一个文件，现有的重连用例可以直接覆盖。"},
          {"id":"rmsg_screens000000003","at":"{{-500}}","author":{"kind":"agent","agentId":"\#(daily)","agentName":"每日简报","harnessId":"standard","sessionId":"ses_room_daily"},"sideSessionId":"ses_room_daily","status":"completed","durationMs":3000,"text":"CI 今天全部通过。@你 发布说明沿用现有版本吗？","asksPerson":true,"mentionsUser":true},
          {"id":"rmsg_screens000000004","at":"{{-60}}","author":{"kind":"person","deviceId":"dev_screens0000000000000000"},"text":"好，按三十秒改。"},
          {"id":"rmsg_screens000000005","at":"{{-20}}","author":{"kind":"agent","agentId":"\#(review)","agentName":"代码审阅","harnessId":"codex","sessionId":"ses_room_review"},"sideSessionId":"ses_room_review","status":"running","toolCount":3,"liveActivity":"正在读取 RelayClient.swift","text":"先确认退避时间的调用方"}]}
        """#)
        model.tab = .agents
        model.snapshot = patched(model.snapshot) { root in
            root["catalog"] = patched(root["catalog"]!) { catalog in
                catalog["features"] = patched(catalog["features"]!) { features in
                    features["agentRooms"] = .bool(true)
                    features["roomCollaboration"] = .bool(true)
                }
            }
            root["agentRooms"] = .array([detail["room"]])
            root["tasks"] = .array(root["tasks"]!.array + [
                json(#"{"id":"ses_room_review","title":"发布前核对","harnessId":"codex","workspaceId":"latch","mode":"agent","status":"running","updatedAt":"{{-10}}","roomOf":{"roomId":"\#(room)","agentId":"\#(review)"}}"#),
                json(#"{"id":"ses_room_daily","title":"发布前核对","harnessId":"standard","workspaceId":"latch","mode":"agent","status":"idle","updatedAt":"{{-500}}","roomOf":{"roomId":"\#(room)","agentId":"\#(daily)"}}"#),
            ])
        }
        if let parsed = PhoneAgentRooms.parseDetail(detail) { model.storeAgentRoom(parsed) }
        model.selectedRoomId = room
        // `-LatchRoomArrival <seconds>`: the running reply then settles and another member starts, so the room is seen
        // taking a message.
        let arrival = UserDefaults.standard.double(forKey: "LatchRoomArrival")
        guard arrival > 0 else { return }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(arrival))
            let next = patched(detail) { root in
                root["room"] = patched(root["room"]!) {
                    $0["revision"] = .number(8); $0["liveRevision"] = .number(5); $0["messageCount"] = .number(6)
                    $0["activeSpeakers"] = json(#"[{"agentId":"\#(daily)","sessionId":"ses_room_daily","messageId":"rmsg_screens000000006","startedAt":"{{0}}","activity":"正在查看 CI","toolCount":1}]"#)
                }
                root["messages"] = .array(root["messages"]!.array.map { message in
                    message["id"].string == "rmsg_screens000000005"
                        ? patched(message) { $0["status"] = .string("completed"); $0["durationMs"] = .number(26000); $0["liveActivity"] = .null; $0["text"] = .string("调用方只有 RelayClient 一处，上限改成三十秒不影响别的路径。") }
                        : message
                } + [json(#"{"id":"rmsg_screens000000006","at":"{{0}}","author":{"kind":"agent","agentId":"\#(daily)","agentName":"每日简报","harnessId":"standard","sessionId":"ses_room_daily"},"sideSessionId":"ses_room_daily","status":"running","toolCount":1,"liveActivity":"正在查看 CI","text":"我来确认 CI 里覆盖重连的用例"}"#)])
            }
            guard model.selectedRoomId == room, let parsed = PhoneAgentRooms.parseDetail(next) else { return }
            model.storeAgentRoom(parsed)
            model.snapshot = patched(model.snapshot) { $0["agentRooms"] = .array([next["room"]]) }
        }
    }

    /** The first page extends a folded command group without changing its height. Only the second reaches the prompt. */
    private static func stageConversationFill(_ model: PhoneModel, failing: Bool) {
        let session = "ses_review"
        let history = (0..<16).map(numbered) + [json(#"{"id":"prompt","role":"user","text":"再检查一次缓存读取"}"#)]
        let commands = (0..<12).map { index in
            json(#"{"id":"call-\#(index)","role":"tool","text":"","toolName":"shell","state":"completed","tool":{"kind":"execute","command":"pnpm test"}}"#)
        }
        let messages = history + commands + [json(#"{"id":"reply","role":"assistant","text":"最新结果已确认。"}"#)]
        let tail = messages.count - 2
        func window(_ start: Int) -> NativeJSON {
            .object(["start": .number(Double(start)), "total": .number(Double(messages.count))])
        }
        let detail = patched(conversation()) {
            $0["messages"] = .array(Array(messages[tail...]))
            $0["messageWindow"] = window(tail)
        }
        let gate = UserDefaults.standard.string(forKey: "LatchFillProbe").flatMap(UUID.init(uuidString:)).map {
            FileManager.default.temporaryDirectory.appendingPathComponent("fill-" + $0.uuidString.lowercased())
        }
        func waitForFrame(_ phase: String) async throws {
            guard let gate else { return }
            let path = gate.appendingPathExtension(phase).path
            for _ in 0..<300 {
                if FileManager.default.fileExists(atPath: path) { return }
                try await Task.sleep(for: .milliseconds(100))
            }
            throw NativeFailure.unavailable
        }
        model.tab = .code; model.sessionId = session
        var failOnce = failing
        model.stagedEarlierRead = { before, following in
            guard before == tail || before == history.count else { throw NativeFailure.invalidRecord }
            let start = before == tail ? history.count : 0
            if start == 0 {
                try await waitForFrame("loading")
                if failOnce { failOnce = false; throw NativeFailure.unavailable }
            }
            let value: NativeJSON = .object([
                "bodyFormat": .string("messages-v1"), "sessionId": .string(session),
                "messages": .array(Array(messages[start..<before])), "messageWindow": window(start),
                "following": messages[before]["id"], "sync": detail["sync"],
            ])
            let range = try NativeMessageRange(value, session: session, instance: "screens", before: before, following: following)
            return { publish in publish(range) }
        }
        if failing { model.detail = detail; return }
        model.openingSessionId = session
        model.applyCachedDetail(detail)
        Task {
            do { try await waitForFrame("cached") } catch { return }
            guard model.sessionId == session else { return }
            model.detailCached = false
            model.openingSessionId = nil
        }
    }

    /** Message `index` of the long session, numbered so a jump in the list shows: prose, steps or a long code block. */
    private static func numbered(_ index: Int) -> NativeJSON {
        let label = "消息 \(index + 1)"
        guard index % 2 == 1 else {
            return .object(["id": .string("m\(index)"), "role": .string("user"), "text": .string("\(label)：把第 \(index / 2 + 1) 项的折叠高度核对一下。")])
        }
        let text = switch (index / 2) % 3 {
        case 0: "**\(label)**\n\n已核对 Provider 列表的折叠：收起后保留第一行的标题，展开时恢复上次的滚动位置。窄屏下标题换行，右侧的数量不被挤掉。"
        case 1: "**\(label)**\n\n1. 打开会话列表\n2. 收起「Provider」分组\n3. 旋转到横屏再回到竖屏\n4. 确认分组仍是收起的"
        default: "**\(label)**\n\n```swift\n" + (1...24).map { "let row\($0) = layout.row(\($0), width: width)  // \(label)" }.joined(separator: "\n") + "\n```"
        }
        return .object(["id": .string("m\(index)"), "role": .string("assistant"), "text": .string(text)])
    }

    /** The whole of the clipped reply in `conversation-clipped-full`, three parts of it. */
    static func fullText(index: Int, messageId: String, field: NativeTranscriptPage.Field, part: Int) -> NativeTranscriptPage? {
        let value = switch part {
        case 0: "列表按最后更新时间排序。打开较早的会话后，仍能找到第一次讨论时记录的决定。"
        case 1: "\n\n最初的验收记录要求入口在手机和桌面保持一致。下一次核对时，从当时的问题和原话开始。"
        default: "\n\n以上八项都可以在测试项目里检查。"
        }
        let sample: NativeJSON = .object(["bodyFormat": .string("transcript-v1"), "instanceId": .string("screen"),
            "sessionId": .string("ses_review"), "revision": .number(12), "index": .number(Double(index)), "count": .number(2),
            "messageId": .string(messageId), "role": .string("assistant"), "fields": .string(field.rawValue),
            "part": .number(Double(part)), "parts": .number(3), "version": .string(String(repeating: "a", count: 64)), "text": .string(value)])
        return try? NativeTranscriptPage(sample, session: "ses_review", instance: "screen")
    }

    static func stage(_ model: PhoneModel) {
        let name = scene
        locked = name == "agents-locked"
        var value = snapshot()
        if locked {
            value = patched(value) { object in
                var device = object["device"]!.object; device["dataScope"] = .string("work"); object["device"] = .object(device)
                object["customAgents"] = nil; object["agentChats"] = nil; object["automations"] = nil
            }
        }
        model.staged = true
        model.snapshot = value
        model.storeState = .ready
        model.connected = true
        model.verifiedUntil = .distantFuture
        _ = model.privateSnapshot.adopt(model.snapshot, captured: model.privateSnapshot.epoch, windowOpen: true)
        switch name {
        case "project-desk", "project-desk-tasks", "project-desk-empty", "project-desk-roles", "project-desk-offline", "project-desk-proposal", "project-desk-dispatch", "project-desk-pending", "project-desk-pending-review", "project-desk-unavailable", "project-desk-running", "project-desk-reading", "project-desk-result":
            model.tab = .code
            model.snapshot = projectDeskSnapshot(value)
        case "project-start":
            model.tab = .code
            model.snapshot = projectDeskSnapshot(startSnapshot(value))
        case "project-list-pinned", "project-list-empty":
            model.tab = .code
            let desk = projectDeskSnapshot(value)
            model.snapshot = patched(desk) { row in
                var catalog = desk["catalog"].object
                var workspaces = desk["catalog"]["workspaces"].array
                workspaces.append(json(#"{"id":"desktop","name":"桌面客户端","path":"/work/desktop"}"#))
                catalog["workspaces"] = .array(workspaces)
                row["catalog"] = .object(catalog)
                if name == "project-list-empty" {
                    row["tasks"] = .array([])
                    row["items"] = .array([])
                    row["approvals"] = .array([])
                    row["projectCoordinators"] = .array([])
                }
            }
            model.projectPins = PhoneProject.Pins(name == "project-list-pinned" ? ["desktop", "latch"] : [])
        case "inbox-first-rows":
            stageFirstRows(model, base: value)
        case "inbox-attention", "inbox-attention-large", "inbox-attention-dot":
            stageInboxAttention(model, base: value)
        case "inbox-notifications", "inbox-notifications-urgent", "notification-center":
            stageInboxNotifications(model, base: value, urgent: name != "inbox-notifications", openSheet: name == "notification-center")
        case "goal", "goal-details", "goal-paused", "goal-blocked", "goal-limited", "goal-complete", "goal-queue", "goal-cycle",
             "question-limits", "question-email", "question-date", "option-headings", "tool-pictures", "slash-many", "slash-skills", "start-headings",
             "turn-limit", "turn-timed", "turn-cut-off", "background-one", "background-many", "background-list", "stop-now", "queue-interrupt", "steer-notes":
            stageHarness(model, name)
        case "question-reminder":
            stageQuestionReminder(model)
        case "completion-reminder":
            stageCompletionReminder(model, base: value)
        case "session-team":
            model.snapshot = sessionTeamSnapshot(value)
        case "team-results":
            stageTeamResults(model, base: value)
        case "team-graph":
            stageTeamGraph(model, base: value)
        case "usage-empty":
            model.tab = .settings
            usageTab = .quota
            model.snapshot = patched(value) { root in
                root["catalog"] = patched(value["catalog"]) { catalog in
                    catalog["features"] = patched(value["catalog"]["features"]) { $0["modelUsage"] = nil }
                    catalog["harnesses"] = .array(value["catalog"]["harnesses"].array.filter { $0["id"].string == "standard" })
                }
            }
        case "usage-quota", "usage-spend":
            stageUsage(model, base: value, tab: name == "usage-quota" ? .quota : .usage)
        case "usage-widgets":
            // The quota widgets' file from the same Harnesses, Antigravity's read long enough ago to be out of date, for
            // placing the Home and Lock Screen widgets by hand.
            stageUsage(model, base: value, tab: .quota, staleAntigravity: true)
            QuotaWidgetWriter.note(model.snapshot["catalog"], computer: "staged", hostNow: Date(), hostOffset: 0)
        case "workspace", "workspace-offline":
            model.snapshot = workSnapshot()
            if name == "workspace-offline" { stageDisconnected(model) }
        case "harness-accounts":
            model.tab = .settings
            model.snapshot = patched(value) { root in
                root["catalog"] = patched(value["catalog"]) { catalog in
                    catalog["harnesses"] = json(#"""
                    [
                      {"id":"codex","presetId":"codex","capabilities":{"display":{"label":"Codex","mark":"codex"}}},
                      {"id":"codex-work","presetId":"codex","account":true,"capabilities":{"display":{"label":"Codex · 工作","mark":"codex"}}},
                      {"id":"codex-research","presetId":"codex","account":true,"capabilities":{"display":{"label":"研究项目","mark":"codex"}}},
                      {"id":"codex-command","presetId":"codex","capabilities":{"display":{"label":"自定命令","mark":"codex"}}},
                      {"id":"qwen","presetId":"qwen","capabilities":{"display":{"label":"Qwen Code","mark":"qwen"}}},
                      {"id":"grok","presetId":"grok","offer":{"presetId":"grok"},"capabilities":{"display":{"label":"Grok Build","mark":"grok"}}},
                      {"id":"plugin","capabilities":{"display":{"label":"插件实例","mark":"codex"}}}
                    ]
                    """#)
                }
            }
        case "account-models", "account-thinking":
            creating = true
            model.snapshot = patched(value) { root in
                root["catalog"] = patched(value["catalog"]) { catalog in
                    let codex = PhoneStart.harness(value["catalog"], "codex")
                    let work = patched(codex) { item in
                        item["id"] = .string("codex-2"); item["account"] = .bool(true); item["presetId"] = .string("codex")
                        item["capabilities"] = patched(codex["capabilities"]) {
                            $0["display"] = .object(["label": .string("Codex · 工作"), "mark": .string("codex")])
                        }
                        item["catalogueRead"] = .object(["when": .string("select")])
                        item["catalogue"] = json(#"""
                        {"options":[{"id":"model","category":"model","currentValue":"work-balanced","options":[{"value":"work-balanced","name":"Balanced"},{"value":"work-fast","name":"Fast"}]}],
                        "perModel":[{"model":"work-fast","options":[{"id":"work-reasoning","category":"thought_level","options":[{"value":"low","name":"简短思考"},{"value":"high","name":"深入思考"}]}]}]}
                        """#)
                    }
                    catalog["harnesses"] = .array(value["catalog"]["harnesses"].array.map { engine in
                        engine["id"].string == "codex" ? patched(engine) { $0["presetId"] = .string("codex") } : engine
                    } + [work])
                    catalog["defaults"] = patched(value["catalog"]["defaults"]) { $0["harnessId"] = .string("codex-2") }
                }
            }
        case "start-empty", "start-ready", "start-permission", "start-models":
            creating = true
            model.snapshot = startSnapshot(value)
        case "harness-menu":
            creating = true
            let names = [("standard", "Latch 内置"), ("codex", "Codex"), ("claude-agent", "Claude Agent"),
                ("qwen", "Qwen Code"), ("goose", "goose"), ("cursor", "Cursor"),
                ("pi", "pi"), ("dsh", "DeepSeek Harness"), ("opencode", "OpenCode"), ("grok", "Grok Build"), ("antigravity", "Antigravity")]
            model.snapshot = patched(model.snapshot) { object in
                var catalog = object["catalog"]!.object
                let original = catalog["harnesses"]!.array
                let prototype = original.first { $0["id"].string == "codex" } ?? original[0]
                catalog["harnesses"] = .array(names.map { id, name in
                    patched(prototype) { harness in
                        harness["id"] = .string(id); harness["name"] = .string(name)
                        var capabilities = harness["capabilities"]!.object
                        capabilities["display"] = .object(["label": .string(name), "mark": .string(id == "standard" ? "latch" : id)])
                        harness["capabilities"] = .object(capabilities)
                    }
                })
                object["catalog"] = .object(catalog)
            }
        case "conversation", "dictation-listening", "dictation-draft", "dictation-running", "recovering-chat":
            model.tab = .code; model.sessionId = "ses_review"; model.detail = conversation()
            if name == "dictation-draft" {
                model.heldDrafts.restore("先核对这次改动。", for: "ses_review", opening: model.heldDrafts.opening)
            } else if name == "dictation-running" {
                model.detail = patched(model.detail) { detail in
                    detail["summary"] = patched(detail["summary"] ?? .null) { summary in
                        summary["status"] = .string("running")
                        summary["runId"] = .string("dictation-example")
                    }
                }
            } else if name == "recovering-chat" {
                model.selectedHost = host("studiohostaaaa", "aaaaaaaaaaaaaaaaaaaaaa", "Mac Studio")
                model.hosts = [model.selectedHost].compactMap { $0 }
                model.draftInserts["ses_review"] = "请再看一下相关测试。"
                model.stageReconnect()
            }
        case "reply-quote-draft", "terminal-draft":
            model.tab = .code; model.sessionId = "ses_review"; model.detail = conversation()
            if name == "reply-quote-draft" {
                model.detail = patched(model.detail) { detail in
                    let sent = json(#"{"id":"m3","role":"user","text":"[引用回复 ses_review/m2@0]\n> 读完了。\n\n请继续核对。","createdAt":"{{-900}}"}"#)
                    detail["messages"] = .array((detail["messages"]?.array ?? []) + [sent])
                }
            }
            ReplyQuoteDraftFixture.stage(model, session: "ses_review", terminal: name == "terminal-draft")
        case "conversation-reference":
            model.tab = .code; model.sessionId = "ses_review"
            model.detail = patched(conversation()) { $0["canReferenceConversation"] = .bool(true) }
        case "conversation-sending":
            model.tab = .code; model.sessionId = "ses_review"; model.detail = conversation()
            if let write = try? NativePendingWrite(method: .post, path: "/link/api/tasks/ses_review/prompt", fields: ["prompt": .string("再看一下发送回执")]) {
                model.pending = [write]
                model.submittingRequestId = write.requestId
                model.busy = true
            }
        case "code-side-question", "code-side-question-log", "code-side-question-mention", "code-side-question-handoff", "code-side-question-handoff-empty":
            model.tab = .code; model.sessionId = "ses_side_question"; model.detail = sideQuestionDetail
            model.snapshot = patched(value) { root in
                root["tasks"] = .array((root["tasks"]?.array ?? []) + [sideQuestionDetail["summary"]])
                root["catalog"] = patched(value["catalog"]) { catalog in
                    catalog["features"] = patched(value["catalog"]["features"]) { $0["sideQuestions"] = .bool(true) }
                }
            }
            if name == "code-side-question-mention" || name.hasPrefix("code-side-question-handoff") {
                model.snapshot = patched(model.snapshot) { root in
                    root["customAgents"] = .array((root["customAgents"]?.array ?? []).map { agent in
                        agent["id"].string == review ? patched(agent) { $0["name"] = .string("网络诊断"); $0["harnessId"] = .string("standard") } : agent
                    })
                    root["tasks"] = .array((root["tasks"]?.array ?? []).map { task in
                        task["id"].string == "ses_review" ? patched(task) { $0["harnessId"] = .string("standard") } : task
                    })
                }
            }
            if name == "code-side-question-mention" {
                model.heldDrafts.set("原有 Code 草稿", for: "ses_side_question", opening: model.heldDrafts.opening, permitted: true)
            }
            if name == "code-side-question-handoff" {
                model.heldDrafts.set("原有聊天草稿", for: "ses_review", opening: model.heldDrafts.opening, permitted: true)
            }
            if name == "code-side-question-handoff-empty" {
                chat(model, owner: review, session: nil)
                model.heldDrafts.set("原有首条草稿", for: PhoneModel.topicTray(review), opening: model.heldDrafts.opening, permitted: true)
            }
        case "conversation-limited":
            // Codex used its 5-hour limit up: the conversation says so above its input.
            model.tab = .code; model.sessionId = "ses_review"; model.detail = conversation()
            let limited = json(#"{"plan":"pro","state":"limited","observedAt":"{{-60}}","windows":[{"kind":"five-hour","usedPercent":100,"resetsAt":"{{7800}}"},{"kind":"weekly","usedPercent":64,"resetsAt":"{{400000}}"}]}"#)
            model.snapshot = patched(model.snapshot) { object in
                var catalog = object["catalog"]!.object
                catalog["harnesses"] = .array(catalog["harnesses"]!.array.map { harness in
                    harness["id"].string == "codex" ? patched(harness) { $0["quota"] = limited } : harness
                })
                object["catalog"] = .object(catalog)
            }
        case "pictures", "window-teardown":
            model.tab = .code; model.sessionId = "ses_review"; model.detail = picturesConversation(namesPath: name == "window-teardown")
            if name == "window-teardown" { WindowProbe.stage(model) }
        case "stream-bench", "stream-bench-long", "stream-bench-side":
            if name == "stream-bench-side" {
                model.snapshot = patched(value) { root in
                    root["catalog"] = patched(value["catalog"]) { catalog in
                        catalog["features"] = patched(value["catalog"]["features"]) { $0["sideQuestions"] = .bool(true) }
                    }
                }
            }
            StreamBench.stage(model, long: name == "stream-bench-long")
        case "stream-bench-tools":
            StreamBench.stageTools(model)
        case "conversation-reopen", "conversation-reopen-history", "conversation-reopen-updates":
            ScrollBench.reopen(model, history: name != "conversation-reopen", updates: name == "conversation-reopen-updates")
        case "scroll-bench":
            ScrollBench.stage(model)
        case "markdown", "markdown-code", "markdown-prose", "markdown-dense", "markdown-diagram", "markdown-diagram-unsupported":
            if name == "markdown-prose" || name == "markdown-dense" { MarkdownLayoutFixture.recordIfRequested() }
            model.tab = .code; model.sessionId = "ses_review"; model.detail = markdownConversation(scene: name)
        case "conversation-reading", "conversation-find", "project-files":
            if name == "project-files" {
                model.snapshot = patched(value) { root in
                    root["catalog"] = patched(value["catalog"]) { catalog in
                        catalog["features"] = patched(value["catalog"]["features"]) {
                            $0["fileTree"] = .bool(true); $0["fileSearch"] = .bool(true); $0["fileMentions"] = .bool(true)
                        }
                    }
                }
            }
            model.tab = .agents; model.agentPath = [review]; model.sessionId = "ses_review"
            model.detail = findConversation()
        case "conversation-actions", "offline-draft":
            model.tab = .code; model.sessionId = "ses_actions"; model.detail = json(actionsText)
            if name == "offline-draft" {
                model.draftInserts["ses_actions"] = "请再看一下相关测试。"
                stageDisconnected(model)
            }
        case "conversation-held-choices":
            // The first turn stopped before the agent took the start's model, thinking and permission: the Host holds them.
            model.tab = .code; model.sessionId = "ses_actions"
            model.detail = patched(json(actionsText)) { detail in
                detail["startChoices"] = json(#"[{"configId":"model","value":"gpt-5.5-mini","category":"model"},{"configId":"effort","value":"high","category":"thought_level"},{"configId":"mode","value":"auto","category":"mode"}]"#)
            }
        case "subagent-conversation":
            model.tab = .code; model.sessionId = "ses_actions"
            model.detail = patched(json(actionsText)) { detail in
                detail["messages"] = json(#"""
                [{"id":"m1","role":"user","text":"检查列表读取。"},{"id":"m2","role":"tool","state":"completed","subagent":{
                  "title":"Leibniz","role":"审阅","model":"gpt-5.4","workspaceMode":"branch","status":"done","stats":{"toolCount":3,"startedAt":"2026-12-15T10:00:00Z","completedAt":"2026-12-15T10:00:42Z","usage":{"inputTokens":11200,"outputTokens":3000}},
                  "prompt":"检查会话切换时列表的读取顺序。","result":"旧请求返回时已经切换会话。",
                  "steps":[{"id":"read","role":"tool","state":"completed","tool":{"kind":"read","title":"file-hidden.swift"}},
                  {"id":"extra","role":"user","text":"再检查取消时序。"},
                  {"id":"failure","role":"tool","state":"failed","tool":{"kind":"execute","title":"run-check","output":"timeout"}},
                  {"id":"final","role":"assistant","text":"旧请求返回时已经切换会话。"}]}},
                 {"id":"m3","role":"tool","state":"completed","subagent":{
                  "title":"Gauss","role":"测试","status":"done","stats":{"toolCount":2,"startedAt":"2026-12-15T10:00:00Z","completedAt":"2026-12-15T10:00:18Z"},"result":"回归通过。","steps":[]}}]
                """#)
            }
        case "subagent-running":
            model.tab = .code; model.sessionId = "ses_actions"
            model.detail = patched(json(actionsText)) { detail in
                detail["messages"] = json(#"""
                [{"id":"m1","role":"user","text":"检查并发与工作树状态。"},{"id":"m2","role":"tool","state":"running","subagent":{
                  "title":"Popper","role":"排查","model":"gpt-5.4","status":"running","stats":{"toolCount":1,"startedAt":"{{-42}}"},
                  "steps":[{"id":"cmd1","role":"tool","state":"running","tool":{"kind":"execute","title":"cd /Users/bytedance/personal/latch-worktrees/agent-limits && git status --short --branch; cat apps/host/AGENTS.md && rg -n '派[发出]|主动联系' docs/"}}]}}]
                """#)
            }
        case "subagent-missing":
            model.tab = .code; model.sessionId = "ses_actions"
            model.detail = patched(json(actionsText)) { detail in
                detail["messages"] = json(#"[{"id":"m1","role":"user","text":"检查子 Agent 记录。"}]"#)
            }
        case "long-user-message":
            model.tab = .code; model.sessionId = "ses_review"
            let longPrompt = "以下是会话记录：\n<会话记录>\n" + String(repeating: "工具 · 检查会话与滚动稳定性并验证超长消息不会黑屏。\n", count: 180) + "</会话记录>"
            model.detail = patched(conversation()) { detail in
                detail["messages"] = .array([
                    .object(["id": .string("u_long"), "role": .string("user"), "text": .string(longPrompt), "createdAt": .string("2026-12-15T10:00:00Z")]),
                    .object(["id": .string("a_long"), "role": .string("assistant"), "text": .string("已收到完整记录，长消息已默认收起并按块渲染，展开后也可流畅滚动。"), "createdAt": .string("2026-12-15T10:00:08Z")]),
                ])
            }
        case "subagents":
            model.tab = .code; model.sessionId = "ses_actions"; _ = model.subagentStops.begin("m3")
            model.snapshot = patched(model.snapshot) { object in
                object["tasks"] = .array(object["tasks"]!.array.map { task in task["id"].string == "ses_actions" ? patched(task) { $0["status"] = .string("running") } : task })
            }
            model.detail = json(actionsText.replacingOccurrences(of: "\"status\":\"idle\",\"harnessId\"", with: "\"status\":\"running\",\"harnessId\"")
                .replacingOccurrences(of: "\"clearContext\":true", with: "\"runStartedAt\":\"{{-80}}\""))
        case "conversation-steps", "conversation-steps-open":
            model.tab = .code; model.sessionId = "ses_run"; model.detail = json(stepsText)
        case "conversation-outputs", "conversation-outputs-open":
            model.tab = .code; model.sessionId = "ses_review"
            model.detail = patched(findConversation()) { detail in
                let names = [
                    "attach-keyboard-dismiss--dark--iphone-focused.png",
                    "attach-keyboard-dismiss--dark--iphone.png",
                    "attach-keyboard-dismiss--light--iphone-focused.png",
                    "attach-keyboard-dismiss--light--iphone.png",
                    "attach-upload-message--dark--iphone-focused.png",
                    "attach-upload-message--dark--iphone.png",
                    "attach-upload-message--light--iphone-focused.png",
                    "attach-upload-message--light--iphone.png",
                    "attach-upload-queue--dark--iphone-focused.png",
                    "attach-upload-queue--dark--iphone.png",
                    "attach-upload-queue--light--iphone-focused.png",
                    "attach-upload-queue--light--iphone.png",
                    "inbox-pinned--dark--iphone.png",
                    "inbox-pinned--light--iphone.png",
                    "inbox-pinned-collapsed--dark--iphone.png",
                    "inbox-pinned-collapsed--light--iphone.png",
                    "conversation-outputs--dark--iphone.png",
                    "conversation-outputs--light--iphone.png",
                ]
                let outputs: [NativeJSON] = names.enumerated().map { index, name in
                    .object([
                        "root": .string("default"),
                        "path": .string("test-results/ios-screens/" + name),
                        "change": .string("created"),
                        "kind": .string("image"),
                        "size": .number(Double(36_000 + index * 2_400)),
                        "gitIgnored": .bool(true),
                    ])
                }
                detail["summary"] = patched(detail["summary"]!) {
                    $0["title"] = .string("ADE UI 和 能力调研")
                    $0["cwd"] = .string("/work/latch")
                }
                detail["messages"] = .array([
                    .object(["id": .string("outputs-user"), "role": .string("user"), "text": .string("生成这一轮验收截图。")]),
                    .object(["id": .string("outputs-tool"), "role": .string("tool"), "state": .string("completed"),
                             "tool": .object(["kind": .string("edit"), "title": .string("编辑 TurnView.swift"),
                                              "diffs": .array([.object(["path": .string("/work/latch/native/ios/App/Conversation/TurnView.swift"),
                                                                        "oldText": .string("FileCard(file: file, open: open)\n"),
                                                                        "newText": .string("ProducedFilesCard(files: files, open: open)\n")])])])]),
                    .object(["id": .string("outputs-reply"), "role": .string("assistant"),
                             "text": .string("已输出 18 张验收截图。"),
                             "outputs": .array(outputs),
                             "outputsTruncated": .bool(true)]),
                ])
                detail["messageWindow"] = .object(["start": .number(0), "total": .number(3)])
            }
        case "conversation-patch":
            model.tab = .code; model.sessionId = "ses_run"; model.detail = json(patchText)
        case "prompt-inflight":
            model.tab = .code; model.sessionId = "ses_run"; model.detail = json(steerText)
            if let composerProbe { Task { await measurePlainPrompt(model, key: "ses_run", proof: composerProbe) } }
        case "steer":
            model.tab = .code; model.sessionId = "ses_run"; model.detail = json(steerText); model.draftInserts["ses_run"] = "顺便看一下测试有没有覆盖粘贴"
        case "checklist-long":
            model.tab = .code; model.sessionId = "ses_run"
            model.detail = patched(json(steerText)) { detail in
                let titles = ["检查排队回执", "核对消息顺序", "复测断线恢复", "检查截图附件", "处理修改冲突", "验证引导", "核对原始内容", "检查输入框焦点", "比较排队前后的滚动位置"]
                let plan = NativeJSON.array((0..<256).map { index in
                    .object(["content": .string(index < titles.count ? titles[index] : "验证第 \(index + 1) 项"),
                             "status": .string(index < 8 ? "completed" : index == 8 ? "in_progress" : "pending")])
                })
                detail["messages"] = .array([.object(["id": .string("plan-user"), "role": .string("user"), "text": .string("检查待发队列和计划列表的显示。"),
                                                     "turn": .object(["plan": plan])])])
                detail["plan"] = plan
            }
        case "prompt-queue", "prompt-queue-paused", "prompt-queue-updated", "prompt-queue-finished", "prompt-queue-failed", "prompt-queue-unknown":
            model.tab = .code; model.sessionId = "ses_run"
            model.snapshot = patched(value) { root in
                root["catalog"] = patched(value["catalog"]) { catalog in
                    catalog["features"] = patched(value["catalog"]["features"]) {
                        $0["queueControl"] = .bool(true)
                        $0["queueResume"] = .bool(true)
                    }
                }
            }
            model.detail = patched(json(steerText)) { detail in
                detail["summary"] = patched(detail["summary"]!) { $0["runId"] = .string("run_fixture") }
                detail["steerAttachments"] = .bool(true)
                if name == "prompt-queue-failed" || name == "prompt-queue-unknown" {
                    var item = pausedQueue.array[0].object
                    item["canSteer"] = .bool(false)
                    if name == "prompt-queue-failed" {
                        item["state"] = .string("dropped")
                        item["reason"] = .string("设备已无权发送")
                    } else {
                        item["delivery"] = .string("uncertain")
                        item["reason"] = .string("发送结果未确认，请重试这一项")
                    }
                    detail["queue"] = .array([.object(item)])
                    return
                }
                if name == "prompt-queue-updated" {
                    detail["queue"] = .array([patched(pausedQueue.array[0]) { fields in
                        fields["state"] = .string("waiting")
                        fields["reason"] = nil
                    }])
                    return
                }
                if name != "prompt-queue" {
                    detail["queue"] = pausedQueue
                    return
                }
                let command = "xcodebuild -project native/ios/Latch.xcodeproj -scheme LatchScreens -destination 'generic/platform=iOS Simulator' build"
                detail["summary"] = patched(detail["summary"]!) { summary in
                    summary["live"] = patched(summary["live"]!) { live in
                        live["activity"] = .string("command")
                        live["commandName"] = .string(command)
                    }
                }
                let build = NativeJSON.object([
                    "id": .string("build"), "role": .string("tool"), "toolName": .string("shell"), "state": .string("running"),
                    "tool": .object(["kind": .string("execute"), "input": .string(#"{"command":"\#(command)"}"#)]),
                ])
                detail["messages"] = .array(detail["messages"]!.array + [build])
                detail["queue"] = .array(["检查粘贴后的焦点", "再看一下无障碍标签", "补上回归测试", "核对原始回执", "检查重连", "复查排序", "验证编辑", "总结结果"].enumerated().map { index, text in
                    var row: [String: NativeJSON] = ["id": .string("queue_\(index)"), "text": .string(text), "state": .string("waiting"), "canSteer": .bool(true)]
                    if index < 2 { row["attachmentCount"] = .number(Double(2 - index)) }
                    return .object(row)
                })
            }
            if let composerProbe { Task { await measureQueue(model, proof: composerProbe) } }
        case "clearing":
            model.tab = .code; model.sessionId = "ses_review"; model.detail = conversation(); model.clearing = ["ses_review"]
        case "push-approval":
            model.tab = .code
            let variant = UserDefaults.standard.string(forKey: "LatchPendingActivityVariant")
            let fixture = switch variant {
            case "command", "private": commandApprovalText
            case "file": fileApprovalText
            default: approvalText
            }
            let request = json(fixture)
            model.sessionId = request["summary"]["id"].string
            if variant != nil {
                model.snapshot = patched(value) { snapshot in
                    snapshot["tasks"] = .array(value["tasks"].array.map { row in
                        guard row["id"].string == "ses_wait" else { return row }
                        return patched(row) { fields in
                            for key in ["id", "title", "branch"] { fields[key] = request["summary"][key] }
                        }
                    })
                }
            }
            model.detail = patched(request) { detail in
                let original = detail["approvals"]!.array[0]
                let actual = variant != nil
                    ? patched(original) { $0["advisory"] = .bool(true) }
                    : original
                let unrelated = patched(actual) { $0["id"] = .string("another-approval"); $0["toolName"] = .string("unrelated") }
                detail["approvals"] = .array([unrelated, actual])
            }
            if let session = model.sessionId, let approval = request["approvals"].array.first?["id"].string,
               let selected = PhonePushTarget(.object(["session": .string(session), "kind": .string("approval"), "id": .string(approval)])) {
                model.decisionFocus = (selected, variant == nil ? PhonePushHint.Intent.reject : PhonePushHint.Intent.approve)
            }
        case "approval-more":
            model.tab = .code; model.sessionId = "ses_wait"; model.detail = json(approvalText)
        case "approval-note":
            // 拒绝并说明… opened on the approval (ApprovalDrawer stages its note): the draft in the input stays as it was.
            model.tab = .code; model.sessionId = "ses_wait"; model.detail = json(approvalText)
            model.snapshot = patched(model.snapshot) { object in
                var catalog = object["catalog"]!.object
                catalog["harnesses"] = .array(catalog["harnesses"]!.array.map { harness in
                    guard harness["id"].string == "codex" else { return harness }
                    return patched(harness) { $0["capabilities"] = patched(harness["capabilities"]) {
                        $0["permission"] = patched(harness["capabilities"]["permission"]) { $0["rejectionNote"] = .bool(true) }
                    } }
                })
                object["catalog"] = .object(catalog)
            }
            model.heldDrafts.set("先看 nio 的发布说明", for: "ses_wait", opening: model.heldDrafts.opening, permitted: true)
        case "approval-hidden":
            model.tab = .code; model.sessionId = "ses_wait"
            model.detail = json(approvalText.replacingOccurrences(of: "\"locations\":[\"native/ios/Package.swift\"]}", with: "\"locations\":[\"native/ios/Package\u{200B}.swift\"]}")
                .replacingOccurrences(of: "{\"id\":\"once\",\"kind\":\"allow_once\",\"label\":\"允许一次\"},", with: ""))
        case "fork":
            model.tab = .code; model.sessionId = "ses_actions"; model.detail = json(actionsText)
            model.forkDraft = PhoneForkDraft(taskId: "ses_actions", upToMessageId: "m5", title: "让 relay 的超时可配置", turn: 1)
        case "rename":
            model.tab = .code; model.renaming = value["tasks"].array.first { $0["id"].string == "ses_site" }
        case "delete":
            model.tab = .code; model.deleting = value["tasks"].array.first { $0["id"].string == "ses_site" }
        case "archived": model.tab = .code; model.showArchived = true
        case "inbox-reconnecting":
            // Relay interrupted while a row action is in flight: calm amber banner + per-row progress indicator.
            model.tab = .code
            model.selectedHost = host("studiohostaaaa", "aaaaaaaaaaaaaaaaaaaaaa", "Mac Studio")
            model.hosts = [model.selectedHost].compactMap { $0 }
            model.stagedHostWays = (lan: true, relayCount: 2)
            model.stageReconnect()
            model.stageSessionActionInFlight("ses_site", kind: .delete)
        case "inbox-offline-paths":
            // Offline inbox card showing clear smart Retry, Relay reconnect, and LAN reconnect choices.
            model.tab = .code
            stageDisconnected(model)
            model.stagedHostWays = (lan: true, relayCount: 2)
        case "host-connection-options":
            // Settings -> Computer detail showing live path, relay node count, connection mode picker, and path switch.
            model.tab = .settings
            model.selectedHost = host("studiohostaaaa", "aaaaaaaaaaaaaaaaaaaaaa", "Mac Studio")
            model.hosts = [model.selectedHost].compactMap { $0 }
            model.stagedHostWays = (lan: true, relayCount: 2)
            model.stageActivePathKind(.direct)
        case "notice-warning":
            // Uncertain outcome after a Relay interruption mid-delete: amber warning toast with safe reconciliation.
            model.tab = .code
            model.selectedHost = host("studiohostaaaa", "aaaaaaaaaaaaaaaaaaaaaa", "Mac Studio")
            model.hosts = [model.selectedHost].compactMap { $0 }
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(600))
                model.notifyWarning(PhoneSessionActionKind.delete.unknownResultWords(computer: model.currentComputerName), actionTitle: "立即核对") {}
            }
        case "conversation-pending-write":
            model.tab = .code; model.sessionId = "ses_review"; model.detail = conversation()
            if let write = try? NativePendingWrite(method: .post, path: "/link/api/tasks/ses_review/prompt", fields: ["prompt": .string("请再核对一下边界条件")]) {
                model.pending = [write]
            }
        case "notice-failure":
            // An ordinary failure passes at the top with 重试, over the conversation it happened in.
            model.tab = .code; model.sessionId = "ses_review"; model.detail = conversation()
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(600))
                model.notify(NativeFailure.unavailable.errorDescription ?? "", retry: {})
            }
        case "notice-undo":
            // 撤销 for five seconds after a change to the list.
            model.tab = .code
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(600))
                model.offerUndo("已归档") {}
            }
        case "conversation-offline":
            model.tab = .code; model.sessionId = "ses_review"; model.detail = conversation()
            stageDisconnected(model)
        case "state-error":
            model.tab = .code; model.sessionId = "ses_review"; model.detail = .null; model.detailFailed = "ses_review"
        case "state-empty":
            model.tab = .code
            model.snapshot = patched(value) { $0["tasks"] = .array([]); $0["tasksComplete"] = .bool(true) }
        case "code-status":
            // Each state a row can be in: at work (with its activity and clock), silent, failed, stopped, and a new answer.
            model.tab = .code
            func task(_ id: String, _ title: String, _ fields: String) -> NativeJSON {
                json(#"{"id":"\#(id)","title":"\#(title)","harnessId":"codex","workspaceId":"latch","mode":"agent",\#(fields)}"#)
            }
            let added: [NativeJSON] = [
                    task("ses_cmd", "跑一遍原生测试", #""status":"running","updatedAt":"{{-20}}","live":{"activity":"command","runStartedAt":"{{-192}}","lastEventAt":"{{-3}}"}"#),
                    task("ses_model", "整理 relay 的日志格式", #""status":"running","updatedAt":"{{-40}}","workspaceId":"site","live":{"activity":"model","runStartedAt":"{{-75}}","lastEventAt":"{{-2}}"}"#),
                    task("ses_quiet", "迁移旧的配对记录", #""status":"running","updatedAt":"{{-300}}","live":{"activity":"tool","silent":true,"runStartedAt":"{{-900}}","lastEventAt":"{{-420}}"}"#),
                    task("ses_fail", "修复 iPad 分屏的布局", #""status":"idle","runOutcome":"failed","updatedAt":"{{-1800}}","branch":"fix/ipad-split""#),
                    task("ses_new", "给设置页加入额度入口", #""status":"idle","updatedAt":"{{-600}}","branch":"feat/usage""#),
                    task("ses_stop", "试一下新的差异视图", #""status":"cancelled","updatedAt":"{{-7200}}""#),
            ]
            model.snapshot = patched(model.snapshot) { object in object["tasks"] = .array((object["tasks"]?.array ?? []) + added) }
            model.seenState = PhoneSeen(baseline: "2000-01-01T00:00:00.000Z", seen: ["ses_actions": "2100-01-01T00:00:00.000Z", "ses_site": "2100-01-01T00:00:00.000Z", "ses_fail": "2100-01-01T00:00:00.000Z"])
        case "search":
            model.tab = .code; query = "relay"
            model.contentSearch = PhoneContentSearch(query: "relay", hits: PhoneSearch.results(json(hitsText)).hits, truncated: false)
        case "agents", "agents-locked", "agent-create": model.tab = .agents
        case "agents-lark-inbox", "agent-home":
            model.tab = .agents
            let docAgent = #"{"id":"\#(docs)","name":"文档助手","harnessId":"standard","mode":"agent","available":true,"canAutomate":true,"canSearchWeb":true,"skillCount":1,"memoryCount":2,"sessionCount":1,"revision":1,"avatar":{"kind":"face","bracket":"curly","eyes":"dot","hue":"pine"}}"#
            let recAgent = #"{"id":"\#(daily)","name":"Latch 推荐官","description":"负责整体梳理总结 Latch 的更新和发布","harnessId":"standard","mode":"agent","available":true,"canAutomate":true,"canDispatchCode":true,"canUseGitHub":true,"skillCount":2,"memoryCount":3,"sessionCount":1,"revision":1,"avatar":{"kind":"face","bracket":"round","eyes":"dot","hue":"slate"}}"#
            let larkTask = json(#"{"id":"ses_lark_1","title":"飞书 / Lark (latch-demo-bot· 私聊) · 你好呀","harnessId":"standard","mode":"agent","status":"idle","updatedAt":"{{-180}}","agent":{"customAgentId":"\#(docs)"}}"#)
            let earlierLark = patched(larkTask) {
                $0["id"] = .string("ses_lark_2")
                $0["updatedAt"] = .string(stamp.string(from: Date().addingTimeInterval(-1800)))
            }
            let recTask = json(#"{"id":"ses_rec_1","title":"梳理本周版本发布亮点","harnessId":"standard","mode":"agent","status":"idle","updatedAt":"{{-2400}}","agent":{"customAgentId":"\#(daily)"}}"#)
            model.snapshot = patched(model.snapshot) { root in
                var catalog = root["catalog"]!.object, features = catalog["features"]!.object
                features["larkConversations"] = .bool(true)
                features["sourceReplies"] = .bool(true)
                if name == "agent-home" { features["agentAutoMemory"] = .bool(true) }
                catalog["features"] = .object(features)
                root["catalog"] = .object(catalog)
                root["customAgents"] = .array([json(docAgent), json(recAgent)])
                root["tasks"] = .array([larkTask, earlierLark, recTask])
                root["agentChats"] = .object([
                    docs: .object(["state": .string("empty")]),
                    daily: .object(["state": .string("ready"), "sessionId": .string("ses_rec_1")])
                ])
                root["pluginTopics"] = .array([
                    .object(["sessionId": .string("ses_lark_1"), "receivedAt": .string(stamp.string(from: Date().addingTimeInterval(-180)))]),
                    .object(["sessionId": .string("ses_lark_2"), "receivedAt": .string(stamp.string(from: Date().addingTimeInterval(-1800)))])
                ])
                root["agentProposals"] = .object([
                    daily: .object(["pending": .number(2), "at": .string(stamp.string(from: Date().addingTimeInterval(-300)))])
                ])
                root["automations"] = .array([])
                root["handoffs"] = .array([])
                root["approvals"] = .array([])
            }
            if name == "agent-home" {
                let extraTopic = json(#"{"id":"ses_rec_old","title":"0.4 版本发布亮点复盘","harnessId":"standard","mode":"agent","status":"idle","updatedAt":"{{-86400}}","agent":{"customAgentId":"\#(daily)"}}"#)
                let schedule = json(#"{"id":"\#(checks)","name":"每周发布周报","customAgentId":"\#(daily)","enabled":true,"state":"idle","nextRunAt":"{{7200}}","schedule":{"kind":"weekly","day":5,"hour":18,"minute":0}}"#)
                model.snapshot = patched(model.snapshot) { root in
                    root["tasks"] = .array((root["tasks"]?.array ?? []) + [extraTopic])
                    root["automations"] = .array([schedule])
                }
                var store = PhoneProposalStore(); let token = store.begin(daily); store.finish(daily, token: token, list: json(scheduleProposals), windowOpen: true); model.proposals = store
                model.selectAgent(daily, mode: .home)
            }
        case let name where name.hasPrefix("agent-project"):
            stageProjectActivity(model, name: name)
        case "agent-source-reply", "agent-lark-markdown":
            model.tab = .agents
            model.snapshot = patched(model.snapshot) { root in
                var catalog = root["catalog"]!.object, features = catalog["features"]!.object
                features["sourceReplies"] = .bool(true); catalog["features"] = .object(features); root["catalog"] = .object(catalog)
                root["device"] = patched(root["device"]!) { $0["scopes"] = .array([.string("view"), .string("run"), .string("approve:elevated")]) }
                let topic = patched(model.snapshot["tasks"].array[0]) { record in
                    record["id"] = .string("reply-topic"); record["agent"] = .object(["customAgentId": .string(review)])
                    record["automationId"] = nil
                    if name == "agent-lark-markdown" {
                        record["title"] = .string("编辑组交接"); record["status"] = .string("idle"); record["branch"] = nil
                    }
                }
                root["tasks"] = .array((root["tasks"]?.array ?? []) + [topic])
                if name == "agent-source-reply" {
                    root["sourceReplyAttention"] = .array([patched(sourceReply) { $0["agentId"] = .string(review) }])
                }
            }
            if name == "agent-lark-markdown" {
                model.snapshot = patched(model.snapshot) { root in
                    root["catalog"] = patched(root["catalog"]!) { catalog in
                        catalog["features"] = patched(catalog["features"]!) { $0["larkConversations"] = .bool(true) }
                    }
                    root["pluginTopics"] = .array([.object(["sessionId": .string("reply-topic"),
                        "receivedAt": .string(stamp.string(from: Date().addingTimeInterval(-180)))])])
                }
                model.agentPath = [review]; model.agentTopicToOpen = "reply-topic"
            }
        case "agent-delegated", "agent-delegated-chat", "agent-delegated-open":
            stageDelegatedTask(model, name: name)
        case "agents-loading":
            model.tab = .agents
            model.snapshot = PhoneAgents.withoutPrivate(model.snapshot)
            model.privateSnapshot.clear()
            model.openingAgentsFor = model.generation
        case "agents-faces":
            // Every state a face shows: 运行中 (代码审阅), 等你处理 (每日简报), 休息 (文档整理) and 失败 (发布检查).
            model.tab = .agents
            model.snapshot = patched(model.snapshot) { object in
                object["customAgents"] = .array(object["customAgents"]!.array + [json(releaseAgent)])
                object["tasks"] = .array(object["tasks"]!.array + [json(waitingTask), json(failedTask)])
            }
        case "agent-batch-review", "agent-batch-active", "agent-batch-result":
            model.tab = .agents; model.agentPath = [review]; model.sessionId = "ses_review"
            chat(model, owner: review, session: "ses_review")
            let title = NativeJSON.string("支付重试与重复扣款")
            model.snapshot = patched(model.snapshot) { object in
                object["tasks"] = .array(object["tasks"]!.array.map { task in
                    if task.id == "ses_review" { return patched(task) { $0["title"] = title } }
                    if task.id == "ses_actions" { return patched(task) { $0["title"] = .string("Web 防止重复点击") } }
                    return task
                })
                object["catalog"] = patched(object["catalog"] ?? .null) { catalog in
                    catalog["features"] = patched(catalog["features"] ?? .null) { $0["agentBatches"] = .bool(true) }
                }
            }
            model.detail = patched(conversation()) { detail in
                detail["summary"] = patched(detail["summary"]!) { $0["title"] = title }
                detail["messages"] = json(#"""
                [
                  {"id":"batch-source","role":"user","text":"修复支付重试时的重复扣款，和架构、质量负责人一起确认。"},
                  {"id":"batch-plan","role":"assistant","text":"我会分别核对服务端和两端的重试逻辑，再做集成回归。"}
                ]
                """#)
                if name == "agent-batch-review" {
                    let question = json(#"""
                    {"id":"question-batch","state":"pending","toolCallId":"dispatch-batch","prompt":"确认分工",
                     "questions":[{"id":"dispatch","label":"确认分工","options":[{"id":"confirm","label":"确认"},{"id":"cancel","label":"取消"}]}]}
                    """#)
                    detail["questions"] = .array([patched(question) { $0["dispatch"] = batchPlan }])
                }
            }
        case "agent-chat", "agent-profile", "agent-memory":
            // Pending memories from an older Host remain optional after upgrading, including external material.
            model.tab = .agents; model.agentPath = [review]
            model.snapshot = patched(model.snapshot) { object in
                object["catalog"] = patched(object["catalog"]!) { catalog in
                    catalog["features"] = patched(catalog["features"]!) { $0["agentAutoMemory"] = .bool(true) }
                    catalog["harnesses"] = .array(catalog["harnesses"]!.array.map { harness in
                        harness["id"].string == "codex" ? patched(harness) { $0["skills"] = .string("server") } : harness
                    })
                }
                object["agentProposals"] = .object([review: .object(["pending": .number(0), "suggestions": .number(2)])])
                object["tasks"] = .array(object["tasks"]!.array.map { task in task["id"].string == "ses_review" ? patched(task) { $0["updatedAt"] = .string(stamp.string(from: Date().addingTimeInterval(-10))) } : task })
            }
            model.sessionId = "ses_review"; model.detail = conversation()
            var store = PhoneProposalStore(); let token = store.begin(review); store.finish(review, token: token, list: json(proposalsText), windowOpen: true); model.proposals = store
            profile = name != "agent-chat"; profilePart = name == "agent-memory" ? .memory : .activity
        case "agent-room":
            stageAgentRoom(model)
        case "agent-permission":
            model.tab = .agents; model.agentPath = [daily]; model.sessionId = "ses_daily_talk"
            chat(model, owner: daily, session: "ses_daily_talk")
            model.detail = patched(json(dailyConversation)) { detail in
                detail["summary"] = patched(detail["summary"]!) { $0["mode"] = .string("agent"); $0["level"] = .string("L1") }
                detail["config"] = json(#"[{"id":"mode","category":"mode","currentValue":"never","options":[{"value":"plan"},{"value":"ask"},{"value":"rule"},{"value":"model"},{"value":"never"}]}]"#)
                detail["permission"] = json(#"{"level":"L1","expectedMode":"never","readback":"mode","modeTiers":{"plan":{"tier":"plan"},"ask":{"tier":"ask"},"rule":{"tier":"rule"},"model":{"tier":"model"},"never":{"tier":"never"}}}"#)
            }
            model.snapshot = patched(model.snapshot) { object in
                let summary = model.detail["summary"]
                object["tasks"] = .array(object["tasks"]!.array.filter { $0["id"].string != summary["id"].string } + [summary])
            }
        case "agent-history-sources":
            model.tab = .agents; model.agentPath = [review]; model.sessionId = "ses_review"
            model.detail = patched(conversation()) { detail in
                let conversation = json(#"""
                [
                  {"id":"plan","role":"user","text":"记下发布安排。"},
                  {"id":"answer","role":"assistant","text":"我们约好周四验收，先检查消息回执与重连。"},
                  {"id":"search","role":"user","text":"我们上次约好的验收时间是什么？"},
                  {"id":"tool","role":"tool","toolName":"search_own_chat","state":"completed","tool":{"toolTitle":"搜索自己的聊天记录","output":"{\"source\":\"Current personal chat: historical material\",\"sessionId\":\"ses_review\",\"partial\":false,\"matches\":[{\"messageId\":\"answer\",\"role\":\"assistant\",\"excerpt\":\"我们约好周四验收，先检查消息回执与重连。\"}]}"}},
                  {"id":"reply","role":"assistant","text":"验收定在周四。"}
                ]
                """#).array
                let intervening = [
                    ("进度", "我们先把发布前的待办排好。上线时先确认新版本已经部署，再核对现有设备能否恢复会话。"),
                    ("设备", "把手机和电脑都纳入检查。手机切换网络后验证状态，电脑重回窗口后确认正文和未读位置。"),
                    ("记录", "把结果写到本轮发布说明中。每条验收证据附上对应场景、检查时间和部署版本。")
                ].enumerated().flatMap { index, item in
                    [NativeJSON.object(["id": .string("prompt-\(index)"), "role": .string("user"), "text": .string("请记下\(item.0)安排。")]),
                     NativeJSON.object(["id": .string("reply-\(index)"), "role": .string("assistant"), "text": .string(item.1)])]
                }
                detail["messages"] = .array(Array(conversation.prefix(2)) + intervening + Array(conversation.dropFirst(2)))
            }
        case "agent-new", "agent-mentions", "agent-consultation", "agent-consultation-long", "agent-consultation-person", "agent-consultation-approval", "agent-consultation-failed":
            if name == "agent-mentions" {
                model.snapshot = patched(model.snapshot) { root in
                    root["catalog"] = patched(root["catalog"]!) { catalog in
                        catalog["features"] = patched(catalog["features"]!) { features in
                            features["fileSearch"] = .bool(true); features["fileMentions"] = .bool(true)
                        }
                    }
                }
            }
            model.tab = .agents; model.agentPath = [review]
            if name == "agent-consultation-long" {
                chat(model, owner: review, session: "ses_review")
                model.sessionId = "ses_review"
                model.detail = conversation()
            } else {
                chat(model, owner: review, session: nil)
            }
            if name.hasPrefix("agent-consultation") {
                chat(model, owner: daily, session: "ses_daily_talk")
                model.snapshot = patched(model.snapshot) {
                    $0["tasks"] = .array(($0["tasks"]?.array ?? []) + [consultationDetail["summary"]])
                    if name == "agent-consultation-approval" { $0["approvals"] = .array(consultationDetail["approvals"].array) }
                }
            }
        case "agent-work-computer":
            let hostId = String(repeating: "b", count: 52)
            model.hosts = [host(String(repeating: "a", count: 52), "aaaaaaaaaaaaaaaaaaaaaa", "工作室"),
                           host(hostId, "bbbbbbbbbbbbbbbbbbbbbb", "云端 Mac")].compactMap { $0 }
            model.selectedHost = model.hosts.first
            model.snapshot = patched(value) { root in
                root["customAgents"] = .array(value["customAgents"].array.map { agent in
                    agent["id"].string != review ? agent : patched(agent) {
                        $0["workComputer"] = .object(["hostId": .string(hostId), "agentId": .string(daily)])
                    }
                })
            }
            model.tab = .agents; model.agentPath = [review]; chat(model, owner: review, session: nil)
        case "agent-waiting":
            model.tab = .agents; model.agentPath = [daily]
            model.snapshot = patched(model.snapshot) { object in object["tasks"] = .array(object["tasks"]!.array + [json(waitingTask)]) }
            chat(model, owner: daily, session: "ses_brief")
            model.sessionId = "ses_brief"
            model.detail = json(approvalText.replacingOccurrences(of: "\"id\":\"ses_wait\",\"title\":\"升级 swift-nio 到 2.104\"", with: "\"id\":\"ses_brief\",\"title\":\"汇总本周依赖更新\""))
        case "agent-consent", "agent-auto-team":
            model.tab = .agents; model.agentPath = [daily]; profile = true; profilePart = .runSettings
            model.snapshot = patched(model.snapshot) { root in
                root["customAgents"] = .array(model.snapshot["customAgents"].array.map { agent in
                    agent["id"].string == daily ? patched(agent) { $0["mode"] = .string("agent") } : agent
                })
                if name == "agent-auto-team" {
                    root["catalog"] = patched(root["catalog"] ?? .null) { catalog in
                        catalog["features"] = patched(catalog["features"] ?? .null) { $0["autoTeam"] = .bool(true) }
                    }
                }
            }
        case "agent-schedules": model.tab = .agents; model.agentPath = [daily]; profile = true; profilePart = .activity
        case "agent-computer":
            // 每日简报 with two missed times of one schedule, kept awake for a schedule, and its 完成 notification off.
            model.tab = .agents; model.agentPath = [daily]; profile = true; profilePart = .runSettings
            model.snapshot = patched(model.snapshot) { object in
                object["computer"] = json(#"{"desktop":true,"keepAwake":"schedule","wokeAt":"{{-10800}}"}"#)
                object["customAgents"] = .array(object["customAgents"]!.array.map { agent in
                    agent["id"].string == daily ? patched(agent) { $0["notifications"] = json(#"{"completed":false,"failed":true,"waiting":true}"#); $0["keepAwakeForSchedules"] = .bool(true) } : agent
                })
            }
        case "agent-results", "agent-activity", "agent-library":
            // 每日简报's topic with its runs' cards (one more than a place shows), a failure 立即运行 can retry, and a schedule proposal.
            model.tab = .agents; model.agentPath = [daily]
            model.snapshot = patched(model.snapshot) { object in object["tasks"] = .array(object["tasks"]!.array + [json(dailyTopic)]) }
            chat(model, owner: daily, session: "ses_daily_talk")
            model.sessionId = "ses_daily_talk"; model.detail = json(dailyConversation)
            var store = PhoneProposalStore(); let token = store.begin(daily); store.finish(daily, token: token, list: json(scheduleProposals), windowOpen: true); model.proposals = store
            profile = name != "agent-results"; profilePart = name == "agent-library" ? .library : .activity
        case "agent-unavailable": model.tab = .agents; model.agentPath = [docs]
        case "general":
            // A 通用 this Host kept; none is built in.
            model.tab = .agents; model.agentPath = [PhoneAgents.generalId]
            model.snapshot = patched(model.snapshot) { $0["generalAgent"] = json(#"{"id":"general","name":"通用","harnessId":"standard","available":true}"#) }
        case "apps", "apps-single", "app-page":
            model.tab = .apps
            let rev1 = String(repeating: "a", count: 64)
            let rev2 = String(repeating: "b", count: 64)
            let hash1 = String(repeating: "c", count: 64)
            let hash2 = String(repeating: "d", count: 64)
            let releaseApp = json("""
                {"pluginId":"release-check","appId":"main","title":"发布检查","icon":"list-checks","pluginName":"发布检查记录","version":"1.0.1","revision":"\(rev1)","bundleHash":"\(hash1)","status":"ready","dataVersion":1,
                 "capabilities":{"tasks.read":true,"tasks.start":{"projects":"any"},"tasks.readOwn":true,"storage":["plugin","project"]}}
                """)
            let standupApp = json("""
                {"pluginId":"standup","appId":"board","title":"站会看板","icon":"calendar","pluginName":"站会同步","version":"0.3.2","revision":"\(rev2)","bundleHash":"\(hash2)","status":"ready","dataVersion":1,
                 "capabilities":{"tasks.read":true,"storage":["plugin"]}}
                """)
            let appSession = json(#"""
                {"id":"ses_app_release","title":"0.5.0 发版前清单核对","status":"idle","updatedAt":"{{-240}}","harnessId":"codex","workspaceId":"latch","mode":"agent","branch":"release/0.5.0","origin":{"app":"release-check/main","requestId":"11111111-1111-4111-8111-111111111111"}}
                """#)
            model.snapshot = patched(model.snapshot) { root in
                if name == "apps-single" {
                    root["apps"] = .array([releaseApp])
                } else {
                    root["apps"] = .array([releaseApp, standupApp])
                    root["tasks"] = .array((root["tasks"]?.array ?? []) + [appSession])
                }
            }
            if name == "app-page" {
                model.appPath = ["release-check/main"]
            }
        case "conversation-locked", "conversation-locked-offline":
            // Content closed with the session open: the dock stays at the bottom while the quota line says Codex is out.
            model.tab = .code; model.sessionId = "ses_review"; model.detail = .null; model.verifiedUntil = nil
            model.snapshot = limitedCodex(value, weekly: true)
            if name == "conversation-locked-offline" { stageDisconnected(model) }
        case "conversation-fill", "conversation-fill-retry":
            stageConversationFill(model, failing: name == "conversation-fill-retry")
        case "conversation-window", "conversation-window-earlier", "conversation-window-retry":
            // A long session: its newest messages as the conversation; scrolling up loads the ones before, 30 at a time.
            model.tab = .code; model.sessionId = "ses_review"
            model.detail = patched(findConversation()) { detail in
                detail["messages"] = .array((windowStart..<windowTotal).map(numbered))
                detail["messageWindow"] = .object(["start": .number(Double(windowStart)), "total": .number(Double(windowTotal))])
            }
            model.stagedEarlierRead = earlierRead(failing: name == "conversation-window-retry")
            if name == "conversation-window-earlier" {
                // One read already joined above the window; the row stays for the ones before it.
                let start = windowStart - 30
                let range = json(#"{"bodyFormat":"messages-v1","sessionId":"ses_review","following":"m150","sync":{"instanceId":"screen","revision":12}}"#)
                let value = patched(range) {
                    $0["messages"] = .array((start..<windowStart).map(numbered))
                    $0["messageWindow"] = .object(["start": .number(Double(start)), "total": .number(Double(windowTotal))])
                }
                if let read = try? NativeMessageRange(value, session: "ses_review", instance: "screen", before: windowStart, following: "m150") {
                    model.stageEarlier(PhoneEarlierMessages.adding(read, to: nil, detail: model.detail))
                }
            }
        case "conversation-clipped", "conversation-clipped-full":
            // The newest reply alone is longer than one read: its head and tail in place, the whole on demand.
            model.tab = .code; model.sessionId = "ses_review"
            model.detail = patched(findConversation()) { detail in
                let reply = "列表按最后更新时间排序。打开较早的会话后，仍能找到第一次讨论时记录的决定。\n\n…\n\n以上八项都可以在测试项目里检查。"
                detail["messages"] = .array([
                    .object(["id": .string("checklist-request"), "role": .string("user"), "text": .string("把手机验收的步骤整理给我。")]),
                    .object(["id": .string("checklist-reply"), "role": .string("assistant"), "text": .string(reply), "clipped": .array([.string("text")])]),
                ])
                detail["messageWindow"] = .object(["start": .number(0), "total": .number(2)])
            }
        case "conversation-loading":
            model.tab = .code; model.sessionId = "ses_review"; model.detail = .null
            model.openingSessionId = model.sessionId
        case "agents-closed":
            model.tab = .agents; model.verifiedUntil = nil
        case "agents-empty":
            model.tab = .agents
            model.snapshot = patched(value) { $0["customAgents"] = .array([]); $0["agentChats"] = .array([]) }
        case "conversation-find-start", "conversation-find-none":
            model.tab = .code; model.sessionId = "ses_review"; model.detail = findConversation()
        case "inbox-pinned", "inbox-pinned-collapsed":
            model.tab = .code
            model.snapshot = patched(value) { root in
                root["tasks"] = .array(value["tasks"].array.map { task in
                    ["ses_site", "ses_review"].contains(task["id"].string ?? "") ? patched(task) { $0["pinned"] = .bool(true) } : task
                })
            }
        case "pairing", "pairing-denied", "pairing-unavailable": scanning = true
        case "agents-failed":
            model.tab = .agents; model.verifiedUntil = nil; model.agentsReadFailed = model.generation
        case "conversation-unreadable":
            model.tab = .code; model.sessionId = "ses_review"; model.detail = .null; model.detailFailed = "ses_review"
        case "pairing-compare": model.pairing = .confirming(comparisonCode: "052413")
        case _ where stageComputers(model, name): break
        case _ where stageWork(model, name): break
        case _ where stageReview(model, name, snapshot: value): break
        case _ where stageHistory(model, name, snapshot: value): break
        case _ where stageAttachments(model, name): break
        default: model.tab = .code
        }
        // `-LatchOpenAfter <seconds>`: the scene starts at its list, and its conversation is then opened with its body
        // already here, as a tap on a session the phone has read opens it.
        let later = UserDefaults.standard.double(forKey: "LatchOpenAfter")
        if later > 0, model.tab == .code, let session = model.sessionId, model.detail != .null {
            let detail = model.detail
            model.sessionId = nil; model.detail = .null
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(later))
                model.sessionId = session; model.detail = detail
            }
        }
    }
    /** The composer's attachments in each state, the reason ＋ gives, a held-back follow-up, the new-session sheet and sent chips. */
    fileprivate static func stageAttachments(_ model: PhoneModel, _ name: String) -> Bool {
        guard name.hasPrefix("attach") else { return false }
        model.tab = .code
        let both = PhoneAttachCaps(images: true, text: true, textBytes: 262_144, fileBytes: PhoneAttachments.largestFile, imageBytes: 5_242_880, files: true)
        func photo(_ hue: CGFloat) -> Data {
            UIGraphicsImageRenderer(size: CGSize(width: 120, height: 90)).image { context in
                UIColor(hue: hue, saturation: 0.35, brightness: 0.85, alpha: 1).setFill(); context.fill(CGRect(x: 0, y: 0, width: 120, height: 90))
                UIColor(hue: hue, saturation: 0.5, brightness: 0.6, alpha: 1).setFill(); context.fill(CGRect(x: 0, y: 55, width: 120, height: 35))
            }.jpegData(compressionQuality: 0.8) ?? Data()
        }
        func ref(_ id: String, _ name: String, image: Bool, size: Int) -> NativeJSON {
            .object(["id": .string(id), "name": .string(name), "mime": .string(image ? "image/jpeg" : "text/plain"), "kind": .string(image ? "image" : "text"),
                "size": .number(Double(size)), "sha256": .string(String(repeating: "a", count: 64))])
        }
        func tray(_ rows: [(String, PhoneAttachKind, PhoneAttachStatus)]) -> PhoneAttachTray {
            var tray = PhoneAttachTray()
            for (index, row) in rows.enumerated() {
                let data = row.1 == .image ? photo(CGFloat(index) * 0.17 + 0.55) : Data(repeating: 0x61, count: row.1 == .file ? 2_400_000 : 18_000)
                guard let file = try? PhoneAttachStage.write(data) else { continue }
                let draft = PhoneAttachDraft(name: row.0, kind: row.1, file: file, thumbnail: row.1 == .image ? PhoneImagePrep.thumbnail(data) : nil)
                _ = tray.add(draft)
                if row.2 == .ready { _ = tray.ready(draft.id, ref: ref(String(format: "att%019d", index), row.0, image: row.1 == .image, size: draft.size)) }
                else { tray.set(draft.id, row.2) }
            }
            return tray
        }
        switch name {
        case "attach-upload-message", "attach-upload-new", "attach-upload-topic", "attach-upload-prepare", "attach-upload-queue":
            let key: String
            if name == "attach-upload-new" {
                creating = true
                key = PhoneModel.newSessionTray
            } else if name == "attach-upload-topic" {
                model.tab = .agents; model.agentPath = [review]; chat(model, owner: review, session: nil)
                key = PhoneModel.topicTray(review)
            } else if name == "attach-upload-queue" {
                key = "ses_run"
                model.sessionId = key; model.detail = json(steerText)
                let catalog = model.snapshot["catalog"]
                model.snapshot = patched(model.snapshot) { root in
                    root["catalog"] = patched(catalog) { $0["features"] = patched(catalog["features"]) { $0["queueAttachments"] = .bool(true) } }
                }
            } else {
                key = "ses_review"
                model.sessionId = key; model.detail = conversation()
            }
            model.attachStates[key] = PhoneAttachState(revision: "staged", caps: both)
            if name == "attach-upload-queue" {
                model.attachTrays[key] = tray([("IMG_0421.jpg", .image, .uploading(0.45))])
            } else if name != "attach-upload-prepare" {
                model.attachTrays[key] = tray([("IMG_0421.jpg", .image, .ready), ("layout.pdf", .file, .uploading(0.45))])
            }
            if let composerProbe { Task { await measureAttachmentMessage(model, key: key, proof: composerProbe) } }
        case "attachments-tray":
            model.sessionId = "ses_review"; model.detail = conversation()
            model.attachStates["ses_review"] = PhoneAttachState(revision: "staged", caps: both)
            model.attachTrays["ses_review"] = tray([("IMG_0412.jpg", .image, .ready), ("IMG_0413.jpg", .image, .uploading(0.62)), ("spec.pdf", .file, .ready)])
            model.attachPreparing["ses_review"] = 1
            if let composerProbe {
                Task { @MainActor in
                    let result = await model.attachmentsToSend("ses_review", target: "ses_review", owner: UUID())
                    let blocked = result == .failure(.waiting) && model.attachSending["ses_review"] == nil
                    var names: [String] = []
                    await streamPickerItems(count: 4, prepare: { index in
                        if index == 0 { try? await Task.sleep(for: .milliseconds(50)) }
                        return PhonePicked(name: String(index), kind: .image, file: nil, size: 1)
                    }, emit: { names.append($0.name) })
                    // Use a provider directly so the simulator's pasteboard stays untouched.
                    let key = PhoneModel.newSessionTray, owner = UUID()
                    let provider = NSItemProvider(item: photo(0.4) as NSData, typeIdentifier: "public.jpeg")
                    model.attachStates[key] = PhoneAttachState(revision: "staged", caps: both)
                    model.pasteAttachments(Array(repeating: provider, count: PhoneAttachments.perMessage + 1),
                                           key: key, selection: .object([:]), harness: .null)
                    let overflowBlocked = !model.canBeginAttachmentSend(key)
                    model.dropAttachments(key)
                    model.pasteAttachments([provider], key: key, selection: .object([:]), harness: .null)
                    let reserved = model.beginAttachmentSend(key, owner: owner, prompt: "")
                    if let jobs = model.attachPrepJobs[key] {
                        for job in jobs.values { await job.value }
                    }
                    let id = "att0000000000000000001"
                    if let image = model.tray(key).items.first {
                        _ = model.attachTrays[key]?.ready(image.id, ref: ref(id, image.name, image: true, size: image.size))
                    }
                    let ids = await model.attachmentsToSend(key, target: nil, owner: owner, expected: 1)
                    model.endAttachmentSend(key, owner: owner)
                    model.dropAttachments(key)
                    let proof = ["blockedWhilePreparing": blocked, "ordered": names == ["0", "1", "2", "3"],
                                 "overflowBlocked": overflowBlocked, "pastePrepared": reserved && ids == .success([id])]
                    try? JSONEncoder().encode(proof).write(to: composerProbe, options: .atomic)
                }
            }
        case "attach":
            model.sessionId = "ses_review"; model.detail = conversation()
            model.attachStates["ses_review"] = PhoneAttachState(revision: "staged", caps: both)
            model.attachTrays["ses_review"] = tray([("IMG_0412.jpg", .image, .ready), ("spec.pdf", .file, .uploading(0.6)),
                ("IMG_0413.jpg", .image, .unknown), ("demo.mov", .file, .refused("每个文件最多 50 MB。")), ("build.log", .text, .ready)])
            model.draftInserts["ses_review"] = "这两张截图里按钮的间距不一样，看看是哪里的样式"
        case "attach-unavailable":
            model.sessionId = "ses_review"; model.detail = conversation()
            model.attachStates["ses_review"] = PhoneAttachState(revision: "staged",
                caps: PhoneAttachCaps(images: false, text: false, textBytes: 0, reason: "这个 Harness 不接收图片和文件。"))
            var held = PhoneAttachTray(); held.note = "这个 Harness 不接收图片和文件。"; model.attachTrays["ses_review"] = held
        case "attach-keyboard-dismiss":
            model.sessionId = "ses_review"
            model.detail = patched(conversation()) { $0["queue"] = pausedQueue }
            model.attachStates["ses_review"] = PhoneAttachState(revision: "staged", caps: both)
            model.attachTrays["ses_review"] = tray([("IMG_0412.jpg", .image, .ready)])
            if let composerProbe { Task { await measureKeyboardDismiss(model, session: "ses_review", proof: composerProbe) } }
        case "attach-held":
            model.sessionId = "ses_run"; model.detail = json(steerText)
            model.attachStates["ses_run"] = PhoneAttachState(revision: "staged", caps: both)
            model.attachTrays["ses_run"] = tray([("IMG_0420.jpg", .image, .ready)])
            model.draftInserts["ses_run"] = "顺便看一下这张截图"
        case "attach-new":
            creating = true
            model.attachStates[PhoneModel.newSessionTray] = PhoneAttachState(revision: "staged", caps: both)
            model.attachTrays[PhoneModel.newSessionTray] = tray([("IMG_0431.jpg", .image, .ready), ("crash.txt", .text, .ready)])
        case "attach-topic":
            model.tab = .agents; model.agentPath = [review]; chat(model, owner: review, session: nil)
            let key = PhoneModel.topicTray(review)
            model.attachStates[key] = PhoneAttachState(revision: "staged", caps: both)
            var held = tray([("IMG_0440.jpg", .image, .ready), ("trace.log", .text, .uploading(0.4))]); held.note = PhoneAttachments.pickedNothing
            model.attachTrays[key] = held
        case "attach-sent":
            model.sessionId = "ses_review"
            model.detail = json(conversationText.replacingOccurrences(of: #""text":"看一下 PhoneAgents 的改动，只报真实的问题。","#,
                with: #""text":"看一下这两个附件里的问题。","attachments":[{"id":"att0000000000000000001","name":"IMG_0412.jpg","mime":"image/jpeg","kind":"image","size":412000,"sha256":"\#(String(repeating: "a", count: 64))","width":2048,"height":1536},{"id":"att0000000000000000002","name":"build.log","mime":"text/plain","kind":"text","size":18000,"sha256":"\#(String(repeating: "b", count: 64))"},{"id":"att0000000000000000003","name":"spec.pdf","mime":"application/pdf","kind":"file","size":2400000,"sha256":"\#(String(repeating: "c", count: 64))"}],"#))
        default: return false
        }
        return true
    }
    private static var sourceReply: NativeJSON {
        json(#"{"id":"33330000-1111-4555-8555-333300000000","sessionId":"reply-topic","turnRequestId":"12340000-1111-4555-8555-123400000000","account":"文档助手（工作账号）","destination":"林舟 · 原私聊","message":"这次发布说明整理好了吗？","text":"发布说明已整理。请发来需要补充的项目，我再更新一下。","revision":2,"status":"draft","policy":{"mode":"review","revision":0,"audience":"private"}}"#)
    }
    private static var batchPlan: NativeJSON {
        let tasks = ["核对支付服务的幂等键", "Web 防止重复点击", "iOS 复用原请求编号", "完成集成回归"].enumerated().map { index, goal in
            patched(json(#"""
                {"project":"Checkout","worktree":true,"worktreeSupported":true,"returnScope":"summary-and-evidence",
                 "roles":[{"id":"lead","name":"负责人","profile":{"harnessId":"codex","permission":"ask"}}]}
                """#)) { task in
                    task["id"] = .string("code-\(index)"); task["goal"] = .string(goal)
                    if index == 3 { task["after"] = .array([.string("code-0")]) }
                }
        }
        return patched(json("""
            {"consultations":[
              {"id":"ask-1","agentId":"general","name":"架构师","mode":"text-only","question":"支付重试如何保证同一订单只扣一次？"},
              {"id":"ask-2","agentId":"\(daily)","name":"质量负责人","mode":"own-permissions","question":"检查回归用例对断网重试和双击的覆盖。"}],
             "catalog":{"harnesses":[{"id":"codex","label":"Codex","permissions":[{"id":"ask","label":"按需询问"}]}]},
             "allowAdditions":true,"canRemember":false}
            """)) { $0["tasks"] = .array(tasks) }
    }
    private static var batchProgress: NativeJSON {
        let done = scene == "agent-batch-result"
        let labels = ["架构师", "质量负责人", "支付服务", "Web", "iOS", "集成回归"]
        let summaries = ["同一订单的重试应复用幂等键。", "已补双击、断网和超时重试用例。", "重复请求只返回首次支付结果。", "已拦截重复点击。", "超时重试复用原请求编号。", "覆盖三种重试场景，均只扣款一次。"]
        let plan = batchPlan
        let rows = (plan["consultations"].array + plan["tasks"].array).enumerated().map { index, row -> NativeJSON in
            let status = done ? "returned" : ["returned", "completed", "running", "waiting-approval", "running", "waiting"][index]
            var item: [String: NativeJSON] = ["id": row["id"], "kind": .string(index < 2 ? "consult" : "code"),
                "goal": index < 2 ? row["question"] : row["goal"], "name": .string(labels[index]), "status": .string(status)]
            if index < 2 { item["mode"] = row["mode"] } else { item["worktree"] = .bool(true) }
            if index == 3 { item["targetSessionId"] = .string("ses_actions") }
            if index == 5 { item["after"] = row["after"] }
            if done || index < 2 { item["summary"] = .string(summaries[index]) }
            if done && index == 5 { item["delivery"] = .string("carry") }
            return .object(item)
        }
        let batch = json("""
            {"id":"30000000-1111-4111-8111-111111111111","sourceAgentId":"\(review)","sourceSessionId":"ses_review","sourceMessageId":"batch-source",
             "revision":7,"paused":false,"stopping":false,"allowAdditions":\(!done),"createdAt":"{{-300}}"}
            """)
        return .object(["batches": .array([patched(batch) { $0["items"] = .array(rows) }])])
    }
    static func read(_ path: String) -> PhoneAgentRead {
        if locked { return .locked }
        if path.hasPrefix("/link/api/apps/release-check/data/status") {
            return .ready(json(#"{"generation":2,"dataVersion":1,"codeVersion":1,"status":"ready","documents":6,"bytes":14592}"#))
        }
        if path.hasPrefix("/link/api/apps/") && path.contains("/diagnostics") {
            return .ready(json(#"{"diagnostics":[]}"#))
        }
        if path == "/link/api/lark-conversations", (scene == "agents-lark-inbox" || scene == "agent-home") {
            let chat = String(repeating: "c", count: 64)
            return .ready(json(#"""
            {"conversations":[
                {"sessionId":"ses_lark_1","conversationId":"\#(chat)","kind":"private","title":"张三","preview":"这周的变更已经整理好，明天一起过一遍。","outgoing":true,"status":"sent"},
                {"sessionId":"ses_lark_2","conversationId":"\#(chat)","kind":"private","title":"张三","preview":"能帮忙核对上周的发布清单吗？","outgoing":false,"status":"available"}
            ]}
            """#))
        }
        if path == "/link/api/lark-conversations", scene == "agent-lark-markdown" {
            return .ready(json(#"""
            {"conversations":[{"sessionId":"reply-topic","kind":"group","title":"编辑组交接","preview":"交接已确认。","outgoing":true,"status":"sent"}]}
            """#))
        }
        if path.hasSuffix("/batches") {
            if scene == "agent-batch-active" || scene == "agent-batch-result" { return .ready(batchProgress) }
            return .ready(.object(["batches": .array([])]))
        }
        if scene == "agent-source-reply" || scene == "agent-lark-markdown" {
            let row = scene == "agent-source-reply" ? sourceReply : patched(sourceReply) {
                $0["pluginId"] = .string("lark"); $0["status"] = .string("sent")
                $0["receipt"] = .string("fixture-delivered"); $0["format"] = .string("markdown")
                $0["message"] = .string("请确认交接时间。")
                $0["chat"] = .object(["kind": .string("group"), "title": .string("编辑组交接"),
                                     "sender": .string("值班编辑"), "body": .string("请确认交接时间。")])
                $0["text"] = .string("交接已确认。\n\n1. **编辑组**整理反馈。\n2. **值班组**复核待办。\n\n```text\nHANDOVER = 09:00\n```")
            }
            if path == PhoneSourceReply.Target(row)?.path { return .ready(.object(["reply": row])) }
            if path == PhoneSourceReply.listPath("reply-topic") { return .ready(.object(["replies": .array([row])])) }
        }
        if scene.hasPrefix("code-side-question"),
           path == PhoneSideQuestions.path(scene.contains("-diff") ? "ses_actions" : "ses_side_question") {
            return .ready(sideQuestionListing)
        }
        if scene == "stream-bench-side", path == PhoneSideQuestions.path(StreamBench.session) { return .ready(sideQuestionListing) }
        if path.contains("/activity") { return .ready(json(activityText)) }
        if path.contains("/library") { return .ready(json(libraryText)) }
        if path.hasSuffix("/results") { return .ready(json(#"{"results":[]}"#)) }
        if path.hasSuffix("/computer") { return .ready(json(path.contains(daily) ? computerText : #"{"computer":{"desktop":true},"missed":[]}"#)) }
        if scene.hasPrefix("agent-consultation"), path == "/link/api/tasks/ses_daily_talk" { return .ready(consultationDetail) }
        if path.hasSuffix("/mentions") {
            if scene == "agent-consultation-approval", path == PhoneAgentMentions.path(review) {
                return .ready(json("""
                    {"mentions":[{"id":"example-approval","requestId":"example-0000000002","sourceAgentId":"\(review)","targetAgentId":"\(daily)",
                      "initiator":"agent","consultationMode":"own-permissions","targetSessionId":"ses_daily_talk","targetMessageId":"request-1",
                      "text":"把这次审阅的待办整理成三条。","status":"waiting-approval","approval":{"id":"consultation-approval","runId":"consultation-run"}}]}
                    """))
            }
            if scene == "agent-consultation-failed", path == PhoneAgentMentions.path(review) {
                return .ready(json("""
                    {"mentions":[{"id":"example-failed","requestId":"example-0000000003","sourceAgentId":"\(review)","targetAgentId":"\(daily)",
                      "initiator":"person","text":"把这次审阅的待办整理成三条。","status":"failed","failure":"模型服务暂时不可用。"}]}
                    """))
            }
            if ["agent-consultation", "agent-consultation-long", "agent-consultation-person"].contains(scene), path == PhoneAgentMentions.path(review) {
                let initiator = scene == "agent-consultation-person" ? "person" : "agent"
                let replyText = scene == "agent-consultation-long" ? Self.longConsultationReply : "**先补齐空列表测试。**\n\n1. 核对重复提交。\n2. 在手机上确认回复的显示。"
                return .ready(.object([
                    "mentions": .array([.object([
                        "id": .string("example"),
                        "requestId": .string("example-0000000001"),
                        "sourceAgentId": .string(review),
                        "targetAgentId": .string(daily),
                        "initiator": .string(initiator),
                        "consultationMode": .string("text-only"),
                        "targetSessionId": .string("ses_daily_talk"),
                        "targetMessageId": .string("request-1"),
                        "text": .string("把这次审阅的待办整理成三条。"),
                        "status": .string("completed"),
                        "reply": .object(["messageId": .string("reply-1"), "text": .string(replyText)]),
                    ])]),
                ]))
            }
            return .ready(json(#"{"mentions":[]}"#))
        }
        if path.hasSuffix("/proposals") {
            if scene.hasPrefix("agent-batch-") { return .ready(.object(["proposals": .array([])])) }
            return .ready(path.contains(review) ? json(proposalsText) : path.contains(daily) ? json(scheduleProposals) : json(#"{"proposals":[]}"#))
        }
        let id = String(path.split(separator: "/").last ?? "")
        if id == PhoneAgents.generalId { return .ready(json(general)) }
        if id == review { return .ready(json(reviewDetail)) }
        if id == daily && ["agent-consent", "agent-auto-team"].contains(scene) {
            return .ready(patched(json(dailyDetail)) { detail in
                detail["agent"] = patched(detail["agent"] ?? .null) {
                    $0["mode"] = .string("agent"); $0["canConsultAgents"] = .bool(true)
                }
            })
        }
        if id == daily || id == docs { return .ready(json(dailyDetail.replacingOccurrences(of: daily, with: id))) }
        if id == checks { return .ready(json(runs)) }
        return .missing
    }

    private static let longConsultationReply = """
    如果你是在问我能做什么，我目前可以帮你处理这些事：

    1. 代码、文档与本机任务
    - 研发与调试：读写和修改代码、运行本机终端命令、排查 Bug、做 Code Review、写技术方案或调研资料。
    - 扩展技能：支持文档、表格、多维表格、日历、任务、会议与联网搜索等常见工作流。

    2. 已挂载的 4 个专属技能
    - 外部协作：处理外部消息、查看上下文并安全起草回复。
    - 接入本机模型服务：帮你把本机 OpenAI / Anthropic 兼容网关接入 Latch，并标明需要你手动操作的步骤。
    - 发布检查：基于证据核对发布准备项，区分已验证和未验证内容。
    - 交接清单：为下一位接手人整理已有证据、未完成事项与下一步。

    3. GitHub（只读 + 交付起草）
    - 可经本机 gh 只读查看单个 Issue 或 PR（标题、状态、作者、标签、正文、近期评论、以及 PR 的评审和检查结果）。
    - 不会直接评论、改标签、提交、推送、开 PR 或合并；如果后续开启了代码任务派发，可以在任务交回后起草 Commit 信息和 PR 标题/正文。

    4. 提案与交互能力
    - 安全提案（你确认后才生效）：帮你提议长期记忆（偏好/规则）、看板待办、定时任务，以及会话卡片的标题/标签/备注。
    - 页面与设备协作：配合浏览器查看和操作网页，查看控制台报错，以及配合本机模拟器做界面验证。

    5. 会话与历史整理
    - 汇总多轮修改结论并按文件归类，方便审阅与回溯。
    - 保持草稿与上下文边界清晰，不擅自执行未授权写操作。

    当前受限于设置的两项：
    - 本会话当前未开启「主动协作（联系其他个人 Agent）」和「派出代码会话 / 团队编制」，暂时无法直接去问其他 Latch 个人 Agent 或拉起独立代码会话。

    另外确认一下：你说的「他」是指我本人，还是想让我去问另一位同事 / 另一个 Agent？如果是后者，告诉我具体是谁就行。
    """

    private static var consultationDetail: NativeJSON {
        patched(json(dailyConversation)) { detail in
            let message = json(#"{"id":"request-1","role":"user","text":"把这次审阅的待办整理成三条。"}"#)
            if scene == "agent-consultation-approval" {
                detail["messages"] = .array([message])
                detail["summary"] = patched(detail["summary"] ?? .null) {
                    $0["status"] = .string("waiting-approval"); $0["runId"] = .string("consultation-run")
                }
                detail["approvals"] = json(#"[{"id":"consultation-approval","sessionId":"ses_daily_talk","risk":"R1","toolName":"write_file","tool":{"title":"写入「原审批.txt」"}}]"#)
            } else {
                let replyText = scene == "agent-consultation-long" ? Self.longConsultationReply : "**先补齐空列表测试。**\n\n1. 核对重复提交。\n2. 在手机上确认回复的显示。"
                detail["messages"] = .array([message,
                    .object(["id": .string("reply-1"), "role": .string("assistant"), "text": .string(replyText)]),
                    json(#"{"id":"request-2","role":"user","text":"继续下一个任务。"}"#)
                ])
            }
        }
    }

    private static let projectSession = "ses_project_waiting"
    private static var projectSessionDetail: NativeJSON {
        let waiting = json(approvalText)
        return patched(waiting) { detail in
            detail["summary"] = json(#"{"id":"ses_project_waiting","title":"核对发布前的改动","workspaceId":"latch","harnessId":"standard","status":"waiting-approval","pendingQuestions":0,"board":{"group":"attention","reason":"approval"},"updatedAt":"{{-90}}"}"#)
            detail["messages"] = json(#"[{"id":"release-request","role":"user","text":"核对发布并更新测试清单。"}]"#)
            detail["approvals"] = .array(waiting["approvals"].array.map { approval in
                patched(approval) {
                    $0["sessionId"] = .string(projectSession)
                    $0["tool"] = json(#"{"kind":"edit","locations":["ReleaseChecklist.md"]}"#)
                }
            })
        }
    }

    private static func stageProjectActivity(_ model: PhoneModel, name: String) {
        model.tab = .agents
        model.snapshot = patched(model.snapshot) { snapshot in
            snapshot["catalog"] = patched(snapshot["catalog"] ?? .null) { catalog in
                catalog["features"] = patched(catalog["features"] ?? .null) { $0["projectSessionLookup"] = .bool(true) }
                catalog["workspaces"] = .array((catalog["workspaces"]?.array ?? []) + [json(#"{"id":"empty","name":"空项目"}"#)])
            }
            snapshot["tasksComplete"] = .bool(true)
            snapshot["tasksAsOf"] = .string(stamp.string(from: Date()))
            // 通用 is not built in: these scenes talk with one this Host kept, which the list shows last.
            snapshot["generalAgent"] = json(#"{"id":"general","name":"通用","harnessId":"standard","available":true}"#)
            snapshot["tasks"] = .array([
                json(#"{"id":"ses_project_archive","title":"清理旧版附件","harnessId":"standard","workspaceId":"latch","archived":true,"updatedAt":"{{-90000}}","status":"idle"}"#),
                json(#"{"id":"ses_project_running","title":"检查弱网重连","harnessId":"standard","workspaceId":"latch","board":{"group":"running"},"status":"running","updatedAt":"{{-600}}"}"#),
                json(#"{"id":"ses_project_delivery","title":"整理版本变更","harnessId":"standard","workspaceId":"latch","board":{"group":"deliver"},"status":"idle","updatedAt":"{{-1200}}"}"#),
                projectSessionDetail["summary"],
                json(#"{"id":"ses_project_done","title":"补齐会话回执测试","harnessId":"standard","workspaceId":"latch","board":{"group":"done"},"status":"idle","updatedAt":"{{-2300}}"}"#),
                json(#"{"id":"ses_project_hidden","title":"不应出现在项目列表","harnessId":"standard","workspaceId":"latch","status":"idle","agentPrivate":true}"#),
                json(#"{"id":"ses_unrelated_site","title":"检查官网页脚","harnessId":"standard","workspaceId":"site","status":"idle","updatedAt":"{{-10}}"}"#)
            ] + (snapshot["tasks"]?.array ?? []).filter { PhoneSpaces.of($0) == .agents })
        }
        chat(model, owner: PhoneAgents.generalId, session: nil)
        if name != "agent-project-sources" && name != "agent-project-agents-home" {
            model.tab = .code
            model.sessionId = nil; model.detail = .null
        }
        if name.hasPrefix("agent-project-selected") || name == "agent-project-ask" {
            model.snapshot = patched(model.snapshot) { snapshot in
                snapshot["customAgents"] = .array((snapshot["customAgents"]?.array ?? []).map { agent in
                    guard agent["id"].string == daily else { return agent }
                    return patched(agent) { $0["mode"] = .string("agent") }
                })
            }
        }
        if name == "agent-project-page" {
            model.snapshot = patched(model.snapshot) { snapshot in
                snapshot["tasks"] = .array((1...52).map { number in
                    .object(["id": .string("project-example-\(number)"), "title": .string("回归会话 \(number)"),
                        "workspaceId": .string("latch"), "status": .string("idle"),
                        "updatedAt": .string(stamp.string(from: Date().addingTimeInterval(Double(-number * 60))))])
                })
            }
        }
        if name == "agent-project-marked" {
            model.snapshot = patched(model.snapshot) {
                $0["tasksComplete"] = .bool(true)
                $0["tasksAsOf"] = .string(stamp.string(from: Date().addingTimeInterval(-900)))
            }
            let selection = AgentProjectSelection(project: "latch", host: model.generation, epoch: model.privateSnapshot.epoch)
            model.agentProjectSelection = selection
            Task {
                if await model.markProjectViewed(selection) {
                    var marked = selection
                    marked.filter = .marked
                    model.agentProjectSelection = marked
                }
            }
        }
        if ["agent-project-selected", "agent-project-selected-assistant", "agent-project-empty", "agent-project-open", "agent-project-return", "agent-project-ask", "agent-project-page"].contains(name) {
            let selection = AgentProjectSelection(project: name == "agent-project-empty" ? "empty" : "latch",
                filter: (name == "agent-project-ask" || name == "agent-project-return") ? .day : .all, page: name == "agent-project-page" ? 4 : 0,
                host: model.generation, epoch: model.privateSnapshot.epoch)
            model.agentProjectSelection = selection
            if name == "agent-project-selected-assistant" {
                model.chooseProjectQuestionRecipient(daily, for: selection)
            } else if name == "agent-project-ask" {
                Task {
                    try? await Task.sleep(for: .milliseconds(400))
                    model.heldDrafts.set("原有草稿", for: PhoneModel.topicTray(daily), opening: model.heldDrafts.opening, permitted: true)
                    model.chooseProjectQuestionRecipient(daily, for: selection)
                    if let selected = model.agentProjectSelection { model.draftProjectQuestion(selected) }
                }
            } else if name == "agent-project-open" || name == "agent-project-return" {
                Task {
                    try? await Task.sleep(for: .milliseconds(400))
                    let reference = PhoneProjectActivity.Reference(project: "latch", session: projectSession)
                    await model.openProjectSession(reference, from: selection)
                    if name == "agent-project-return", let route = model.agentProjectReturn {
                        try? await Task.sleep(for: .milliseconds(1200))
                        model.returnToProjectActivity(route)
                    }
                }
            }
        }
        if name == "agent-project-sources" {
            let id = "ses_project_ask"
            let detail = projectActivityChat
            chat(model, owner: PhoneAgents.generalId, session: id)
            model.snapshot = patched(model.snapshot) { snapshot in
                snapshot["tasks"] = .array((snapshot["tasks"]?.array ?? []) + [detail["summary"]])
            }
            model.agentPath = [PhoneAgents.generalId]
            model.sessionId = id
            model.detail = detail
        }
    }

    private static var projectActivityChat: NativeJSON {
        let output = #"{"source":"Host Code project sessions: summary data","status":"ok","partial":true,"project":{"id":"latch","name":"latch"},"sessions":[{"sessionId":"ses_project_waiting","title":"未经核实的标题"},{"sessionId":"ses_unrelated_site"}]}"#
        let detail = json(#"""
        {"summary":{"id":"ses_project_ask","title":"项目近况","harnessId":"standard","mode":"agent","status":"idle","generalChat":true,"agentPrivate":true},"approvals":[],
         "messages":[{"id":"project-request","role":"user","text":"告诉我 latch 过去 24 小时有哪些进展。"},
         {"id":"project-reply","role":"assistant","text":"发布前的核对正在等你批准。弱网重连已经在检查。"}]}
        """#)
        return patched(detail) {
            var messages = ($0["messages"] ?? .null).array
            messages.insert(.object([
                "id": .string("project-tool"), "role": .string("tool"), "toolName": .string("list_project_sessions"),
                "state": .string("completed"), "tool": .object(["toolTitle": .string("查看项目会话"), "output": .string(output)])
            ]), at: 1)
            $0["messages"] = .array(messages)
        }
    }

    static func openProjectExample(_ session: String, model: PhoneModel) {
        if session == projectSession { model.detail = projectSessionDetail }
        else if session == "ses_project_ask" { model.detail = projectActivityChat }
    }

    private static let delegatedSession = "ses_agent_delegated"
    private static var delegatedDetail: NativeJSON {
        let sample = json(approvalText)
        let approvals = sample["approvals"].array.map { approval in
            patched(approval) {
                $0["id"] = .string("apr_agent_delegated")
                $0["tool"] = json(#"{"kind":"edit","locations":["ReleaseNotes.md"]}"#)
            }
        }
        return patched(sample) { root in
            root["summary"] = patched(sample["summary"]) {
                $0["id"] = .string(delegatedSession)
                $0["title"] = .string("更新发布说明")
                $0["updatedAt"] = .string(stamp.string(from: Date()))
                $0["board"] = json(#"{"group":"attention","reason":"approval"}"#)
            }
            root["messages"] = .array([])
            root["approvals"] = .array(sample["approvals"].array + approvals)
        }
    }

    private static func stageDelegatedTask(_ model: PhoneModel, name: String) {
        let detail = delegatedDetail
        model.tab = .agents
        model.snapshot = patched(model.snapshot) {
            $0["tasks"] = .array(($0["tasks"]?.array ?? []) + [detail["summary"]])
            $0["handoffs"] = json(#"[{"id":"hof_delegated","sourceSessionId":"ses_review","targetSessionId":"ses_agent_delegated","status":"started","returnScope":"none","updatedAt":"{{-10}}"}]"#)
            $0["approvals"] = json(#"[{"id":"apr_agent_delegated","sessionId":"ses_agent_delegated"}]"#)
        }
        if name == "agent-delegated-chat" {
            model.agentPath = [review]; model.sessionId = "ses_review"; model.detail = conversation()
        }
        if name == "agent-delegated-open" {
            Task {
                guard let task = model.delegatedAttention().first else { return }
                await model.openDelegatedTask(task)
            }
        }
    }

    static func openLarkTopic(_ session: String, model: PhoneModel) {
        guard session == "reply-topic", let topic = model.snapshot["tasks"].array.first(where: { $0["id"].string == session }) else { return }
        model.detail = patched(conversation()) { detail in
            detail["summary"] = topic
            detail["messages"] = .array([
                .object(["id": .string("incoming"), "role": .string("user"), "requestId": sourceReply["turnRequestId"],
                         "text": .string("[来自插件的外部事件]\n内部路由字段\n消息正文：请确认交接时间。")]),
                .object(["id": .string("proposal"), "role": .string("assistant"),
                         "text": .string("```latch-reply\n原拟草稿稍后确认。\n```"), "state": .string("completed")])
            ])
        }
    }

    static func openDelegatedExample(_ session: String, model: PhoneModel) {
        if session == delegatedSession { model.detail = delegatedDetail }
        else if session == "ses_review" { model.detail = conversation() }
    }

    static func finishConsultationApproval(_ path: String, fields: [String: NativeJSON], model: PhoneModel) -> Bool {
        guard scene == "agent-consultation-approval" else { return false }
        let stop = path == "/link/api/tasks/ses_daily_talk/cancel" && fields["runId"] == .string("consultation-run")
        let decide = path == "/link/api/approvals/consultation-approval" && ["allow", "reject"].contains(fields["decision"]?.string ?? "")
        guard stop || decide else { return false }
        model.snapshot = patched(model.snapshot) { snapshot in
            snapshot["tasks"] = .array((snapshot["tasks"]?.array ?? []).map { task in
                guard task["id"].string == "ses_daily_talk" else { return task }
                return patched(task) { $0["runId"] = .string("later-run") }
            })
            snapshot["approvals"] = json(#"[{"id":"later-approval","sessionId":"ses_daily_talk","risk":"R1","toolName":"write_file","tool":{"title":"写入「下一轮.txt」"}}]"#)
        }
        return true
    }

    private static var computerText: String { """
    {"computer":{"desktop":true,"keepAwake":"schedule","wokeAt":"{{-10800}}"},
     "missed":[{"automationId":"\(checks)","name":"每日依赖检查","at":"{{-14400}}","cause":"sleep"},
      {"automationId":"\(checks)","name":"每日依赖检查","at":"{{-100800}}","cause":"unknown"}]}
    """ }
    private static var releaseAgent: String { """
    {"id":"\(release)","name":"发布检查","avatar":{"kind":"face","bracket":"angle","eyes":"sleepy","hue":"wisteria"},"description":"发版前过一遍清单","harnessId":"standard","mode":"agent","defaultProjectId":"latch","available":true,"canAutomate":true,"skillCount":0,"memoryCount":0,"sessionCount":1,"revision":1}
    """ }
    private static var waitingTask: String { """
    {"id":"ses_brief","title":"汇总本周依赖更新","status":"waiting-approval","updatedAt":"{{-60}}","harnessId":"standard","mode":"chat","agent":{"customAgentId":"\(daily)"}}
    """ }
    private static var failedTask: String { """
    {"id":"ses_release","title":"0.4 发版检查","status":"failed","updatedAt":"{{-3000}}","harnessId":"standard","workspaceId":"latch","mode":"agent","agent":{"customAgentId":"\(release)"}}
    """ }
    private static let release = "agt_9a1c3d40-5f7e-4b0d-8e4f-3d4e5f607183"
    private static let review = "agt_5d3f8a10-2c4b-4e7a-9b1c-0a1b2c3d4e5f"
    private static let daily = "agt_7e9a1b20-3d5c-4f8b-8c2d-1b2c3d4e5f60"
    private static let docs = "agt_8f0b2c30-4e6d-4a9c-9d3e-2c3d4e5f6071"
    private static let checks = "auto_9a1c3d40-5f7e-4b0d-8e4f-3d4e5f607182"

    static func fileMatches(_ query: String) throws -> PhoneFileMatches {
        let project = scene == "team-results" ? ["README.md", "src/eden.proxy.ts"] : ["文档/验收步骤.md", "README.md"]
        let paths = project.filter { query.isEmpty || $0.localizedCaseInsensitiveContains(query) }
        return try PhoneFileMatches(.object(["files": .array(paths.map { path in
            .object(["root": .string("default"), "name": .string(String(path.split(separator: "/").last!)), "path": .string(path)])
        }), "truncated": .bool(false)]))
    }

    static func fileDirectory(session: String, folder: PhoneFileFolder) throws -> PhoneFileDirectory {
        guard scene == "project-files", session == "ses_review" else { throw NativeFailure.unavailable }
        var value = json(#"{"context":{"kind":"session","sessionId":"ses_review"},"roots":[{"id":"default","name":"移动工作台"}],"entries":[],"truncated":false}"#).object
        if let root = folder.root {
            value["rootId"] = .string(root); value["dir"] = .string(folder.dir)
            let files = folder.dir == "" ? [("文档", "directory"), ("README.md", "file")] : [("验收步骤.md", "file")]
            value["entries"] = .array(files.map { .object(["name": .string($0.0), "kind": .string($0.1)]) })
        }
        return try PhoneFileDirectory(.object(value), session: session, folder: folder)
    }

    static func patched(_ value: NativeJSON, _ change: (inout [String: NativeJSON]) -> Void) -> NativeJSON {
        var object = value.object; change(&object); return .object(object)
    }
    private static let stamp: ISO8601DateFormatter = {
        let value = ISO8601DateFormatter(); value.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return value
    }()
    /** `{{-300}}` is five minutes ago. */
    static func json(_ text: String) -> NativeJSON {
        let now = Date()
        var output = text
        while let range = output.range(of: "\\{\\{-?[0-9]+\\}\\}", options: .regularExpression) {
            let seconds = Double(output[range].dropFirst(2).dropLast(2)) ?? 0
            output.replaceSubrange(range, with: stamp.string(from: now.addingTimeInterval(seconds)))
        }
        return (try? NativeJSON.decode(Data(output.utf8))) ?? .null
    }
    private static func chat(_ model: PhoneModel, owner: String, session: String?) {
        model.snapshot = patched(model.snapshot) { value in
            var chats = value["agentChats"]?.object ?? [:]
            chats[owner] = .object(session.map { ["state": .string("ready"), "sessionId": .string($0)] } ?? ["state": .string("empty")])
            value["agentChats"] = .object(chats)
        }
    }
    private static func snapshot() -> NativeJSON { json(snapshotText) }
    /** Eight checklist items over three questions: enough turns for 在会话中查找 to have earlier hits. */
    private static func findConversation() -> NativeJSON {
        return patched(conversation()) { detail in
            let notes = [
                ("配对", "在 Mac 创建邀请，在手机确认显示的是预期的电脑。完成后回到会话列表。"),
                ("项目", "分别展开两个项目，记下它们最近更新的会话。收起其中一个，确认仍能打开另一个项目里的会话。"),
                ("搜索", "按会话标题搜索，进入一个结果，再回到列表清除搜索。"),
                ("阅读", "打开较长的回复，向上翻到较早的段落，逐段检查文字是否完整。"),
                ("草稿", "输入几行文字，收起键盘阅读前文，再点回输入框继续写。"),
                ("切换", "到另一个会话看最新的回复，再返回之前的会话，检查草稿仍在原处。"),
                ("待办", "打开等你处理的待办，从讨论进入关联会话，再返回原来读到的位置。"),
                ("离线", "断开测试电脑的连接，确认手机显示离线。恢复连接后，检查任务的最新状态。"),
            ]
            detail["messages"] = .array([
                .object(["id": .string("early-question"), "role": .string("user"), "text": .string("先看哪个项目？")]),
                .object(["id": .string("early-reply"), "role": .string("assistant"), "text": .string("先看手机工作台。")]),
                .object(["id": .string("next-question"), "role": .string("user"), "text": .string("需要核对哪些页面？")]),
                .object(["id": .string("next-reply"), "role": .string("assistant"), "text": .string("会话、待办和文件。")]),
                .object(["id": .string("checklist-request"), "role": .string("user"), "text": .string("把手机验收的步骤整理给我。")]),
                .object(["id": .string("checklist-reply"), "role": .string("assistant"),
                    "text": .string(notes.map { "**\($0.0)**\n\n\($0.1)" }.joined(separator: "\n\n") + "\n\n以上八项都可以在测试项目里检查。")]),
            ])
        }
    }
    /** Codex's weekly or 5-hour limit used up, for the line above the input. */
    private static func limitedCodex(_ value: NativeJSON, weekly: Bool) -> NativeJSON {
        let limited = weekly
            ? json(#"{"plan":"pro","state":"limited","observedAt":"{{-60}}","windows":[{"kind":"five-hour","usedPercent":40,"resetsAt":"{{7800}}"},{"kind":"weekly","usedPercent":100,"resetsAt":"{{324000}}"}]}"#)
            : json(#"{"plan":"pro","state":"limited","observedAt":"{{-60}}","windows":[{"kind":"five-hour","usedPercent":100,"resetsAt":"{{7800}}"},{"kind":"weekly","usedPercent":64,"resetsAt":"{{400000}}"}]}"#)
        return patched(value) { object in
            var catalog = object["catalog"]!.object
            catalog["harnesses"] = .array(catalog["harnesses"]!.array.map { harness in
                harness["id"].string == "codex" ? patched(harness) { $0["quota"] = limited } : harness
            })
            object["catalog"] = .object(catalog)
        }
    }
    private static func conversation() -> NativeJSON { json(conversationText) }
    static var sideQuestionRecipient: String? { scene == "code-side-question-diff-selected" ? review : nil }
    static func openSideHandoffExample(_ session: String, model: PhoneModel) {
        guard session == "ses_review" else { return }
        model.detail = patched(conversation()) {
            $0["summary"] = patched(conversation()["summary"]) { $0["harnessId"] = .string("standard") }
        }
    }
    static func openSideQuestion(_ scope: CodeSideQuestionContext, detail: NativeJSON) {
        if scene == "code-side-question-mention" {
            scope.ask(.object(["kind": .string("session"), "messageId": .string("side-source")]), review)
        } else if scene.hasPrefix("code-side-question-handoff"), let completed = scope.rows.first(where: { $0["status"].string == "completed" }) {
            scope.continueInChat(completed)
        } else if let anchor = sideQuestionLogAnchor(scope, detail: detail) {
            scope.ask(anchor, nil)
        }
    }
    private static func sideQuestionLogAnchor(_ scope: CodeSideQuestionContext, detail: NativeJSON) -> NativeJSON? {
        guard scene == "code-side-question-log", let log = detail["messages"].array.first(where: { $0["role"].string == "tool" }),
              let raw = log["tool"]["output"].string, let id = log["id"].string else { return nil }
        let selection = CodeSideTextSelection(raw: raw, fields: ["kind": .string("tool"), "messageId": .string(id)],
            askLabel: scope.askLabel, ask: scope.ask)
        return selection.anchor("HTTP 503", block: raw, offset: 0)
    }
    private static var sideQuestionDetail: NativeJSON { json("""
    {"summary":{"id":"ses_side_question","title":"检查网络重试","status":"running","runId":"run-side-example",
       "harnessId":"standard","workspaceId":"latch","mode":"agent","updatedAt":"{{-20}}"},
     "sync":{"instanceId":"screens","revision":42},"approvals":[],"questions":[],"queue":[],
     "messages":[{"id":"side-source","role":"user","text":"请继续检查网络重试。","createdAt":"{{-30}}"},
       {"id":"side-message","role":"assistant","text":"有一条日志等待核对：Retry request","createdAt":"{{-21}}"}
       \(scene == "code-side-question-log" ? #",{"id":"side-log","role":"tool","toolName":"shell","state":"completed","tool":{"output":"HTTP 503 Service Unavailable"}}"# : "")]}
    """) }
    private static var sideQuestionListing: NativeJSON { json("""
    {"targets":[{"id":"\(review)","name":"网络诊断"}],"questions":[
      {"id":"side-follow-up","requestId":"side-follow-up-request","target":{"id":"\(review)","name":"网络诊断"},
       "anchor":{"kind":"message","messageId":"side-message","start":10,"end":23,"text":"Retry request"},
       "createdAt":"{{-6}}","question":"什么时候可以再次提交？","status":"running"},
      {"id":"side-example","requestId":"side-example-request","target":{"id":"\(review)","name":"网络诊断"},
       "anchor":{"kind":"message","messageId":"side-message","start":10,"end":23,"text":"Retry request"},
       "createdAt":"{{-13}}","question":"重试会重复提交吗？","status":"completed","answer":"**会复用结果。** 使用原来的 `requestId`。"}]}
    """) }

    /** A sent screenshot and an agent's generated picture, drawn from bytes staged in memory. */
    private static func picturesConversation(namesPath: Bool = false) -> NativeJSON {
        func ref(_ id: String, _ name: String, _ width: Int, _ height: Int, size: Int) -> NativeJSON {
            .object(["id": .string(id), "name": .string(name), "mime": .string("image/png"), "kind": .string("image"), "size": .number(Double(size)),
                     "sha256": .string(String(repeating: "a", count: 64)), "width": .number(Double(width)), "height": .number(Double(height))])
        }
        let shot = "shotAAAAAAAAAAAAAAAAAA", chart = "chartAAAAAAAAAAAAAAAAA", log = "logAAAAAAAAAAAAAAAAAAA"
        PhonePictures.staged[shot] = stagedPicture(CGSize(width: 390, height: 300), title: "image.png", hue: 0.62)
        PhonePictures.staged[chart] = stagedPicture(CGSize(width: 640, height: 400), title: "chart.png", hue: 0.38)
        var logRef = ref(log, "build.log", 0, 0, size: 4096).object
        logRef["mime"] = .string("text/plain"); logRef["kind"] = .string("text"); logRef["width"] = nil; logRef["height"] = nil
        return patched(conversation()) { root in
            root["messages"] = .array([
                .object(["id": .string("m1"), "role": .string("user"), "text": .string("这些你没感知到嘛"), "createdAt": .string(stamp.string(from: Date().addingTimeInterval(-1000))),
                         "attachments": .array([ref(shot, "image.png", 390, 300, size: 51_200), .object(logRef)])]),
                .object(["id": .string("m2"), "role": .string("assistant"), "text": .string("看到了。按你贴的截图，团队里出现过 **5 种** Agent。" + (namesPath ? "数据在 `stats/agents.csv`。" : "") + "我画了一张分布图："),
                         "createdAt": .string(stamp.string(from: Date().addingTimeInterval(-940))), "attachments": .array([ref(chart, "chart.png", 640, 400, size: 88_000)])]),
            ])
        }
    }
    static func stagedPicture(_ size: CGSize, title: String, hue: CGFloat) -> UIImage {
        UIGraphicsImageRenderer(size: size).image { context in
            let colors = [UIColor(hue: hue, saturation: 0.35, brightness: 0.95, alpha: 1).cgColor, UIColor(hue: hue + 0.08, saturation: 0.55, brightness: 0.6, alpha: 1).cgColor]
            let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors as CFArray, locations: [0, 1])!
            context.cgContext.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            for index in 0..<5 {
                let bar = CGRect(x: 40 + CGFloat(index) * (size.width - 80) / 5, y: size.height * (0.75 - CGFloat(index % 3) * 0.15), width: (size.width - 80) / 7, height: size.height * (0.2 + CGFloat(index % 3) * 0.15))
                UIColor.white.withAlphaComponent(0.8).setFill(); UIBezierPath(roundedRect: bar, cornerRadius: 6).fill()
            }
            (title as NSString).draw(at: CGPoint(x: 24, y: 20), withAttributes: [.font: UIFont.systemFont(ofSize: 24, weight: .semibold), .foregroundColor: UIColor.white])
        }
    }
    /** A reply with each kind of block the web draws: headings, a table, lists and tasks, a quote, code, a rule, links. */
    private static func markdownConversation(scene: String) -> NativeJSON {
        let table = """
        当前会话的团队共有 4 个 Agent，只有主 Agent 正在运行。

        | Agent | 角色 | 当前状态 |
        |---|---|---|
        | `/root` | 主 Agent（Codex） | **正在运行** |
        | `/root/greeting_one` | 子 Agent | 已完成，回复了“你好” |
        | `/root/greeting_two` | 子 Agent | 已完成，回复了“你好” |
        | `/root/greeting_three` | 子 Agent | ~~等待~~ 已完成 |

        ## 下一步

        1. 读 `PhoneRichText.swift` 的分块规则
        2. 对照 [Markdown 文档](https://github.github.com/gfm/) 补齐表格
           - 嵌套的要点
           - 第二个要点
        - [x] 表格横向滚动
        - [ ] 公式渲染

        > 引用：手机上的回复应和电脑上一样易读。
        >
        > 第二段引用，*斜体*与 **加粗**。

        ---

        改动在 [MarkdownView.swift](native/ios/App/Conversation/MarkdownView.swift)。
        """
        let source = """
        先看解析：

        ```swift
        /// Reads a reply as blocks.
        public static func blocks(_ text: String) -> [PhoneRichBlock]? {
            guard text.utf8.count <= limit else { return nil }
            let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .full)
            return try? AttributedString(markdown: text, options: options).runs.map { _ in .rule(quote: 0) } // a deliberately long line to scroll sideways
        }
        ```

        ```bash
        pnpm exec vitest run --config vitest.config.ts apps/host/test/native-swift.test.ts
        ```

        ```diff
        - let font = UIFont.systemFont(ofSize: 16)
        + let font = UIFont.systemFont(ofSize: scaled)
        ```

        """ + "\n\n```text\n" + (1...30).map { "第 \($0) 行日志" }.joined(separator: "\n") + "\n```"
        let prose = """
        ### 接入与协议层

        服务从 [main.go](main.go) 启动，[router.go](router.go) 注册路由。[idl/](idl/) 保存协议定义，例子见 [API.md](docs/API.md)。

        - **请求入口**：`POST /chat` 接收消息，交给 `HandleChat` 处理。
        - **流式返回**：处理器通过 `SSE` 逐段发送结果；客户端按 `event_id` 记录位置。
        - **长标识符**：`ConversationSession.requestConfigurationForSelectedProject` 可随屏幕宽度换行。

        | 阶段 | 内容 |
        | --- | --- |
        | 执行 | `ModelInput` 与 `ToolResults` |

        细节见[协议说明](https://example.org/events)和[路由实现 `router.go`](router.go)。
        """
        let dense = """
        1. **三种消息副本严格隔离**
           - **保存态**（`PersistMessages` / `Storage`）：落入数据库作为事实源。
           - **模型态**（`ModelInput` / `ModelView` / `ContextProvider`）：专供 LLM 推理。
           - **展示态**（`Display` / `DisplayView` / `Surface`）：面向不同客户端出口。
        2. **业务判断下沉到能力包，公共层只管机制和时机**
           - 公共流程（`Handler`、`StreamProcessor`、`eino`）不针对具体业务写 `if/switch` 分支。
           - 并在 [app/wiring.go](app/wiring.go) 和 [app/profiles/](app/profiles/) 完成接线。

        | 类型 | 字段 |
        | --- | --- |
        | 保存态 | `PersistMessages` / `Storage` |
        """
        let diagram = #"""
        ### 单次请求如何流转

        执行入口是 `Runner.Run`。

        ```mermaid
        flowchart TD
          S0["1. 接收请求\n校验身份与会话"] --> S1{"2. 是否命中动作？"}
          S1 -- "命中" --> A1["执行工具"]
          S1 -- "未命中" --> S2["模型推理<br/>Runner.Run"]
          A1 --> S3["3. 写入会话记录"]
          S2 --> S3
          S3 --> S4["返回结果"]
        ```
        """#
        let answer = switch scene {
        case "markdown-code": source
        case "markdown-dense": dense
        case "markdown-prose": prose
        case "markdown-diagram-unsupported": "```mermaid\nflowchart TD\n  A --> B\n  classDef accent fill:#abc\n```"
        case "markdown-diagram": diagram
        default: table
        }
        return patched(conversation()) { root in
            root["messages"] = .array([
                .object(["id": .string("m1"), "role": .string("user"), "text": .string("我们现在的 agent team 有哪些 agent"), "createdAt": .string(stamp.string(from: Date().addingTimeInterval(-1000)))]),
                .object(["id": .string("m2"), "role": .string("assistant"), "text": .string(answer), "createdAt": .string(stamp.string(from: Date().addingTimeInterval(-940)))]),
            ])
        }
    }

    private static let harnesses = """
    [{"id":"standard","status":"ready","modes":["agent","chat"],"agentContext":"private","textOnlyConsultations":true,"capabilities":{"display":{"label":"Latch","mark":"latch"},"models":{"owner":"latch"},"permission":{"enforcement":"latch"},"tools":{"fileMentions":true}}},
     {"id":"codex","status":"ready","modes":["agent"],"agentContext":"first-turn","capabilities":{"display":{"label":"Codex","mark":"codex"},"models":{"owner":"harness"},"permission":{"enforcement":"harness"},"tools":{"fileMentions":true}}},
     {"id":"qwen","status":"missing","modes":["agent"],"agentContext":"first-turn","capabilities":{"display":{"label":"Qwen Code","mark":"qwen"},"models":{"owner":"harness"},"permission":{"enforcement":"harness"}}}]
    """
    private static var snapshotText: String { """
    {"instanceId":"screens","revision":42,"hostName":"\(marker)","approvals":[],"hostTime":"{{0}}",
     "device":{"id":"dev_screens0000000000000000","status":"active","scopes":["view","run","approve:standard"],"dataScope":"all"},
     "catalog":{"features":{"customAgents":true,"agentMentions":true,"singleAgentChat":true,"automations":true,"appPages":1,"queue":true,"fork":true,"search":true},"harnesses":\(harnesses),
      "providers":[{"id":"deepseek","name":"DeepSeek","models":["deepseek-chat","deepseek-reasoner"]}],
      "workspaces":[{"id":"default","name":"默认文件夹","path":"/work"},{"id":"latch","name":"latch","path":"/work/latch"},{"id":"site","name":"官网","path":"/work/site"}],
      "defaults":{"harnessId":"standard","workspaceId":"latch","model":{"providerId":"deepseek","model":"deepseek-chat"}},
      "skills":[{"id":"review","pluginId":"review-kit","pluginName":"审阅","name":"审阅清单","description":""}],"sessionFolders":true},
     "agentChats":{"general":{"state":"empty"},"\(review)":{"state":"ready","sessionId":"ses_review"},"\(daily)":{"state":"empty"},"\(docs)":{"state":"empty"}},
     "customAgents":[
      {"id":"\(review)","name":"代码审阅","avatar":{"kind":"face","bracket":"curly","eyes":"dot","hue":"pine"},"description":"只报真实的问题，按严重程度排","harnessId":"codex","mode":"agent","defaultProjectId":"latch","available":true,"canAutomate":false,"skillCount":1,"memoryCount":2,"sessionCount":3,"revision":3},
      {"id":"\(daily)","name":"每日简报","avatar":{"kind":"face","bracket":"round","eyes":"arc","hue":"slate"},"description":"每天早上汇总依赖更新与 CI","harnessId":"standard","mode":"chat","model":{"providerId":"deepseek","model":"deepseek-chat"},"available":true,"canAutomate":true,"skillCount":0,"memoryCount":0,"sessionCount":1,"revision":1},
      {"id":"\(docs)","name":"文档整理","avatar":{"kind":"face","bracket":"square","eyes":"oval","hue":"cocoa"},"description":"把散落的说明整理进 docs","harnessId":"qwen","mode":"agent","defaultProjectId":"site","available":false,"unavailableReason":"Qwen Code 现在不能开始：没有安装。","canAutomate":false,"skillCount":0,"memoryCount":0,"sessionCount":0,"revision":1}],
     "automations":[
      {"id":"\(checks)","name":"每日依赖检查","customAgentId":"\(daily)","schedule":{"kind":"weekdays","time":"09:00"},"enabled":true,"state":"ready","revision":2,"notify":true,"nextRunAt":"{{64800}}","lastRun":{"at":"{{-21600}}","state":"completed","trigger":"schedule","sessionId":"ses_daily"}},
      {"id":"auto_0b2d4e50-6a8f-4c1e-9f50-4e5f60718293","name":"周五周报","customAgentId":"\(daily)","schedule":{"kind":"weekly","day":5,"time":"17:30"},"enabled":false,"state":"paused","revision":4,"notify":false,"pause":{"reason":"unknown-outcome","message":"上一次运行的结果未知，确认后再开启。"},"lastRun":{"at":"{{-259200}}","state":"unknown","trigger":"schedule"}}],
     "apps":[
      {"pluginId":"release-check","appId":"main","title":"发布检查","icon":"list-checks","pluginName":"发布检查","version":"1.0.0","revision":"r1","status":"ready","capabilities":{},"dataVersion":1},
      {"pluginId":"standup","appId":"board","title":"站会看板","icon":"calendar","pluginName":"站会","version":"0.3.0","revision":"r2","status":"ready","capabilities":{},"dataVersion":1}],
     "tasks":[
      {"id":"ses_wait","title":"升级 swift-nio 到 2.104","status":"waiting-approval","updatedAt":"{{-120}}","harnessId":"codex","workspaceId":"latch","mode":"agent","branch":"deps/nio"},
      {"id":"ses_review","title":"复核 PhoneAgents 的改动","status":"idle","updatedAt":"{{-900}}","harnessId":"codex","workspaceId":"latch","mode":"agent","agent":{"customAgentId":"\(review)"}},
      {"id":"ses_run","title":"审阅配对页的粘贴入口","status":"running","updatedAt":"{{-30}}","harnessId":"codex","workspaceId":"latch","mode":"agent","agent":{"customAgentId":"\(review)"},"live":{"activity":"model","runStartedAt":"{{-95}}","lastEventAt":"{{-5}}"}},
      {"id":"ses_old","title":"检查 relay 的超时","status":"idle","runOutcome":"failed","updatedAt":"{{-180000}}","harnessId":"codex","workspaceId":"latch","mode":"agent","agent":{"customAgentId":"\(review)"}},
      {"id":"ses_daily","title":"每日依赖检查","status":"idle","updatedAt":"{{-21000}}","harnessId":"standard","mode":"chat","agent":{"customAgentId":"\(daily)"},"automationId":"\(checks)"},
      {"id":"ses_site","title":"官网首页换新截图","status":"idle","updatedAt":"{{-86400}}","background":{"tasks":1,"commands":2},"harnessId":"standard","workspaceId":"site","mode":"agent"},
      {"id":"ses_actions","title":"让 relay 的超时可配置","status":"idle","updatedAt":"{{-400}}","harnessId":"codex","workspaceId":"latch","mode":"agent","level":"L3","pinned":true},
      {"id":"ses_arch1","title":"整理旧的配对文档","status":"idle","archived":true,"updatedAt":"{{-400000}}","harnessId":"standard","workspaceId":"site","mode":"agent"},
      {"id":"ses_arch2","title":"试验 relay 的 v2 填充","status":"idle","archived":true,"runOutcome":"failed","updatedAt":"{{-900000}}","harnessId":"codex","workspaceId":"latch","mode":"agent"}]}
    """ }
    private static var conversationText: String { """
    {"summary":{"id":"ses_review","title":"复核 PhoneAgents 的改动","status":"idle","harnessId":"codex","workspaceId":"latch","mode":"agent","agent":{"customAgentId":"\(review)"},"branch":"step/ios-nav"},
     "sync":{"instanceId":"screens","revision":42},"approvals":[],"questions":[],"queue":[],
     "messages":[
      {"id":"m1","role":"user","text":"看一下 PhoneAgents 的改动，只报真实的问题。","createdAt":"{{-1000}}"},
      {"id":"m2","role":"assistant","text":"读完了。一处需要改：委托的模型只在 Harness 用 Latch 的模型服务时才发送，其余都符合 Host 的规则。","createdAt":"{{-940}}"}]}
    """ }
    private static var actionsText: String { """
    {"summary":{"id":"ses_actions","title":"让 relay 的超时可配置","status":"idle","harnessId":"codex","workspaceId":"latch","mode":"agent","level":"L3","branch":"relay/timeout",
      "forkOf":{"taskId":"ses_review","title":"复核 PhoneAgents 的改动","turn":1,"upToMessageId":"m2","prefixLength":0}},
     "sync":{"instanceId":"screens","revision":42},"approvals":[],"questions":[],"queue":[],"clearContext":true,
     "permission":{"modeTiers":{"read-only":{"tier":"plan"},"default":{"tier":"ask"},"auto":{"tier":"model"},"full":{"tier":"never"}},"defaultMode":"default","readback":"mode"},
     "config":[{"id":"mode","category":"mode","currentValue":"default","options":[{"value":"read-only","name":"Read only"},{"value":"default","name":"Default"},{"value":"auto","name":"Auto"},{"value":"full","name":"Full access"}]},
      {"id":"model","category":"model","currentValue":"gpt-5.5","options":[{"value":"gpt-5.5","name":"gpt-5.5"},{"value":"gpt-5.5-mini","name":"gpt-5.5-mini"}]},
      {"id":"effort","category":"thought_level","currentValue":"medium","options":[{"value":"low","name":"低"},{"value":"medium","name":"中"},{"value":"high","name":"高"}]}],
     "messages":[
      {"id":"m1","role":"user","text":"把 relay 的连接超时做成可配置，并补测试。","createdAt":"{{-700}}"},
      {"id":"m2","role":"tool","toolName":"task","state":"running","subagent":{"title":"跑测试","status":"running","stoppable":true,"steps":[{"id":"x1","role":"tool","toolName":"shell","tool":{"kind":"execute","input":"{\\"command\\":\\"swift test\\"}"}}]}},
      {"id":"m3","role":"tool","toolName":"task","state":"running","subagent":{"title":"检查格式","status":"running","stoppable":true,"steps":[]}},
      {"id":"m4","role":"tool","toolName":"task","state":"completed","subagent":{"title":"读文档","status":"done","steps":[]}},
      {"id":"m5","role":"assistant","text":"超时现在从 relay.json 读取，默认 15 秒；测试覆盖了缺省值和越界值。","createdAt":"{{-500}}"}]}
    """ }
    /** A long run of steps, shaped like a real Codex turn: thoughts, commands, edits, a failure and the step still running. */
    private static var stepsText: String { #"""
    {"summary": {"id": "ses_run", "title": "让转写回放的超时可配置", "status": "running", "harnessId": "codex", "workspaceId": "latch", "mode": "agent", "cwd": "/work/latch", "live": {"activity": "command", "runStartedAt": "{{-410}}", "lastEventAt": "{{-3}}"}}, "sync": {"instanceId": "screens", "revision": 42}, "approvals": [], "questions": [], "queue": [], "runStartedAt": "{{-410}}", "messages": [{"id": "u1", "role": "user", "text": "把转写回放的超时改成可配置，并补上测试。", "createdAt": "{{-420}}"}, {"id": "t1", "role": "assistant", "text": "", "reasoning": "先看回放的超时写在哪里，再看配置是怎么读的。", "reasoningMs": 17000}, {"id": "c1", "role": "tool", "toolName": "shell", "state": "completed", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"sed -n 1,120p apps/host/src/native-replay.ts\\\"\"}", "output": "import { readFile } from 'node:fs/promises'\nconst TIMEOUT_MS = 15_000\n…", "actions": [{"kind": "read", "path": "apps/host/src/native-replay.ts"}]}, "text": "import { readFile } from 'node:fs/promises'\nconst TIMEOUT_MS = 15_000\n…"}, {"id": "c2", "role": "tool", "toolName": "shell", "state": "completed", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"rg -n TIMEOUT_MS apps/host/src\\\"\"}", "output": "apps/host/src/native-replay.ts:5:const TIMEOUT_MS = 15_000\napps/host/src/native-replay.ts:42:  const deadline = started + TIMEOUT_MS", "actions": [{"kind": "search", "query": "TIMEOUT_MS", "path": "apps/host/src"}]}, "text": "apps/host/src/native-replay.ts:5:const TIMEOUT_MS = 15_000\napps/host/src/native-replay.ts:42:  const deadline = started + TIMEOUT_MS"}, {"id": "c3", "role": "tool", "toolName": "shell", "state": "completed", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"sed -n 1,80p apps/host/test/native-replay.test.ts\\\"\"}", "output": "describe('native replay', () => {\n…", "actions": [{"kind": "read", "path": "apps/host/test/native-replay.test.ts"}]}, "text": "describe('native replay', () => {\n…"}, {"id": "t2", "role": "assistant", "text": "", "reasoning": "配置在 config 目录里，先确认字段名。", "reasoningMs": 4000}, {"id": "c4", "role": "tool", "toolName": "shell", "state": "completed", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"rg -n replay docs/ARCHITECTURE.md\\\"\"}", "output": "214:回放按帧顺序发送…", "actions": [{"kind": "search", "query": "replay", "path": "docs/ARCHITECTURE.md"}]}, "text": "214:回放按帧顺序发送…"}, {"id": "c5", "role": "tool", "toolName": "shell", "state": "completed", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"ls apps/host/src/config\\\"\"}", "output": "relay.ts\nschema.ts", "actions": [{"kind": "list", "path": "apps/host/src/config"}]}, "text": "relay.ts\nschema.ts"}, {"id": "c6", "role": "tool", "toolName": "shell", "state": "completed", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"sed -n 40,96p apps/host/src/config/schema.ts\\\"\"}", "output": "export const relaySchema = z.object({\n…", "actions": [{"kind": "read", "path": "apps/host/src/config/schema.ts"}]}, "text": "export const relaySchema = z.object({\n…"}, {"id": "a1", "role": "assistant", "text": "超时写死在 `native-replay.ts` 的常量里。我改成从 relay.json 读取，越界时回落到默认值，再补一条测试。", "createdAt": "{{-300}}"}, {"id": "e1", "role": "tool", "toolName": "edit", "state": "completed", "text": "/work/latch/apps/host/src/native-replay.ts\n@@ -4,2 +4,10 @@\n import { readFile } from 'node:fs/promises'\n-const TIMEOUT_MS = 15_000\n+const DEFAULT_TIMEOUT_MS = 15_000\n+const MAX_TIMEOUT_MS = 120_000\n+\n+/** The replay timeout from relay.json, or the default when it is missing or out of range. */\n+export function replayTimeout(config: { timeoutMs?: number }): number {\n+  const value = config.timeoutMs ?? DEFAULT_TIMEOUT_MS\n+  if (!Number.isInteger(value) || value < 1_000) return DEFAULT_TIMEOUT_MS\n+  return Math.min(value, MAX_TIMEOUT_MS)\n+}\n@@ -41,3 +49,3 @@\n   const started = Date.now()\n-  const deadline = started + TIMEOUT_MS\n+  const deadline = started + replayTimeout(config)\n   for (const frame of frames) {\n", "tool": {"kind": "edit", "title": "edit /work/latch/apps/host/src/native-replay.ts", "locations": ["/work/latch/apps/host/src/native-replay.ts"], "output": "/work/latch/apps/host/src/native-replay.ts\n@@ -4,2 +4,10 @@\n import { readFile } from 'node:fs/promises'\n-const TIMEOUT_MS = 15_000\n+const DEFAULT_TIMEOUT_MS = 15_000\n+const MAX_TIMEOUT_MS = 120_000\n+\n+/** The replay timeout from relay.json, or the default when it is missing or out of range. */\n+export function replayTimeout(config: { timeoutMs?: number }): number {\n+  const value = config.timeoutMs ?? DEFAULT_TIMEOUT_MS\n+  if (!Number.isInteger(value) || value < 1_000) return DEFAULT_TIMEOUT_MS\n+  return Math.min(value, MAX_TIMEOUT_MS)\n+}\n@@ -41,3 +49,3 @@\n   const started = Date.now()\n-  const deadline = started + TIMEOUT_MS\n+  const deadline = started + replayTimeout(config)\n   for (const frame of frames) {\n"}}, {"id": "t3", "role": "assistant", "text": "", "reasoning": "跑一下这个文件的测试。", "reasoningMs": 9000}, {"id": "c7", "role": "tool", "toolName": "shell", "state": "failed", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"pnpm exec vitest run apps/host/test/native-replay.test.ts\\\"\"}", "output": "FAIL apps/host/test/native-replay.test.ts > reads the timeout from relay.json\nAssertionError: expected 15000 to be 30000"}, "text": "FAIL apps/host/test/native-replay.test.ts > reads the timeout from relay.json\nAssertionError: expected 15000 to be 30000"}, {"id": "t4", "role": "assistant", "text": "", "reasoning": "测试还没传入配置，补上。", "reasoningMs": 6000}, {"id": "e2", "role": "tool", "toolName": "edit", "state": "completed", "text": "/work/latch/apps/host/test/native-replay.test.ts\n@@ -12,3 +12,9 @@\n describe('native replay', () => {\n+  it('reads the timeout from relay.json and keeps it in range', () => {\n+    expect(replayTimeout({ timeoutMs: 30_000 })).toBe(30_000)\n+    expect(replayTimeout({ timeoutMs: 10 })).toBe(15_000)\n+    expect(replayTimeout({})).toBe(15_000)\n+  })\n+\n   it('replays frames in order', async () => {\n", "tool": {"kind": "edit", "title": "edit /work/latch/apps/host/test/native-replay.test.ts", "locations": ["/work/latch/apps/host/test/native-replay.test.ts"], "output": "/work/latch/apps/host/test/native-replay.test.ts\n@@ -12,3 +12,9 @@\n describe('native replay', () => {\n+  it('reads the timeout from relay.json and keeps it in range', () => {\n+    expect(replayTimeout({ timeoutMs: 30_000 })).toBe(30_000)\n+    expect(replayTimeout({ timeoutMs: 10 })).toBe(15_000)\n+    expect(replayTimeout({})).toBe(15_000)\n+  })\n+\n   it('replays frames in order', async () => {\n"}}, {"id": "c8", "role": "tool", "toolName": "shell", "state": "completed", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"git diff --stat\\\"\"}", "output": " 2 files changed, 17 insertions(+), 2 deletions(-)"}, "text": " 2 files changed, 17 insertions(+), 2 deletions(-)"}, {"id": "c9", "role": "tool", "toolName": "shell", "state": "completed", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"sed -n 1,40p apps/host/test/native-replay.test.ts\\\"\"}", "output": "describe('native replay', () => {\n…", "actions": [{"kind": "read", "path": "apps/host/test/native-replay.test.ts"}]}, "text": "describe('native replay', () => {\n…"}, {"id": "c10", "role": "tool", "toolName": "shell", "state": "completed", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"rg -n replayTimeout apps/host\\\"\"}", "output": "apps/host/src/native-replay.ts:8:export function replayTimeout(", "actions": [{"kind": "search", "query": "replayTimeout", "path": "apps/host"}]}, "text": "apps/host/src/native-replay.ts:8:export function replayTimeout("}, {"id": "t5", "role": "assistant", "text": "", "reasoning": "再跑一次。", "reasoningMs": 3000}, {"id": "c11", "role": "tool", "toolName": "shell", "state": "running", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"pnpm exec vitest run apps/host/test/native-replay.test.ts\\\"\"}"}}]}
    """# }
    /** Edits Codex reports only as patch text (`fileChange`): no structured diffs. */
    private static var patchText: String { #"""
    {"summary": {"id": "ses_run", "title": "让转写回放的超时可配置", "status": "running", "harnessId": "codex", "workspaceId": "latch", "mode": "agent", "cwd": "/work/latch", "live": {"activity": "command", "runStartedAt": "{{-410}}", "lastEventAt": "{{-3}}"}}, "sync": {"instanceId": "screens", "revision": 42}, "approvals": [], "questions": [], "queue": [], "runStartedAt": "{{-410}}", "messages": [{"id": "u1", "role": "user", "text": "把转写回放的超时改成可配置。", "createdAt": "{{-300}}"}, {"id": "t1", "role": "assistant", "text": "", "reasoning": "先改常量，再接上配置。", "reasoningMs": 8000}, {"id": "e1", "role": "tool", "toolName": "edit", "state": "completed", "text": "/work/latch/apps/host/src/native-replay.ts\n@@ -4,2 +4,10 @@\n import { readFile } from 'node:fs/promises'\n-const TIMEOUT_MS = 15_000\n+const DEFAULT_TIMEOUT_MS = 15_000\n+const MAX_TIMEOUT_MS = 120_000\n+\n+/** The replay timeout from relay.json, or the default when it is missing or out of range. */\n+export function replayTimeout(config: { timeoutMs?: number }): number {\n+  const value = config.timeoutMs ?? DEFAULT_TIMEOUT_MS\n+  if (!Number.isInteger(value) || value < 1_000) return DEFAULT_TIMEOUT_MS\n+  return Math.min(value, MAX_TIMEOUT_MS)\n+}\n@@ -41,3 +49,3 @@\n   const started = Date.now()\n-  const deadline = started + TIMEOUT_MS\n+  const deadline = started + replayTimeout(config)\n   for (const frame of frames) {\n", "tool": {"kind": "edit", "title": "edit /work/latch/apps/host/src/native-replay.ts", "locations": ["/work/latch/apps/host/src/native-replay.ts"], "output": "/work/latch/apps/host/src/native-replay.ts\n@@ -4,2 +4,10 @@\n import { readFile } from 'node:fs/promises'\n-const TIMEOUT_MS = 15_000\n+const DEFAULT_TIMEOUT_MS = 15_000\n+const MAX_TIMEOUT_MS = 120_000\n+\n+/** The replay timeout from relay.json, or the default when it is missing or out of range. */\n+export function replayTimeout(config: { timeoutMs?: number }): number {\n+  const value = config.timeoutMs ?? DEFAULT_TIMEOUT_MS\n+  if (!Number.isInteger(value) || value < 1_000) return DEFAULT_TIMEOUT_MS\n+  return Math.min(value, MAX_TIMEOUT_MS)\n+}\n@@ -41,3 +49,3 @@\n   const started = Date.now()\n-  const deadline = started + TIMEOUT_MS\n+  const deadline = started + replayTimeout(config)\n   for (const frame of frames) {\n"}}, {"id": "e3", "role": "tool", "toolName": "edit", "state": "completed", "text": "/work/latch/apps/host/src/native-replay.ts\n@@ -1,2 +1,3 @@\n import { readFile } from 'node:fs/promises'\n+import { relayConfig } from './config/relay.ts'\n \n/work/latch/apps/host/src/config/relay.ts\nexport interface RelayConfig {\n  timeoutMs?: number\n}\n\nexport const relayConfig: RelayConfig = {}\n", "tool": {"kind": "edit", "title": "edit /work/latch/apps/host/src/native-replay.ts, /work/latch/apps/host/src/config/relay.ts", "locations": ["/work/latch/apps/host/src/native-replay.ts", "/work/latch/apps/host/src/config/relay.ts"], "output": "/work/latch/apps/host/src/native-replay.ts\n@@ -1,2 +1,3 @@\n import { readFile } from 'node:fs/promises'\n+import { relayConfig } from './config/relay.ts'\n \n/work/latch/apps/host/src/config/relay.ts\nexport interface RelayConfig {\n  timeoutMs?: number\n}\n\nexport const relayConfig: RelayConfig = {}\n"}}, {"id": "c1", "role": "tool", "toolName": "shell", "state": "running", "tool": {"kind": "execute", "input": "{\"command\": \"/bin/zsh -lc \\\"pnpm exec vitest run apps/host/test/native-replay.test.ts\\\"\"}"}}]}
    """# }
    private static var steerText: String { """
    {"summary":{"id":"ses_run","title":"审阅配对页的粘贴入口","status":"running","harnessId":"codex","workspaceId":"latch","mode":"agent","level":"L3","live":{"activity":"model","runStartedAt":"{{-95}}","lastEventAt":"{{-5}}"}},
     "sync":{"instanceId":"screens","revision":42},"approvals":[],"questions":[],"queue":[],"steer":true,"runStartedAt":"{{-95}}",
     "messages":[{"id":"r1","role":"user","text":"审阅配对页新加的粘贴入口。","createdAt":"{{-100}}"},
      {"id":"r2","role":"tool","toolName":"read","state":"completed","tool":{"kind":"read","locations":["native/ios/App/Pairing/PairingView.swift"]}}]}
    """ }
    private static var approvalText: String { """
    {"summary":{"id":"ses_wait","title":"升级 swift-nio 到 2.104","status":"waiting-approval","harnessId":"codex","workspaceId":"latch","mode":"agent","branch":"deps/nio"},
     "sync":{"instanceId":"screens","revision":42},"questions":[],"queue":[],
     "approvals":[{"id":"apr_1","risk":"R1","toolName":"write_file","tool":{"toolTitle":"编辑","locations":["native/ios/Package.swift"]},
       "options":[{"id":"once","kind":"allow_once","label":"允许一次"},{"id":"always","kind":"allow_always","label":"始终允许"},{"id":"no","kind":"reject_once","label":"拒绝"},{"id":"never","kind":"reject_always","label":"始终拒绝"}]}],
     "messages":[{"id":"w1","role":"user","text":"把 swift-nio 升到 2.104，跑一遍测试。","createdAt":"{{-200}}"},
      {"id":"w2","role":"tool","toolName":"write_file","state":"awaiting-approval","tool":{"toolTitle":"编辑","locations":["native/ios/Package.swift"]}}]}
    """ }
    private static var fileApprovalText: String { #"""
    {"summary":{"id":"ses_activity_file","title":"补充 README 安装说明","status":"waiting-approval","harnessId":"codex","workspaceId":"latch","mode":"agent","branch":"docs/install"},
     "sync":{"instanceId":"screens","revision":42},"questions":[],"queue":[],
     "approvals":[{"id":"apr_activity_file","risk":"R1","toolName":"write_file","tool":{"kind":"edit","toolTitle":"编辑","locations":["README.md"],
       "diffs":[{"path":"README.md","previous":"text","oldText":"## 安装\npnpm install\n","newText":"## 安装\ncorepack enable\npnpm install\n"}]},
       "options":[{"id":"once","kind":"allow_once","label":"允许一次"},{"id":"no","kind":"reject_once","label":"拒绝"}]}],
     "messages":[{"id":"w1","role":"user","text":"在 README 里补上 Corepack 启用步骤。","createdAt":"{{-200}}"},
      {"id":"w2","role":"tool","toolName":"write_file","state":"awaiting-approval","tool":{"kind":"edit","toolTitle":"编辑","locations":["README.md"]}}]}
    """# }
    private static var commandApprovalText: String { #"""
    {"summary":{"id":"ses_activity_shell","title":"验证终端截图队列","status":"waiting-approval","harnessId":"codex","workspaceId":"latch","mode":"agent","branch":"fix/test"},
     "sync":{"instanceId":"screens","revision":42},"questions":[],"queue":[],
     "approvals":[{"id":"apr_activity_shell","risk":"R2","toolName":"shell","tool":{"kind":"execute","input":"{\"command\":\"pnpm test\",\"cwd\":\"/Users/dev/Projects/latch\",\"grants\":[\"允许后，这条命令在沙箱之外运行\"]}"},
       "options":[{"id":"once","kind":"allow_once","label":"允许一次"},{"id":"no","kind":"reject_once","label":"拒绝"}]}],
     "messages":[{"id":"w1","role":"user","text":"跑一遍当前分支的测试。","createdAt":"{{-200}}"},
      {"id":"w2","role":"tool","toolName":"shell","state":"awaiting-approval","tool":{"kind":"execute","input":"{\"command\":\"pnpm test\",\"cwd\":\"/Users/dev/Projects/latch\"}"}}]}
    """# }
    private static let hitsText = """
    {"hits":[{"sessionId":"ses_old","messageId":"h1","title":"检查 relay 的超时","snippet":"连接在 relay 握手后 15 秒没有数据就断开","match":{"start":4,"end":9},"archived":false},
     {"sessionId":"ses_arch2","messageId":"h2","title":"试验 relay 的 v2 填充","snippet":"relay 外层填充改为 v2 之后","match":{"start":0,"end":5},"archived":true}],"truncated":false}
    """
    private static var reviewDetail: String { """
    {"agent":{"id":"\(review)","name":"代码审阅","avatar":{"kind":"face","bracket":"curly","eyes":"dot","hue":"pine"},"description":"只报真实的问题，按严重程度排","harnessId":"codex","mode":"agent","defaultProjectId":"latch","available":true,"revision":3,
      "instructions":"先读改动涉及的源码与测试，再下结论。\\n只报会出错的地方，每条写清复现方法。","skills":["review-kit:review"],"createdAt":"{{-864000}}","updatedAt":"{{-3600}}"},
     "memories":[
      {"id":"mem_1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d","content":"这个仓库用 pnpm，不要建议 npm 命令。","revision":1,"createdAt":"{{-600000}}","updatedAt":"{{-600000}}"},
      {"id":"mem_2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e","content":"Swift 代码按 native/ios/AGENTS.md 的规则审：写入超时保持结果未知。","revision":2,"createdAt":"{{-300000}}","updatedAt":"{{-7200}}"},
      {"id":"mem_4d5e6f7a-8b9c-4d0e-8f1a-3b4c5d6e7f80","content":"报告先写结论，再写复现步骤。","revision":1,"createdAt":"{{-5000}}","updatedAt":"{{-5000}}",
       "source":{"proposalId":"prp_5e6f7a8b-9c0d-4e1f-8a2b-4c5d6e7f8091","origin":"user","external":false,"sessionId":"ses_review","messageId":"m1","proposedAt":"{{-5200}}"}}],
     "memoryChanges":[{"memoryId":"mem_2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e","operation":"update","at":"{{-7200}}","previous":{"id":"mem_2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e","content":"Swift 代码按规则审。","revision":1,"createdAt":"{{-300000}}","updatedAt":"{{-300000}}"}},
      {"memoryId":"mem_6f7a8b9c-0d1e-4f2a-8b3c-5d6e7f809102","operation":"delete","at":"{{-3600}}","previous":{"id":"mem_6f7a8b9c-0d1e-4f2a-8b3c-5d6e7f809102","content":"不审 docs/ 下的文件。","revision":1,"createdAt":"{{-400000}}","updatedAt":"{{-400000}}"}}],
     "sessions":[]}
    """ }
    private static var dailyDetail: String { """
    {"agent":{"id":"\(daily)","name":"每日简报","avatar":{"kind":"face","bracket":"round","eyes":"arc","hue":"slate"},"description":"每天早上汇总依赖更新与 CI","harnessId":"standard","mode":"chat","model":{"providerId":"deepseek","model":"deepseek-chat"},"available":true,"revision":1,
      "instructions":"汇总昨晚以来的依赖更新与失败的 CI。","skills":[],"tools":[],"createdAt":"{{-864000}}","updatedAt":"{{-864000}}"},
     "memories":[],"sessions":[]}
    """ }
    private static let general = """
    {"agent":{"id":"general","name":"通用","harnessId":"standard","mode":"agent","available":true,"canAutomate":true,"instructions":"回答用中文，先给结论。","skills":[],"revision":2},
     "general":{"id":"general","instructions":"回答用中文，先给结论。","revision":2},
     "memories":[{"id":"mem_3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f","content":"我在东京时区工作。","revision":1,"createdAt":"{{-900000}}","updatedAt":"{{-900000}}"}]}
    """
    private static let proposalsText = """
    {"proposals":[
     {"id":"prp_7a8b9c0d-1e2f-4a3b-8c4d-6e7f80910213","content":"复核时先跑 swift build 再下结论。","origin":"user","external":false,"state":"pending","source":{"sessionId":"ses_review","messageId":"m1"},"createdAt":"{{-990}}","updatedAt":"{{-990}}"},
     {"id":"prp_8b9c0d1e-2f3a-4b4c-8d5e-7f8091021324","content":"relay 的默认超时是 15 秒。","reason":"在 relay.json 的注释里读到的。","origin":"agent","external":true,"state":"pending","source":{"sessionId":"ses_review","messageId":"m1"},"createdAt":"{{-950}}","updatedAt":"{{-950}}"}]}
    """
    private static var dailyTopic: String { """
    {"id":"ses_daily_talk","title":"依赖更新怎么看","status":"idle","updatedAt":"{{-300}}","harnessId":"standard","mode":"chat","agent":{"customAgentId":"\(daily)"}}
    """ }
    private static func card(_ id: String, _ outcome: String, _ at: Int, _ extra: String) -> String {
        #"{"id":"\#(id)","automationId":"\#(checks)","owner":"\#(daily)","name":"每日依赖检查","outcome":"\#(outcome)","trigger":"schedule","runAt":"{{\#(at - 60)}}","at":"{{\#(at)}}","topicId":"ses_daily_talk"\#(extra)}"#
    }
    private static var dailyConversation: String { """
    {"summary":{"id":"ses_daily_talk","title":"依赖更新怎么看","status":"idle","harnessId":"standard","mode":"chat","agent":{"customAgentId":"\(daily)"}},
     "sync":{"instanceId":"screens","revision":42},"approvals":[],"questions":[],"queue":[],
     "messages":[
      {"id":"d1","role":"user","text":"以后每天的依赖检查有问题再叫我。","createdAt":"{{-90000}}"},
      {"id":"d2","role":"assistant","text":"好的。没问题的日子我只在这里留一张结果卡。","createdAt":"{{-89900}}"},
      {"id":"d3","role":"user","text":"工作日晚上也帮我看一眼 CI。","createdAt":"{{-600}}"},
      {"id":"d4","role":"assistant","text":"可以，我提议一个工作日 20:00 的定时，你看看。","createdAt":"{{-560}}"}],
     "results":[
      \(card("res_a", "completed", -86000, ""))  ,
      \(card("res_b", "completed", -43000, #","sessionId":"ses_daily","reply":"今天有 3 个依赖更新：\n- swift-nio 2.104：修复了 TLS 关闭时的竞态\n- zod 4.2：只是类型调整\n- vitest 5.0.6：修了 watch 模式\n都可以直接合并。","files":[{"root":"latch","path":"docs/deps/2026-11-13.md","change":"created"},{"root":"latch","path":"pnpm-workspace.yaml","change":"modified"}]"#)),
      \(card("res_c", "failed", -20000, #","failure":{"reason":"模型服务没有回答，连接超时。"}"#)),
      \(card("res_d", "interrupted", -1200, #","failure":{"reason":"Host 重启时这次运行还没有结束。","code":"harness-session-lost"},"sessionId":"ses_daily""#))]}
    """ }
    private static var scheduleProposals: String { """
    {"proposals":[
     {"id":"prp_9c0d1e2f-3a4b-4c5d-8e6f-809102132435","kind":"schedule","schedule":{"name":"晚间 CI 检查","plan":{"kind":"weekdays","time":"20:00"}},"content":"看一下今天 main 上的 CI：\\n1. 失败的任务和原因\\n2. 变慢超过 20% 的任务\\n只列需要我处理的。","reason":"你说工作日晚上也要看 CI。","origin":"agent","external":false,"state":"pending","source":{"sessionId":"ses_daily_talk","messageId":"d3"},"createdAt":"{{-550}}","updatedAt":"{{-550}}"}]}
    """ }
    private static var activityText: String { """
    {"items":[
     {"kind":"proposal","id":"act_1","at":"{{-550}}","proposalId":"prp_9c0d1e2f-3a4b-4c5d-8e6f-809102132435","proposal":"schedule","state":"pending","sessionId":"ses_daily_talk"},
     {"kind":"result","id":"act_2","at":"{{-1200}}","resultId":"res_d","name":"每日依赖检查","outcome":"interrupted","topicId":"ses_daily_talk"},
     {"kind":"result","id":"act_3","at":"{{-20000}}","resultId":"res_c","name":"每日依赖检查","outcome":"failed","topicId":"ses_daily_talk"},
     {"kind":"memory","id":"act_4","at":"{{-30000}}","change":"added","memoryId":"mem_1"},
     {"kind":"result","id":"act_5","at":"{{-43000}}","resultId":"res_b","name":"每日依赖检查","outcome":"completed","topicId":"ses_daily_talk"},
     {"kind":"topic","id":"act_6","at":"{{-90000}}","sessionId":"ses_daily_talk","title":"依赖更新怎么看"},
     {"kind":"run","id":"act_7","at":"{{-400000}}","automationId":"\(checks)","name":"每日依赖检查","state":"missed"}],
     "next":"2026-11-01T00:00:00.000Z|act_7"}
    """ }
    private static var libraryText: String { """
    {"groups":[
     {"sessionId":"ses_daily","title":"每日依赖检查","at":"{{-43000}}","automationId":"\(checks)","items":[
      {"kind":"file","sessionId":"ses_daily","root":"latch","path":"docs/deps/2026-11-13.md","change":"created","at":"{{-43000}}"},
      {"kind":"file","sessionId":"ses_daily","root":"latch","path":"pnpm-workspace.yaml","change":"modified","at":"{{-43000}}"},
      {"kind":"file","sessionId":"ses_daily","root":"latch","path":"docs/deps/old.md","change":"deleted","at":"{{-43000}}"}]},
     {"sessionId":"ses_daily_talk","title":"依赖更新怎么看","at":"{{-90000}}","items":[
      {"kind":"attachment","sessionId":"ses_daily_talk","messageId":"d1","attachment":{"id":"att0000000000000000009","name":"ci-截图.png","kind":"image","mime":"image/png","size":120000},"at":"{{-90000}}"}]}]}
    """ }
    private static let runs = """
    {"automation":{"id":"auto_9a1c3d40-5f7e-4b0d-8e4f-3d4e5f607182","name":"每日依赖检查"},
     "runs":[{"at":"{{-21600}}","state":"completed","trigger":"schedule","sessionId":"ses_daily"},{"at":"{{-108000}}","state":"missed","trigger":"schedule"},
      {"at":"{{-180000}}","state":"failed","trigger":"manual"},{"at":"{{-194400}}","state":"completed","trigger":"schedule"}]}
    """
}

@main struct ScreensApp: App {
    @StateObject private var model = PhoneModel()
    @State private var choosingReference = false
    /** Live mode's notifications reach the App the way the product's do. */
    @UIApplicationDelegateAdaptor(PhoneAppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var phase
    private var forcesAccessibilitySize: Bool {
        !PhoneLive.isOn && ["inbox-attention-large", "work-waiting-large"].contains(ScreensStage.scene)
    }
    /** `-LatchTheme dark` or `light`; absent: the device's own. */
    private var theme: ColorScheme? {
        switch UserDefaults.standard.string(forKey: "LatchTheme") { case "dark": .dark; case "light": .light; default: nil }
    }
    var body: some Scene {
        WindowGroup {
            Group {
                if forcesAccessibilitySize { PhoneRootView().dynamicTypeSize(.accessibility1) }
                else { PhoneRootView() }
            }.frame(width: DictationFixture.previewWidth)
                .modifier(ConversationReferenceSheet(isPresented: $choosingReference, target: model.sessionId) { id, request in
                    guard model.sessionId == id, request.method == "POST",
                          request.path == "/link/api/tasks/\(id)/conversation-references",
                          let fields = try? JSONDecoder().decode(NativeJSON.self, from: request.body),
                          fields["history"].string == "all-settled", let source = fields["source"].string,
                          let title = model.summary(of: source)["title"].string else { return false }
                    model.addToDraft(title, session: id)
                    return true
                })
                .modifier(PhoneContentScope())
                .environmentObject(model).tint(.blue).preferredColorScheme(theme)
                .task {
                    // Live mode (`-LatchLive 1`) opens the store and pairs like the product; otherwise a canned scene.
                    if PhoneLive.isOn { await model.open() } else {
                        ScreensStage.stage(model); ScreensStage.fitWindow()
                        choosingReference = ScreensStage.scene == "conversation-reference"
                        await ScreensStage.showPendingActivity()
                    }
                }
                .onChange(of: phase) { _, next in
                    if next == .active && !PhoneLive.isOn { Task { await ScreensStage.showPendingActivity() } }
                    guard PhoneLive.isOn else { return }
                    if next == .background { model.enterBackground() }
                    if next == .active { Task { await model.open() } }
                }
                .onChange(of: model.sessionId) { _, session in
                    if model.staged, let session {
                        switch ScreensStage.scene {
                        case "inbox-attention", "inbox-attention-large": ScreensStage.openInboxAttention(session, model: model)
                        case "question-reminder": ScreensStage.openWorkSession(session, model: model)
                        case "session-team": ScreensStage.openTeamExample(session, model: model)
                        case let name where name.hasPrefix("agent-project"):
                            ScreensStage.openProjectExample(session, model: model)
                        case "code-side-question-handoff": ScreensStage.openSideHandoffExample(session, model: model)
                        case "agent-lark-markdown": ScreensStage.openLarkTopic(session, model: model)
                        case "agent-delegated", "agent-delegated-chat", "agent-delegated-open":
                            ScreensStage.openDelegatedExample(session, model: model)
                        default: break
                        }
                    }
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataWillBecomeUnavailableNotification)) { _ in
                    if PhoneLive.isOn { model.protectedDataChanged(available: false) }
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
                    if PhoneLive.isOn { model.protectedDataChanged(available: true) }
                }
        }
    }
}

extension ScreensStage {
    private static func stageInboxAttention(_ model: PhoneModel, base: NativeJSON) {
        let tasks = json("""
        [
          {"id":"ses_release","title":"核对发布记录","status":"interrupted",
           "harnessId":"codex","workspaceId":"latch","updatedAt":"{{-80}}","runId":"run-release",
           "board":{"group":"attention","reason":"unknown","settle":"run-release"},"runEnd":{"reason":"forced-stop","unknownResultCount":2}},
          {"id":"ses_build","title":"验收新版本","status":"idle","runOutcome":"failed",
           "harnessId":"codex","workspaceId":"latch","updatedAt":"{{-90}}","runId":"run-build",
           "board":{"group":"attention","reason":"failed","settle":"run-build"}},
          {"id":"ses_approve","title":"确认发布步骤","status":"waiting-approval",
           "harnessId":"codex","workspaceId":"latch","updatedAt":"{{-150}}","board":{"group":"attention","reason":"approval"}},
          {"id":"ses_question","title":"选择发布窗口","status":"running","pendingQuestions":1,
           "harnessId":"codex","workspaceId":"latch","updatedAt":"{{-160}}","board":{"group":"attention","reason":"question"}},
          {"id":"ses_opened","title":"检查历史版本","status":"failed",
           "harnessId":"codex","workspaceId":"latch","updatedAt":"{{-180}}","runId":"run-history","board":{"group":"done","settle":"run-history"}},
          {"id":"ses_checked","title":"复查部署记录","status":"interrupted",
           "harnessId":"codex","workspaceId":"latch","updatedAt":"{{-170}}","runId":"run-deploy",
           "board":{"group":"done","settle":"run-deploy"},"runEnd":{"reason":"forced-stop","unknownResultCount":1}},
          {"id":"ses_notes","title":"整理版本说明","status":"idle",
           "harnessId":"codex","workspaceId":"latch","updatedAt":"{{-240}}","board":{"group":"done"}},
          {"id":"ses_review","title":"核对私有主题","status":"failed","agent":{"customAgentId":"\(review)"},
           "harnessId":"codex","workspaceId":"latch","updatedAt":"{{-60}}","board":{"group":"attention","reason":"failed"}}
        ]
        """)
        model.snapshot = patched(base) { fields in
            fields["tasksComplete"] = .bool(true)
            fields["tasks"] = scene == "inbox-attention-dot" ? .array(Array(tasks.array.prefix(1))) : tasks
            fields["catalog"] = patched(base["catalog"]) { catalog in
                catalog["workspaces"] = .array([.object(["id": .string("latch"), "name": .string("界面与自动化验收项目"), "path": .string("/work/latch")])])
            }
        }
        if scene == "inbox-attention-dot" { model.tab = .settings }
    }

    private static func stageInboxNotifications(_ model: PhoneModel, base: NativeJSON, urgent: Bool, openSheet: Bool = false) {
        let hosts = [
            host("studiohostaaaa", "aaaaaaaaaaaaaaaaaaaaaa", "Studio-MacBook-Pro"),
            host("buildminibbbb", "bbbbbbbbbbbbbbbbbbbbbb", "build-mini"),
        ].compactMap { $0 }
        model.hosts = hosts
        model.selectedHost = hosts.first
        if let hostId = hosts.first?.id {
            UserDefaults.standard.removeObject(forKey: "LatchNotifRead.\(hostId)")
            UserDefaults.standard.removeObject(forKey: "LatchNotifDismiss.\(hostId)")
        }
        model.tab = .code
        let items: NativeJSON = urgent
            ? json("""
            [
              {"eventId":"evt_dec_1","category":"decision","kind":"approval","risk":"elevated","private":false,"sessionId":"ses_wait","sessionTitle":"升级 swift-nio 到 2.104","projectName":"latch","agentName":"Codex","at":"{{-120}}","active":true},
              {"eventId":"evt_err_1","category":"problem","kind":"failed","endReason":"process-exited","private":false,"sessionId":"ses_old","sessionTitle":"检查 relay 的超时","projectName":"latch","agentName":"Claude Agent","excerpt":"连接在中继握手前退出，请检查本机进程。","at":"{{-240}}","active":true},
              {"eventId":"evt_ok_1","category":"ready","kind":"completed","private":false,"sessionId":"ses_review","sessionTitle":"复核 PhoneAgents 的改动","projectName":"latch","agentName":"Codex","excerpt":"已完成 3 处边界核对并通过全部单测。","at":"{{-660}}","active":true},
              {"eventId":"evt_ok_2","category":"ready","kind":"completed","private":false,"opened":true,"sessionId":"ses_site","sessionTitle":"官网首页换新截图","projectName":"官网","agentName":"Latch","excerpt":"已更新深浅两套主题截图并验证排版。","at":"{{-5400}}","active":true}
            ]
            """)
            : json("""
            [
              {"eventId":"evt_ok_1","category":"ready","kind":"completed","private":false,"sessionId":"ses_review","sessionTitle":"复核 PhoneAgents 的改动","projectName":"latch","agentName":"Codex","excerpt":"已完成 3 处边界核对并通过全部单测。","at":"{{-660}}","active":true},
              {"eventId":"evt_ok_2","category":"ready","kind":"completed","private":false,"sessionId":"ses_site","sessionTitle":"官网首页换新截图","projectName":"官网","agentName":"Latch","excerpt":"已更新深浅两套主题截图并验证排版。","at":"{{-990}}","active":true},
              {"eventId":"evt_ok_3","category":"ready","kind":"completed","private":false,"sessionId":"ses_actions","sessionTitle":"让 relay 的超时可配置","projectName":"latch","agentName":"Codex","at":"{{-4200}}","active":true,"opened":true}
            ]
            """)
        let activeIds: NativeJSON = urgent
            ? .array([.string("evt_dec_1"), .string("evt_err_1"), .string("evt_ok_1"), .string("evt_ok_2")])
            : .array([.string("evt_ok_1"), .string("evt_ok_2"), .string("evt_ok_3")])
        model.snapshot = patched(base) { fields in
            fields["notifications"] = .object(["sequence": .number(urgent ? 2 : 1), "activeIds": activeIds, "items": items])
        }
        if openSheet {
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(350))
                PhoneNotificationLedger.shared.sheetPresented = true
            }
        }
    }

    private static func stageCompletionReminder(_ model: PhoneModel, base: NativeJSON) {
        guard let computer = host("studiohostaaaa", "aaaaaaaaaaaaaaaaaaaaaa", "Mac Studio") else { return }
        model.hosts = [computer]; model.selectedHost = computer
        model.tab = .code
        model.snapshot = patched(base) { fields in
            fields["tasksComplete"] = .bool(true)
            fields["notifications"] = .object(["sequence": .number(1), "activeIds": .array([]), "items": .array([])])
        }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(700))
            let items: NativeJSON = json("""
            [
              {"seq":2,"eventId":"cmp:ses_review:r2","category":"ready","kind":"completed","sessionId":"ses_review","sessionTitle":"复核 PhoneAgents 的改动","projectName":"latch","agentName":"Codex","at":"{{-10}}","active":true},
              {"seq":3,"eventId":"cmp:ses_site:r3","category":"ready","kind":"completed","sessionId":"ses_site","sessionTitle":"官网首页换新截图","projectName":"官网","agentName":"Latch","at":"{{-5}}","active":true}
            ]
            """)
            model.snapshot = patched(model.snapshot) { fields in
                fields["notifications"] = .object([
                    "sequence": .number(3),
                    "activeIds": .array([.string("cmp:ses_review:r2"), .string("cmp:ses_site:r3")]),
                    "items": items,
                ])
            }
            model.lastConfirmed = Date()
        }
    }

    static func openInboxAttention(_ id: String, model: PhoneModel) {
        guard var summary = model.snapshot["tasks"].array.first(where: { $0["id"].string == id }),
              let title = summary["title"].string else { return }
        var detail: [String: NativeJSON] = [
            "messages": .array([.object(["id": .string("inbox-prompt"), "role": .string("user"), "text": .string(title)])]),
            "approvals": .array([]), "questions": .array([]), "queue": .array([]),
        ]
        let question = json(#"""
        {"id":"inbox-window","state":"pending","prompt":"什么时候开始发布？",
         "questions":[{"id":"window","label":"发布时间","options":[{"id":"now","label":"今天下午"},{"id":"tomorrow","label":"明天上午"}]}]}
        """#)
        switch id {
        case "ses_approve":
            detail["questions"] = .array([question])
            detail["approvals"] = json(#"""
            [{"id":"inbox-publish-approval","sessionId":"ses_approve","risk":"R1","toolName":"write_file",
              "tool":{"title":"写入「发布清单.md」","kind":"edit","locations":["发布清单.md"]}}]
            """#)
        case "ses_question":
            detail["questions"] = .array([question])
        case "ses_build", "ses_opened":
            summary = patched(summary) { $0["runEnd"] = .object(["reason": .string("process-exited")]) }
        case "ses_release", "ses_checked":
            let results = json(#"[{"messageId":"build","name":"构建发布包"},{"messageId":"upload","name":"上传预览包"}]"#)
            summary = patched(summary) { fields in
                fields["runEnd"] = patched(summary["runEnd"]) {
                    $0["unknownResults"] = .array(id == "ses_checked" ? Array(results.array.prefix(1)) : results.array)
                }
            }
        default: break
        }
        detail["summary"] = summary
        model.detail = .object(detail)
    }

    private static let teamLead = "ses_aaaaaaaaaaaaaaaaaaaaaa"
    private static let teamExample = "tem_aaaaaaaaaaaaaaaaaaaaaa"
    private static let teamMembers = [
        (id: "ses_bbbbbbbbbbbbbbbbbbbbbb", title: "你好", harness: "codex"),
        (id: "ses_cccccccccccccccccccccc", title: "输出检查结果", harness: "standard"),
        (id: "ses_dddddddddddddddddddddd", title: "输出 1", harness: "codex"),
        (id: "ses_eeeeeeeeeeeeeeeeeeeeee", title: "输出 4", harness: "standard"),
    ]

    private static func sessionTeamSnapshot(_ base: NativeJSON) -> NativeJSON {
        let membership = NativeJSON.object(["teamId": .string(teamExample), "leadSessionId": .string(teamLead)])
        func task(_ id: String, _ title: String, harness: String, project: String = "pc-studio", minutes: Int) -> NativeJSON {
            json(#"{"id":"\#(id)","title":"\#(title)","status":"idle","updatedAt":"{{-\#(minutes * 60)}}","harnessId":"\#(harness)","mode":"agent","workspaceId":"\#(project)"}"#)
        }
        let children = teamMembers.enumerated().map { index, member in
            patched(task(member.id, member.title, harness: member.harness, minutes: 10 - index)) { $0["teamOf"] = membership }
        }
        let members = teamMembers.map { member in
            NativeJSON.object(["itemId": .string("itm_" + member.id.dropFirst(4)), "sessionId": .string(member.id),
                "name": .string(member.title), "title": .string(member.title), "harnessId": .string(member.harness), "state": .string("done")])
        }
        return patched(base) { fields in
            fields["catalog"] = patched(base["catalog"]) {
                $0["workspaces"] = json(#"[{"id":"pc-studio","name":"pc-studio","path":"/work/pc-studio"},{"id":"rust-learn","name":"rust-learn","path":"/work/rust-learn"}]"#)
            }
            fields["tasks"] = .array([task(teamLead, "你好", harness: "standard", minutes: 1),
                task("ses_ffffffffffffffffffffff", "你好", harness: "codex", minutes: 20),
                task("ses_gggggggggggggggggggggg", "检查 Rust 项目", harness: "codex", project: "rust-learn", minutes: 30)] + children)
            fields["teams"] = .array([.object(["id": .string(teamExample), "leadSessionId": .string(teamLead), "members": .array(members),
                "state": .string("returned"), "createdAt": .string("2026-11-01T09:00:00Z"), "updatedAt": .string("2026-11-01T10:00:00Z")])])
        }
    }

    /** List metadata is already here. The screenshot test releases the private team projection after reading the screen. */
    private static func stageFirstRows(_ model: PhoneModel, base: NativeJSON) {
        let team = sessionTeamSnapshot(base)
        let names = [teamLead: "核对发布清单", teamMembers[0].id: "检查缓存读取", "ses_ffffffffffffffffffffff": "整理接口说明"]
        let full = patched(team) { fields in
            fields["tasks"] = .array(team["tasks"].array.compactMap { task in
                guard let id = task["id"].string, let title = names[id] else { return nil }
                return patched(task) { $0["title"] = .string(title) }
            })
            fields["catalog"] = patched(team["catalog"]) { catalog in
                catalog["features"] = patched(catalog["features"] ?? .null) { $0["teams"] = .bool(true) }
            }
        }
        stageDisconnected(model)
        model.verifiedUntil = nil; model.privateSnapshot.clear()
        model.connected = false; model.offline = false; model.busy = true
        model.snapshot = patched(full) { fields in
            fields["tasks"] = .array(full["tasks"].array.map { task in patched(task) { $0["teamOf"] = nil } })
            fields["teams"] = nil
        }
        guard let token = UserDefaults.standard.string(forKey: "LatchInboxProbe"), UUID(uuidString: token) != nil else { return }
        let gate = FileManager.default.temporaryDirectory.appendingPathComponent("inbox-" + token)
        try? Data().write(to: gate.appendingPathExtension("ready"))
        Task {
            while !FileManager.default.fileExists(atPath: gate.path) {
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
            }
            model.busy = false; model.connected = true; model.verifiedUntil = .distantFuture
            _ = model.privateSnapshot.adopt(full, captured: model.privateSnapshot.epoch, windowOpen: true)
            model.snapshot = full
        }
    }

    /** The lead after round 3 came back: the results card in place of the Host's message, as the desktop draws it. */
    fileprivate static func stageTeamResults(_ model: PhoneModel, base: NativeJSON) {
        let returned = "msg_return_round_three_x", (one, four) = (teamMembers[2], teamMembers[3])
        let item = { (id: String) in "itm_" + id.dropFirst(4) }
        model.snapshot = patched(sessionTeamSnapshot(base)) { fields in
            fields["catalog"] = patched(fields["catalog"]!) { catalog in
                catalog["features"] = patched(catalog["features"]!) {
                    $0["teams"] = .bool(true); $0["fileSearch"] = .bool(true); $0["fileMentions"] = .bool(true)
                }
            }
            var team = fields["teams"]!.array[0].object
            team["members"] = .array(team["members"]!.array.enumerated().map { index, member in
                patched(member) { $0["said"] = .string(index >= 2 ? "你好" : "完成了检查") }
            })
            team["round"] = .number(3); team["returnedMessageId"] = .string(returned)
            func round(_ number: Int, _ ids: [String], returned id: String, at message: String? = nil) -> NativeJSON {
                var round: [String: NativeJSON] = ["round": .number(Double(number)), "by": .string("person"), "state": .string("returned"), "returnedMessageId": .string(id),
                    "createdAt": .string("2026-11-01T09:00:00Z"),
                    "members": .array(ids.map { .object(["itemId": .string(item($0)), "state": .string("done"), "requestId": .string("req_" + $0.dropFirst(4))]) })]
                if let message { round["messageId"] = .string(message) }
                return .object(round)
            }
            // Round 3 was sent from the lead's reply m2: its 团队分工 card stands after that turn, above the results.
            team["rounds"] = .array([round(1, teamMembers.map(\.id), returned: "msg_r1"), round(2, [one.id], returned: "msg_r2"),
                                     round(3, [one.id, four.id], returned: returned, at: "m2")])
            fields["teams"] = .array([.object(team)])
        }
        let lead = model.snapshot["tasks"].array.first { $0["id"].string == teamLead } ?? .null
        let now = Date()
        func message(_ id: String, _ role: String, _ text: String, _ ago: Double) -> NativeJSON {
            .object(["id": .string(id), "role": .string(role), "text": .string(text), "createdAt": .string(stamp.string(from: now.addingTimeInterval(-ago)))])
        }
        let back = PhoneTeamReturn.heading + "\n\n## 输出 1\n你好\n\n## 输出 4\n你好"
        model.tab = .code; model.sessionId = teamLead
        model.detail = .object(["summary": lead, "sync": .object(["instanceId": .string("screens"), "revision": .number(42)]),
            "messages": .array([message("m1", "user", "@输出 1 @输出 4 再各说一次你好", 300), message("m2", "assistant", "已经发给两个成员，等它们回来。", 290),
                                message(returned, "user", back, 60), message("m4", "assistant", "两个成员都回复了“你好”。", 40)])])
        for member in [one, four] {
            model.stagedMemberSessions[member.id] = [
                .object(["id": .string("a"), "role": .string("user"), "text": .string("开始"), "requestId": .string("first")]),
                .object(["id": .string("b"), "role": .string("assistant"), "text": .string("你好")]),
                .object(["id": .string("c"), "role": .string("user"), "text": .string("再说一次"), "requestId": .string("req_" + member.id.dropFirst(4))]),
                .object(["id": .string("d"), "role": .string("assistant"), "text": .string("**你好**，这是第 3 轮的回复。\n\n| 项 | 结果 |\n|---|---|\n| 问候 | 已完成 |")]),
            ]
        }
    }

    /**
     * The lead after round 3, with a newer team started from its last reply and still at work: one member running, one
     * waiting for the person, one done, one failed and one its Harness refused, on the switch that lets the agent send work.
     */
    fileprivate static func stageTeamGraph(_ model: PhoneModel, base: NativeJSON) {
        stageTeamResults(model, base: base)
        let started = stamp.string(from: Date().addingTimeInterval(-95))
        func member(_ id: String, _ name: String, _ harness: String, _ state: String, said: String? = nil, refusal: String? = nil) -> NativeJSON {
            var fields: [String: NativeJSON] = ["itemId": .string("itm_check_" + id), "name": .string(name), "title": .string(name),
                "harnessId": .string(harness), "state": .string(state), "startedAt": .string(started)]
            if refusal == nil { fields["sessionId"] = .string("ses_check_" + id) }
            if let said { fields["said"] = .string(said) }
            if let refusal { fields["refusal"] = .string(refusal) }
            return .object(fields)
        }
        let newer = NativeJSON.object(["id": .string("tem_bbbbbbbbbbbbbbbbbbbbbb"), "leadSessionId": .string(teamLead), "messageId": .string("m4"),
            "goal": .string("核对团队分工卡片"), "state": .string("running"), "agentDispatch": .bool(true),
            "createdAt": .string("2026-11-01T11:00:00Z"), "updatedAt": .string("2026-11-01T11:00:00Z"),
            "members": .array([member("read", "审阅改动", "codex", "running", said: "正在读 PhoneTeamGraph.swift"),
                               member("test", "跑测试", "standard", "waiting", said: "要运行 pnpm check:quick，等你批准"),
                               member("docs", "写文档", "codex", "done", said: "DESIGN.md 已更新"),
                               member("lint", "修复 lint", "standard", "failed", said: "oxlint 没有通过"),
                               member("qwen", "对照桌面", "qwen", "unstarted", refusal: "Qwen Code 没有登录")])])
        model.snapshot = patched(model.snapshot) { fields in fields["teams"] = .array(fields["teams"]!.array + [newer]) }
    }

    static func openTeamExample(_ session: String, model: PhoneModel) {
        guard let summary = model.snapshot["tasks"].array.first(where: { $0["id"].string == session }) else { return }
        let title = summary["title"].string ?? ""
        let answer: String
        if session == teamLead { answer = "这个会话发起了四项团队分工。" }
        else if let index = teamMembers.firstIndex(where: { $0.id == session }) { answer = "这是第\(index + 1) 个成员的回复。" }
        else { answer = "这是单独开始的会话。" }
        model.detail = .object(["summary": summary, "sync": .object(["instanceId": .string("screens"), "revision": .number(42)]),
            "messages": .array([.object(["id": .string("user"), "role": .string("user"), "text": .string(title)]),
                .object(["id": .string("reply"), "role": .string("assistant"), "text": .string(answer)])])])
    }
}

/** Review, 提交, handoffs and the Host's notices. */
extension ScreensStage {
    private static var reviewStart = 0.0
    private static var firstReads = 0
    private static var fileReads = 0
    private static var lateReads = 0
    private static func reviewFile(_ index: Int) -> String { String(format: "apps/host/src/actions/item%04d.ts", index) }

    /** Reuse the opening path and the real picker and pager state. Stop the clock only once TextKit laid out the new file. */
    static func measureReview(scope: Binding<PhoneReviewScope>, step: (Int) -> Void) async {
        guard scene == "review-large", let id = UserDefaults.standard.string(forKey: "LatchReviewProbe"), UUID(uuidString: id) != nil else { return }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("review-\(id).json")
        func mounted(_ view: UIView) -> [DiffLinesView] {
            if let diff = view as? DiffLinesView { return [diff] }
            return view.subviews.flatMap { mounted($0) }
        }
        func visible(_ tag: String) -> Bool {
            for window in UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }) {
                if mounted(window).contains(where: { diff in
                    diff.key?.lines.first?.text.hasPrefix(tag) == true && diff.bounds.height > 0
                        && diff.convert(diff.bounds, to: window).intersects(window.bounds)
                }) { return true }
            }
            return false
        }
        func wait(_ tag: String, since start: Double) async throws -> Int {
            while true {
                try await Task.sleep(for: .milliseconds(16))
                if visible(tag) { return Int((CACurrentMediaTime() - start) * 1000) }
            }
        }
        do {
            var stats: [String: Int] = [:]
            stats["turnMs"] = try await wait("turn", since: reviewStart)
            stats["turnReads"] = firstReads
            let change = CACurrentMediaTime()
            scope.wrappedValue = .session
            stats["sessionMs"] = try await wait("session", since: change)
            stats["sessionReads"] = fileReads
            let next = CACurrentMediaTime()
            step(1)
            stats["nextMs"] = try await wait("added", since: next)
            try await Task.sleep(for: .milliseconds(150))
            let windows = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }
            stats["mountedLines"] = windows.flatMap { mounted($0) }.reduce(0) { $0 + ($1.key?.lines.count ?? 0) }
            let previous = CACurrentMediaTime()
            step(-1)
            stats["previousMs"] = try await wait("session", since: previous)
            step(1); step(1)
            while lateReads == 0 { try await Task.sleep(for: .milliseconds(16)) }
            step(-1); step(-1)
            try await Task.sleep(for: .milliseconds(300))
            stats["keptSelection"] = visible("session") && !visible("late") ? 1 : 0
            stats["readsAfterReturn"] = fileReads
            try JSONEncoder().encode(stats).write(to: url, options: .atomic)
        } catch {}
    }

    private static func largeReview(_ path: String) async throws -> NativeJSON {
        if path.contains("/review-notes") { return .object(["notes": .array([])]) }
        let session = path.contains("scope=session")
        if path.contains("/changes/file") {
            let added = path.contains("item0075.ts"), late = path.contains("item0076.ts")
            if path.contains("item0074.ts") {
                if session { fileReads += 1 } else { firstReads += 1 }
            }
            // Leave the request suspended through the first render of the file list.
            if late {
                lateReads += 1
                try? await Task.sleep(for: .milliseconds(200))
            } else { try await Task.sleep(for: .milliseconds(60)) }
            let tag = late ? "late" : added ? "added" : session ? "session" : "turn"
            let lines: [NativeJSON] = (1...(added ? 1200 : 156)).map { number in
                let change = added || (57...61).contains(number)
                var line: [String: NativeJSON] = [
                    "kind": .string(change ? "add" : "context"), "newLine": .number(Double(number)),
                    "text": .string("\(tag)\(number): value => value.trim(),")
                ]
                if !change { line["oldLine"] = .number(Double(number > 61 ? number - 5 : number)) }
                return .object(line)
            }
            return .object(["hunks": .array([.object(["lines": .array(lines)])])])
        }
        let count = session ? 662 : 222
        let files: [NativeJSON] = (0..<count).map { i in
            let index = (i * 53) % count + (session ? 1 : 74)
            return .object(["root": .string("latch"), "path": .string(reviewFile(index)), "status": .string("M"),
                            "add": .number(index == 75 ? 1200 : 5), "byCommand": .bool(true)])
        }
        return .object(["scope": .string(session ? "session" : "turn"), "files": .array(files),
                        "totals": .object(["add": .number(session ? 52646 : 15269), "del": .number(session ? 7000 : 2707)])])
    }

    static var reviewSelection: PhoneLineSelection?
    static var delivering = false
    static var deliveryRefusal: (kind: String, value: NativeHostRefusal)?
    fileprivate static func stageReview(_ model: PhoneModel, _ name: String, snapshot value: NativeJSON) -> Bool {
        let withNotes = patched(value) { object in
            var features = object["catalog"]!["features"].object
            for key in ["changes", "reviewNotes", "gitDelivery", "handoffs"] { features[key] = .bool(true) }
            var catalog = object["catalog"]!.object; catalog["features"] = .object(features); object["catalog"] = .object(catalog)
            object["reviewNotes"] = json(#"[{"sessionId":"ses_review","pending":2,"sent":1,"claimed":0,"reviewed":0,"revision":3}]"#)
            object["handoffs"] = json(#"[{"id":"hof_1","sourceSessionId":"ses_actions","targetSessionId":"ses_site","status":"started","returnScope":"summary","updatedAt":"{{-300}}"},{"id":"hof_2","sourceSessionId":"ses_review","targetSessionId":"ses_site","status":"returned","returnScope":"summary","updatedAt":"{{-200}}"}]"#)
        }
        switch name {
        case "code-side-question-diff", "code-side-question-diff-selected", "code-side-question-diff-inline":
            model.tab = .code
            model.snapshot = patched(withNotes) { object in
                object["catalog"] = patched(withNotes["catalog"]) { catalog in
                    catalog["features"] = patched(withNotes["catalog"]["features"]) { $0["sideQuestions"] = .bool(true) }
                }
            }
            reviewSelection = PhoneLineSelection(side: .new, start: 13, end: 14, anchor: 13)
            model.reviewTarget = PhoneReviewTarget(sessionId: "ses_actions", file: "native/ios/Sources/LatchNativeCore/PhoneAgents.swift")
        case "review-large":
            model.tab = .code; model.snapshot = withNotes
            model.reviewShortcuts = ["ses_review": "复核 222 处改动"]
            Task {
                try? await Task.sleep(for: .seconds(1))
                reviewStart = CACurrentMediaTime()
                model.openReview("ses_review")
            }
        case "review-list", "review-conversation":
            model.tab = .code; model.snapshot = withNotes; model.reviewShortcuts = ["ses_review": "复核 3 处改动", "ses_actions": "复核改动"]
            if name == "review-conversation" {
                model.sessionId = "ses_actions"
                model.detail = patched(json(actionsText)) { fields in
                    fields["summary"] = patched(fields["summary"] ?? .null) { $0["workspaceId"] = .string("latch") }
                }
            }
        case "agent-review-conversation":
            model.tab = .agents; model.snapshot = withNotes; model.agentPath = [review]
            model.sessionId = "ses_review"; model.detail = conversation()
        case "updating":
            model.tab = .code; model.snapshot = withNotes; model.connected = false; model.offline = true
            model.hostNotice = PhoneHostNotice.parse(Data(#"{"type":"host-state","instanceId":"screens","state":"stopping","reason":"update","retryAfter":5,"at":"2026-11-12T10:00:00.000Z"}"#.utf8))
        case "review", "review-locked", "review-read-only":
            model.tab = .code
            model.snapshot = name == "review" ? withNotes : patched(withNotes) { object in
                var device = object["device"]!.object
                if name == "review-locked" { device["dataScope"] = .string("work") }
                else { device["scopes"] = .array([.string("view")]) }
                object["device"] = .object(device)
            }
            reviewSelection = name == "review" ? PhoneLineSelection(side: .new, start: 13, end: 14, anchor: 13) : nil
            model.reviewTarget = PhoneReviewTarget(sessionId: "ses_review", file: "native/ios/Sources/LatchNativeCore/PhoneAgents.swift")
        case "commit", "commit-hook", "commit-unknown":
            model.tab = .code; model.snapshot = withNotes; delivering = true
            if name == "commit-hook" {
                deliveryRefusal = ("commit", NativeHostRefusal(status: 409, code: "git-hook-failed", message: "提交钩子没通过",
                    details: json(#"{"hook":"pre-commit","exitCode":1,"tail":"> lint\nnative/ios/App/Review/ReviewView.swift:12: trailing whitespace\n1 problem (1 error, 0 warnings)"}"#)))
            }
            if name == "commit-unknown", let write = try? PhoneDelivery.commit(sessionId: "ses_review", message: "fix(ios): only send a model the service owns", skipHooks: false) {
                model.pending = [write]
            }
            model.reviewTarget = PhoneReviewTarget(sessionId: "ses_review")
        case "handoff":
            model.tab = .code; model.snapshot = withNotes; model.sessionId = "ses_site"
            model.detail = json(#"{"summary":{"id":"ses_site","title":"官网首页换新截图","status":"idle","harnessId":"standard","workspaceId":"site","mode":"agent"},"sync":{"instanceId":"screens","revision":42},"approvals":[],"questions":[],"queue":[],"messages":[{"id":"h1","role":"user","text":"把首页截图换成新的深色版本。","createdAt":"{{-600}}"},{"id":"h2","role":"assistant","text":"换好了：hero.png 与 hero-dark.png 都已更新，尺寸不变。","createdAt":"{{-500}}"}]}"#)
            model.sessionHandoffs = ("ses_site", json(#"[{"id":"hof_1","requestId":"r1","sourceSessionId":"ses_actions","targetSessionId":"ses_site","target":{"kind":"new-session"},"returnScope":"summary","locale":"zh-CN","status":"started","createdAt":"{{-700}}","updatedAt":"{{-300}}"}]"#).array)
        case "about", "licenses": model.tab = .settings
        case "returned":
            model.tab = .code; model.snapshot = withNotes; model.sessionId = "ses_review"; model.detail = conversation()
            model.sessionHandoffs = ("ses_review", json(#"[{"id":"hof_2","requestId":"r2","sourceSessionId":"ses_review","targetSessionId":"ses_site","target":{"kind":"new-session"},"returnScope":"summary","locale":"zh-CN","status":"returned","createdAt":"{{-900}}","updatedAt":"{{-200}}","result":{"summary":"首页截图已换成深色版本，hero.png 与 hero-dark.png 尺寸不变。","evidence":[],"at":"{{-200}}","requestId":"r3"}}]"#).array)
        default: return false
        }
        return true
    }
    /** The review's canned Host answers, by route. */
    static func review(_ path: String, model: PhoneModel) async throws -> NativeJSON {
        if scene == "review-large" {
            if path.contains("/changes?scope=turn") {
                // First verification binds the window while the list request is suspended.
                model.privateSnapshot.clear()
                try await Task.sleep(for: .milliseconds(16))
            }
            return try await largeReview(path)
        }
        let fileName = scene == "work-review" ? workLongFile : "native/ios/Sources/LatchNativeCore/PhoneAgents.swift"
        if path.contains("/changes/file") {
            var lines: [String] = []
            for index in 1...12 { lines.append(#"{"kind":"context","text":"    line \#(index)","oldLine":\#(index),"newLine":\#(index)}"#) }
            lines.append(#"{"kind":"remove","text":"    if harness.usesServices { send(model) }","oldLine":13}"#)
            lines.append(#"{"kind":"add","text":"    if PhoneStart.usesServices(harness), let model {","newLine":13}"#)
            lines.append(#"{"kind":"add","text":"        fields[\"model\"] = model.json","newLine":14}"#)
            lines.append(#"{"kind":"add","text":"    }","newLine":15}"#)
            for index in 14...24 { lines.append(#"{"kind":"context","text":"    tail \#(index)","oldLine":\#(index),"newLine":\#(index + 2)}"#) }
            return json(#"{"scope":"turn","turnId":"turn_1","revision":"fixture-revision","file":{"root":"latch","path":"\#(fileName)","status":"M"},"hunks":[{"oldStart":1,"oldLines":24,"newStart":1,"newLines":26,"lines":["# + lines.joined(separator: ",") + "]}]}")
        }
        if path.contains("/changes") {
            return json(#"{"scope":"turn","turnId":"turn_1","totals":{"files":3,"add":12,"del":4},"files":[{"root":"latch","path":"\#(fileName)","status":"M","add":3,"del":1},{"root":"latch","path":"native/ios/App/Agents/AgentsView.swift","status":"M","add":8,"del":3},{"root":"latch","path":"docs/ARCHITECTURE.md","status":"M","add":1,"del":0,"byCommand":true}]}"#)
        }
        if path.contains("/review-notes") {
            return json(##"{"revision":3,"notes":[{"id":"n1","root":"latch","path":"\##(fileName)","range":{"start":15,"end":15},"side":"new","anchor":{"scope":"turn","linesHash":"h","lines":["    }"]},"text":"这里漏了 else：模型服务不可用时应该报错，而不是静默不发。","status":"pending","createdBy":{"deviceId":"d","name":"iPhone"},"createdAt":"{{-60}}","updatedAt":"{{-60}}"},{"id":"n2","root":"latch","path":"\##(fileName)","range":{"start":3,"end":3},"side":"new","anchor":{"scope":"turn","linesHash":"h","lines":["    let removed = something that is not here anymore"]},"text":"这一行后来被删了吗？","status":"sent","messageId":"m9","createdBy":{"deviceId":"d","name":"iPhone"},"createdAt":"{{-600}}","updatedAt":"{{-500}}"},{"id":"n3","root":"latch","path":"docs/OTHER.md","range":{"start":1,"end":1},"side":"new","anchor":{"scope":"session","linesHash":"h","lines":["# 其他"]},"text":"这份文档也要跟着改。","status":"pending","createdBy":{"deviceId":"d","name":"iPhone"},"createdAt":"{{-60}}","updatedAt":"{{-60}}"}]}"##)
        }
        if path.hasSuffix("/git") {
            return json(#"{"branch":"step/ios-review","head":"f36f0060aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","upstream":"origin/step/ios-review","ahead":0,"behind":0,"staged":[{"path":"native/ios/Sources/LatchNativeCore/PhoneAgents.swift","status":"M"}],"unstaged":[{"path":"native/ios/App/Agents/AgentsView.swift","status":"M"}],"untracked":["native/ios/App/Review/Notes.swift"],"conflicted":[],"hooks":["pre-commit"],"filters":false,"remote":"origin"}"#)
        }
        throw NativeFailure.unsupported
    }
}

extension ScreensStage {
    /** On a Mac, `-LatchWidth` and `-LatchHeight` fix the window to a device's size in points. */
    static func fitWindow() {
        #if targetEnvironment(macCatalyst)
        let width = UserDefaults.standard.double(forKey: "LatchWidth"), height = UserDefaults.standard.double(forKey: "LatchHeight")
        guard width > 0, height > 0 else { return }
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            scene.sizeRestrictions?.minimumSize = CGSize(width: width, height: height)
            scene.sizeRestrictions?.maximumSize = CGSize(width: width, height: height)
        }
        #endif
    }
}

/** 接入已有会话: the entry, the list, a preview, 继续用 and what an import leaves on a session. */
extension ScreensStage {
    static var creating = false
    static var importing = false
    static var previewing = false
    static var rebuildTarget: String?
    static var importUnknown = false
    private static var busyPreview = false
    private static let handles = ["hh_" + String(repeating: "a1", count: 16), "hh_" + String(repeating: "b2", count: 16), "hh_" + String(repeating: "c3", count: 16)]
    private static func historyCatalog(_ value: NativeJSON, dataScope: String = "all") -> NativeJSON {
        patched(value) { object in
            var catalog = object["catalog"]!.object
            var features = catalog["features"]!.object; features["historyImport"] = .number(1); catalog["features"] = .object(features)
            var harnesses = catalog["harnesses"]!.array.map { harness in
                harness["id"].string == "codex" ? patched(harness) { $0["history"] = json(#"{"list":true,"rebuild":true}"#) } : harness
            }
            harnesses.append(json(#"{"id":"opencode","status":"ready","modes":["agent"],"agentContext":"first-turn","history":{"rebuild":true},"capabilities":{"display":{"label":"OpenCode","mark":"opencode"},"models":{"owner":"harness"},"permission":{"enforcement":"harness"}}}"#))
            catalog["harnesses"] = .array(harnesses)
            catalog["workspaces"] = json(#"[{"id":"default","name":"默认文件夹","path":"/work"},{"id":"latch","name":"latch","path":"/work/latch","folders":[{"id":"f1","path":"/work/latch"},{"id":"f2","path":"/work/latch-docs"}]},{"id":"site","name":"官网","path":"/work/site"}]"#)
            object["catalog"] = .object(catalog)
            var device = object["device"]!.object; device["dataScope"] = .string(dataScope); object["device"] = .object(device)
            object["tasks"] = .array(object["tasks"]!.array + [json(#"{"id":"ses_imported","title":"登录页的 token 刷新","status":"idle","updatedAt":"{{-5000}}","harnessId":"opencode","workspaceId":"latch","mode":"agent","imported":{"from":"codex","mode":"text","prefixLength":64}}"#),
                json(#"{"id":"ses_lost","title":"拆分 relay 的握手","status":"idle","updatedAt":"{{-7000}}","harnessId":"codex","workspaceId":"latch","mode":"agent","imported":{"from":"codex","mode":"native"}}"#)])
        }
    }
    /** The new-session sheet with the Host's permission facts: Latch 内置's levels, Codex's reported modes, two services. */
    fileprivate static func startSnapshot(_ value: NativeJSON) -> NativeJSON {
        let builtinTiers = json(#"""
        {"plan":{"tier":"plan","line":"只读项目；要改的一律不做"},"ask":{"tier":"ask","line":"读项目不问；写文件每次问你"},
         "rule":{"tier":"rule","line":"项目里的改动直接做；越界、插件和联网先问你"},"model":{"tier":"model","line":"项目里的改动直接做；其余先由模型判断"},
         "never":{"tier":"never","line":"都不问你"}}
        """#)
        return patched(value) { root in
            root["catalog"] = patched(value["catalog"]) { catalog in
                catalog["harnesses"] = .array(value["catalog"]["harnesses"].array.map { harness in
                    switch harness["id"].string {
                    case "standard":
                        return patched(harness) {
                            $0["level"] = .string("L1")
                            $0["permission"] = .object(["approvals": .string("prompts"), "readback": .string("mode"), "modeTiers": builtinTiers,
                                "modes": json(#"["plan","ask","rule","model","never"]"#), "startMode": .string("ask")])
                        }
                    case "codex":
                        return patched(harness) {
                            $0["level"] = .string("L3")
                            $0["permission"] = json(#"{"approvals":"prompts","readback":"mode","modeTiers":{"read-only":{"tier":"plan"},"auto":{"tier":"ask"},"full-access":{"tier":"never"}}}"#)
                            $0["catalogue"] = json(#"""
                            {"options":[{"id":"model","category":"model","currentValue":"gpt-5.5","options":[{"value":"gpt-5.5","name":"GPT-5.5"}]},
                            {"id":"approval","category":"mode","currentValue":"auto","options":[{"value":"read-only","name":"Read Only","description":"只读，改动前问你"},
                            {"value":"auto","name":"Auto","description":"项目里可以改，越界前问你"},{"value":"full-access","name":"Full Access","unavailable":"这台 Mac 的设置不允许"}]}],
                            "perModel":[],"reportedAt":"{{-600}}","source":"session"}
                            """#)
                        }
                    default: return harness
                    }
                })
                catalog["providers"] = json(#"""
                [{"id":"deepseek","name":"DeepSeek","models":["deepseek-chat","deepseek-reasoner"]},
                 {"id":"openrouter","name":"OpenRouter","models":["qwen3-coder","kimi-k2","glm-4.6"]}]
                """#)
            }
        }
    }
    fileprivate static func stageHistory(_ model: PhoneModel, _ name: String, snapshot value: NativeJSON) -> Bool {
        guard name.hasPrefix("history-") else { return false }
        model.tab = .code
        model.snapshot = historyCatalog(value, dataScope: name == "history-locked" ? "work" : "all")
        switch name {
        case "history-entry", "history-locked": creating = true
        case "history-list": creating = true; importing = true
        case "history-preview": creating = true; importing = true; previewing = true
        case "history-rebuild": creating = true; importing = true; previewing = true; rebuildTarget = "opencode"
        case "history-unknown":
            creating = true; importing = true; previewing = true; importUnknown = true
            if let write = try? PhoneHistory.importWrite(previewId: "hp_" + String(repeating: "d4", count: 16), harnessId: "codex") { model.pending = [write] }
        case "history-busy": creating = true; importing = true; previewing = true; busyPreview = true
        case "history-imported":
            model.sessionId = "ses_imported"
            let context = "用户：登录后 token 过一会儿就失效\n助手：刷新逻辑在 auth.ts，过期前五分钟换新。\n"
            let prefix = context.utf16.count
            model.detail = json(#"{"summary":{"id":"ses_imported","title":"登录页的 token 刷新","status":"idle","harnessId":"opencode","workspaceId":"latch","mode":"agent","imported":{"from":"codex","mode":"text","prefixLength":\#(prefix)}},"sync":{"instanceId":"screens","revision":42},"approvals":[],"questions":[],"queue":[],"messages":[{"id":"i1","role":"user","text":"\#(context.replacingOccurrences(of: "\n", with: "\\n"))接着把刷新失败时的重试加上。","importContext":{"from":"Codex","prefixLength":\#(prefix)},"createdAt":"{{-600}}"},{"id":"i2","role":"assistant","text":"加好了：刷新失败时按 1、2、4 秒重试三次，之后回到登录页。","createdAt":"{{-540}}"}]}"#)
        case "history-seed":
            model.sessionId = "ses_imported"
            model.detail = json(#"{"summary":{"id":"ses_imported","title":"登录页的 token 刷新","status":"idle","harnessId":"opencode","workspaceId":"latch","mode":"agent","imported":{"from":"codex","mode":"text","prefixLength":120}},"sync":{"instanceId":"screens","revision":42},"approvals":[],"questions":[],"queue":[],"messages":[]}"#)
        case "history-recovery":
            let summary = json(#"{"id":"ses_cursor","title":"整理测试清单","status":"idle","updatedAt":"{{-3500}}","harnessId":"cursor","workspaceId":"latch","mode":"agent"}"#)
            model.sessionId = "ses_cursor"
            model.lostSessions = ["ses_cursor"]
            model.snapshot = patched(model.snapshot) { object in
                object["tasks"] = .array([summary] + object["tasks"]!.array)
                object["catalog"] = patched(object["catalog"]!) { catalog in
                    let cursor = json(#"{"id":"cursor","presetId":"cursor","status":"ready","modes":["agent"],"capabilities":{"models":{"owner":"harness","textRecovery":true},"display":{"label":"Cursor","mark":"cursor"}}}"#)
                    catalog["harnesses"] = .array([cursor] + catalog["harnesses"]!.array.filter { $0["id"].string != "cursor" })
                }
            }
            model.detail = .object([
                "summary": summary, "sync": json(#"{"instanceId":"screens","revision":42}"#),
                "approvals": .array([]), "questions": .array([]), "queue": .array([]),
                "messages": json(#"[{"id":"u","role":"user","text":"先列出还要验证的内容。","createdAt":"{{-90000}}"},{"id":"a","role":"assistant","text":"还要检查重连、重复提交和草稿恢复。","createdAt":"{{-86000}}"}]"#),
                "config": json(#"[{"id":"model","category":"model","name":"模型","currentValue":"auto","options":[{"value":"auto","name":"Auto"}]}]"#)
            ])
        case "history-lost":
            model.sessionId = "ses_lost"; model.lostSessions = ["ses_lost"]
            model.detail = json(#"{"summary":{"id":"ses_lost","title":"拆分 relay 的握手","status":"idle","harnessId":"codex","workspaceId":"latch","mode":"agent","imported":{"from":"codex","mode":"native"}},"sync":{"instanceId":"screens","revision":42},"approvals":[],"questions":[],"queue":[],"messages":[{"id":"l1","role":"user","text":"把握手拆成两步。","imported":true,"createdAt":"{{-90000}}"},{"id":"l2","role":"assistant","text":"拆好了：先验 HMAC，再发证书。","imported":true,"createdAt":"{{-89900}}"}]}"#)
        default: return false
        }
        return true
    }
    /** The canned answers of a listing and a preview. */
    static func history(_ request: PhoneHistoryRead) throws -> NativeJSON {
        if request.path.hasSuffix("/list") {
            return json(#"{"rows":[{"handle":"\#(handles[0])","title":"Web 构建变慢","updatedAt":"{{-3600}}","subdir":"web"},{"handle":"\#(handles[1])","title":"登录页的 token 刷新","updatedAt":"{{-90000}}","subdir":"","importedTaskId":"ses_imported"},{"handle":"\#(handles[2])","title":"拆分 relay 的握手","updatedAt":"{{-260000}}","subdir":"native/ios"}],"otherFolders":2,"scanned":6,"truncated":false}"#)
        }
        if busyPreview { throw PhoneHistoryReadFailure.refused(NativeHostRefusal(status: 409, code: "history-session-busy", message: "这个会话正在别处使用", details: .null)) }
        return json(#"{"previewId":"hp_\#(String(repeating: "d4", count: 16))","title":"Web 构建变慢","model":"gpt-5.5","turns":4,"truncated":true,"messages":[{"role":"user","text":"web 的构建最近慢了一倍，看看为什么。"},{"role":"tool","text":"rg --files web/src","outputHidden":true,"status":"completed"},{"role":"tool","text":"pnpm build --profile","outputHidden":true,"status":"failed"},{"role":"assistant","text":"慢在类型检查：tsconfig 把 dist 也包含进来了。去掉之后构建回到 40 秒左右。"},{"role":"user","text":"那就去掉，再跑一次。"}]}"#)
    }
    static var stagedRows: [PhoneHistoryRow] { PhoneHistory.list(try! history(PhoneHistory.listRead(projectId: "latch", harnessId: "codex")))?.rows ?? [] }
}

/** Several computers: the menu's states, 其他电脑 under 等你处理 and the notification setting. */
extension ScreensStage {
    private static func stageQuestionReminder(_ model: PhoneModel) {
        guard let computer = host("studiohostaaaa", "aaaaaaaaaaaaaaaaaaaaaa", "Mac Studio") else { return }
        model.hosts = [computer]; model.selectedHost = computer
        setQuestionCount(0, model: model)
        Task {
            try? await Task.sleep(for: .seconds(1))
            setQuestionCount(1, model: model)
        }
    }

    private static func setQuestionCount(_ count: Int, model: PhoneModel) {
        guard let computer = model.selectedHost else { return }
        model.snapshot = patched(model.snapshot) { fields in
            fields["tasksComplete"] = .bool(true)
            fields["tasks"] = .array([json(#"{"id":"ses_review","title":"调整并验证原生审阅","status":"running","harnessId":"codex","workspaceId":"latch","pendingQuestions":\#(count)}"#)])
        }
        model.updateQuestionAttention(computer: computer.id)
    }

    static func answerFixtureQuestion(_ fields: [String: NativeJSON], model: PhoneModel) -> Bool {
        guard model.sessionId == workSession,
              fields["answers"]?.array.first?["questionId"].string == "layout",
              !model.detail["questions"].array.isEmpty else { return false }
        model.detail = patched(model.detail) { detail in
            detail["questions"] = .array([])
            detail["summary"] = patched(model.currentSummary) { $0["pendingQuestions"] = .number(0) }
        }
        setQuestionCount(0, model: model)
        return true
    }

    private static func host(_ hostId: String, _ device: String, _ name: String) -> RegisteredHost? {
        let device = #"{"hostId":"\#(hostId)","deviceId":"dev_\#(device)","rootSpki":"AA==","knockKey":"AA==","signedAddressBook":"","bookGeneration":0,"bookHash":"AA=="}"#
        guard let prepared = try? JSONDecoder().decode(PreparedNativeDevice.self, from: Data(device.utf8)) else { return nil }
        return RegisteredHost(name: name, device: prepared, keys: DeviceKeyReference(connectionTag: Data(), verificationTag: Data(), connectionSpki: Data(), verificationSpki: Data()), prepared: false)
    }
    fileprivate static func stageDisconnected(_ model: PhoneModel) {
        model.selectedHost = host("studiohostaaaa", "aaaaaaaaaaaaaaaaaaaaaa", "Mac Studio")
        model.hosts = [model.selectedHost].compactMap { $0 }
        model.lastConfirmed = Date().addingTimeInterval(-120)
        model.connected = false
        model.offline = true
    }
    fileprivate static func stageComputers(_ model: PhoneModel, _ name: String) -> Bool {
        guard ["computers", "computers-settings", "computers-work", "computers-work-list"].contains(name) else { return false }
        // A Host with 待办 puts the 会话 | 待办 switch beside a long computer name and both toolbar actions.
        if name.hasPrefix("computers-work") { model.snapshot = workSnapshot(); model.showWorkItems(name == "computers-work-list") }
        let hosts = [host("studiohostaaaa", "aaaaaaaaaaaaaaaaaaaaaa", "Studio-MacBook-Pro"), host("buildminibbbb", "bbbbbbbbbbbbbbbbbbbbbb", "build-mini"),
                     host("macminicccc", "cccccccccccccccccccccc", "Mac mini"), host("d7k2spoofdddd", "dddddddddddddddddddddd", "build-m\u{0456}ni")].compactMap { $0 }
        model.hosts = hosts; model.selectedHost = hosts.first; model.lastConfirmed = Date()
        let token = model.computerDesk.watch(selected: hosts[0].id, others: hosts.dropFirst().map(\.id))
        let readings = [
            NativeWatchReading(token: token, id: hosts[1].id, state: .online, list: json(#"{"tasks":[{"id":"ses_b1","title":"升级 Node 到 24.22 并跑一遍测试","status":"waiting-approval","updatedAt":"{{-120}}","live":{"lastEventAt":"{{-120}}"}},{"id":"ses_b2","title":"夜间构建要不要清缓存","status":"running","pendingQuestions":1,"updatedAt":"{{-900}}","live":{"lastEventAt":"{{-900}}"}}]}"#), lastSeen: Date()),
            NativeWatchReading(token: token, id: hosts[2].id, state: .offline, list: json(#"{"tasks":[{"id":"ses_c1","title":"a","status":"waiting-approval","updatedAt":"{{-4000}}"},{"id":"ses_c2","title":"b","status":"waiting-approval","updatedAt":"{{-4100}}"},{"id":"ses_c3","title":"c","status":"running","pendingQuestions":2,"updatedAt":"{{-4200}}"}]}"#), lastSeen: Date().addingTimeInterval(-3600)),
            NativeWatchReading(token: token, id: hosts[3].id, state: .wrongHost, list: .null, lastSeen: nil),
        ]
        for reading in readings { _ = model.computerDesk.receive(reading, notifying: false) }
        model.tab = name == "computers-settings" ? .settings : .code
        if name == "computers-settings" { UserDefaults.standard.set(true, forKey: PhoneComputerNotices.key) }
        return true
    }
}

/** Static work-item scenes use the same read adapter and navigation as the product. */
extension ScreensStage {
    private static let workId = "itm_aaaaaaaaaaaaaaaaaaaaaa"
    private static let workPrivate = "itm_bbbbbbbbbbbbbbbbbbbbbb"
    private static let workPost = "pst_aaaaaaaaaaaaaaaaaaaaaa"
    private static let workRun = "turn_1"
    private static let workSession = "ses_review"
    private static let workHead = String(repeating: "a", count: 40)
    private static let prHead = String(repeating: "b", count: 40)
    private static let workLongFile = "native/ios/Sources/LatchNativeCore/ConversationAndWorkItemEvidence/PhoneNativeReviewCoordinates.swift"
    private static var workAsksApproval: Bool { ["work-approval", "work-approval-waiting"].contains(scene) }

    fileprivate static func stageWork(_ model: PhoneModel, _ name: String) -> Bool {
        guard name.hasPrefix("work-") else { return false }
        model.tab = .code
        model.snapshot = workSnapshot()
        model.showWorkItems(true)
        if name == "work-locked" {
            model.verifiedUntil = nil
            model.privateSnapshot.clear()
            model.snapshot = PhoneAgents.withoutPrivate(model.snapshot)
            return true
        }
        if name == "work-list-offline" { model.withdrawDisconnectedWork(); stageDisconnected(model); return true }
        if name == "work-list" || name == "work-empty" { return true }
        model.selectWorkItem(workId)
        guard let source = PhoneWorkPost(workPostValue())?.source else { return true }
        switch name {
        case "work-question", "work-approval", "work-read-only":
            model.setWorkPath([.source(source)])
        case "work-reply":
            model.setWorkPath([.reply(post: workPost, message: "work-reply", source: source)])
        case "work-evidence":
            model.setWorkPath([.evidence(session: workSession)])
        case "work-pr":
            model.setWorkPath([.evidence(session: workSession), .pullRequest(session: workSession, number: 42)])
        case "work-log":
            model.setWorkPath([.checkLog(session: workSession, number: 42, sha: prHead, job: "128")])
        case "work-commit":
            model.setWorkPath([.commit(session: workSession, sha: workHead)])
        case "work-review":
            reviewSelection = PhoneLineSelection(side: .new, start: 13, end: 14, anchor: 13)
            model.setWorkPath([.review(session: workSession, turn: workRun)])
        case "work-review-conversation":
            model.setWorkPath([.session(workSession)])
        case "work-offline":
            model.withdrawDisconnectedWork()
            stageDisconnected(model)
        default: break
        }
        return true
    }

    static func openWorkWindow(_ model: PhoneModel) {
        model.verifiedUntil = .distantFuture
        model.privateSnapshot.clear()
        if let opened = model.privateSnapshot.adopt(workSnapshot(), captured: model.privateSnapshot.epoch, windowOpen: true) {
            model.snapshot = opened
        }
    }

    static func openWorkSession(_ id: String, model: PhoneModel) {
        guard id == workSession else { return }
        model.sessionId = id
        let detail = workSessionDetail()
        if scene == "work-review-conversation" {
            model.detail = patched(detail) { fields in
                fields["questions"] = .array([])
                fields["summary"] = patched(detail["summary"]) { summary in
                    summary["status"] = .string("idle"); summary["pendingQuestions"] = .number(0)
                }
            }
        } else { model.detail = detail }
    }

    private static func workSessionDetail() -> NativeJSON {
        let settled = scene == "work-waiting-settled"
        let questions = workAsksApproval ? [] : [patched(json(#"""
        {"id":"question-work","state":"pending","toolCallId":"pick","prompt":"窄屏的文件列表如何打开？",
         "questions":[{"id":"layout","label":"窄屏文件列表","options":[{"id":"sheet","label":"用弹出列表选择"},{"id":"inline","label":"展开内嵌列表"}]}]}
        """#)) { fields in
            if settled { fields["state"] = .string("answered") }
            if scene == "work-question" {
                fields["canDecline"] = .bool(true)
                fields["nonBlocking"] = .bool(true)
                fields["questions"] = .array((fields["questions"]?.array ?? []).map { entry in
                    patched(entry) { $0["input"] = .string("options") }
                })
            }
            if scene == "work-waiting-large" {
                fields["prompt"] = .string("请决定小屏如何打开文件列表，返回审阅后要保留上次选中位置？")
            }
            if scene == "work-waiting-multiple" {
                fields["questions"] = .array((fields["questions"]?.array ?? []) + [
                    json(#"{"id":"sidebar","label":"宽屏文件栏默认状态","options":[{"id":"shown","label":"展开"},{"id":"hidden","label":"收起"}]}"#),
                ])
            }
        }]
        let approvals = workAsksApproval ? [json(#"""
        {"id":"approval-work","sessionId":"ses_review","risk":"R1","toolName":"apply_patch","reason":"为审阅页新增文件选择器",
         "arguments":"修改 native/ios/App/Review/ReviewView.swift",
         "tool":{"title":"为审阅页新增文件选择器","kind":"edit","locations":["native/ios/App/Review/ReviewView.swift"]}}
        """#)] : []
        return patched(json(#"""
        {"summary":{"id":"ses_review","title":"调整并验证原生审阅","status":"waiting-approval","runId":"turn_1","harnessId":"codex","workspaceId":"latch","pendingQuestions":\#(workAsksApproval || settled ? 0 : 1)},
         "sync":{"instanceId":"screens","revision":42},
         "messages":[
            {"id":"earlier","role":"user","text":"查看已有审阅页面。"},
            {"id":"earlier-reply","role":"assistant","text":"已找到文件栏。"},
            {"id":"work-input","role":"user","text":"修改分屏下的审阅布局，保留过期反馈警告。"},
            {"id":"work-reply","role":"assistant","text":"已定位文件栏占宽。接下来需要明确窄屏下的文件选择方式。"}
         ],"queue":[]}
        """#)) { fields in
            fields["questions"] = .array(questions)
            fields["approvals"] = .array(approvals)
        }
    }

    static func workRead(_ read: PhoneWorkRead) throws -> NativeJSON {
        switch read {
        case let .item(id) where scene.hasPrefix("work-list") && id != workId:
            guard let item = workSnapshot()["items"].array.first(where: { $0["id"].string == id }) else { throw PhoneWorkReadFailure.itemMissing }
            return .object(["item": patched(item) { $0["prompt"] = .string("") }])
        case let .posts(id, _) where scene.hasPrefix("work-list") && id != workId:
            return .object(["posts": .array([]), "revision": .number(0)])
        case .item: return .object(["item": workItemValue()])
        case let .proposal(id):
            if scene == "project-desk-proposal" { return .object(["proposal": projectDeskProposal]) }
            return .object(["proposal": json(#"""
            {"id":"\#(id)","kind":"todo","from":{"sessionId":"\#(workSession)"},"revision":1,"createdAt":"{{-300}}","updatedAt":"{{-300}}",
             "entries":[{"index":0,"state":"pending","title":"补齐看板列切换的动效验证","prompt":"在真机和模拟器上验证列表视图与看板列视图切换时的滚动位置和焦点保持。","hasPrompt":true,"projectId":"latch","tags":["iOS","看板"]}]}
            """#)])
        case .posts: return .object(["posts": .array([workPostValue()]), "revision": .number(2)])
        case .post: return .object(["post": workPostValue()])
        case let .decisionSource(id):
            guard id == workSession else { throw NativeFailure.invalidRecord }
            return workSessionDetail()
        case .reply:
            return .object(["turn": workTurn(), "messageId": .string("work-reply"), "text": .string("""
                已定位文件栏占宽。窄屏应先保留差异的阅读空间，让文件从列表里挑选。

                ## 验收
                - 在 iPad 分屏下仍能读到警告和行级反馈。
                - 在加大字后，文件路径与操作可以换行。
                - 提交差异、PR 检查与本次会话保持关联。
                """)])
        case .delivery:
            return .object(["entries": .array([.object(["sessionId": .string(workSession), "observedAt": json(#""{{-600}}""#),
                "prObservedAt": json(#""{{-600}}""#), "state": .object(["head": .string(workHead)]), "pr": workPR()])])])
        case let .commit(_, sha, file):
            if let file {
                return json(#"{"sha":"\#(sha)","file":{"path":"\#(file)","status":"M","add":2,"del":1},"hunks":[{"lines":[{"kind":"remove","oldLine":13,"text":"if wide { fileList }"},{"kind":"add","newLine":13,"text":"if let width = fileColumnWidth { fileList.frame(width: width) }"}]}]}"#)
            }
            return json(#"{"sha":"\#(sha)","files":[{"path":"\#(workLongFile)","status":"M","add":12,"del":4},{"path":"docs/HARNESSES.md","status":"M","add":2,"del":0}],"totals":{"files":2,"add":14,"del":4}}"#)
        case .pullRequest: return workPR()
        case .checkLog:
            return .object(["name": .string("native-simulator"), "truncated": .bool(true), "text": .string("""
                [验证 iPad 布局]
                失败：分屏时反馈警告无法完整显示。
                [上传截图]
                已保存失败场景的截图。
                """)])
        }
    }

    static func projectReading(_ paragraphs: Int) -> NativeJSON {
        var rows: [NativeJSON] = []
        for n in 1...18 {
            rows.append(.object(["id": .string("ask-\(n)"), "role": .string("user"),
                                 "text": .string("第 \(n) 轮，跨端接力的测试进展怎么样？")]))
            rows.append(.object(["id": .string("reply-\(n)"), "role": .string("assistant"),
                                 "text": .string("已在电脑和手机两端核对会话。恢复连接后，之前的消息与任务记录都还在。")]))
        }
        let text = (0..<paragraphs).map { "第 \($0 + 1) 项已核对。切换设备后仍能继续查看之前的记录。" }.joined(separator: "\n\n")
        rows.append(.object(["id": .string("review"), "role": .string("assistant"),
                             "text": .string("正在核对剩余用例。\n\n" + text)]))
        return patched(projectDeskDetail) { $0["messages"] = .array(rows) }
    }

    static var projectDeskDetail: NativeJSON {
        if scene == "project-desk-pending" || scene == "project-desk-pending-review" {
            return json(#"""
            {"projectId":"latch","revision":4,"milestone":1,"coordinator":{"agentId":"\#(review)","name":"研发统筹",
             "startPending":true,"sharePersonalMemory":false,"dispatchMode":"always","canDispatch":true},"memoryCount":0,
             "goal":"交付断线可恢复的跨设备工作台","messages":[],"memories":[],"history":[]}
            """#)
        }
        if scene == "project-desk-empty" {
            return json(#"{"projectId":"latch","revision":0,"milestone":0,"memoryCount":0,"messages":[],"memories":[],"history":[]}"#)
        }
        let base = json(#"""
        {"projectId":"latch","revision":4,"milestone":1,"coordinator":{"agentId":"\#(review)","name":"研发统筹","sessionId":"project-lead",
          "harnessId":"standard","status":"\#(scene == "project-desk-running" ? "running" : "idle")","runId":"demo-run","sharePersonalMemory":false,"dispatchMode":"\#(["project-desk-dispatch", "project-desk-offline"].contains(scene) ? "defaults" : "always")","canDispatch":true},
         "memoryCount":1,"memories":[{"id":"728ed532-3d8e-4564-bdcc-be2e4d7acccb","text":"流式消息在恢复连接后沿用原消息 ID"}],
         "goal":"交付断线可恢复的跨设备工作台","history":[],"messages":[
          {"id":"project-request","role":"user","text":"回顾项目进度，告诉我下一步需要确认什么。"},
          {"id":"project-reply","role":"assistant","text":"有 1 项需要你确认。建议先核对离线重试的用例，避免断线时重复写入。\n\n草稿恢复还在验证。跨端接力的记录已整理，等你验收。"}]}
        """#)
        guard scene == "project-desk-result" else { return base }
        return patched(base) { row in
            row["messages"] = json(#"""
            [{"id":"ask","role":"user","text":"整理跨端接力的验收记录，交回结果。"},
             {"id":"result","role":"user","text":"电脑和手机的接力记录已整理。离线重试仍需你确认。","outside":true,"returnedSessionId":"project-done"},
             {"id":"preview","role":"assistant","text":"还可以查看这项待办。#itm_cccccccccccccccccccccc"}]
            """#)
        }
    }

    private static var projectDeskProposal: NativeJSON {
        json(#"""
        {"id":"wpp_dddddddddddddddddddddd","kind":"todo","from":{"sessionId":"project-live"},"revision":1,"createdAt":"{{-300}}","updatedAt":"{{-300}}",
         "entries":[{"index":0,"state":"pending","title":"其他目录","prompt":"保留未决","hasPrompt":true,"projectId":"site"},
                    {"index":1,"state":"pending","title":"核对离线重试","prompt":"断网后重新连接，确认原任务只收到一次请求。","hasPrompt":true,"projectId":"latch"},
                    {"index":2,"state":"pending","title":"记录草稿恢复时间","prompt":"切回项目检查输入框中的原文与光标位置。","hasPrompt":true,"projectId":"latch"}]}
        """#)
    }

    private static func projectDeskSnapshot(_ base: NativeJSON) -> NativeJSON {
        patched(base) { object in
            object["hostName"] = .string("Mac Studio")
            var catalog = base["catalog"].object, features = base["catalog"]["features"].object
            for key in ["projectCoordinators", "workItems", "workItemTurns", "fileTree", "workProposals"] { features[key] = .bool(true) }
            if scene == "project-desk-proposal" { object["workProposals"] = .array([projectDeskProposal]) }
            catalog["features"] = .object(features)
            catalog["workspaces"] = .array([scene == "project-desk-unavailable"
                ? json(#"{"id":"latch","name":"星图工作台","path":"/work/latch","unavailable":"找不到项目文件夹"}"#)
                : json(#"{"id":"latch","name":"星图工作台","path":"/work/latch"}"#)])
            object["catalog"] = .object(catalog)
            object["tasksComplete"] = .bool(true)
            object["customAgents"] = .array(base["customAgents"].array.map { role in
                if role["id"].string != review { return role }
                return patched(role) { row in
                    row["name"] = .string("研发统筹")
                    row["canDispatchCode"] = .bool(true)
                }
            })
            if scene == "project-desk-offline" {
                object["customAgents"] = .array(base["customAgents"].array.map { role in
                    patched(role) { $0["available"] = .bool(false) }
                })
                object.removeValue(forKey: "generalAgent")
            }
            if scene != "project-desk-empty" {
                object["projectCoordinators"] = .array([patched(projectDeskDetail) { row in
                    for key in ["messages", "goal", "history", "memories"] { row.removeValue(forKey: key) }
                }])
            }
            object["tasks"] = json(#"""
            [{"id":"project-write","title":"补齐离线重试的回归用例","status":"waiting-approval","harnessId":"standard","workspaceId":"latch","updatedAt":"{{-90}}","board":{"card":true,"group":"attention","reason":"approval"}},
             {"id":"project-live","title":"核对任务切换时的草稿恢复","status":"running","harnessId":"standard","workspaceId":"latch","updatedAt":"{{-60}}","board":{"card":true,"group":"running"}},
             {"id":"project-done","title":"整理跨端接力的验收记录","status":"idle","harnessId":"standard","workspaceId":"latch","updatedAt":"{{-360}}","board":{"card":true,"group":"deliver"}}]
            """#)
            object["items"] = .array([json(#"{"id":"itm_cccccccccccccccccccccc","title":"校对多设备切换的提示文案","projectId":"latch","sessionIds":[],"revision":1,"updatedAt":"{{-900}}","board":{"group":"todo"}}"#)])
        }
    }

    private static func workSnapshot() -> NativeJSON {
        patched(snapshot()) { object in
            var catalog = object["catalog"]!.object, features = catalog["features"]!.object
            for key in ["workItems", "workItemTurns", "workItemCreateReceipt", "workProposals", "changes", "reviewNotes", "gitDelivery"] { features[key] = .bool(true) }
            catalog["features"] = .object(features); object["catalog"] = .object(catalog)
            if ["work-waiting", "work-waiting-large"].contains(scene) {
                object["agentChats"] = patched(object["agentChats"]!) { chats in
                    chats[daily] = .object(["state": .string("ready"), "sessionId": .string("ses_daily")])
                }
            }
            let item = patched(workItemValue()) { $0.removeValue(forKey: "prompt") }
            let todo = json(#"{"id":"itm_cccccccccccccccccccccc","title":"整理连接说明","projectId":"site","sessionIds":[],"revision":1,"updatedAt":"{{-900}}","board":{"group":"todo"}}"#)
            var items = [
                item,
                json(#"{"id":"\#(workPrivate)","title":"升级通知与内部发布检查","private":true,"projectId":"latch","sessionIds":[],"revision":1,"updatedAt":"{{-300}}","board":{"group":"running"}}"#),
                scene.hasPrefix("work-list") ? patched(todo) { fields in
                    fields["priority"] = .string("low")
                    fields["tags"] = .array([.string("文档")])
                } : todo,
            ]
            if scene.hasPrefix("work-list") {
                items += [
                    json(#"{"id":"itm_dddddddddddddddddddddd","title":"更新官网的手机端截图","projectId":"site","sessionIds":["ses_site"],"revision":2,"createdAt":"{{-86400}}","updatedAt":"{{-600}}","board":{"group":"deliver"},"note":"浅色和深色两套截图已就绪。"}"#),
                    json(#"{"id":"itm_eeeeeeeeeeeeeeeeeeeeee","title":"核对新版本的发布说明","projectId":"latch","sessionIds":[],"revision":2,"createdAt":"{{-172800}}","updatedAt":"{{-7200}}","closedAt":"{{-7200}}","board":{"group":"done"}}"#),
                ]
            }
            if scene.hasPrefix("work-list") {
                object["workProposals"] = .array([json(#"""
                {"id":"wpp_aaaaaaaaaaaaaaaaaaaaaa","kind":"todo","from":{"sessionId":"\#(workSession)"},"revision":1,"createdAt":"{{-240}}","updatedAt":"{{-240}}",
                 "entries":[{"index":0,"state":"pending","title":"补齐看板列切换的动效验证","hasPrompt":true,"projectId":"latch","tags":["iOS","看板"]}]}
                """#)])
            }
            object["items"] = .array(scene == "work-empty" ? [] : items)
            object["tasks"] = .array(object["tasks"]!.array.map { task in
                if scene == "work-empty" {
                    return patched(task) { $0.removeValue(forKey: "board") }
                }
                if scene.hasPrefix("work-list"), task["id"].string == "ses_site" {
                    return patched(task) { $0["itemId"] = .string("itm_dddddddddddddddddddddd") }
                }
                if scene.hasPrefix("work-list"), task["id"].string == "ses_run" {
                    return patched(task) { fields in
                        fields["board"] = .object(["group": .string("running"), "card": .bool(true)])
                        fields["priority"] = .string("high")
                        fields["branch"] = .string("feat/ios-board")
                    }
                }
                guard task["id"].string == workSession else { return task }
                return patched(task) { fields in
                    fields["itemId"] = .string(workId)
                    fields["title"] = .string("调整并验证原生审阅")
                    let reviewing = ["work-review", "work-review-conversation"].contains(scene)
                    fields["status"] = .string(reviewing ? "idle" : "waiting-approval")
                    fields["runId"] = .string(workRun)
                    fields["pendingQuestions"] = .number(reviewing || workAsksApproval ? 0 : 1)
                }
            })
            if ["work-read-only", "work-waiting-read-only"].contains(scene) {
                var device = object["device"]!.object; device["scopes"] = .array([.string("view")]); device["dataScope"] = .string("work")
                object["device"] = .object(device)
            }
        }
    }

    private static func workItemValue() -> NativeJSON {
        let group = switch scene { case "work-running": "running"; case "work-evidence", "work-pr", "work-commit", "work-review", "work-review-conversation": "deliver"; default: "attention" }
        let reason = switch scene { case "work-failed": "failed"; case "work-unknown": "unknown"; default: workAsksApproval ? "approval" : "question" }
        let board = group == "attention" ? json(#"{"group":"attention","reason":"\#(reason)","postId":"\#(workPost)"}"#) : .object(["group": .string(group)])
        return patched(json(#"""
        {"id":"\#(workId)","title":"让 iPad 分屏里的改动更好读","projectId":"latch","sessionIds":["\#(workSession)"],
          "revision":2,"threadRevision":2,"updatedAt":"{{-150}}",
          "prompt":"窄屏时保留差异宽度。检查横竖屏、分屏以及较大的字体，并完整显示过期反馈警告。"}
        """#)) { fields in
            fields["board"] = board
            if scene.hasPrefix("work-list") {
                fields["tags"] = .array([.string("iPad"), .string("审阅"), .string("无障碍")])
                fields["priority"] = .string("high")
                fields["hasPrompt"] = .bool(true)
                fields["note"] = .string("先确认窄屏时的文件选择方式。")
            }
        }
    }

    private static func workTurn() -> NativeJSON {
        .object(["sessionId": .string(workSession), "userMessageId": .string("work-input"), "runId": .string(workRun)])
    }

    private static func workPostValue() -> NativeJSON {
        let approval = workAsksApproval
        return patched(json(#"""
        {"id":"\#(workPost)","at":"{{-150}}","text":"修改分屏下的审阅布局，保留过期反馈警告。",
         "delivery":{"sessionId":"\#(workSession)","state":"sent"},
         "attention":{"reason":"\#(approval ? "approval" : "question")","decisionId":"\#(approval ? "approval-work" : "question-work")"},
         "reply":{"messageId":"work-reply","text":"已定位文件栏占宽。接下来需要明确窄屏下的文件选择方式。","more":true}}
        """#)) { fields in
            fields["turn"] = workTurn()
            if scene == "work-unknown" || scene == "work-failed" {
                let unknown = scene == "work-unknown"
                fields["delivery"] = .object(["state": .string(unknown ? "unknown" : "failed"), "sessionId": .string(workSession),
                    "reason": .string(unknown ? "没有确认送达。" : "会话正在运行，发言没有送达。")])
                fields["turn"] = nil; fields["reply"] = nil
                fields["attention"] = .object(["reason": .string(unknown ? "unknown" : "failed")])
            }
        }
    }

    private static func workPR() -> NativeJSON {
        json(#"""
        {"pr":{"number":42,"title":"让 iPad 分屏审阅保持足够宽度","state":"open","draft":false,
               "url":"https://example.invalid/acme/latch/pull/42","headSha":"\#(prHead)","reviewDecision":"changes-requested"},
         "checks":[{"name":"native-simulator","state":"fail","job":"128"},{"name":"types","state":"pass"},{"name":"screenshots","state":"pending"}],
         "discussion":[{"kind":"line","review":"commented","author":"审阅者","path":"\#(workLongFile)","line":31,"body":"请保留长路径的完整内容，并在分屏下复核。"}],"discussionCapped":true}
        """#)
    }
}

extension ScreensStage {
    /** 额度与用量 opened from 设置: Harnesses in every state the sheet draws, and a canned 用量 for each period and grouping. */
    fileprivate static func stageUsage(_ model: PhoneModel, base: NativeJSON, tab: UsageTab, staleAntigravity: Bool = false) {
        model.tab = .settings
        usageTab = tab
        func own(_ id: String, _ label: String, quota: Bool = true, _ extra: String = "") -> String {
            #"{"id":"\#(id)","status":"ready","modes":["agent"],"capabilities":{"display":{"label":"\#(label)","mark":"\#(id)"},"models":{"owner":"harness"\#(quota ? #","quota":true"# : "")}}\#(extra)}"#
        }
        let harnesses = "[" + [
            #"{"id":"standard","status":"ready","modes":["agent","chat"],"capabilities":{"display":{"label":"Latch","mark":"latch"},"models":{"owner":"latch"}}}"#,
            own("claude-agent", "Claude Agent", #","quota":{"plan":"max","account":"n•••@f•••.com","state":"near","observedAt":"{{-120}}","windows":[{"kind":"five-hour","usedPercent":18,"resetsAt":"{{9000}}"},{"kind":"weekly","usedPercent":22,"resetsAt":"{{410000}}"},{"kind":"weekly-opus","usedPercent":84,"resetsAt":"{{410000}}"}]}"#),
            own("codex", "Codex", #","quota":{"plan":"pro","account":"l•••@e•••.com","state":"ok","observedAt":"{{-300}}","windows":[{"kind":"five-hour","usedPercent":12,"resetsAt":"{{14400}}"},{"kind":"weekly","usedPercent":61,"resetsAt":"{{432000}}"}]}"#),
            own("antigravity", "Antigravity", #","quota":{"state":"limited","observedAt":"{{\#(staleAntigravity ? -2400 : -600)}}","windows":[{"kind":"rolling","group":"gemini","windowMinutes":300,"usedPercent":12,"resetsAt":"{{12000}}"},{"kind":"rolling","group":"claude-gpt","windowMinutes":300,"usedPercent":100,"resetsAt":"{{3000}}"}]}"#),
            own("grok", "Grok Build", #","quotaRead":{"running":true}"#),
            own("dsh", "DeepSeek Harness", #","quotaRead":{"failed":{"at":"{{-60}}","reason":"no-key"}}"#),
            own("pi", "pi", quota: false), own("opencode", "OpenCode", quota: false),
        ].joined(separator: ",") + "]"
        model.snapshot = patched(base) { object in
            var catalog = object["catalog"]!.object, features = catalog["features"]!.object
            features["modelUsage"] = .bool(true)
            catalog["features"] = .object(features)
            catalog["harnesses"] = json(harnesses)
            object["catalog"] = .object(catalog)
        }
    }

    /** What the Host would answer for `POST /link/api/usage`, the same shape for every period and grouping. */
    static func usage(period: String, group: String) throws -> NativeJSON {
        guard PhoneUsage.periods.contains(period), PhoneUsage.groups.contains(group) else { throw NativeFailure.invalidRecord }
        let hourly = period == "1", count = hourly ? 24 : Int(period) ?? 30
        var calendar = Calendar(identifier: .gregorian); calendar.timeZone = .current
        let end = hourly ? calendar.dateInterval(of: .hour, for: Date())!.start : calendar.startOfDay(for: Date())
        let buckets = (0..<count).map { index in
            stamp.string(from: calendar.date(byAdding: hourly ? .hour : .day, value: index - count + 1, to: end)!)
        }
        let series = (0..<count).map { index -> NativeJSON in
            // A working week's rhythm: quiet nights and weekends, a busier middle.
            let wave = 0.55 + 0.45 * sin(Double(index) * (hourly ? 0.26 : 0.9)) + Double((index * 37) % 11) / 30
            let input = Int(wave * (hourly ? 90_000 : 1_800_000)), output = input / 9
            return .object(["bucket": .number(Double(index)), "by": .string("own"), "harness": .string("codex"), "requests": .number(0), "turns": .number(3),
                "measured": .number(3), "inputTokens": .number(Double(input)), "outputTokens": .number(Double(output)),
                "cacheReadTokens": .number(Double(input) * 0.62), "cacheBase": .number(Double(input))])
        }
        let scale = Double(count) / (hourly ? 24 : 7)
        func row(_ fields: String, _ input: Double, _ output: Double, turns: Int, requests: Int = 0, cost: String = "[]") -> String {
            #"{"by":"own",\#(fields),"requests":\#(requests),"turns":\#(turns),"failed":0,"fallbacks":0,"measured":\#(turns + requests),"usage":{"inputTokens":\#(Int(input * scale)),"outputTokens":\#(Int(output * scale))},"partial":{"cacheReadTokens":false,"cacheWriteTokens":false,"reasoningTokens":false},"cost":\#(cost),"uncosted":0}"#
        }
        let rows: [String] = switch group {
        case "harness": [
            row(#""harness":"codex""#, 6_200_000, 610_000, turns: 84, cost: #"[{"currency":"USD","micros":\#(Int(18_400_000 * scale)),"estimated":true}]"#),
            row(#""harness":"claude-agent""#, 4_100_000, 380_000, turns: 51),
            row(#""harness":"standard""#, 820_000, 96_000, turns: 0, requests: 140, cost: #"[{"currency":"CNY","micros":\#(Int(3_260_000 * scale))}]"#),
        ]
        case "model": [
            row(#""harness":"codex","model":"gpt-5.5""#, 6_200_000, 610_000, turns: 84, cost: #"[{"currency":"USD","micros":\#(Int(18_400_000 * scale)),"estimated":true}]"#),
            row(#""harness":"claude-agent","model":"claude-opus-5-5""#, 4_100_000, 380_000, turns: 51),
            row(#""providerId":"deepseek","model":"deepseek-chat","harness":"standard""#, 820_000, 96_000, turns: 0, requests: 140, cost: #"[{"currency":"CNY","micros":\#(Int(3_260_000 * scale))}]"#),
        ]
        default: [
            row(#""projectId":"latch""#, 8_300_000, 790_000, turns: 112),
            row(#""projectId":"site""#, 2_000_000, 210_000, turns: 23),
            row(#""projectId":"default""#, 820_000, 86_000, turns: 0, requests: 140),
        ]
        }
        return patched(json("{\"rows\":[" + rows.joined(separator: ",") + "]}")) { fields in
            fields["period"] = .string(period); fields["group"] = .string(group); fields["by"] = .string("all")
            fields["timeZone"] = .string(TimeZone.current.identifier)
            fields["buckets"] = .array(buckets.map(NativeJSON.string)); fields["series"] = .array(series)
            fields["truncated"] = .bool(false)
        }
    }
}
