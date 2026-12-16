import Foundation
import ImageIO
import LatchNativeCore
@preconcurrency import PDFKit
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import WebKit

struct PreviewItem: Identifiable, Hashable {
    let id = UUID()
    let name: String
    let text: String?
    let image: UIImage?
    let pdfDocument: PDFDocument?
    let highlighted: NSAttributedString?
    let lease: BodyLease
    var format: PreviewTextFormat = .plain
    /** A text file the Host offers to edit, with the version this read fixed. */
    var edit: PreviewEdit? = nil
    init(name: String, text: String?, url: URL? = nil, image: UIImage? = nil, pdfDocument: PDFDocument? = nil,
         highlighted: NSAttributedString? = nil, lease: BodyLease, format: PreviewTextFormat = .plain, edit: PreviewEdit? = nil) {
        self.name = name; self.text = text; self.image = image; self.pdfDocument = pdfDocument
        self.highlighted = highlighted; self.lease = lease; self.format = format; self.edit = edit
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

/** One-shot ownership transfer of a freshly created Foundation/PDFKit value off-main-thread back to MainActor. */
private struct PreviewTransferBox<T>: @unchecked Sendable {
    let value: T
}

@MainActor enum PreviewFiles {
    static func clear() {}
    static func discard(_ item: PreviewItem) {
        _ = item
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
    static func thumbCacheKey(etag: String, maxPixels: Int) -> String {
        let hex = etag.trimmingCharacters(in: CharacterSet(charactersIn: "\""))
        return "thumb-\(hex)-\(maxPixels)"
    }
    static func attachmentCacheKey(id: String, etagPrefix: String, maxPixels: Int) -> String {
        let hex = etagPrefix.trimmingCharacters(in: CharacterSet(charactersIn: "\""))
        return "att-\(id)-\(hex)-\(maxPixels)"
    }
    /** Pure local EncryptedVault read + pixel-only redraw off MainActor: zero network RTT for previously verified images. */
    static func cachedPictureFromVault(cacheName: String, maxPixels: Int = 1200, lease: BodyLease, workspace: NativeWorkspace) async -> UIImage? {
        guard lease.valid,
              let cached = await workspace.cachedAsset(name: cacheName, lease: lease),
              let cg = await Task.detached(priority: .userInitiated, operation: { redrawn(cached, maxPixels: maxPixels) }).value,
              lease.valid else { return nil }
        return UIImage(cgImage: cg)
    }
    /**
     * A message's raster image attachment drawn where it is: checks EncryptedVault directly by `(id, sha256)` before
     * any network call, then falls back to resolve + Host JPEG thumbnail (40x-150x fewer bytes) + full bytes.
     * Kept only in memory; never opens a content window or writes plaintext disk files.
     */
    static func picture(attachment id: String, sha256: String? = nil, lease: BodyLease, workspace: NativeWorkspace) async throws -> UIImage {
        try lease.requireValid()
        // Fast path: if this exact attachment ID + content hash was already verified & cached in EncryptedVault, skip resolve RTT entirely.
        if let sha256, sha256.count >= 32 {
            let attKey = attachmentCacheKey(id: id, etagPrefix: String(sha256.prefix(32)), maxPixels: 960)
            if let hit = await cachedPictureFromVault(cacheName: attKey, maxPixels: 1200, lease: lease, workspace: workspace) {
                return hit
            }
        }
        let meta = try await workspace.resolveAttachment(id)
        guard meta["source"].string == "attachment", meta["attachmentId"].string == id, !meta["secret"].bool, meta["actions"]["preview"].bool,
              meta["kind"].string == "image", ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(meta["mime"].string ?? ""),
              let handle = meta["handle"].string, let etag = meta["etag"].string, let size = meta["size"].integer, size > 0, size <= 8_388_608 else { throw NativeFailure.unsupported }
        let attKey = attachmentCacheKey(id: id, etagPrefix: etag, maxPixels: 960)
        if let hit = await cachedPictureFromVault(cacheName: attKey, maxPixels: 1200, lease: lease, workspace: workspace) {
            return hit
        }
        let legacyKey = thumbCacheKey(etag: etag, maxPixels: 960)
        if let cached = await workspace.cachedAsset(name: legacyKey, lease: lease),
           let cg = await Task.detached(priority: .userInitiated, operation: { redrawn(cached, maxPixels: 1200) }).value {
            try lease.requireValid()
            await workspace.storeCachedAsset(cached, name: attKey, lease: lease)
            return UIImage(cgImage: cg)
        }
        let data: Data
        if let thumb = try? await workspace.fileThumbnail(handle: handle, etag: etag, maxPixels: 960, attachment: true) {
            data = thumb
            await workspace.storeCachedAsset(thumb, name: attKey, lease: lease)
        } else {
            data = try await workspace.fileWholeBytes(handle: handle, etag: etag, size: Int(size), attachment: true)
            if data.count <= 524_288 {
                await workspace.storeCachedAsset(data, name: attKey, lease: lease)
            }
        }
        try lease.requireValid()
        guard let image = await Task.detached(priority: .userInitiated, operation: { redrawn(data, maxPixels: 1200) }).value else { throw NativeFailure.unsupported }
        return UIImage(cgImage: image)
    }
    /** Validates and extracts previewable raster image metadata from a `/files/resolve` file entry. */
    struct ResolvedImageFile {
        let handle: String
        let etag: String
        let etagHex: String
        let size: Int
        let pixels: CGSize?
    }
    static func parseResolvedImage(_ meta: NativeJSON) -> ResolvedImageFile? {
        guard !meta["secret"].bool, meta["actions"]["preview"].bool, meta["kind"].string == "image",
              ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(meta["mime"].string ?? ""),
              let handle = meta["handle"].string, let etag = meta["etag"].string,
              let size = meta["size"].integer, size > 0, size <= 20_971_520 else { return nil }
        let hex = etag.trimmingCharacters(in: CharacterSet(charactersIn: "\""))
        let width = meta["width"].integer.flatMap { (1...100_000).contains($0) ? CGFloat($0) : nil }
        let height = meta["height"].integer.flatMap { (1...100_000).contains($0) ? CGFloat($0) : nil }
        let pixels = width.flatMap { w in height.map { CGSize(width: w, height: $0) } }
        return ResolvedImageFile(handle: handle, etag: etag, etagHex: hex, size: Int(size), pixels: pixels)
    }
    /** Loads a pre-resolved project/session image thumbnail, preferring EncryptedVault before network. */
    static func picture(resolved meta: ResolvedImageFile, lease: BodyLease, workspace: NativeWorkspace, access: NativeFileAccess?) async throws -> UIImage {
        try lease.requireValid()
        let cacheName = thumbCacheKey(etag: meta.etag, maxPixels: 960)
        if let hit = await cachedPictureFromVault(cacheName: cacheName, maxPixels: 1200, lease: lease, workspace: workspace) {
            return hit
        }
        let data: Data
        if let thumb = try? await workspace.fileThumbnail(handle: meta.handle, etag: meta.etag, maxPixels: 960, attachment: false, access: access) {
            data = thumb
            await workspace.storeCachedAsset(thumb, name: cacheName, lease: lease)
        } else if meta.size <= 8_388_608 {
            data = try await workspace.fileWholeBytes(handle: meta.handle, etag: meta.etag, size: meta.size, attachment: false, access: access)
            if data.count <= 524_288 {
                await workspace.storeCachedAsset(data, name: cacheName, lease: lease)
            }
        } else {
            throw PhonePreviewFailure.tooLarge(isImage: true)
        }
        try lease.requireValid()
        guard let image = await Task.detached(priority: .userInitiated, operation: { redrawn(data, maxPixels: 1200) }).value else { throw PhonePreviewFailure.imageDecode }
        return UIImage(cgImage: image)
    }
    /**
     * A local project/session image referenced from Markdown (`![alt](path)`), resolved under the open session's file rules,
     * fetched as a Host JPEG thumbnail when available, and redrawn from pixels only in memory.
     */
    static func picture(reference: String, session: String, lease: BodyLease, workspace: NativeWorkspace, access: NativeFileAccess?) async throws -> (image: UIImage, meta: ResolvedImageFile) {
        try lease.requireValid()
        let resolved = try await workspace.resolveFile(sessionId: session, reference: reference, rootId: nil, access: access)
        guard let entry = resolved["files"].array.first, entry["status"].string == "ok",
              let meta = parseResolvedImage(entry["file"]) else { throw NativeFailure.unsupported }
        let image = try await picture(resolved: meta, lease: lease, workspace: workspace, access: access)
        return (image, meta)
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
        guard let entry = resolved["files"].array.first else { throw PhonePreviewFailure.missing }
        guard entry["status"].string == "ok" else { throw PhonePreviewFailure.fromResolveStatus(entry["status"].string) }
        return try await load(meta: entry["file"], lease: lease, reference: reference, root: root, session: session, workspace: workspace, attachment: false, access: access, progress: progress)
    }
    private static func load(meta: NativeJSON, lease: BodyLease, reference: String, root: String?, session: String, workspace: NativeWorkspace,
        attachment: Bool, access: NativeFileAccess? = nil, progress: (@Sendable (Int, Int) -> Void)?) async throws -> PreviewItem {
        if let problem = PhonePreviewFailure.checkMetadata(meta) { throw problem }
        guard let handle = meta["handle"].string, let etag = meta["etag"].string, let kind = meta["kind"].string,
              let name = meta["name"].string, let size = meta["size"].integer else { throw PhonePreviewFailure.unsupported }
        let mime = (meta["mime"].string ?? "").lowercased()
        let text = ["text", "code", "markdown", "csv", "html"].contains(kind) || mime == "text/html"
        let raster = kind == "image" && ["image/png", "image/jpeg", "image/webp", "image/gif"].contains(mime)
        if raster {
            let previewKey = attachment ? attachmentCacheKey(id: reference, etagPrefix: etag, maxPixels: 1600) : thumbCacheKey(etag: etag, maxPixels: 1600)
            if let hit = PhonePictures.cachedPreview(previewKey, lease: lease) {
                return PreviewItem(name: name, text: nil, image: hit, lease: lease)
            }
            if let cached = await cachedPictureFromVault(cacheName: previewKey, maxPixels: 4096, lease: lease, workspace: workspace) {
                PhonePictures.storePreview(cached, for: previewKey, lease: lease)
                return PreviewItem(name: name, text: nil, image: cached, lease: lease)
            }
            progress?(0, Int(size))
            let data: Data
            if size > 300_000, let thumb = try? await workspace.fileThumbnail(handle: handle, etag: etag, maxPixels: 1600, attachment: attachment, access: access) {
                data = thumb
                await workspace.storeCachedAsset(thumb, name: previewKey, lease: lease)
                progress?(Int(size), Int(size))
            } else if size > 300_000, let thumb = try? await workspace.fileThumbnail(handle: handle, etag: etag, maxPixels: 960, attachment: attachment, access: access) {
                data = thumb
                await workspace.storeCachedAsset(thumb, name: previewKey, lease: lease)
                progress?(Int(size), Int(size))
            } else if size <= 8_388_608 {
                data = try await workspace.fileWholeBytes(handle: handle, etag: etag, size: Int(size), explicitOpen: true, attachment: attachment, access: access, progress: progress)
                if data.count <= 524_288 {
                    await workspace.storeCachedAsset(data, name: previewKey, lease: lease)
                }
            } else {
                throw PhonePreviewFailure.tooLarge(isImage: true)
            }
            try Task.checkCancellation(); try lease.requireValid()
            guard let cg = await Task.detached(priority: .userInitiated, operation: { redrawn(data, maxPixels: 4096) }).value else { throw PhonePreviewFailure.imageDecode }
            try Task.checkCancellation(); try lease.requireValid()
            let image = UIImage(cgImage: cg)
            PhonePictures.storePreview(image, for: previewKey, lease: lease)
            return PreviewItem(name: name, text: nil, image: image, lease: lease)
        }
        progress?(0, Int(size))
        let data = try await workspace.fileWholeBytes(handle: handle, etag: etag, size: Int(size), explicitOpen: true, attachment: attachment, access: access, progress: progress)
        try Task.checkCancellation(); try lease.requireValid()
        if text {
            guard let value = String(data: data, encoding: .utf8) else { throw NativeFailure.unsupported }
            let edit = !attachment && PhoneFileEdit.offered(meta, canRun: true, wholeText: data.count == Int(size), text: value)
                ? PreviewEdit(sessionId: session, handle: handle, baseHash: PhoneFileEdit.baseHash(data), reference: reference, root: root) : nil
            let format = PreviewTextFormat(meta: meta, session: session, attachment: attachment, access: access)
            let highlighted: NSAttributedString?
            switch format {
            case let .code(language):
                highlighted = await Task.detached(priority: .userInitiated) {
                    PreviewTransferBox(value: CodeHighlight.attributed(PhoneConversation.visible(value), language: language, size: 13))
                }.value.value
            case .html:
                highlighted = await Task.detached(priority: .userInitiated) {
                    PreviewTransferBox(value: CodeHighlight.attributed(PhoneConversation.visible(value), language: "html", size: 13))
                }.value.value
            default:
                highlighted = nil
            }
            try Task.checkCancellation(); try lease.requireValid()
            return PreviewItem(name: name, text: value, highlighted: highlighted, lease: lease, format: format, edit: edit)
        }
        // In-memory PDFKit document decoded off-main-thread: zero temp files, single parse.
        guard data.starts(with: Data("%PDF-".utf8)) else { throw NativeFailure.unsupported }
        let document = await Task.detached(priority: .userInitiated) { PreviewTransferBox(value: PDFDocument(data: data)) }.value.value
        try Task.checkCancellation(); try lease.requireValid()
        guard let document else { throw NativeFailure.unsupported }
        return PreviewItem(name: name, text: nil, pdfDocument: document, lease: lease)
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
                                ConversationText(rich: item.highlighted ?? CodeHighlight.attributed(PhoneConversation.visible(text), language: language, size: 13), wraps: false)
                                    .padding().frame(maxWidth: .infinity, alignment: .leading)
                            }
                        } else if case .html = item.format {
                            ScrollView(.horizontal, showsIndicators: true) {
                                ConversationText(rich: item.highlighted ?? CodeHighlight.attributed(PhoneConversation.visible(text), language: "html", size: 13), wraps: false)
                                    .padding().frame(maxWidth: .infinity, alignment: .leading)
                            }
                        } else {
                            ConversationText(text: text, monospaced: true).padding().frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            } else if let document = item.pdfDocument {
                PDFPreviewView(document: document, lease: item.lease)
            } else if let image = item.image {
                RasterImageView(image: image, lease: item.lease)
            }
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
/** In-memory zoomable raster image preview: zero decrypted temporary files, zero PNG re-encode MainActor stalls. */
private struct RasterImageView: UIViewRepresentable {
    let image: UIImage
    let lease: BodyLease
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> UIScrollView {
        let scroll = UIScrollView()
        scroll.backgroundColor = UIColor(PhoneTheme.canvas)
        scroll.minimumZoomScale = 1
        scroll.maximumZoomScale = 6
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.bouncesZoom = true
        scroll.delegate = context.coordinator

        let imageView = UIImageView(image: lease.valid ? image : nil)
        imageView.contentMode = .scaleAspectFit
        imageView.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(imageView)
        NSLayoutConstraint.activate([
            imageView.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
            imageView.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
            imageView.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor),
            imageView.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
            imageView.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
            imageView.heightAnchor.constraint(equalTo: scroll.frameLayoutGuide.heightAnchor),
        ])
        context.coordinator.imageView = imageView
        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.toggleZoom(_:)))
        doubleTap.numberOfTapsRequired = 2
        scroll.addGestureRecognizer(doubleTap)
        context.coordinator.scrollView = scroll
        return scroll
    }
    func updateUIView(_ scroll: UIScrollView, context: Context) {
        if !lease.valid {
            context.coordinator.imageView?.image = nil
            scroll.zoomScale = 1
        }
    }
    static func dismantleUIView(_ scroll: UIScrollView, coordinator: Coordinator) {
        coordinator.imageView?.image = nil
    }
    final class Coordinator: NSObject, UIScrollViewDelegate {
        weak var imageView: UIImageView?
        weak var scrollView: UIScrollView?
        func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }
        @objc func toggleZoom(_ gesture: UITapGestureRecognizer) {
            guard let scroll = scrollView else { return }
            if scroll.zoomScale > 1.05 {
                scroll.setZoomScale(1, animated: true)
            } else {
                let point = gesture.location(in: imageView)
                let size = CGSize(width: scroll.bounds.width / 2.5, height: scroll.bounds.height / 2.5)
                scroll.zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: true)
            }
        }
    }
}

/** In-memory PDFKit preview with zero temporary files and all external link clicks blocked. */
private struct PDFPreviewView: UIViewRepresentable {
    let document: PDFDocument
    let lease: BodyLease
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.backgroundColor = UIColor(PhoneTheme.canvas)
        view.delegate = context.coordinator
        if lease.valid { view.document = document }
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
    @MainActor private static var cachedBlockRule: WKContentRuleList?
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
        let guarded = Self.withCSP(html)
        if let list = Self.cachedBlockRule {
            web.configuration.userContentController.add(list)
            if lease.valid { web.loadHTMLString(guarded, baseURL: nil) }
        } else {
            let rule = #"[{"trigger":{"url-filter":".*"},"action":{"type":"block"}}]"#
            WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "latch-html-block-all", encodedContentRuleList: rule) { list, _ in
                Task { @MainActor in
                    if let list {
                        Self.cachedBlockRule = list
                        web.configuration.userContentController.add(list)
                    }
                    if lease.valid { web.loadHTMLString(guarded, baseURL: nil) }
                }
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
