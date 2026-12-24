import Foundation
import LatchNativeCore
import SwiftUI

/** A presented form can itself be compact on iPad; choose its presentation using the window that opens it. */
struct ConversationReferenceSheet: ViewModifier {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.horizontalSizeClass) private var widthClass
    @Binding var isPresented: Bool
    let target: String?
    let addToDraft: @MainActor (String, NativePendingWrite) async -> Bool

    func body(content: Content) -> some View {
        let regular = widthClass == .regular
        content.sheet(isPresented: $isPresented) {
            if let target, model.hasContentWindow, model.detail["canReferenceConversation"].bool {
                ConversationReferenceSources(target: target, regularWidth: regular) { request in
                    await addToDraft(target, request)
                }
            }
        }
    }
}

private struct ConversationReferenceSources: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .headline) private var headingSize = 20.0

    let target: String
    let regularWidth: Bool
    let addToDraft: @MainActor (NativePendingWrite) async -> Bool

    @State private var query = ""
    @State private var selectedID: String?
    @State private var choosing = false
    @State private var includeToolOutputs = false
    @State private var managing = false
    @State private var errorText: String?
    @State private var grantReadError: String?
    @State private var authorized: [NativeJSON] = []
    @State private var requests: [GrantSelection: String] = [:]

    private struct GrantSelection: Hashable {
        let target: String
        let source: String
        let outputs: Bool
    }

    private func isPrivate(_ task: NativeJSON) -> Bool {
        task["personal"] != .null || task["agent"] != .null || task["agentPrivate"].bool
    }

    private var valid: Bool {
        model.hasContentWindow && model.transportReady && model.canRun && model.sessionId == target && model.detail["canReferenceConversation"].bool
    }

    private func sources() -> [NativeJSON] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let privateTarget = isPrivate(model.currentSummary)
        return model.snapshot["tasks"].array.filter { task in
            guard let id = task["id"].string, id != target, !PhoneSpaces.isHiddenAuxiliary(task),
                  privateTarget || !isPrivate(task) else { return false }
            return term.isEmpty || title(task).localizedCaseInsensitiveContains(term)
        }.sorted { ($0["updatedAt"].string ?? "") > ($1["updatedAt"].string ?? "") }
    }

    private func title(_ task: NativeJSON) -> String {
        PhoneConversation.visible(task["title"].string ?? "未命名会话", preservingLayout: false)
    }

    private var scopeText: String {
        if !includeToolOutputs { return "发送后可读取确认时已结束的问答。" }
        let scope = isPrivate(model.currentSummary) ? "此设备可见" : "工作范围可见"
        return "发送后可读取确认时已结束的问答及\(scope)的工具输出。参数、思考和附件除外。"
    }

    var body: some View {
        Group {
            if regularWidth {
                if #available(iOS 18, *) {
                    sheetContent.frame(minHeight: 0, idealHeight: formHeight, maxHeight: formHeight)
                        .presentationSizing(.form.fitted(horizontal: false, vertical: true))
                        .presentationDragIndicator(.hidden)
                } else { sheetContent }
            } else {
                sheetContent
                    .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.fraction(0.84), .large])
                    .presentationDragIndicator(.visible)
            }
        }
        .presentationBackground(PhoneTheme.canvas)
        .presentationCornerRadius(24)
        .interactiveDismissDisabled(choosing)
        .task(id: target) { await readGrants() }
        .onChange(of: valid) { _, allowed in if !allowed { dismiss() } }
    }

    private var formHeight: CGFloat {
        let privateTarget = isPrivate(model.currentSummary)
        // Keep the search and confirmation in place as matches narrow.
        let count = model.snapshot["tasks"].array.lazy.filter {
            $0["id"].string != target && !PhoneSpaces.isHiddenAuxiliary($0) && (privateTarget || !isPrivate($0))
        }.prefix(7).count
        return typeSize.isAccessibilitySize ? 720 : max(340, 225 + CGFloat(count) * 58)
    }

    private var sheetContent: some View {
        VStack(spacing: 0) {
            header
            if valid {
                if managing {
                    grants
                } else {
                    let rows = sources()
                    InboxSearchField(query: $query, prompt: "搜索会话", identifier: "reference.search")
                        .padding(.horizontal, 20)
                    sourceList(rows)
                    footer(selected: selectedID.flatMap { id in rows.first { $0["id"].string == id } })
                        .onChange(of: query) { _, _ in
                            if !rows.contains(where: { $0["id"].string == selectedID }) { selectedID = nil }
                        }
                }
            }
        }
        .background(PhoneTheme.canvas)
    }

    private var header: some View {
        HStack(spacing: 8) {
            if managing {
                Button { managing = false; errorText = nil } label: {
                    Image(systemName: "chevron.backward").font(PhoneIcon.action).frame(width: 44, height: 44)
                }.buttonStyle(.plain).accessibilityLabel("返回")
            }
            Text(managing ? "已授权的引用" : "引用会话")
                .font(.system(size: headingSize, weight: .semibold)).foregroundStyle(PhoneTheme.ink)
                .accessibilityAddTraits(.isHeader)
            Spacer()
            Button { dismiss() } label: {
                Image(systemName: "xmark").font(.footnote.weight(.semibold)).foregroundStyle(PhoneTheme.ink2)
                    .frame(width: 28, height: 28).background(PhoneTheme.bubble, in: Circle())
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityLabel("关闭").accessibilityIdentifier("reference.close")
                .keyboardShortcut(.cancelAction).disabled(choosing)
        }.padding(.leading, managing ? 6 : 20).padding(.trailing, 12)
            .padding(.top, 12).padding(.bottom, 4)
    }

    private func sourceList(_ rows: [NativeJSON]) -> some View {
        VStack(spacing: 0) {
            HStack {
                Text(query.isEmpty ? "最近会话" : "搜索结果")
                    .font(.caption.weight(.semibold)).foregroundStyle(PhoneTheme.muted)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                if !authorized.isEmpty || grantReadError != nil {
                    Button {
                        PhoneKeyboard.dismiss(); errorText = nil; managing = true
                    } label: {
                        Text("已授权的引用")
                            .font(.footnote).foregroundStyle(PhoneTheme.ink2)
                            .frame(minHeight: 44)
                    }.buttonStyle(.plain).disabled(choosing)
                }
            }.frame(minHeight: authorized.isEmpty && grantReadError == nil ? 36 : 44).padding(.horizontal, 20)
            if rows.isEmpty {
                Spacer()
                VStack(spacing: 8) {
                    Image(systemName: query.isEmpty ? "bubble.left.and.bubble.right" : "magnifyingglass")
                        .font(.title2).foregroundStyle(PhoneTheme.muted).accessibilityHidden(true)
                    Text(query.isEmpty ? "没有可引用的会话" : "没有匹配的会话")
                        .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                    if !query.isEmpty {
                        Button("清除搜索") { query = "" }.buttonStyle(PhoneActionStyle(.quiet))
                    }
                }
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(rows) { source in
                            sourceRow(source)
                        }
                    }.padding(.horizontal, 10).padding(.bottom, 10)
                }
                .scrollDismissesKeyboard(.interactively)
                .overlay(alignment: .bottom) {
                    LinearGradient(colors: [PhoneTheme.canvas.opacity(0), PhoneTheme.canvas], startPoint: .top, endPoint: .bottom)
                        .frame(height: 10).allowsHitTesting(false).accessibilityHidden(true)
                }
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func sourceRow(_ source: NativeJSON) -> some View {
        let id = source["id"].string ?? ""
        let selected = selectedID == id
        let engine = model.runningEngine(source)
        let project = PhoneSessions.project(of: source, workspaces: model.snapshot["catalog"]["workspaces"].array)?["name"].string
        let subtitle = [engine.map { model.engineName($0) }, project].compactMap { $0 }.map { PhoneConversation.visible($0, preservingLayout: false) }.joined(separator: " · ")
        let date = PhoneTime.parse(source["updatedAt"]).map { PhoneTime.message($0, now: model.hostNow()) }

        return Button {
            PhoneKeyboard.dismiss(); errorText = nil; selectedID = id
        } label: {
            HStack(spacing: 12) {
                EngineTile(mark: model.engineMark(engine), size: 18)
                    .frame(width: 34, height: 34).background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: title(source)).font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    if !subtitle.isEmpty || ((selected || typeSize.isAccessibilitySize) && date != nil) {
                        Text(verbatim: [subtitle, selected || typeSize.isAccessibilitySize ? date : nil].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                            .font(.caption).foregroundStyle(PhoneTheme.muted)
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
                if selected {
                    Image(systemName: "checkmark.circle.fill").font(.body.weight(.semibold))
                        .foregroundStyle(PhoneTheme.accent).accessibilityHidden(true)
                } else if let date, !typeSize.isAccessibilitySize {
                    Text(date).font(.caption.monospacedDigit()).foregroundStyle(PhoneTheme.muted)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 8).frame(minHeight: 58)
            .background(selected ? Color(uiColor: PhoneTheme.contentChipWash) : Color.clear, in: RoundedRectangle(cornerRadius: PhoneSurface.Radius.control))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).disabled(choosing)
        .accessibilityIdentifier("reference.source." + id)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func footer(selected: NativeJSON?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if let errorText {
                Label(errorText, systemImage: "exclamationmark.circle")
                    .font(.footnote).foregroundStyle(PhoneTheme.red)
            }
            let controls = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(alignment: .center, spacing: 16))
            controls {
                VStack(alignment: .leading, spacing: 0) {
                    Button { includeToolOutputs.toggle(); errorText = nil } label: {
                        HStack(spacing: 8) {
                            Image(systemName: includeToolOutputs ? "checkmark.square.fill" : "square")
                                .font(.body).foregroundStyle(includeToolOutputs ? PhoneTheme.accent : PhoneTheme.muted)
                            Text("包含工具输出").font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                        }.frame(minHeight: 44).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain).disabled(choosing)
                        .accessibilityRepresentation { Toggle("包含工具输出", isOn: $includeToolOutputs).disabled(choosing) }
                        .accessibilityIdentifier("reference.outputs")
                    Text(scopeText).font(.caption).foregroundStyle(PhoneTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Button { if let selected { confirm(selected) } } label: {
                    if choosing { ProgressView().controlSize(.small).frame(minWidth: 54) }
                    else { Text("引用").frame(minWidth: 54) }
                }.buttonStyle(PhoneActionStyle(.primary))
                    .disabled(selected == nil || choosing || model.busy)
                    .accessibilityLabel("引用").accessibilityIdentifier("reference.confirm")
                    .accessibilityHint(selected.map { "将“" + title($0) + "”加入草稿" } ?? "先选择一条会话")
            }
        }.padding(.horizontal, 20).padding(.top, 4).padding(.bottom, 10)
            .background(PhoneTheme.canvas)
            .overlay(alignment: .top) { Divider() }
    }

    private var grants: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if let grantReadError {
                    Label(grantReadError, systemImage: "exclamationmark.circle").font(.footnote).foregroundStyle(PhoneTheme.red)
                    Button("重试") { Task { await readGrants() } }.buttonStyle(PhoneActionStyle(.quiet))
                } else if authorized.isEmpty {
                    Text("暂无已授权引用").font(.subheadline).foregroundStyle(PhoneTheme.muted)
                }
                ForEach(authorized, id: \.referenceID) { item in
                    if let ref = item["reference"].string {
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(verbatim: title(model.summary(of: item["source"].string ?? "")))
                                    .font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                                if item["includeToolOutputs"].bool {
                                    Text("含工具输出").font(.caption).foregroundStyle(PhoneTheme.muted)
                                }
                            }
                            Spacer()
                            Button("撤销", role: .destructive) { revoke(ref) }
                                .buttonStyle(PhoneActionStyle(.quiet)).disabled(model.busy || choosing)
                        }.padding(.vertical, 6)
                        Divider()
                    }
                }
                if let errorText { Text(errorText).font(.footnote).foregroundStyle(PhoneTheme.red) }
            }.padding(.horizontal, 20)
        }
    }

    private func confirm(_ source: NativeJSON) {
        guard valid, !choosing, !model.busy, let id = source["id"].string, selectedID == id, id != target,
              let current = model.snapshot["tasks"].array.first(where: { $0["id"].string == id }),
              !isPrivate(current) || isPrivate(model.currentSummary) else { return }
        let selection = GrantSelection(target: target, source: id, outputs: includeToolOutputs)
        let rid = requests[selection] ?? UUID().uuidString
        requests[selection] = rid
        choosing = true; errorText = nil
        Task {
            defer { choosing = false }
            do {
                var fields: [String: NativeJSON] = ["source": .string(id), "history": .string("all-settled")]
                if selection.outputs { fields["includeToolOutputs"] = .bool(true) }
                let request = try NativePendingWrite(method: .post, path: "/link/api/tasks/\(target)/conversation-references", fields: fields, requestId: rid)
                if await addToDraft(request) { dismiss() }
                else if valid { errorText = model.error ?? "未能添加引用，请重试。" }
            } catch { model.report(error); errorText = PhoneFailures.words(error) }
        }
    }

    private func revoke(_ ref: String) {
        guard valid, !choosing, !model.busy else { return }
        choosing = true; errorText = nil
        Task {
            defer { choosing = false }
            do {
                let request = try NativePendingWrite(method: .delete, path: "/link/api/tasks/\(target)/conversation-references", fields: ["reference": .string(ref)])
                if await model.submit(request) {
                    authorized.removeAll { $0["reference"].string == ref }
                    if authorized.isEmpty { managing = false }
                } else { errorText = model.error ?? "未能撤销引用，请重试。" }
            } catch { model.report(error); errorText = PhoneFailures.words(error) }
        }
    }

    private func readGrants() async {
        guard valid, let workspace = model.workspace else { return }
        let host = model.generation, reading = model.contentGeneration
        do {
            let value = try await workspace.read("/link/api/tasks/\(target)/conversation-references", body: true)
            if !Task.isCancelled, valid, model.generation == host, model.contentGeneration == reading {
                authorized = value["references"].array; grantReadError = nil
            }
        } catch {
            if !Task.isCancelled, valid, model.generation == host, model.contentGeneration == reading {
                model.report(error); grantReadError = PhoneFailures.words(error)
            }
        }
    }
}

private extension NativeJSON {
    var referenceID: String? { self["reference"].string }
}

struct ReplyCitation: Sendable {
    let insert: @MainActor @Sendable (String, String, Int) -> Void
}
extension EnvironmentValues {
    @Entry var replyCitation: ReplyCitation? = nil
}

struct OriginalReplyPassage: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let quote: PhoneReplyQuote
    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    if model.hasContentWindow, model.sessionId == quote.session,
                       let message = model.detail["messages"].array.first(where: { $0["id"].string == quote.message && $0["role"].string == "assistant" }),
                       let text = message["text"].string {
                        VStack(alignment: .leading, spacing: 8) {
                            if let original = quote.original(in: text) {
                                let ns = original.text as NSString
                                ConversationText(text: ns.substring(to: original.range.location))
                                Text(quote.text).font(PhoneTheme.body).padding(8).background(PhoneTheme.bubble).id("passage")
                                ConversationText(text: ns.substring(from: NSMaxRange(original.range)))
                            } else { ConversationText(text: text) }
                        }.padding().task { proxy.scrollTo("passage", anchor: .center) }
                    }
                }
            }
            .navigationTitle("引用原文")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
        }
    }
}
