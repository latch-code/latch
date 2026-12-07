import Foundation
import ImageIO
import LatchNativeCore
import PDFKit
import QuickLook
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import WebKit

struct PreviewItem: Identifiable, Hashable {
    let id = UUID()
    let name: String
    let text: String?
    let url: URL?
    let pdfData: Data?
    let lease: BodyLease
    var format: PreviewTextFormat = .plain
    /** A text file the Host offers to edit, with the version this read fixed. */
    var edit: PreviewEdit? = nil
    init(name: String, text: String?, url: URL?, pdfData: Data? = nil, lease: BodyLease, format: PreviewTextFormat = .plain, edit: PreviewEdit? = nil) {
        self.name = name; self.text = text; self.url = url; self.pdfData = pdfData; self.lease = lease; self.format = format; self.edit = edit
    }
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

struct PreviewEdit: Equatable {
    let sessionId: String
    let handle: String
    let baseHash: String
    let reference: String
    let root: String?
}

@MainActor enum PreviewFiles {
    private static var temporary: [URL] = []
    static func clear() {
        for url in temporary { try? FileManager.default.removeItem(at: url) }
        temporary.removeAll()
    }
    static func discard(_ item: PreviewItem) {
        guard let folder = item.url?.deletingLastPathComponent(), temporary.contains(folder) else { return }
        try? FileManager.default.removeItem(at: folder); temporary.removeAll { $0 == folder }
    }
    static func purgeAbandoned() {
        let keys: [URLResourceKey] = [.isDirectoryKey, .isSymbolicLinkKey]
        guard let entries = FileManager.default.enumerator(at: FileManager.default.temporaryDirectory,
            includingPropertiesForKeys: keys, options: [.skipsSubdirectoryDescendants, .skipsHiddenFiles]) else { return }
        for _ in 0..<2000 {
            guard let url = entries.nextObject() as? URL else { break }
            let name = url.lastPathComponent
            guard name.hasPrefix("latch-preview-"), UUID(uuidString: String(name.dropFirst(14))) != nil,
                  let values = try? url.resourceValues(forKeys: Set(keys)), values.isDirectory == true, values.isSymbolicLink != true else { continue }
            try? FileManager.default.removeItem(at: url)
        }
    }
    /**
     * A PNG, JPEG, WebP or GIF, sniffed by its bytes rather than its name, redrawn from its pixels alone at most
     * `maxPixels` on its longer side. Anything else, or a picture whose stated size is absurd, is nil.
     */
    nonisolated static func redrawn(_ data: Data, maxPixels: Int) -> CGImage? {
        let allowed = [UTType.png.identifier, UTType.jpeg.identifier, UTType.webP.identifier, UTType.gif.identifier]
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary), CGImageSourceGetCount(source) > 0,
              let actualType = CGImageSourceGetType(source) as String?, allowed.contains(actualType),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? NSNumber, let height = properties[kCGImagePropertyPixelHeight] as? NSNumber,
              width.doubleValue > 0, height.doubleValue > 0, width.doubleValue <= 100_000, height.doubleValue <= 100_000,
              width.doubleValue * height.doubleValue <= 100_000_000 else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels, kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
    }
    /**
     * A message's raster image attachment drawn where it is: read through the window already open, never opening one or
     * asking for Face ID, and kept only in memory. The Host audits each read, so the caller keeps one per window.
     */
    static func picture(attachment id: String, lease: BodyLease, workspace: NativeWorkspace) async throws -> UIImage {
        try lease.requireValid()
        let meta = try await workspace.resolveAttachment(id)
        guard meta["source"].string == "attachment", meta["attachmentId"].string == id, !meta["secret"].bool, meta["actions"]["preview"].bool,
              meta["kind"].string == "image", ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(meta["mime"].string ?? ""),
              let handle = meta["handle"].string, let etag = meta["etag"].string, let size = meta["size"].integer, size > 0, size <= 8_388_608 else { throw NativeFailure.unsupported }
        var data = Data()
        while data.count < size {
            try Task.checkCancellation(); try lease.requireValid()
            let count = min(1_048_576, Int(size) - data.count)
            data.append(try await workspace.fileBytes(handle: handle, etag: etag, offset: data.count, count: count, attachment: true))
        }
        try lease.requireValid()
        guard let image = await Task.detached(priority: .userInitiated, operation: { redrawn(data, maxPixels: 1200) }).value else { throw NativeFailure.unsupported }
        return UIImage(cgImage: image)
    }
    /**
     * A local project/session image referenced from Markdown (`![alt](path)`), resolved under the open session's file rules
     * and redrawn from pixels only in memory. Never loads external URLs, never writes temp files.
     */
    static func picture(reference: String, session: String, lease: BodyLease, workspace: NativeWorkspace, access: NativeFileAccess?) async throws -> UIImage {
        try lease.requireValid()
        let resolved = try await workspace.resolveFile(sessionId: session, reference: reference, rootId: nil, access: access)
        guard let entry = resolved["files"].array.first, entry["status"].string == "ok" else { throw NativeFailure.unsupported }
        let meta = entry["file"]
        guard !meta["secret"].bool, meta["actions"]["preview"].bool, meta["kind"].string == "image",
              ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(meta["mime"].string ?? ""),
              let handle = meta["handle"].string, let etag = meta["etag"].string, let size = meta["size"].integer, size > 0, size <= 8_388_608 else { throw NativeFailure.unsupported }
        var data = Data()
        while data.count < size {
            try Task.checkCancellation(); try lease.requireValid()
            let count = min(1_048_576, Int(size) - data.count)
            data.append(try await workspace.fileBytes(handle: handle, etag: etag, offset: data.count, count: count, attachment: false, access: access))
        }
        try lease.requireValid()
        guard let image = await Task.detached(priority: .userInitiated, operation: { redrawn(data, maxPixels: 1200) }).value else { throw NativeFailure.unsupported }
        return UIImage(cgImage: image)
    }
    /** The root a sent attachment's chip opens with; no folder ID has this shape. */
    static let attachmentRoot = "@attachment"
    static func load(reference: String, root: String?, session: String, workspace: NativeWorkspace, access: NativeFileAccess? = nil, progress: (@Sendable (Int, Int) -> Void)? = nil) async throws -> PreviewItem {
        guard let lease = await workspace.lease() else { throw NativeFailure.expired }
        if let access {
            guard root != attachmentRoot, access.transport.valid, access.lease.sameWindow(as: lease) else { throw NativeFailure.contextChanged }
            try access.lease.requireValid()
        }
        if root == attachmentRoot {
            // A message's own attachment: a short-lived handle bound to this device, read through the same bounded ranges.
            let meta = try await workspace.resolveAttachment(reference)
            guard meta["source"].string == "attachment", meta["attachmentId"].string == reference else { throw NativeFailure.unsupported }
            return try await load(meta: meta, lease: lease, reference: reference, root: nil, session: session, workspace: workspace, attachment: true, progress: progress)
        }
        let resolved = try await workspace.resolveFile(sessionId: session, reference: reference, rootId: root, access: access)
        guard let entry = resolved["files"].array.first, entry["status"].string == "ok" else { throw NativeFailure.unsupported }
        return try await load(meta: entry["file"], lease: lease, reference: reference, root: root, session: session, workspace: workspace, attachment: false, access: access, progress: progress)
    }
    private static func load(meta: NativeJSON, lease: BodyLease, reference: String, root: String?, session: String, workspace: NativeWorkspace,
        attachment: Bool, access: NativeFileAccess? = nil, progress: (@Sendable (Int, Int) -> Void)?) async throws -> PreviewItem {
        guard !meta["secret"].bool, meta["actions"]["preview"].bool,
              let handle = meta["handle"].string, let etag = meta["etag"].string, let kind = meta["kind"].string,
              let name = meta["name"].string, let size = meta["size"].integer, size <= 8_388_608 else { throw NativeFailure.unsupported }
        let mime = (meta["mime"].string ?? "").lowercased()
        let text = ["text", "code", "markdown", "csv", "html"].contains(kind) || mime == "text/html"
        let pdf = kind == "pdf" || mime == "application/pdf" || name.lowercased().hasSuffix(".pdf")
        let raster = kind == "image" && ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(mime)
        guard text || pdf || raster, !text || size <= 524_288 else { throw NativeFailure.unsupported }
        var data = Data()
        progress?(0, Int(size))
        while data.count < size {
            try Task.checkCancellation(); try lease.requireValid()
            let offset = data.count, total = Int(size), count = min(1_048_576, total - offset)
            data.append(try await workspace.fileBytes(handle: handle, etag: etag, offset: offset, count: count, explicitOpen: true, attachment: attachment, access: access) { done, _ in progress?(offset + done, total) })
        }
        try Task.checkCancellation(); try lease.requireValid()
        if text {
            guard let value = String(data: data, encoding: .utf8) else { throw NativeFailure.unsupported }
            let edit = !attachment && PhoneFileEdit.offered(meta, canRun: true, wholeText: data.count == Int(size), text: value)
                ? PreviewEdit(sessionId: session, handle: handle, baseHash: PhoneFileEdit.baseHash(data), reference: reference, root: root) : nil
            let format = PreviewTextFormat(meta: meta, session: session, attachment: attachment, access: access)
            return PreviewItem(name: name, text: value, url: nil, lease: lease, format: format, edit: edit)
        }
        if pdf {
            // In-memory PDFKit document: never touches Quick Look or writes temporary files.
            guard data.starts(with: Data("%PDF-".utf8)), PDFDocument(data: data) != nil else { throw NativeFailure.unsupported }
            return PreviewItem(name: name, text: nil, url: nil, pdfData: data, lease: lease)
        }
        guard let image = redrawn(data, maxPixels: 4096), let png = UIImage(cgImage: image).pngData(), png.count <= 8_388_608 else { throw NativeFailure.unsupported }
        try lease.requireValid()
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("latch-preview-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false,
            attributes: [.posixPermissions: 0o700, .protectionKey: FileProtectionType.complete])
        let url = folder.appendingPathComponent("preview.png")
        do {
            try png.write(to: url, options: [.atomic, .completeFileProtection])
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
            try lease.requireValid(); temporary.append(folder)
            return PreviewItem(name: name, text: nil, url: url, lease: lease)
        } catch { try? FileManager.default.removeItem(at: folder); throw error }
    }
}

struct NativePreviewView: View {
    @EnvironmentObject private var model: PhoneModel
    @Environment(\.dismiss) private var dismiss
    let item: PreviewItem
    @State private var path: [PreviewItem] = []

    var body: some View {
        NavigationStack(path: $path) {
            page(item)
                .navigationDestination(for: PreviewItem.self) { page($0) }
        }
        .onChange(of: path) { old, new in
            for removed in old where !new.contains(removed) { PreviewFiles.discard(removed) }
        }
        .onDisappear { for linked in path { PreviewFiles.discard(linked) } }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in dismiss() }
        .onChange(of: model.contentGeneration) { _, _ in dismiss() }
    }

    private func page(_ item: PreviewItem) -> some View {
        PreviewPage(item: item, follow: { path.append($0) }, close: { dismiss() }).id(item.id)
    }
}

private struct PreviewPage: View {
    @EnvironmentObject private var model: PhoneModel
    @State var item: PreviewItem
    let follow: (PreviewItem) -> Void
    let close: () -> Void
    @State private var editing = false
    @State private var saved = false
    @State private var source = false
    @State private var request: String?
    @State private var unavailable = false

    var body: some View {
        Group {
            if !item.lease.valid { PhoneStateView(title: "内容已锁定", detail: "关闭后重新打开", symbol: "lock") }
            else if let text = item.text {
                if case .html = item.format, !source {
                    SandboxedHTMLPreviewView(html: text, lease: item.lease)
                } else {
                    ScrollView {
                        if case let .markdown(origin) = item.format, !source {
                            MarkdownView(text: text, open: origin == nil ? nil : { link, _ in
                                guard request == nil, let origin, valid(origin) else { return }
                                request = origin.reference(link)
                            }, cacheParsedText: false, allowsFile: { link in
                                guard let origin, valid(origin) else { return false }
                                return origin.reference(link) != nil
                            }).padding().frame(maxWidth: .infinity, alignment: .leading)
                        } else if case let .code(language) = item.format {
                            ScrollView(.horizontal, showsIndicators: true) {
                                ConversationText(rich: CodeHighlight.attributed(PhoneConversation.visible(text), language: language, size: 13), wraps: false)
                                    .padding().frame(maxWidth: .infinity, alignment: .leading)
                            }
                        } else if case .html = item.format {
                            ScrollView(.horizontal, showsIndicators: true) {
                                ConversationText(rich: CodeHighlight.attributed(PhoneConversation.visible(text), language: "html", size: 13), wraps: false)
                                    .padding().frame(maxWidth: .infinity, alignment: .leading)
                            }
                        } else {
                            ConversationText(text: text, monospaced: true).padding().frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            } else if let pdfData = item.pdfData {
                PDFPreviewView(data: pdfData, lease: item.lease)
            } else if item.url != nil { RasterQuickLook(item: item) }
        }
        .navigationTitle(item.name).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) { Button("完成", action: close) }
            if item.lease.valid, {
                switch item.format { case .markdown, .html: return true; default: return false }
            }() {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(source ? "预览" : "源码") { source.toggle() }.disabled(request != nil)
                }
            }
            if let edit = item.edit, item.text != nil, model.canRun, item.lease.valid {
                let running = ["running", "waiting-approval"].contains(model.summary(of: edit.sessionId)["status"].string ?? "")
                ToolbarItem(placement: .topBarLeading) {
                    Button(saved ? "已保存" : "编辑") { editing = true }.disabled(running || saved || request != nil)
                        .accessibilityLabel(running ? "Agent 运行中，不能编辑" : saved ? "已保存" : "编辑")
                }
            }
        }
        .fullScreenCover(isPresented: $editing) {
            if let edit = item.edit, let text = item.text {
                FileEditorView(name: item.name, edit: edit, original: text) { next in
                    if let next { item = next; saved = true; Task { try? await Task.sleep(for: .seconds(2)); saved = false } }
                }
            }
        }
        .task(id: request) {
            guard let request else { return }
            defer { self.request = nil }
            guard case let .markdown(origin?) = item.format, valid(origin) else { return }
            let generation = model.contentGeneration
            do {
                let next = try await model.preview(reference: request, root: origin.root, session: origin.session, access: origin.access)
                guard !Task.isCancelled, model.contentGeneration == generation, valid(origin),
                      item.lease.sameWindow(as: next.lease) else { PreviewFiles.discard(next); return }
                follow(next)
            } catch {
                if !Task.isCancelled, model.contentGeneration == generation, valid(origin) { unavailable = true }
            }
        }
        .alert("无法预览这个文件", isPresented: $unavailable) { Button("好") {} }
        .onChange(of: model.privateSnapshot.epoch) { _, _ in editing = false }
    }

    private func valid(_ origin: PreviewDocumentOrigin) -> Bool {
        guard item.lease.valid, let access = model.currentFileAccess else { return false }
        return access.transport === origin.access.transport && item.lease.sameWindow(as: access.lease)
    }
}
private struct RasterQuickLook: UIViewControllerRepresentable {
    let item: PreviewItem
    func makeCoordinator() -> Coordinator { Coordinator(item) }
    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController(); controller.dataSource = context.coordinator; controller.delegate = context.coordinator
        return controller
    }
    func updateUIViewController(_ controller: QLPreviewController, context: Context) { if !item.lease.valid { controller.dismiss(animated: false) } }
    final class Coordinator: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
        let item: PreviewItem
        init(_ item: PreviewItem) { self.item = item }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { item.lease.valid && item.url != nil ? 1 : 0 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
            (item.lease.valid ? item.url : nil) as NSURL? ?? NSURL(fileURLWithPath: "/nonexistent-latch-preview")
        }
        nonisolated func previewController(_ controller: QLPreviewController, shouldOpen url: URL, for item: any QLPreviewItem) -> Bool { false }
    }
}

/** In-memory PDFKit preview with zero temporary files and all external link clicks blocked. */
private struct PDFPreviewView: UIViewRepresentable {
    let data: Data
    let lease: BodyLease
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.backgroundColor = UIColor(PhoneTheme.canvas)
        view.delegate = context.coordinator
        if lease.valid { view.document = PDFDocument(data: data) }
        return view
    }
    func updateUIView(_ view: PDFView, context: Context) {
        if !lease.valid { view.document = nil }
    }
    static func dismantleUIView(_ view: PDFView, coordinator: Coordinator) {
        view.document = nil
    }
    final class Coordinator: NSObject, PDFViewDelegate {
        func pdfViewWillClick(onLink sender: PDFView, with url: URL) {}
    }
}

/** Non-persistent, script-disabled, zero-network HTML preview: blocks all external loads and navigations. */
private struct SandboxedHTMLPreviewView: UIViewRepresentable {
    let html: String
    let lease: BodyLease
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.dataDetectorTypes = []
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.isOpaque = false
        web.backgroundColor = UIColor(PhoneTheme.canvas)
        let rule = #"[{"trigger":{"url-filter":".*"},"action":{"type":"block"}}]"#
        let guarded = Self.withCSP(html)
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "latch-html-block-all", encodedContentRuleList: rule) { list, _ in
            Task { @MainActor in
                if let list { web.configuration.userContentController.add(list) }
                if lease.valid { web.loadHTMLString(guarded, baseURL: nil) }
            }
        }
        return web
    }
    func updateUIView(_ web: WKWebView, context: Context) {
        if !lease.valid { web.loadHTMLString("", baseURL: nil) }
    }
    static func dismantleUIView(_ web: WKWebView, coordinator: Coordinator) {
        web.stopLoading()
        web.loadHTMLString("", baseURL: nil)
    }
    private static func withCSP(_ raw: String) -> String {
        let meta = #"<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:;"><meta name="viewport" content="width=device-width, initial-scale=1.0">"#
        if let range = raw.range(of: "<head>", options: .caseInsensitive) {
            var copy = raw
            copy.insert(contentsOf: meta, at: range.upperBound)
            return copy
        }
        return "<!doctype html><html><head>\(meta)</head><body>\(raw)</body></html>"
    }
    final class Coordinator: NSObject, WKNavigationDelegate {
        private var initialDone = false
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
            if !initialDone, navigationAction.navigationType == .other,
               navigationAction.request.url == nil || navigationAction.request.url?.absoluteString == "about:blank" {
                initialDone = true
                decisionHandler(.allow)
                return
            }
            decisionHandler(.cancel)
        }
    }
}
