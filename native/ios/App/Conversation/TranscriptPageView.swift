import LatchNativeCore
import SwiftUI

struct TranscriptPageView: View {
    @EnvironmentObject private var model: PhoneModel
    let page: NativeTranscriptPage
    @State private var jumping = false
    @State private var target = ""

    private func open(_ index: Int?, details: Bool = false, part: Int = 0, version: String? = nil) {
        Task { await model.openTranscriptRow(index: index, details: details, part: part, version: version) }
    }
    private var position: String {
        page.index < 0 ? "会话状态" : "第 \(page.index + 1) / \(page.count) 条"
    }
    private var role: String {
        switch page.role {
        case "user": "你"
        case "assistant": "助手"
        case "tool": "工具"
        case "system": "系统"
        default: page.role
        }
    }
    var body: some View {
        VStack(spacing: 8) {
            HStack {
                Button("上一条", systemImage: "chevron.left") { open(page.index - 1) }.disabled(page.index <= 0)
                Spacer()
                Menu {
                    if page.count > 0 {
                        Button("最早一条") { open(0) }
                        Button("最新一条") { open(nil) }
                        Button("跳到第几条…") { target = ""; jumping = true }
                    }
                    Button("会话状态") { open(-1) }
                } label: {
                    HStack(spacing: 4) { Text(position); Image(systemName: "chevron.down").font(.caption2) }
                }.accessibilityLabel("跳到消息，\(position)")
                Spacer()
                Button("下一条", systemImage: "chevron.right") { open(page.index + 1) }.disabled(page.index < 0 || page.index + 1 >= page.count)
            }.buttonStyle(PhoneActionStyle(.quiet)).disabled(model.transcriptLoading)
            HStack {
                Text(page.index < 0 ? "长会话 · 只读" : "\(role) · 只读").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted)
                Spacer()
                if page.index >= 0 {
                    Button(page.details ? "消息正文" : "消息详情") { open(page.index, details: !page.details) }.buttonStyle(PhoneActionStyle(.quiet))
                }
                Button("刷新", systemImage: "arrow.clockwise") { open(page.index, details: page.details) }.buttonStyle(PhoneActionStyle(.quiet))
            }.disabled(model.transcriptLoading)
            if page.escaped { Text("此段含无效 Unicode，按 JSON 转义显示。").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.muted) }
            ScrollView {
                ConversationText(text: page.text.isEmpty ? "（正文为空）" : page.text, monospaced: page.details || page.index < 0, size: 15)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }.id([page.index, page.part, page.details ? 1 : 0])
            if page.parts > 1 {
                HStack {
                    Button("上一段") { open(page.index, details: page.details, part: page.part - 1, version: page.version) }.disabled(page.part == 0)
                    Spacer()
                    Text("\(page.part + 1) / \(page.parts)").font(PhoneTheme.caption)
                    Spacer()
                    Button("下一段") { open(page.index, details: page.details, part: page.part + 1, version: page.version) }.disabled(page.part + 1 == page.parts)
                }.buttonStyle(PhoneActionStyle(.quiet)).disabled(model.transcriptLoading)
            }
        }.padding(.horizontal, 16)
        .alert("跳到第几条", isPresented: $jumping) {
            TextField("1–\(page.count)", text: $target).keyboardType(.numberPad)
            Button("取消", role: .cancel) {}
            Button("打开") { if let n = Int(target), n > 0, n <= page.count { open(n - 1) } }
                .disabled(Int(target).map { $0 <= 0 || $0 > page.count } ?? true)
        }
    }
}
