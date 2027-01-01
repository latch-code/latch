import LatchNativeCore
import SwiftUI

/** What the session's Harness goes on with in the background, over its goal: one piece of work, or how many, with the list behind it. */
struct BackgroundStrip: View {
    let work: [PhoneBackgroundWork]
    @State private var listing = false
    private var only: PhoneBackgroundWork? { work.count == 1 ? work.first : nil }

    var body: some View {
        HStack(spacing: 0) {
            Button { listing = true } label: {
                HStack(spacing: 6) {
                    Image(systemName: (only?.kind ?? .task).symbol).font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
                    Text(only?.label ?? PhoneBackgroundWork.words(work.count)).font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
                        .lineLimit(1).truncationMode(.tail)
                    Spacer(minLength: 4)
                    if let only { BackgroundClock(since: only.since) }
                }
                .padding(.leading, 12).padding(.trailing, only?.stoppable == true ? 4 : 12)
                .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(PhonePressStyle(scale: 0.99))
            .accessibilityLabel(only.map { "后台，" + $0.label } ?? PhoneBackgroundWork.words(work.count))
            .accessibilityIdentifier("background.list")
            if let only { BackgroundStop(work: only) }
        }
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous)
                .strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border).allowsHitTesting(false)
        }
        // Another count, or the last one left, changes the line where it stands.
        .transaction(value: work) { $0.animation = nil }
        .padding(.horizontal, 12)
        .sheet(isPresented: $listing) { BackgroundList(work: work) }
        #if LATCH_SCREENS
        .onAppear { if ScreensStage.scene == "background-list" { listing = true } }
        #endif
    }
}

private struct BackgroundList: View {
    @Environment(\.dismiss) private var dismiss
    let work: [PhoneBackgroundWork]
    var body: some View {
        NavigationStack {
            List(work) { item in
                HStack(spacing: 10) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Image(systemName: item.kind.symbol).font(PhoneIcon.leading).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
                        Text(item.label).font(.subheadline).foregroundStyle(PhoneTheme.ink).lineLimit(6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        BackgroundClock(since: item.since)
                    }
                    .padding(.vertical, 10).accessibilityElement(children: .combine)
                    BackgroundStop(work: item)
                }
                .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: item.stoppable ? 4 : 16))
            }
            .listStyle(.plain)
            .navigationTitle("后台").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(28)
    }
}

/** How long it has run, on the Host's clock. */
private struct BackgroundClock: View {
    @EnvironmentObject private var model: PhoneModel
    let since: Date?
    var body: some View {
        if let since {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text(PhoneTime.runClock(seconds: model.hostNow(at: context.date).timeIntervalSince(since)))
                    .font(PhoneTheme.caption.monospacedDigit()).foregroundStyle(PhoneTheme.muted).fixedSize()
            }
        }
    }
}

private struct BackgroundStop: View {
    @EnvironmentObject private var model: PhoneModel
    let work: PhoneBackgroundWork
    var body: some View {
        if work.stoppable, model.hasScope("view") {
            Button { Task { await model.stopBackground(work.id) } } label: {
                Group {
                    if work.stopping { ProgressView().controlSize(.small) }
                    else { Image(systemName: "stop.fill").font(.footnote).foregroundStyle(PhoneTheme.ink2).opacity(model.transportReady ? 1 : 0.45) }
                }
                .frame(width: 44, height: 44).contentShape(Rectangle())
            }
            // A plain style of its own keeps the button apart from the row of a list.
            .buttonStyle(PhonePressStyle())
            .disabled(work.stopping || !model.transportReady)
            .accessibilityLabel((work.stopping ? "正在停止 " : "停止 ") + work.label)
        }
    }
}

extension PhoneBackgroundWork.Kind {
    var symbol: String {
        switch self {
        case .command: "terminal"
        case .agent: "person.2"
        case .task: "square.stack.3d.up"
        case .timer: "alarm"
        }
    }
}
