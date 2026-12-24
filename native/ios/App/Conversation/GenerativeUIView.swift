import LatchNativeCore
import SwiftUI

/** Conversation-level action bridge injected by TurnView into inline Generative UI cards on iOS. */
struct GenerativeUIActions: Sendable {
    let canWrite: Bool
    let fillPrompt: (@MainActor @Sendable (String) -> Void)?
    let openFile: (@MainActor @Sendable (String) -> Void)?

    static let inert = GenerativeUIActions(canWrite: false, fillPrompt: nil, openFile: nil)
}

extension EnvironmentValues {
    @Entry var generativeUIActions: GenerativeUIActions = .inert
}

/**
 * Renders a fenced `latch-ui` or `latch-widget` block inside `MarkdownView`.
 * Preserves local reactive control state (`dirtyKeys`) while streaming blocks arrive.
 */
struct GenerativeUIFenceView: View {
    let language: String
    let source: String
    let open: Bool
    let inert: Bool

    var body: some View {
        let isWidget = language.lowercased() == "latch-widget"
        let streamed = open ? LatchUIParser.parseStreaming(language: language, partialSource: source) : nil
        let doc = open ? streamed?.document : LatchUIParser.parseFence(language: language, source: source)
        // One structural identity keeps controls and local edits alive when the fence closes.
        if let doc {
            GenerativeUICardView(document: doc, mcpApp: nil, rawSource: source, streaming: open, inert: inert)
        } else if let streamed {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    ProgressView().scaleEffect(0.8)
                    Text(streamed.title ?? (isWidget ? "正在生成交互画布…" : "正在生成交互视图…"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PhoneTheme.ink)
                    Spacer()
                    Text(isWidget ? "交互画布" : "交互视图")
                        .phoneMark()
                }
                RoundedRectangle(cornerRadius: 6).fill(PhoneTheme.sunken).frame(height: 16)
                RoundedRectangle(cornerRadius: 6).fill(PhoneTheme.sunken).frame(width: 160, height: 16)
            }
            .padding(12)
            .background(PhoneTheme.card, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
        } else {
            VStack(alignment: .leading, spacing: 8) {
                Text("交互视图格式无效，已显示原始源码。")
                    .font(.caption)
                    .foregroundStyle(PhoneTheme.amber)
                MarkdownCode(code: source, language: language, arriving: false, cached: true)
            }
        }
    }
}

/** Renders a standalone tool row carrying `tool.ui` or `tool.mcpApp`. */
struct GenerativeUIToolRowView: View {
    let message: NativeJSON
    let inert: Bool

    var body: some View {
        if let doc = LatchUIParser.decodeDocument(from: message["tool"]["ui"]) {
            let raw = (try? String(data: message["tool"]["ui"].stored(), encoding: .utf8)) ?? ""
            GenerativeUICardView(document: doc, mcpApp: nil, rawSource: raw, streaming: false, inert: inert)
        } else if let mcp = LatchUIParser.decodeMcpApp(from: message["tool"]["mcpApp"]) {
            GenerativeUICardView(document: nil, mcpApp: mcp, rawSource: message["tool"]["output"].string, streaming: false, inert: inert)
        } else {
            let output = message["tool"]["output"].string ?? message["text"].string ?? ""
            Text(output.isEmpty ? "无法显示此交互视图，请在电脑上查看。" : output)
                .font(PhoneTheme.caption)
                .foregroundStyle(PhoneTheme.muted)
        }
    }
}

private struct GenerativeUICardView: View {
    let document: LatchUIDocument?
    let mcpApp: LatchUIMcpApp?
    let rawSource: String?
    let streaming: Bool
    let inert: Bool

    @State private var showSource = false
    @State private var copied = false

    private var title: String {
        document?.title ?? mcpApp?.title ?? mcpApp?.toolName ?? "交互视图"
    }

    private var subtitle: String? {
        if case let .declarative(doc) = document { return doc.subtitle }
        return nil
    }

    private var badge: String {
        if let mcpApp { return "MCP · \(mcpApp.serverName)" }
        if case .widget = document { return "交互画布" }
        return "交互视图"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PhoneTheme.ink)
                        if title != badge {
                            Text(badge)
                                .phoneMark()
                        }
                        if streaming {
                            ProgressView().scaleEffect(0.7)
                        }
                    }
                    if let subtitle {
                        Text(subtitle).font(.caption).foregroundStyle(PhoneTheme.muted)
                    }
                }
                Spacer(minLength: 4)
                if let rawSource, !rawSource.isEmpty {
                    Menu {
                        Button(showSource ? "查看视图" : "查看源码", systemImage: showSource ? "eye" : "chevron.left.forwardslash.chevron.right") {
                            showSource.toggle()
                        }
                        Button("复制源码", systemImage: "doc.on.doc") {
                            LocalClipboard.copy(rawSource)
                            copied = true
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(PhoneIcon.action)
                            .foregroundStyle(PhoneTheme.muted)
                            .frame(width: 32, height: 32)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("视图操作")
                }
            }
            .padding(.horizontal, 12).padding(.vertical, 10)
            // A plain background takes the card's corners at its foot too; this band ends straight on the line below.
            .background { Rectangle().fill(PhoneTheme.sunken) }

            Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)

            Group {
                if showSource, let rawSource {
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(rawSource)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(PhoneTheme.ink)
                            .textSelection(.enabled)
                    }
                    .frame(maxHeight: 280)
                    .padding(12)
                } else if case let .declarative(doc) = document {
                    DeclarativeUIView(document: doc, inert: inert)
                        .padding(12)
                } else if case let .widget(widget) = document {
                    WidgetFallbackView(title: widget.title, summary: widget.summary, rawHTML: widget.html)
                        .padding(12)
                } else if let mcpApp {
                    WidgetFallbackView(
                        title: mcpApp.title ?? mcpApp.toolName,
                        summary: "来自 \(mcpApp.serverName) 的 MCP 交互视图。",
                        rawHTML: rawSource ?? ""
                    )
                    .padding(12)
                }
            }

            if copied {
                Text("已复制源码")
                    .font(.caption2)
                    .foregroundStyle(PhoneTheme.muted)
                    .padding(.horizontal, 12).padding(.bottom, 8)
            }
        }
        .background(PhoneTheme.card, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous).strokeBorder(PhoneTheme.line, lineWidth: PhoneSurface.border))
        .clipShape(RoundedRectangle(cornerRadius: PhoneSurface.Radius.card, style: .continuous))
    }
}

private struct WidgetFallbackView: View {
    let title: String
    let summary: String
    let rawHTML: String
    @State private var showCode = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(summary)
                .font(.subheadline)
                .foregroundStyle(PhoneTheme.ink2)
            Text("交互脚本仅在 Mac 桌面端运行；手机端显示摘要并支持查看源码。")
                .font(.caption)
                .foregroundStyle(PhoneTheme.muted)
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
            if !rawHTML.isEmpty {
                HStack(spacing: 10) {
                    Button(showCode ? "收起源码" : "查看源码") { showCode.toggle() }
                    Button("复制源码") { LocalClipboard.copy(rawHTML) }
                }
                .buttonStyle(PhoneChipStyle())
                if showCode {
                    ScrollView(.horizontal, showsIndicators: false) {
                        Text(rawHTML)
                            .font(.system(.caption2, design: .monospaced))
                            .foregroundStyle(PhoneTheme.ink)
                    }
                    .frame(maxHeight: 220)
                    .padding(10)
                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                }
            }
        }
    }
}

private struct DeclarativeUIView: View {
    let document: LatchUIDeclarativeDocument
    let inert: Bool

    @Environment(\.generativeUIActions) private var actions
    @Environment(\.openURL) private var openURL
    @State private var state: [String: LatchUIStateValue]
    @State private var dirtyKeys: Set<String> = []
    @State private var pendingPrompt: String?
    @State private var feedback: String?

    init(document: LatchUIDeclarativeDocument, inert: Bool) {
        self.document = document
        self.inert = inert
        _state = State(initialValue: document.state)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            renderBlocks(document.blocks)

            if let pendingPrompt {
                VStack(alignment: .leading, spacing: 8) {
                    Text("确认以下内容")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.muted)
                    Text(pendingPrompt)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(PhoneTheme.ink)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(PhoneTheme.canvas, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.tag))
                    HStack(spacing: 8) {
                        if !inert, actions.canWrite, let fill = actions.fillPrompt {
                            Button("填入输入框") {
                                fill(pendingPrompt)
                                self.pendingPrompt = nil
                                feedback = "已填入输入框"
                            }
                            .buttonStyle(PhoneActionStyle(.primary))
                        }
                        Button("复制") {
                            LocalClipboard.copy(pendingPrompt)
                            self.pendingPrompt = nil
                            feedback = "已复制"
                        }
                        .buttonStyle(PhoneActionStyle(.secondary))
                        Button("取消") { self.pendingPrompt = nil }
                            .buttonStyle(PhoneActionStyle(.quiet))
                    }
                }
                .padding(10)
                .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).strokeBorder(PhoneTheme.lineStrong, lineWidth: PhoneSurface.border))
            }

            if let feedback {
                Text(feedback)
                    .font(.caption)
                    .foregroundStyle(PhoneTheme.muted)
            }
        }
        .onChange(of: document.state) { _, nextDefaults in
            for (k, v) in nextDefaults where !dirtyKeys.contains(k) {
                state[k] = v
            }
        }
    }

    private func setStateValue(_ key: String, _ value: LatchUIStateValue) {
        dirtyKeys.insert(key)
        state[key] = value
    }

    private func handleAction(_ action: LatchUIAction) {
        switch action {
        case let .copy(raw):
            LocalClipboard.copy(LatchUIExpression.resolveTemplate(raw, state: state))
            feedback = "已复制"
        case let .openFile(path):
            if !inert, let openFile = actions.openFile {
                openFile(path)
            } else {
                LocalClipboard.copy(path)
                feedback = "已复制路径"
            }
        case let .openUrl(raw):
            if let url = URL(string: raw), LatchUIParser.isSafeExternalURL(raw) {
                openURL(url)
            }
        case let .fillPrompt(raw):
            let prompt = LatchUIExpression.resolveTemplate(raw, state: state).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !prompt.isEmpty else { return }
            if LatchUIParser.containsSecret(prompt) {
                feedback = "请勿发送密钥或凭据。"
                return
            }
            if !inert, actions.canWrite, let fill = actions.fillPrompt {
                fill(prompt)
                feedback = "已填入输入框"
            } else {
                LocalClipboard.copy(prompt)
                feedback = "当前只读，已复制到剪贴板"
            }
        case let .sendPrompt(raw):
            let prompt = LatchUIExpression.resolveTemplate(raw, state: state).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !prompt.isEmpty else { return }
            if LatchUIParser.containsSecret(prompt) {
                feedback = "请勿发送密钥或凭据。"
                return
            }
            pendingPrompt = prompt
        }
    }

    @ViewBuilder
    private func renderBlocks(_ blocks: [LatchUIBlock]) -> some View {
        ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
            if LatchUIExpression.evaluateCondition(block.when, state: state) {
                blockView(block)
            }
        }
    }

    @ViewBuilder
    private func blockView(_ block: LatchUIBlock) -> some View {
        switch block {
        case let .text(text, _):
            Text(LatchUIExpression.resolveTemplate(text, state: state))
                .font(.subheadline)
                .foregroundStyle(PhoneTheme.ink)
                .fixedSize(horizontal: false, vertical: true)

        case let .callout(title, text, tone, _):
            VStack(alignment: .leading, spacing: 4) {
                if let title {
                    Text(LatchUIExpression.resolveTemplate(title, state: state))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(toneColor(tone))
                }
                Text(LatchUIExpression.resolveTemplate(text, state: state))
                    .font(.caption)
                    .foregroundStyle(PhoneTheme.ink2)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).strokeBorder(toneColor(tone).opacity(0.35), lineWidth: PhoneSurface.border))

        case let .metrics(items, _):
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 128), spacing: 8)], spacing: 8) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(item.label).font(.caption).foregroundStyle(PhoneTheme.muted)
                        Text(LatchUIExpression.resolveTemplate(item.value, state: state))
                            .font(.title3.weight(.semibold).monospacedDigit())
                            .foregroundStyle(PhoneTheme.ink)
                        if item.delta != nil || item.detail != nil {
                            HStack(spacing: 4) {
                                if let delta = item.delta {
                                    Text(LatchUIExpression.resolveTemplate(delta, state: state))
                                        .font(.caption2.weight(.medium).monospacedDigit())
                                        .foregroundStyle(trendColor(item.trend))
                                }
                                if let detail = item.detail {
                                    Text(LatchUIExpression.resolveTemplate(detail, state: state))
                                        .font(.caption2)
                                        .foregroundStyle(PhoneTheme.muted)
                                }
                            }
                        }
                    }
                    .padding(10)
                    // As tall as the tallest of its row.
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                    .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                }
            }

        case let .facts(items, _):
            VStack(spacing: 0) {
                ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
                    HStack(alignment: .top, spacing: 8) {
                        Text(item.label)
                            .font(.caption)
                            .foregroundStyle(PhoneTheme.muted)
                            .frame(width: 96, alignment: .leading)
                        Text(LatchUIExpression.resolveTemplate(item.value, state: state))
                            .font(item.mono ? .system(.caption, design: .monospaced) : .caption)
                            .foregroundStyle(item.tone.map(toneColor) ?? PhoneTheme.ink)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.horizontal, 10).padding(.vertical, 7)
                    if idx < items.count - 1 { Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider) }
                }
            }
            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))

        case let .controls(items, _):
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, control in
                    controlView(control)
                }
            }
            .padding(10)
            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))

        case let .table(caption, columns, rows, sortable, searchable, selectBind, selectKey, _):
            NativeTableBlockView(
                caption: caption,
                columns: columns,
                rows: rows,
                sortable: sortable,
                searchable: searchable,
                selectBind: selectBind,
                selectKey: selectKey,
                state: state,
                onSelect: { key, val in setStateValue(key, val) }
            )

        case let .chart(chart, _):
            NativeChartBlockView(chart: chart, state: state)

        case let .progress(items, _):
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    let computed = item.valueExpr.flatMap { LatchUIExpression.evaluate($0, state: state)?.asDouble } ?? item.value
                    let ratio = min(1, max(0, computed / max(0.0001, item.max)))
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(item.label).font(.caption).foregroundStyle(PhoneTheme.ink)
                            Spacer()
                            Text(item.detail.map { LatchUIExpression.resolveTemplate($0, state: state) } ?? "\(Int((ratio * 100).rounded()))%")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(PhoneTheme.muted)
                        }
                        ProgressView(value: ratio)
                            .tint(item.tone.map(toneColor) ?? PhoneTheme.accent)
                    }
                }
            }

        case let .list(items, _):
            VStack(spacing: 0) {
                ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
                    VStack(alignment: .leading, spacing: 2) {
                        HStack {
                            Text(LatchUIExpression.resolveTemplate(item.title, state: state))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PhoneTheme.ink)
                            Spacer()
                            if let badge = item.badge {
                                Text(badge)
                                    .phoneMark(item.tone.map(toneColor))
                            }
                        }
                        if let detail = item.detail {
                            Text(LatchUIExpression.resolveTemplate(detail, state: state))
                                .font(.caption)
                                .foregroundStyle(PhoneTheme.muted)
                        }
                    }
                    .padding(.horizontal, 10).padding(.vertical, 8)
                    if idx < items.count - 1 { Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider) }
                }
            }
            .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
            .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))

        case let .code(language, text, _):
            MarkdownCode(code: text, language: language, arriving: false, cached: true)

        case let .diff(path, oldText, newText, _):
            NativeDiffBlockView(path: path, oldText: oldText, newText: newText) { filePath in
                handleAction(.openFile(filePath))
            }

        case let .tabs(items, _):
            NativeTabsBlockView(items: items) { subBlocks in
                AnyView(renderBlocks(subBlocks))
            }

        case let .collapse(title, defaultOpen, subBlocks, _):
            NativeCollapseBlockView(title: title, defaultOpen: defaultOpen) {
                AnyView(renderBlocks(subBlocks))
            }

        case let .actions(items, _):
            HStack(spacing: 8) {
                ForEach(items, id: \.id) { item in
                    Button(item.label) { handleAction(item.action) }
                        .buttonStyle(PhoneActionStyle(item.variant == "primary" ? .primary : .secondary))
                }
            }

        case let .form(form, _):
            NativeFormBlockView(form: form) { prompt, mode in
                handleAction(mode == "send-prompt" ? .sendPrompt(prompt) : .fillPrompt(prompt))
            }
        }
    }

    @ViewBuilder
    private func controlView(_ control: LatchUIControlItem) -> some View {
        switch control {
        case let .slider(bind, label, minV, maxV, step, unit):
            let current = state[bind]?.asDouble ?? minV
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(label).font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                    Spacer()
                    let valText = LatchUIStateValue.numberText(current)
                    Text(unit.map { "\(valText) \($0)" } ?? valText)
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(PhoneTheme.ink)
                }
                if let domain = LatchUISliderDomain(min: minV, max: maxV, step: step) {
                    Slider(
                        value: Binding(
                            get: { domain.clamp(state[bind]?.asDouble) },
                            set: { setStateValue(bind, .number($0)) }
                        ),
                        in: domain.bounds,
                        step: domain.step
                    )
                    .tint(PhoneTheme.accent)
                }
            }
        case let .toggle(bind, label, description):
            Toggle(isOn: Binding(
                get: { state[bind]?.asBool ?? false },
                set: { setStateValue(bind, .bool($0)) }
            )) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(label).font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                    if let description {
                        Text(description).font(.caption2).foregroundStyle(PhoneTheme.muted)
                    }
                }
            }
            .tint(PhoneTheme.accent)
        case let .segmented(bind, label, options):
            VStack(alignment: .leading, spacing: 4) {
                Text(label).font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                Picker(label, selection: Binding(
                    get: {
                        if case let .string(s) = state[bind] { return s }
                        return options.first?.value ?? ""
                    },
                    set: { setStateValue(bind, .string($0)) }
                )) {
                    ForEach(options, id: \.value) { opt in
                        Text(opt.label).tag(opt.value)
                    }
                }
                .pickerStyle(.segmented)
            }
        case let .select(bind, label, options):
            HStack {
                Text(label).font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                Spacer()
                Picker(label, selection: Binding(
                    get: {
                        if case let .string(s) = state[bind] { return s }
                        return options.first?.value ?? ""
                    },
                    set: { setStateValue(bind, .string($0)) }
                )) {
                    ForEach(options, id: \.value) { opt in
                        Text(opt.label).tag(opt.value)
                    }
                }
                .pickerStyle(.menu)
            }
        }
    }

    private func toneColor(_ tone: LatchUITone) -> Color {
        switch tone {
        case .ok: return PhoneTheme.green
        case .warn: return PhoneTheme.amber
        case .error: return PhoneTheme.red
        case .neutral: return PhoneTheme.ink2
        }
    }

    private func trendColor(_ trend: LatchUITrend?) -> Color {
        switch trend {
        case .up: return PhoneTheme.green
        case .down: return PhoneTheme.red
        default: return PhoneTheme.ink2
        }
    }
}

private struct NativeDiffBlockView: View {
    let path: String?
    let oldText: String?
    let newText: String
    let onOpenFile: (String) -> Void

    private enum LineKind { case context, add, remove }
    private struct DiffRow: Identifiable {
        let id: Int
        let kind: LineKind
        let text: String
    }

    private var computed: (rows: [DiffRow], added: Int, removed: Int) {
        var a = oldText.map { $0.split(separator: "\n", omittingEmptySubsequences: false).map(String.init) } ?? []
        var b = newText.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        // The newline both sides end with closes their last line; it is not an empty line of its own.
        if b.count > 1, b.last == "", a.isEmpty || a.last == "" {
            b.removeLast()
            if !a.isEmpty { a.removeLast() }
        }
        var start = 0
        while start < a.count && start < b.count && a[start] == b[start] { start += 1 }
        var endA = a.count
        var endB = b.count
        while endA > start && endB > start && a[endA - 1] == b[endB - 1] {
            endA -= 1
            endB -= 1
        }
        var out: [DiffRow] = []
        var idx = 0
        for line in a[max(0, start - 2)..<start] {
            out.append(DiffRow(id: idx, kind: .context, text: line)); idx += 1
        }
        var removed = 0
        for line in a[start..<endA] {
            out.append(DiffRow(id: idx, kind: .remove, text: line)); idx += 1; removed += 1
        }
        var added = 0
        for line in b[start..<endB] {
            out.append(DiffRow(id: idx, kind: .add, text: line)); idx += 1; added += 1
        }
        for line in a[endA..<min(a.count, endA + 2)] {
            out.append(DiffRow(id: idx, kind: .context, text: line)); idx += 1
        }
        return (out, added, removed)
    }

    var body: some View {
        let diff = computed
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                if let path {
                    Button { onOpenFile(path) } label: {
                        Text(path)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(PhoneTheme.ink)
                            .lineLimit(1)
                    }
                    .buttonStyle(.plain)
                } else {
                    Text("diff").font(.system(.caption, design: .monospaced)).foregroundStyle(PhoneTheme.muted)
                }
                Spacer()
                if diff.added > 0 {
                    Text("+\(diff.added)").font(.system(.caption2, design: .monospaced)).foregroundStyle(PhoneTheme.green)
                }
                if diff.removed > 0 {
                    Text("-\(diff.removed)").font(.system(.caption2, design: .monospaced)).foregroundStyle(PhoneTheme.red)
                }
                Button("复制") { LocalClipboard.copy(newText) }
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(PhoneTheme.accentText)
            }
            .padding(.horizontal, 10).padding(.vertical, 7)
            .background { Rectangle().fill(PhoneTheme.sunken) }

            Rectangle().fill(PhoneTheme.line).frame(height: PhoneSurface.divider)

            BoundedScroll(limit: 260) {
                ScrollView(.horizontal, showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(diff.rows) { row in
                            let prefix = row.kind == .add ? "+" : (row.kind == .remove ? "-" : " ")
                            let bg: Color = row.kind == .add
                                ? PhoneTheme.green.opacity(0.12)
                                : (row.kind == .remove ? PhoneTheme.red.opacity(0.12) : .clear)
                            let signColor: Color = row.kind == .add
                                ? PhoneTheme.green
                                : (row.kind == .remove ? PhoneTheme.red : PhoneTheme.muted)
                            HStack(spacing: 4) {
                                Text(prefix).foregroundStyle(signColor)
                                Text(row.text).foregroundStyle(PhoneTheme.ink)
                            }
                            .font(.system(.caption2, design: .monospaced))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 8).padding(.vertical, 2)
                            // To the card's edge, however short the lines are; the scroll view cuts what runs past it.
                            .background { Rectangle().fill(bg).padding(.trailing, -1000) }
                        }
                    }
                }
            }
        }
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
        .clipShape(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
    }
}

private struct NativeTableBlockView: View {
    let caption: String?
    let columns: [LatchUITableColumn]
    let rows: [[String: LatchUITableCell]]
    let sortable: Bool
    let searchable: Bool
    let selectBind: String?
    let selectKey: String?
    let state: [String: LatchUIStateValue]
    let onSelect: (String, LatchUIStateValue) -> Void

    @State private var query = ""
    @State private var sortKey: String?
    @State private var ascending = true

    private var visibleRows: [[String: LatchUITableCell]] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = q.isEmpty ? rows : rows.filter { row in
            columns.contains { col in (row[col.key]?.sortText ?? "").lowercased().contains(q) }
        }
        guard let sortKey else { return filtered }
        let numeric = columns.first(where: { $0.key == sortKey })?.numeric == true
        return filtered.sorted { lhs, rhs in
            let a = lhs[sortKey] ?? .empty
            let b = rhs[sortKey] ?? .empty
            if numeric, let an = a.numericValue, let bn = b.numericValue {
                return ascending ? an < bn : an > bn
            }
            return ascending ? a.sortText < b.sortText : a.sortText > b.sortText
        }
    }

    var body: some View {
        let resolvedKey = selectKey ?? columns.first?.key
        let selectedStr = selectBind.flatMap { state[$0]?.displayString }
        VStack(alignment: .leading, spacing: 6) {
            if let caption {
                Text(LatchUIExpression.resolveTemplate(caption, state: state))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(PhoneTheme.ink2)
            }
            if searchable || rows.count > 8 {
                TextField("筛选表格…", text: $query)
                    .phoneField()
                    .font(.caption)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 0) {
                        ForEach(columns, id: \.key) { col in
                            Button {
                                guard sortable else { return }
                                if sortKey == col.key { ascending.toggle() }
                                else { sortKey = col.key; ascending = true }
                            } label: {
                                HStack(spacing: 3) {
                                    Text(col.label).font(.caption.weight(.semibold)).foregroundStyle(PhoneTheme.muted)
                                    if sortKey == col.key {
                                        Image(systemName: ascending ? "chevron.up" : "chevron.down").font(.caption2)
                                    }
                                }
                                .frame(width: 112, alignment: col.numeric ? .trailing : .leading)
                                .padding(.horizontal, 8).padding(.vertical, 7)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .background { Rectangle().fill(PhoneTheme.sunken) }

                    ForEach(Array(visibleRows.enumerated()), id: \.offset) { _, row in
                        let rowCell = resolvedKey.flatMap { row[$0] } ?? .empty
                        let rowStateVal: LatchUIStateValue = {
                            switch rowCell {
                            case let .number(n): return .number(n)
                            case let .bool(b): return .bool(b)
                            case let .string(s): return .string(s)
                            case .empty: return .string("")
                            }
                        }()
                        let isSelected = selectBind != nil && selectedStr == rowStateVal.displayString
                        Rectangle().fill(PhoneTheme.line).frame(height: 0.5)
                        HStack(spacing: 0) {
                            ForEach(columns, id: \.key) { col in
                                let cell = row[col.key] ?? .empty
                                let text: String = {
                                    switch cell {
                                    case let .string(s): return s.contains("{{") ? LatchUIExpression.resolveTemplate(s, state: state) : s
                                    case let .number(n): return LatchUIStateValue.numberText(n)
                                    case let .bool(b): return b ? "是" : "否"
                                    case .empty: return "—"
                                    }
                                }()
                                Text(text)
                                    .font(col.numeric ? .caption.monospacedDigit() : .caption)
                                    .foregroundStyle(PhoneTheme.ink)
                                    .frame(width: 112, alignment: col.numeric ? .trailing : .leading)
                                    .padding(.horizontal, 8).padding(.vertical, 6)
                            }
                        }
                        .background(isSelected ? PhoneTheme.accent.opacity(0.14) : Color.clear)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            if let selectBind { onSelect(selectBind, rowStateVal) }
                        }
                    }
                }
                .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border))
                .clipShape(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
            }
        }
    }
}

private struct NativeChartBlockView: View {
    let chart: LatchUIChartBlock
    let state: [String: LatchUIStateValue]

    @State private var scrubIndex: Int?
    private let palette: [Color] = [PhoneTheme.accent, PhoneTheme.green, PhoneTheme.amber, PhoneTheme.red]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch chart {
            case let .bar(title, unit, series, columns, _):
                let resolvedCols = columns.map { col in
                    (
                        label: col.label,
                        values: LatchUIExpression.resolveChartNumbers(fallback: col.values, exprs: col.valuesExpr, state: state)
                    )
                }
                if let title {
                    Text(LatchUIExpression.resolveTemplate(title, state: state))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink2)
                }
                if let activeIdx = scrubIndex, activeIdx >= 0, activeIdx < resolvedCols.count {
                    let active = resolvedCols[activeIdx]
                    HStack(spacing: 8) {
                        Text(active.label).font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                        ForEach(Array(series.enumerated()), id: \.offset) { sIdx, name in
                            let val = sIdx < active.values.count ? active.values[sIdx] : 0
                            Text("\(name): \(formatUnit(val, unit: unit))")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(palette[sIdx % palette.count])
                        }
                    }
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(PhoneTheme.sunken, in: Capsule())
                }
                let maxVal = max(1, resolvedCols.flatMap(\.values).max() ?? 1)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(alignment: .bottom, spacing: 10) {
                        ForEach(Array(resolvedCols.enumerated()), id: \.offset) { idx, col in
                            VStack(spacing: 4) {
                                HStack(alignment: .bottom, spacing: 2) {
                                    ForEach(Array(col.values.enumerated()), id: \.offset) { sIdx, val in
                                        RoundedRectangle(cornerRadius: 3)
                                            .fill(palette[sIdx % palette.count].opacity(scrubIndex == nil || scrubIndex == idx ? 1 : 0.45))
                                            .frame(width: series.count > 1 ? 10 : 18, height: max(4, CGFloat(val / maxVal) * 96))
                                    }
                                }
                                .frame(height: 100, alignment: .bottom)
                                Text(col.label).font(.caption2).foregroundStyle(PhoneTheme.muted).lineLimit(1)
                            }
                            .contentShape(Rectangle())
                            .onTapGesture { scrubIndex = (scrubIndex == idx) ? nil : idx }
                        }
                    }
                    .padding(.vertical, 4)
                }
                if let unit { Text(unit).font(.caption2).foregroundStyle(PhoneTheme.muted) }

            case let .barRows(title, unit, rows):
                let resolvedRows = rows.map { row in
                    (
                        label: row.label,
                        value: LatchUIExpression.resolveChartNumber(fallback: row.value, expr: row.valueExpr, state: state),
                        detail: row.detail.map { LatchUIExpression.resolveTemplate($0, state: state) }
                    )
                }
                if let title {
                    Text(LatchUIExpression.resolveTemplate(title, state: state))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink2)
                }
                let maxVal = max(1, resolvedRows.map(\.value).max() ?? 1)
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(resolvedRows.enumerated()), id: \.offset) { _, row in
                        VStack(alignment: .leading, spacing: 2) {
                            HStack {
                                Text(row.label).font(.caption).foregroundStyle(PhoneTheme.ink)
                                Spacer()
                                Text(formatUnit(row.value, unit: unit) + (row.detail.map { " · \($0)" } ?? ""))
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(PhoneTheme.muted)
                            }
                            GeometryReader { geo in
                                ZStack(alignment: .leading) {
                                    RoundedRectangle(cornerRadius: 3).fill(PhoneTheme.sunken)
                                    RoundedRectangle(cornerRadius: 3).fill(PhoneTheme.accent)
                                        .frame(width: max(4, geo.size.width * CGFloat(row.value / maxVal)))
                                }
                            }
                            .frame(height: 6)
                        }
                    }
                }

            case let .line(title, unit, series, points, _):
                let resolvedPts = points.map { pt in
                    (
                        label: pt.label,
                        title: pt.title,
                        values: LatchUIExpression.resolveChartNumbers(fallback: pt.values, exprs: pt.valuesExpr, state: state, allowNegative: true)
                    )
                }
                if let title {
                    Text(LatchUIExpression.resolveTemplate(title, state: state))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink2)
                }
                if let activeIdx = scrubIndex, activeIdx >= 0, activeIdx < resolvedPts.count {
                    let active = resolvedPts[activeIdx]
                    HStack(spacing: 8) {
                        Text(active.title ?? active.label).font(.caption2.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
                        ForEach(Array(series.enumerated()), id: \.offset) { sIdx, name in
                            let val = sIdx < active.values.count ? active.values[sIdx] : 0
                            Text("\(name): \(formatUnit(val, unit: unit))")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(palette[sIdx % palette.count])
                        }
                    }
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(PhoneTheme.sunken, in: Capsule())
                }
                let vals = resolvedPts.flatMap(\.values)
                let minV = min(0, vals.min() ?? 0)
                let maxV = max(1, vals.max() ?? 1)
                let range = max(0.0001, maxV - minV)
                GeometryReader { geo in
                    Canvas { ctx, size in
                        for sIdx in 0..<series.count {
                            var path = Path()
                            for (pIdx, pt) in resolvedPts.enumerated() {
                                let x = resolvedPts.count <= 1 ? size.width / 2 : size.width * CGFloat(pIdx) / CGFloat(resolvedPts.count - 1)
                                let y = size.height - (size.height * CGFloat(((sIdx < pt.values.count ? pt.values[sIdx] : 0) - minV) / range))
                                if pIdx == 0 { path.move(to: CGPoint(x: x, y: y)) }
                                else { path.addLine(to: CGPoint(x: x, y: y)) }
                            }
                            ctx.stroke(path, with: .color(palette[sIdx % palette.count]), lineWidth: 2)
                        }
                        if let activeIdx = scrubIndex, activeIdx >= 0, activeIdx < resolvedPts.count {
                            let x = resolvedPts.count <= 1 ? size.width / 2 : size.width * CGFloat(activeIdx) / CGFloat(resolvedPts.count - 1)
                            var guide = Path()
                            guide.move(to: CGPoint(x: x, y: 0))
                            guide.addLine(to: CGPoint(x: x, y: size.height))
                            ctx.stroke(guide, with: .color(PhoneTheme.lineStrong), style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
                            for sIdx in 0..<series.count {
                                let v = sIdx < resolvedPts[activeIdx].values.count ? resolvedPts[activeIdx].values[sIdx] : 0
                                let y = size.height - (size.height * CGFloat((v - minV) / range))
                                ctx.fill(Path(ellipseIn: CGRect(x: x - 3.5, y: y - 3.5, width: 7, height: 7)), with: .color(palette[sIdx % palette.count]))
                            }
                        }
                    }
                    .contentShape(Rectangle())
                    .gesture(
                        DragGesture(minimumDistance: 0)
                            .onChanged { drag in
                                guard !resolvedPts.isEmpty, geo.size.width > 0 else { return }
                                let frac = min(1, max(0, drag.location.x / geo.size.width))
                                scrubIndex = Int((frac * CGFloat(max(0, resolvedPts.count - 1))).rounded())
                            }
                    )
                }
                .frame(height: 112)
                .padding(.vertical, 4)
                HStack {
                    if let first = resolvedPts.first { Text(first.label).font(.caption2).foregroundStyle(PhoneTheme.muted) }
                    Spacer()
                    if let unit { Text(unit).font(.caption2).foregroundStyle(PhoneTheme.muted) }
                    Spacer()
                    if let last = resolvedPts.last { Text(last.label).font(.caption2).foregroundStyle(PhoneTheme.muted) }
                }

            case let .share(title, unit, parts):
                let resolvedParts = parts.map { part in
                    (
                        label: part.label,
                        value: LatchUIExpression.resolveChartNumber(fallback: part.value, expr: part.valueExpr, state: state)
                    )
                }
                if let title {
                    Text(LatchUIExpression.resolveTemplate(title, state: state))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink2)
                }
                let total = max(0.0001, resolvedParts.reduce(0) { $0 + $1.value })
                GeometryReader { geo in
                    HStack(spacing: 2) {
                        ForEach(Array(resolvedParts.enumerated()), id: \.offset) { idx, part in
                            RoundedRectangle(cornerRadius: 3)
                                .fill(palette[idx % palette.count])
                                .frame(width: max(4, (geo.size.width - CGFloat(resolvedParts.count * 2)) * CGFloat(part.value / total)))
                        }
                    }
                }
                .frame(height: 10)
                ForEach(Array(resolvedParts.enumerated()), id: \.offset) { idx, part in
                    HStack(spacing: 6) {
                        Circle().fill(palette[idx % palette.count]).frame(width: 7, height: 7)
                        Text(part.label).font(.caption).foregroundStyle(PhoneTheme.ink)
                        Spacer()
                        Text(formatUnit(part.value, unit: unit)).font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.muted)
                    }
                }

            case let .heat(title, unit, columns, rows):
                let resolvedRows = rows.map { row in
                    (
                        label: row.label,
                        cells: LatchUIExpression.resolveChartNumbers(fallback: row.cells, exprs: row.cellsExpr, state: state)
                    )
                }
                if let title {
                    Text(LatchUIExpression.resolveTemplate(title, state: state))
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PhoneTheme.ink2)
                }
                let maxCell = max(1, resolvedRows.flatMap(\.cells).max() ?? 1)
                ScrollView(.horizontal, showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 3) {
                            Spacer().frame(width: 64)
                            ForEach(columns, id: \.self) { col in
                                Text(col).font(.caption2).foregroundStyle(PhoneTheme.muted).frame(width: 44)
                            }
                        }
                        ForEach(Array(resolvedRows.enumerated()), id: \.offset) { _, row in
                            HStack(spacing: 3) {
                                Text(row.label).font(.caption2).foregroundStyle(PhoneTheme.muted).frame(width: 64, alignment: .leading).lineLimit(1)
                                ForEach(Array(row.cells.enumerated()), id: \.offset) { _, cell in
                                    let ratio = min(1, max(0, cell / maxCell))
                                    Text(formatUnit(cell, unit: unit))
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(ratio > 0.55 ? Color.white : PhoneTheme.ink)
                                        .frame(width: 44, height: 24)
                                        .background(PhoneTheme.accent.opacity(0.12 + ratio * 0.78), in: RoundedRectangle(cornerRadius: 4))
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func formatUnit(_ value: Double, unit: String?) -> String {
        let base = LatchUIStateValue.numberText(value, decimals: 1)
        return unit.map { "\(base) \($0)" } ?? base
    }
}

private struct NativeTabsBlockView: View {
    let items: [LatchUITabItem]
    let render: ([LatchUIBlock]) -> AnyView
    @State private var selectedId: String

    init(items: [LatchUITabItem], render: @escaping ([LatchUIBlock]) -> AnyView) {
        self.items = items
        self.render = render
        _selectedId = State(initialValue: items.first?.id ?? "")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Picker("标签", selection: $selectedId) {
                ForEach(items, id: \.id) { item in
                    Text(item.label).tag(item.id)
                }
            }
            .pickerStyle(.segmented)
            if let current = items.first(where: { $0.id == selectedId }) ?? items.first {
                render(current.blocks)
            }
        }
    }
}

private struct NativeCollapseBlockView: View {
    let title: String
    let render: () -> AnyView
    @State private var open: Bool

    init(title: String, defaultOpen: Bool, render: @escaping () -> AnyView) {
        self.title = title
        self.render = render
        _open = State(initialValue: defaultOpen)
    }

    var body: some View {
        DisclosureGroup(title, isExpanded: $open) {
            VStack(alignment: .leading, spacing: 8) { render() }
                .padding(.top, 6)
        }
        .font(.subheadline.weight(.medium))
        .foregroundStyle(PhoneTheme.ink)
        .padding(10)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border).allowsHitTesting(false))
    }
}

private struct NativeFormBlockView: View {
    let form: LatchUIFormBlock
    let onSubmit: (String, String) -> Void

    @State private var texts: [String: String]
    @State private var bools: [String: Bool]
    @State private var nums: [String: Double]
    @State private var picks: [String: Set<String>]
    @State private var error: String?

    init(form: LatchUIFormBlock, onSubmit: @escaping (String, String) -> Void) {
        self.form = form
        self.onSubmit = onSubmit
        var t: [String: String] = [:]
        var b: [String: Bool] = [:]
        var n: [String: Double] = [:]
        var p: [String: Set<String>] = [:]
        for field in form.fields {
            if let s = field.defaultString { t[field.id] = s }
            else if field.kind == .select { t[field.id] = field.options.first?.value ?? "" }
            else if let num = field.defaultNumber { t[field.id] = String(num) }
            b[field.id] = field.defaultBool ?? false
            n[field.id] = field.defaultNumber ?? field.min ?? 0
            p[field.id] = Set(field.defaultList ?? [])
        }
        _texts = State(initialValue: t)
        _bools = State(initialValue: b)
        _nums = State(initialValue: n)
        _picks = State(initialValue: p)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let title = form.title {
                Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(PhoneTheme.ink)
            }
            ForEach(form.fields, id: \.id) { field in
                VStack(alignment: .leading, spacing: 4) {
                    Text(field.label).font(.caption.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                    switch field.kind {
                    case .text, .textarea, .number:
                        TextField(field.placeholder ?? "", text: Binding(
                            get: { texts[field.id] ?? "" },
                            set: { texts[field.id] = $0 }
                        ))
                        .phoneField()
                        .font(.subheadline)
                    case .range:
                        if let domain = LatchUISliderDomain(min: field.min, max: field.max, step: field.step) {
                            Slider(
                                value: Binding(get: { domain.clamp(nums[field.id]) }, set: { nums[field.id] = $0 }),
                                in: domain.bounds,
                                step: domain.step
                            )
                            .tint(PhoneTheme.accent)
                        }
                    case .boolean:
                        Toggle(field.description ?? field.label, isOn: Binding(
                            get: { bools[field.id] ?? false },
                            set: { bools[field.id] = $0 }
                        ))
                        .tint(PhoneTheme.accent)
                    case .select:
                        Picker(field.label, selection: Binding(
                            get: { texts[field.id] ?? field.options.first?.value ?? "" },
                            set: { texts[field.id] = $0 }
                        )) {
                            ForEach(field.options, id: \.value) { opt in Text(opt.label).tag(opt.value) }
                        }
                        .pickerStyle(.menu)
                    case .multiselect:
                        ForEach(field.options, id: \.value) { opt in
                            let chosen = picks[field.id]?.contains(opt.value) == true
                            Button {
                                var next = picks[field.id] ?? []
                                if chosen { next.remove(opt.value) } else { next.insert(opt.value) }
                                picks[field.id] = next
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: chosen ? "checkmark.square.fill" : "square")
                                        .foregroundStyle(chosen ? PhoneTheme.accent : PhoneTheme.muted)
                                    Text(opt.label).font(.caption).foregroundStyle(PhoneTheme.ink)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            if let error {
                Text(error).font(.caption).foregroundStyle(PhoneTheme.red)
            }
            Button(form.submitLabel ?? "提交") { submit() }
                .buttonStyle(PhoneActionStyle(.primary))
        }
        .padding(10)
        .background(PhoneTheme.sunken, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
        .overlay(RoundedRectangle(cornerRadius: PhoneSurface.Radius.control).stroke(PhoneTheme.line, lineWidth: PhoneSurface.border).allowsHitTesting(false))
    }

    private func submit() {
        error = nil
        var lines: [String] = []
        if let prefix = form.promptPrefix { lines.append(prefix) }
        else if let title = form.title { lines.append(title) }
        for field in form.fields {
            let formatted: String
            switch field.kind {
            case .boolean:
                formatted = (bools[field.id] ?? false) ? "已开启" : "已关闭"
            case .range:
                // The value its slider shows; without a slider nobody chose one.
                formatted = LatchUISliderDomain(min: field.min, max: field.max, step: field.step).map { String($0.clamp(nums[field.id])) } ?? ""
            case .multiselect:
                let list = Array(picks[field.id] ?? []).sorted()
                if field.required && list.isEmpty { error = "请填写「\(field.label)」"; return }
                formatted = list.joined(separator: ", ")
            default:
                let raw = (texts[field.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if field.required && raw.isEmpty { error = "请填写「\(field.label)」"; return }
                formatted = raw
            }
            if LatchUIParser.containsSecret(formatted) {
                error = "请勿在此表单中填写密钥或凭据。"
                return
            }
            lines.append("- \(field.label): \(formatted.isEmpty ? "—" : formatted)")
        }
        onSubmit(lines.joined(separator: "\n"), form.submitMode)
    }
}
