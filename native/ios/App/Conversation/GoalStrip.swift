import LatchNativeCore
import SwiftUI

/** The goal the session's Harness goes on working towards: one line over the queue, with the Harness's own commands for it. */
struct GoalStrip: View {
    @EnvironmentObject private var model: PhoneModel
    let goal: PhoneSessionGoal
    let sessionId: String
    let canSend: Bool
    @State private var showing = false

    private var mark: (words: String, tint: Color?) {
        switch goal.status {
        case .active: ("进行中", nil)
        case .paused: ("已暂停", nil)
        case .blocked: ("需要你", PhoneTheme.amber)
        case .limited: ("已达上限", PhoneTheme.amber)
        case .complete: ("已完成", PhoneTheme.green)
        }
    }
    private var ready: Bool {
        canSend && model.canRun && model.hasContentWindow && model.transportReady && !model.detailCached
            && !model.busy && model.pending.isEmpty && !model.stoppingCurrent
            && model.sessionId == sessionId && model.detail["summary"]["id"].string == sessionId
    }

    var body: some View {
        let mark = mark
        HStack(spacing: 0) {
            Button { showing = true } label: {
                HStack(spacing: 6) {
                    Image(systemName: "target").font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
                    // The Harness's words are untrusted: hidden characters are drawn, never obeyed.
                    Text(PhoneConversation.visible(goal.line)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                        .lineLimit(1).truncationMode(.tail)
                    Spacer(minLength: 4)
                    Text(mark.words).phoneMark(mark.tint).fixedSize()
                }
                .padding(.leading, 12).padding(.trailing, goal.actions.isEmpty || !model.canRun ? 12 : 4)
                .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(PhonePressStyle(scale: 0.99))
            .accessibilityLabel("目标，\(mark.words)，" + PhoneConversation.visible(goal.line))
            .accessibilityHint("查看完整目标")
            .accessibilityIdentifier("goal.details")
            .popover(isPresented: $showing) { details.presentationCompactAdaptation(.popover) }
            if model.canRun {
                ForEach(goal.actions) { action in
                    let look = Self.look(action.kind)
                    Button { Task { await model.runGoalCommand(action.command, session: sessionId) } } label: {
                        Label(look.label, systemImage: look.symbol).labelStyle(.iconOnly).font(PhoneIcon.action)
                            .foregroundStyle(PhoneTheme.ink2).frame(width: 44, height: 44).contentShape(Rectangle())
                            .opacity(ready ? 1 : 0.45)
                    }
                    .buttonStyle(PhonePressStyle())
                    .disabled(!ready)
                    .accessibilityIdentifier("goal." + action.kind.rawValue)
                }
            }
        }
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
                .strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border).allowsHitTesting(false)
        }
        // A new state changes words and buttons where they stand.
        .transaction(value: goal) { $0.animation = nil }
        .padding(.horizontal, 12)
        #if LATCH_SCREENS
        .onAppear { if model.staged, ScreensStage.scene == "goal-details" { showing = true } }
        #endif
    }

    private var details: some View {
        BoundedScroll(limit: 320) {
            VStack(alignment: .leading, spacing: 8) {
                Text(PhoneConversation.visible(goal.objective, preservingLayout: true)).font(.subheadline).foregroundStyle(PhoneTheme.ink)
                if let reason = goal.reason {
                    Text(PhoneConversation.visible(reason, preservingLayout: true)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
        }
        .padding(14).frame(width: 300)
    }

    private static func look(_ kind: PhoneSessionGoal.Kind) -> (label: String, symbol: String) {
        switch kind {
        case .pause: ("暂停目标", "pause")
        case .resume: ("继续目标", "play")
        case .clear: ("清除目标", "xmark")
        }
    }
}
