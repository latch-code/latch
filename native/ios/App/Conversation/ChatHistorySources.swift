import LatchNativeCore
import SwiftUI

struct ChatHistorySources: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.revealTurn) private var reveal
    let session: String
    let sources: [PhoneChatHistorySource]

    var body: some View {
        if let reveal, reveal.session == session {
            let generation = model.contentGeneration
            DisclosureGroup("查看 \(sources.count) 条聊天原文") {
                ForEach(sources) { source in
                    Button {
                        guard model.hasContentWindow, model.sessionId == session, model.contentGeneration == generation else { return }
                        reveal.go(source.turnId)
                    } label: {
                        Text(PhoneConversation.visible(source.excerpt))
                            .multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .font(PhoneTheme.caption)
            .foregroundStyle(PhoneTheme.ink2)
        }
    }
}
