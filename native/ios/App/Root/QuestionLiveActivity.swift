import ActivityKit
import LatchNativeCore
import SwiftUI

/** A single public companion indicator; matching sessions and decisions stay in the app. */
@MainActor final class QuestionLiveActivity: ObservableObject {
    static let shared = QuestionLiveActivity()
    typealias Live = Activity<LatchQuestionAttributes>
    private var requestedKey: String?
    private var ending = Set<String>()
    private var updating: String?
    /** Avoids re-sealing the same title with a fresh random nonce on every reconcile. */
    private var cachedSealedTitle: (plain: String, sealed: String)?
    /** Last running sessions seen on this computer so we can show a 45s terminal summary when a run finishes or fails. */
    private var lastRunningDetails: [PhoneRunningSession] = []
    private var lastRunningComputer: String?

    /** True when a local companion Live Activity (not an APNs-driven push activity) is currently live. */
    var hasActiveCompanionActivity: Bool {
        let enabled = (UserDefaults.standard.object(forKey: PhoneQuestionReminders.enabledKey) as? Bool) ?? true
        guard enabled, ActivityAuthorizationInfo().areActivitiesEnabled else { return false }
        let hasRemotePush = Live.activities.contains { $0.attributes.route != nil && !ending.contains($0.id) }
        guard !hasRemotePush else { return false }
        return Live.activities.contains { $0.attributes.route == nil && !ending.contains($0.id) }
    }

    func reconcile(
        _ attention: PhoneQuestionAttention?,
        snapshot: NativeJSON,
        detailPlan: PhonePlanProgress?,
        enabled: Bool,
        allowUpdate: Bool,
        allowEnd: Bool,
        onSettled: ((String, String) -> Void)? = nil
    ) {
        let permitted = enabled && ActivityAuthorizationInfo().areActivitiesEnabled
        if !enabled {
            cachedSealedTitle = nil
            lastRunningDetails = []
            ApprovalSessionPreview.removeCompanionKey()
        }
        // The model withdraws its data while suspended. The last reminder goes stale on its own.
        guard allowUpdate || !permitted else { return }
        let activities = Live.activities.filter { $0.attributes.route == nil && !ending.contains($0.id) }
        let hasRemotePushActivity = Live.activities.contains { $0.attributes.route != nil && !ending.contains($0.id) }
        let phase: String? = {
            guard permitted, !hasRemotePushActivity, let attention else { return nil }
            if !attention.entries.isEmpty { return "question" }
            if !attention.approvalSessions.isEmpty { return "approval" }
            if !attention.runningSessions.isEmpty { return "running" }
            return nil
        }()
        if let attention, !attention.runningDetails.isEmpty {
            lastRunningDetails = attention.runningDetails
            lastRunningComputer = attention.computer
        }
        guard let attention, let phase else {
            guard allowEnd || !permitted else { return }
            let terminal = permitted && !hasRemotePushActivity && !activities.isEmpty
                ? PhoneQuestionAttention.terminalOutcome(for: lastRunningDetails, in: snapshot)
                : nil
            let settledComputer = lastRunningComputer
            lastRunningDetails = []
            lastRunningComputer = nil
            requestedKey = nil
            if let terminal, let primary = activities.first {
                for extra in activities.dropFirst() { end(extra) }
                if let settledComputer { onSettled?(settledComputer, terminal.session) }
                var finalState = LatchQuestionAttributes.ContentState(companionPhase: terminal.kind.rawValue)
                finalState.runningAgent = terminal.presetAgent
                finalState.terminalReason = terminal.reason
                finalState.terminalDurationSeconds = terminal.durationSeconds
                if !terminal.isPrivate, let title = terminal.publicTitle {
                    finalState.companionSession = sealedTitle(for: title)
                }
                // Let SpringBoard show the finish/failure summary for 45 seconds and auto-dismiss with zero app wakeups.
                endWithSummary(primary, state: finalState, lingerSeconds: 45)
                cachedSealedTitle = nil
                return
            }
            cachedSealedTitle = nil
            for activity in activities { end(activity) }
            return
        }
        let targetKey = "\(attention.computer):\(phase):\(attention.runningSessions.count):\(attention.approvalSessions.count):\(attention.entries.count)"
        let state = buildState(attention: attention, phase: phase, detailPlan: detailPlan)
        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(120))
        if let existing = activities.first {
            for extra in activities.dropFirst() { end(extra) }
            requestedKey = targetKey
            let id = existing.id
            let needsRefresh = shouldUpdate(existing: existing.content.state, next: state)
                || (existing.content.staleDate?.timeIntervalSinceNow ?? 0) < 60
            if needsRefresh, updating != id {
                updating = id
                Task {
                    await Self.refresh(id: id, content: content)
                    if updating == id { updating = nil }
                }
            }
        } else if requestedKey != targetKey {
            // A person may have dismissed it. Let the same uninterrupted state stay dismissed until it changes.
            let attributes = LatchQuestionAttributes(approval: phase == "approval" ? true : nil)
            if (try? Live.request(attributes: attributes, content: content, pushType: nil)) != nil {
                requestedKey = targetKey
            }
        }
    }

    /**
     * Transitions an active companion Live Activity to its 45-second terminal summary card ("已完成 / 执行失败")
     * when a running session settles during the 30s background hold, without waiting for the App to return to foreground.
     */
    func reconcileBackground(
        computer: String,
        snapshot: NativeJSON,
        hostClockOffset: TimeInterval,
        onSettled: ((String, String) -> Void)? = nil
    ) {
        let enabled = (UserDefaults.standard.object(forKey: PhoneQuestionReminders.enabledKey) as? Bool) ?? true
        guard enabled, ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        let activities = Live.activities.filter { $0.attributes.route == nil && !ending.contains($0.id) }
        let hasRemotePushActivity = Live.activities.contains { $0.attributes.route != nil && !ending.contains($0.id) }
        guard !hasRemotePushActivity, !activities.isEmpty else { return }
        let liveAttention = PhoneQuestionAttention(computer: computer, snapshot: snapshot, hostClockOffset: hostClockOffset)
        reconcile(
            liveAttention,
            snapshot: snapshot,
            detailPlan: nil,
            enabled: true,
            allowUpdate: true,
            allowEnd: true,
            onSettled: onSettled
        )
    }

    private func buildState(
        attention: PhoneQuestionAttention,
        phase: String,
        detailPlan: PhonePlanProgress?
    ) -> LatchQuestionAttributes.ContentState {
        var state = LatchQuestionAttributes.ContentState(companionPhase: phase)
        if !attention.runningSessions.isEmpty {
            state.runningCount = min(attention.runningSessions.count, 999)
        }
        if !attention.approvalSessions.isEmpty {
            state.approvalCount = min(attention.approvalSessions.count, 999)
        }
        if !attention.entries.isEmpty {
            state.questionCount = min(attention.entries.count, 999)
        }
        if attention.runningDetails.count == 1, let single = attention.runningDetails.first {
            state.runningActivity = single.activity.rawValue
            state.runningStartedAt = single.startedAt
            state.runningAgent = single.presetAgent
            if let detailPlan {
                state.runningPlanDone = detailPlan.done
                state.runningPlanTotal = detailPlan.total
            }
            if !single.isPrivate, let title = single.publicTitle {
                state.companionSession = sealedTitle(for: title)
            } else {
                cachedSealedTitle = nil
            }
        } else if attention.runningDetails.count > 1 {
            cachedSealedTitle = nil
            let b = attention.runningBreakdown
            if b.starting > 0 { state.runningStartingCount = min(b.starting, 999) }
            if b.model > 0 { state.runningModelCount = min(b.model, 999) }
            if b.command > 0 { state.runningCommandCount = min(b.command, 999) }
            if b.tool > 0 { state.runningToolCount = min(b.tool, 999) }
            if b.queued > 0 { state.runningQueuedCount = min(b.queued, 999) }
            if b.silent > 0 { state.runningSilentCount = min(b.silent, 999) }
            state.runningStartedAt = attention.runningDetails.compactMap(\.startedAt).min()
        } else {
            cachedSealedTitle = nil
        }
        return state
    }

    private func sealedTitle(for plain: String) -> String? {
        if let cached = cachedSealedTitle, cached.plain == plain { return cached.sealed }
        guard let sealed = ApprovalSessionPreview.sealCompanionTitle(plain) else { return nil }
        cachedSealedTitle = (plain, sealed)
        return sealed
    }

    private func shouldUpdate(
        existing: LatchQuestionAttributes.ContentState,
        next: LatchQuestionAttributes.ContentState
    ) -> Bool {
        var lhs = existing, rhs = next
        lhs.runningStartedAt = nil
        rhs.runningStartedAt = nil
        if lhs != rhs { return true }
        switch (existing.runningStartedAt, next.runningStartedAt) {
        case (nil, nil): return false
        case let (a?, b?): return abs(a.timeIntervalSince(b)) >= 5
        default: return true
        }
    }

    private func end(_ activity: Live) {
        let id = activity.id
        ending.insert(id)
        Task {
            await Self.finish(id: id)
            ending.remove(id)
        }
    }
    private func endWithSummary(_ activity: Live, state: LatchQuestionAttributes.ContentState, lingerSeconds: TimeInterval) {
        let id = activity.id
        ending.insert(id)
        let content = ActivityContent(state: state, staleDate: nil)
        let dismissal = Date().addingTimeInterval(lingerSeconds)
        Task {
            await Self.finishWithContent(id: id, content: content, dismissAt: dismissal)
            ending.remove(id)
        }
    }
    private nonisolated static func refresh(id: String, content: ActivityContent<LatchQuestionAttributes.ContentState>) async {
        await Live.activities.first { $0.id == id }?.update(content)
    }
    private nonisolated static func finish(id: String) async {
        await Live.activities.first { $0.id == id }?.end(nil, dismissalPolicy: .immediate)
    }
    private nonisolated static func finishWithContent(
        id: String, content: ActivityContent<LatchQuestionAttributes.ContentState>, dismissAt: Date
    ) async {
        await Live.activities.first { $0.id == id }?.end(content, dismissalPolicy: .after(dismissAt))
    }
}

struct QuestionLiveActivityObserver: ViewModifier {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.scenePhase) private var phase
    @AppStorage(PhoneQuestionReminders.enabledKey) private var enabled = true
    @ObservedObject private var activity = QuestionLiveActivity.shared

    private var singleRunningPlan: PhonePlanProgress? {
        guard let attention = model.questionAttention,
              attention.runningDetails.count == 1,
              let single = attention.runningDetails.first else { return nil }
        return PhoneQuestionAttention.planProgress(from: model.detail, matching: single.session)
    }

    func body(content: Content) -> some View {
        content
            .onChange(of: model.questionAttention, initial: true) { _, _ in sync() }
            .onChange(of: singleRunningPlan) { _, _ in sync() }
            .onChange(of: phase) { previous, next in handlePhaseChange(from: previous, to: next) }
            .onChange(of: enabled) { _, _ in sync() }
            .task(id: model.questionAttention != nil && enabled && phase == .active) {
                guard model.questionAttention != nil, enabled, phase == .active else { return }
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(50))
                    guard !Task.isCancelled else { return }
                    sync()
                }
            }
    }
    private func handlePhaseChange(from previous: ScenePhase, to next: ScenePhase) {
        // Flush one final fresh snapshot right as the app becomes inactive (e.g. locking the screen), without ending it if data withdraws on lock.
        let allowUpdate = next == .active || (previous == .active && next == .inactive)
        sync(allowUpdate: allowUpdate, allowEnd: next == .active)
    }
    private func sync(allowUpdate: Bool? = nil, allowEnd: Bool? = nil) {
        #if LATCH_SCREENS
        if model.staged { return }
        #endif
        activity.reconcile(
            model.questionAttention,
            snapshot: model.snapshot,
            detailPlan: singleRunningPlan,
            enabled: enabled,
            allowUpdate: allowUpdate ?? (phase == .active),
            allowEnd: allowEnd ?? (phase == .active),
            onSettled: { computer, session in model.noteSettledSession(computer: computer, session: session) }
        )
    }
}
