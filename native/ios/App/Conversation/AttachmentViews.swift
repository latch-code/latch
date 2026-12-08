import LatchNativeCore
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/** A sent attachment in its message: tapping previews what Quick Look may show; other formats stay a label. */
struct SentAttachmentChip: View {
    let chip: PhoneAttachChip
    let open: () -> Void
    var body: some View {
        Button(action: open) {
            HStack(spacing: 6) {
                Image(systemName: chip.icon.symbol).font(.caption)
                Text(chip.name).lineLimit(1).truncationMode(.middle)
                Text(chip.size).foregroundStyle(PhoneTheme.faint)
            }
            .font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink2)
            .padding(.horizontal, 10).frame(minHeight: 32)
            .background(PhoneTheme.raised, in: Capsule()).overlay(Capsule().stroke(PhoneTheme.line))
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain).disabled(!chip.opens)
        .accessibilityLabel(chip.name + "，" + chip.size).accessibilityHint(chip.opens ? "预览" : "这种格式不能在手机预览")
    }
}

/**
 * A message's PNG and JPEG attachments drawn as themselves, as the web draws them: one alone at its own shape, several
 * as square tiles. Until a window is open, or for anything else, the tile holds its place with the picture mark.
 * Pressing one shows it large through the ordinary preview.
 */
struct MessagePictures: View {
    let chips: [PhoneAttachChip]
    /** An agent's picture is there to be looked at, so it is drawn larger. */
    var output = false
    var alignment: HorizontalAlignment = .leading
    let open: (PhoneAttachChip) -> Void
    var body: some View {
        if chips.count == 1, let chip = chips.first {
            AttachmentPicture(chip: chip, size: single(chip)) { open(chip) }
        } else {
            let side: CGFloat = output ? 128 : 96
            LazyVGrid(columns: Array(repeating: GridItem(.fixed(side), spacing: 6), count: min(chips.count, output ? 2 : 3)), alignment: alignment, spacing: 6) {
                ForEach(chips) { chip in AttachmentPicture(chip: chip, size: CGSize(width: side, height: side)) { open(chip) } }
            }
        }
    }
    private func single(_ chip: PhoneAttachChip) -> CGSize {
        let box = output ? CGSize(width: 300, height: 320) : CGSize(width: 220, height: 240)
        guard let pixels = chip.pixels else { return CGSize(width: min(box.width, 180), height: min(box.height, 180)) }
        let ratio = CGFloat(pixels.width) / CGFloat(pixels.height)
        var size = CGSize(width: box.width, height: box.width / ratio)
        if size.height > box.height { size = CGSize(width: box.height * ratio, height: box.height) }
        return CGSize(width: max(size.width, 72), height: max(size.height, 56))
    }
}

struct AttachmentPicture: View {
    @Environment(\.phoneContentWindow) private var window
    @Environment(\.phoneModel) private var phone
    let chip: PhoneAttachChip
    let size: CGSize
    let open: () -> Void
    @State private var image: UIImage?
    @State private var imageEpoch: UUID?
    var body: some View {
        #if LATCH_SCREENS
        let _ = RenderProbe.note("picture")
        #endif
        let held = imageEpoch == window.epoch ? image : nil
        let shown = held ?? (window.open ? phone.model?.cachedPicture(attachment: chip.id) : nil)
        Button(action: open) {
            ZStack {
                PhoneTheme.sunken
                if let shown { Image(uiImage: shown).resizable().scaledToFill().transition(.opacity) }
                else { Image(systemName: "photo").font(.system(size: 20)).foregroundStyle(PhoneTheme.faint) }
            }
            .frame(width: size.width, height: size.height).clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(PhoneTheme.line))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("图片：" + chip.name).accessibilityHint("预览")
        .task(id: "\(chip.id)|\(window.open ? "open" : "closed")|\(window.epoch?.uuidString ?? "")") {
            guard window.open, let model = phone.model, model.hasContentWindow else {
                image = nil; imageEpoch = nil
                #if LATCH_SCREENS
                WindowProbe.picture(shown: false)
                #endif
                return
            }
            if let hit = model.cachedPicture(attachment: chip.id) {
                image = hit; imageEpoch = window.epoch
                #if LATCH_SCREENS
                WindowProbe.picture(shown: true)
                #endif
                return
            }
            let started = ContinuousClock.now
            let found = await model.picture(attachment: chip.id, sha256: chip.sha256, priority: .visible)
            guard !Task.isCancelled else { return }
            if started.duration(to: .now) < .milliseconds(40) {
                image = found; imageEpoch = window.epoch
            } else {
                withAnimation(.easeOut(duration: 0.16)) { image = found; imageEpoch = window.epoch }
            }
            #if LATCH_SCREENS
            WindowProbe.picture(shown: found != nil)
            #endif
        }
    }
}

extension PhoneAttachIcon {
    /** The SF Symbol for this type: a picture, text, a PDF, a video, a sound, an archive or any other document. */
    var symbol: String {
        switch self {
        case .image: "photo"
        case .text: "doc.text"
        case .pdf: "doc.richtext"
        case .video: "film"
        case .audio: "waveform"
        case .archive: "doc.zipper"
        case .document: "doc"
        }
    }
}

/** Which picker the ＋ opened. */
enum AttachSource: String, Identifiable { case photos, camera, files; var id: String { rawValue } }

/** One input menu for attachments, commands and the options offered by this composer. */
struct ComposerMenu<Options: View>: View {
    @EnvironmentObject private var model: PhoneModel
    let key: String?
    let harness: NativeJSON
    let selection: NativeJSON?
    @Binding var source: AttachSource?
    @ViewBuilder let options: () -> Options

    var body: some View {
        Menu {
            if let key { Section { attachments(key) } }
            options()
        } label: { plus }
        .buttonStyle(.plain).accessibilityLabel("更多输入选项")
    }

    @ViewBuilder private func attachments(_ key: String) -> some View {
        if model.attachLocked(key) {
            Button("添加附件") { model.attachTrays[key, default: PhoneAttachTray()].note = PhoneAttachments.lockedWords }
        } else if model.tray(key).items.count >= PhoneAttachments.perMessage {
            Button("添加附件") { model.attachTrays[key]?.note = PhoneAttachments.tooMany }
        } else if let caps = model.attachState(key).caps, caps.any {
            if caps.takesImages {
                Button(caps.takesVideos ? "照片与视频" : "照片", systemImage: "photo.on.rectangle") { source = .photos }
                if UIImagePickerController.isSourceTypeAvailable(.camera) {
                    let cameraVideos = caps.takesVideos && Self.cameraSupportsVideo
                    Button(cameraVideos ? "拍照或录像" : "拍照", systemImage: "camera") { source = .camera }
                }
            }
            Button("文件", systemImage: "folder") { source = .files }
        } else {
            Button("添加附件") { model.explainAttach(key, harness: harness, selection: selection) }
        }
    }

    private static var cameraSupportsVideo: Bool {
        UIImagePickerController.availableMediaTypes(for: .camera)?.contains(UTType.movie.identifier) == true
    }

    private var plus: some View {
        Image(systemName: "plus").scaledFont(18, weight: .medium, relativeTo: .body).foregroundStyle(PhoneTheme.ink2)
            .dynamicTypeSize(...DynamicTypeSize.accessibility2)
            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
    }
}

/** The attachments waiting to go with the message, each with its own progress, retry and removal. */
struct AttachmentRows: View {
    @EnvironmentObject private var model: PhoneModel
    let key: String
    let selection: NativeJSON?
    /** Side inset: a full-width composer insets its rows; a sheet's padded column does not. */
    var inset: CGFloat = 12
    var body: some View {
        let tray = model.tray(key)
        VStack(alignment: .leading, spacing: 6) {
            if !tray.items.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) { ForEach(tray.items) { item in row(item) } }.padding(.horizontal, inset)
                }
            }
            if let note = tray.note {
                HStack(spacing: 8) {
                    Text(note).font(.caption).foregroundStyle(PhoneTheme.amber).fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Button { model.attachTrays[key]?.note = nil } label: { icon("xmark") }
                        .buttonStyle(.plain).accessibilityLabel("关闭附件提示")
                }.padding(.horizontal, inset + 4)
            }
        }
    }
    private func row(_ item: PhoneAttachDraft) -> some View {
        HStack(spacing: 8) {
            thumbnail(item)
            VStack(alignment: .leading, spacing: 2) {
                Text(item.name).font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.ink).lineLimit(1).truncationMode(.middle)
                status(item)
            }.frame(width: 120, alignment: .leading)
            trailing(item)
        }
        .padding(.leading, 6).padding(.trailing, 4).frame(minHeight: 52)
        .background(PhoneTheme.raised, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(borderColor(item)))
    }
    @ViewBuilder private func thumbnail(_ item: PhoneAttachDraft) -> some View {
        if let preview = item.thumbnail, let image = PhonePictures.draftThumbnail(id: item.id, data: preview) {
            ZStack {
                Image(uiImage: image).resizable().scaledToFill()
                if item.icon == .video {
                    Image(systemName: "play.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 20, height: 20)
                        .background(.black.opacity(0.55), in: Circle())
                }
            }
            .frame(width: 40, height: 40).clipShape(RoundedRectangle(cornerRadius: 8)).accessibilityHidden(true)
        } else {
            Image(systemName: item.icon.symbol).font(.system(size: 16)).foregroundStyle(PhoneTheme.muted).frame(width: 40, height: 40)
                .background(PhoneTheme.bubble, in: RoundedRectangle(cornerRadius: 8)).accessibilityHidden(true)
        }
    }
    @ViewBuilder private func status(_ item: PhoneAttachDraft) -> some View {
        switch item.status {
        case .preparing: Text("准备中…").font(.caption).foregroundStyle(PhoneTheme.muted)
        case let .uploading(done):
            ProgressView(value: done).tint(PhoneTheme.accent).frame(height: 4).accessibilityLabel("正在上传")
        case .ready: Text(PhoneAttachments.sizeText(item.size)).font(.caption).foregroundStyle(PhoneTheme.muted)
        case .unknown: Label("结果未知", systemImage: "clock").font(.caption).foregroundStyle(PhoneTheme.amber).lineLimit(1)
        case let .failed(words): Text(words).font(.caption).foregroundStyle(PhoneTheme.amber).lineLimit(2)
        case let .refused(words): Text(words).font(.caption).foregroundStyle(PhoneTheme.red).lineLimit(2)
        case let .confirm(words): Text(words).font(.caption).foregroundStyle(PhoneTheme.amber).lineLimit(2)
        }
    }
    /** Refused rows offer only 移除; 结果未知 and other failures offer 重试 with the same request. */
    @ViewBuilder private func trailing(_ item: PhoneAttachDraft) -> some View {
        // A row its message is being sent with, or an unconfirmed write carries, stays as it is: no retry, cancel or removal.
        if !model.attachLocked(key) { controls(item) }
    }
    @ViewBuilder private func controls(_ item: PhoneAttachDraft) -> some View {
        HStack(spacing: 2) {
            switch item.status {
            case .uploading:
                Button { Task { await model.cancelUpload(item.id) } } label: { icon("stop.circle") }
                    .accessibilityLabel("取消上传").accessibilityHint(PhoneConversation.visible(item.name, preservingLayout: false))
            case .failed, .unknown:
                if let selection {
                    Button { model.startUpload(key, id: item.id, selection: selection) } label: { icon("arrow.clockwise") }
                        .accessibilityLabel("重试上传").accessibilityHint(PhoneConversation.visible(item.name, preservingLayout: false))
                }
            case .confirm:
                if let selection {
                    Button { model.startUpload(key, id: item.id, selection: selection, acknowledge: true) } label: {
                        Text("仍然添加").font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink)
                            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }.accessibilityHint(PhoneConversation.visible(item.name, preservingLayout: false))
                }
            default: EmptyView()
            }
            if !isUploading(item) {
                Button { model.removeAttachment(key, id: item.id) } label: { icon("xmark") }
                    .accessibilityLabel("移除附件").accessibilityHint(PhoneConversation.visible(item.name, preservingLayout: false))
            }
        }.buttonStyle(.plain)
    }
    private func isUploading(_ item: PhoneAttachDraft) -> Bool { if case .uploading = item.status { true } else { false } }
    private func icon(_ name: String) -> some View {
        Image(systemName: name).font(.subheadline.weight(.medium)).foregroundStyle(PhoneTheme.ink2)
            .frame(width: 44, height: 44).contentShape(Rectangle())
    }
    private func borderColor(_ item: PhoneAttachDraft) -> Color {
        switch item.status {
        case .refused: PhoneTheme.red
        case .unknown, .failed, .confirm: PhoneTheme.amber
        default: PhoneTheme.line
        }
    }
}

/** The pickers. Photos and videos need no library permission; files come as this App's own copy, moved into the stage and read once. */
struct AttachPicker: View {
    let source: AttachSource
    /** Images are re-encoded under this; other files above `largest` are not read. */
    let imageLimit: Int
    let largest: Int
    /** The Host takes any file for this Harness; otherwise the pickers offer images (and text in Files) only. */
    let files: Bool
    let remaining: Int
    let done: @MainActor (PhoneAttachPick, [PhonePicked]) -> Void
    @State private var delivery = PickDelivery()
    @State private var showPreparing = false
    var body: some View {
        ZStack {
            Group {
                switch source {
                case .photos:
                    PhotoPicker(limit: imageLimit, largest: largest, allowsVideos: files, remaining: remaining, onStart: track(cancelOnDisappear: true), done: deliver)
                        .ignoresSafeArea()
                case .camera:
                    CameraPicker(limit: imageLimit, largest: largest, allowsVideos: files, onStart: track(cancelOnDisappear: true), done: deliver)
                        .ignoresSafeArea()
                case .files:
                    FilePicker(imageLimit: imageLimit, largest: largest, files: files, remaining: remaining, onStart: track(cancelOnDisappear: false), done: deliver)
                        .ignoresSafeArea()
                }
            }
            if showPreparing {
                Color.black.opacity(0.28).ignoresSafeArea()
                VStack(spacing: 10) {
                    ProgressView()
                    Text("正在准备附件…").font(PhoneTheme.caption).foregroundStyle(PhoneTheme.ink)
                    if source != .files {
                        Button("取消") {
                            showPreparing = false
                            delivery.cancel()
                            done(.cancelled, [])
                        }
                        .font(.footnote.weight(.medium)).foregroundStyle(PhoneTheme.muted)
                        .padding(.top, 2)
                    }
                }
                .padding(.horizontal, 22).padding(.vertical, 16)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14))
            }
        }
        // A picker that went away without answering (the document picker dismisses itself first) still says so;
        // dismissing Photos or Camera mid-export cancels any in-flight iCloud transfer or remux immediately.
        .onDisappear {
            if delivery.cancelOnDisappear && delivery.loading && !delivery.answered {
                showPreparing = false
                delivery.cancel()
                return
            }
            let delivery = delivery, done = done
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(2))
                if !delivery.answered && !delivery.loading { done(.lost, []) }
            }
        }
    }
    private func track(cancelOnDisappear: Bool) -> @MainActor @Sendable (Task<Void, Never>) -> Void {
        let delivery = delivery
        return { task in
            delivery.begin(task, cancelOnDisappear: cancelOnDisappear)
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(150))
                if delivery.loading && !delivery.answered { showPreparing = true }
            }
        }
    }
    private var deliver: @MainActor @Sendable ([PhonePicked]?) -> Void {
        let delivery = delivery, done = done
        return { picked in
            showPreparing = false
            // A second answer adds nothing: what it staged goes at once.
            guard delivery.take() else { for item in picked ?? [] { PhoneAttachStage.remove(item.file) }; return }
            if let picked { done(.files(picked.count), picked) } else { done(.cancelled, []) }
        }
    }
}

/** One answer per picker. Tracks in-flight preparation so dismissing Photos/Camera cancels downloads and exports. */
@MainActor final class PickDelivery {
    private(set) var answered = false
    private(set) var loading = false
    private(set) var cancelOnDisappear = false
    private var task: Task<Void, Never>?
    func begin(_ task: Task<Void, Never>, cancelOnDisappear: Bool) {
        if answered { task.cancel(); return }
        self.task = task; loading = true; self.cancelOnDisappear = cancelOnDisappear
    }
    func cancel() {
        answered = true; loading = false
        task?.cancel(); task = nil
    }
    func take() -> Bool {
        if answered { return false }
        answered = true; loading = false; task = nil
        return true
    }
}

/** Thread-safe bridge for cancelling an `NSItemProvider` transfer when its enclosing Swift `Task` cancels. */
private final class ProviderProgressBox: @unchecked Sendable {
    private let lock = NSLock()
    private var progress: Progress?
    private var cancelled = false
    func set(_ value: Progress) {
        lock.lock()
        let shouldCancel = cancelled
        progress = value
        lock.unlock()
        if shouldCancel { value.cancel() }
    }
    func cancel() {
        lock.lock()
        cancelled = true
        let value = progress
        lock.unlock()
        value?.cancel()
    }
}

/** Single-owner transfer of an `NSItemProvider` from `PHPickerViewControllerDelegate` into its `@MainActor` prep task. */
private struct PickerItem: @unchecked Sendable {
    let index: Int
    let provider: NSItemProvider
}

/** Caps simultaneous picker item preparation to balance multi-core throughput against peak RAM/disk use. */
private let pickerPrepConcurrency = 3

private struct PhotoPicker: UIViewControllerRepresentable {
    let limit: Int
    let largest: Int
    let allowsVideos: Bool
    let remaining: Int
    let onStart: @MainActor @Sendable (Task<Void, Never>) -> Void
    let done: @MainActor @Sendable ([PhonePicked]?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIViewController(context: Context) -> PHPickerViewController {
        // No library permission: the picker runs outside this App and hands over only what is chosen.
        var configuration = PHPickerConfiguration()
        configuration.filter = allowsVideos ? .any(of: [.images, .videos]) : .images
        configuration.selectionLimit = max(1, remaining)
        // Avoid slow Photos-side HEVC -> H.264 / HEIC -> JPEG transcoding; images are re-encoded in ImageIO and videos are remuxed.
        configuration.preferredAssetRepresentationMode = .current
        let controller = PHPickerViewController(configuration: configuration); controller.delegate = context.coordinator
        return controller
    }
    func updateUIViewController(_ controller: PHPickerViewController, context: Context) {}
    final class Coordinator: NSObject, PHPickerViewControllerDelegate {
        let parent: PhotoPicker
        /** Held until it answers: SwiftUI may drop the representable before a self-dismissing picker calls back. */
        private var hold: Coordinator?
        init(_ parent: PhotoPicker) { self.parent = parent; super.init(); hold = self }
        private static func prepare(_ entry: PickerItem, limit: Int, largest: Int) async -> (Int, PhonePicked) {
            let picked = await prepareOnMain(entry, limit: limit, largest: largest)
            return (entry.index, picked)
        }
        @MainActor private static func prepareOnMain(_ entry: PickerItem, limit: Int, largest: Int) async -> PhonePicked {
            if let videoType = videoTypeIdentifier(for: entry.provider) {
                let name = entry.provider.suggestedName ?? "视频 \(entry.index + 1)"
                return await pickedVideo(entry.provider, type: videoType, name: name, largest: largest)
            }
            let name = entry.provider.suggestedName ?? "照片 \(entry.index + 1)"
            return await pickedImage(entry.provider, name: name, limit: limit)
        }
        func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
            let limit = parent.limit, largest = parent.largest, onStart = parent.onStart, done = parent.done
            hold = nil
            if results.isEmpty { done(nil); return }
            let items = results.prefix(PhoneAttachments.perMessage).enumerated().map { PickerItem(index: $0.offset, provider: $0.element.itemProvider) }
            let task = Task { @MainActor in
                var ordered = Array<PhonePicked?>(repeating: nil, count: items.count)
                await withTaskGroup(of: (Int, PhonePicked).self) { group in
                    var next = 0
                    while next < min(pickerPrepConcurrency, items.count), !Task.isCancelled {
                        let entry = items[next]; next += 1
                        group.addTask { await Coordinator.prepare(entry, limit: limit, largest: largest) }
                    }
                    while let (index, item) = await group.next() {
                        if Task.isCancelled { PhoneAttachStage.remove(item.file) } else { ordered[index] = item }
                        if next < items.count, !Task.isCancelled {
                            let entry = items[next]; next += 1
                            group.addTask { await Coordinator.prepare(entry, limit: limit, largest: largest) }
                        }
                    }
                }
                if Task.isCancelled {
                    for item in ordered { PhoneAttachStage.remove(item?.file) }
                    return
                }
                done(ordered.compactMap { $0 })
            }
            onStart(task)
        }
    }
}

/** Most specific movie/video type registered on `provider`, or nil when the provider carries no video. */
func videoTypeIdentifier(for provider: NSItemProvider) -> String? {
    let types = provider.registeredTypeIdentifiers.filter {
        guard let type = UTType($0) else { return false }
        return type.conforms(to: .movie) || type.conforms(to: .video)
    }
    return types.first { $0 != UTType.movie.identifier && $0 != UTType.video.identifier } ?? types.first
}

/** Copies a provider's video inside its transient callback, then strips metadata and stages it off the main actor. */
@MainActor func pickedVideo(_ provider: NSItemProvider, type: String, name: String, largest: Int, paste: Bool = false) async -> PhonePicked {
    let fallbackExt = UTType(type)?.preferredFilenameExtension ?? "mov"
    let failure = paste ? "没能粘贴视频。请长按输入框选「粘贴」，或从「＋ → 照片与视频」选择。" : PhoneAttachLoader.unreadableVideo
    enum CaptureResult: Sendable {
        case ready(url: URL, ext: String)
        case rejected(PhonePicked)
        case missing
    }
    func load(_ typeIdentifier: String) async -> CaptureResult {
        guard !Task.isCancelled else { return .missing }
        let box = ProviderProgressBox()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let progress = provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, _ in
                    guard let url else { continuation.resume(returning: .missing); return }
                    let ext = url.pathExtension.isEmpty ? fallbackExt : url.pathExtension.lowercased()
                    let displayName = PhoneAttachments.fileName(name, ext: ext, fallback: "视频")
                    let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
                    let size = values?.fileSize ?? 0
                    guard values?.isRegularFile == true, values?.isSymbolicLink != true else {
                        continuation.resume(returning: .rejected(PhonePicked(name: displayName, kind: nil, file: nil, size: size)))
                        return
                    }
                    guard size > 0, size <= largest else {
                        continuation.resume(returning: .rejected(PhonePicked(name: displayName, kind: .file, file: nil, size: size)))
                        return
                    }
                    guard let copy = try? PhoneAttachStage.capture(url, ext: ext) else {
                        continuation.resume(returning: .rejected(PhonePicked(name: displayName, kind: .file, file: nil, size: size, failure: failure)))
                        return
                    }
                    continuation.resume(returning: .ready(url: copy, ext: ext))
                }
                box.set(progress)
            }
        } onCancel: {
            box.cancel()
        }
    }
    var captured = await load(type)
    if case .missing = captured, !Task.isCancelled, type != UTType.movie.identifier,
       provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
        captured = await load(UTType.movie.identifier)
    }
    switch captured {
    case let .ready(url, ext):
        guard !Task.isCancelled else {
            try? FileManager.default.removeItem(at: url)
            return PhonePicked(name: PhoneAttachments.fileName(name, ext: ext, fallback: "视频"), kind: .file, file: nil, size: 1, failure: failure)
        }
        return await PhoneAttachLoader.video(url: url, name: name, largest: largest, preferredExtension: ext, removeSource: true)
    case let .rejected(picked):
        return picked
    case .missing:
        return PhonePicked(name: PhoneAttachments.fileName(name, ext: fallbackExt, fallback: "视频"), kind: .file, file: nil, size: 1, failure: failure)
    }
}

/** Routes a pasted media provider to video or image preparation according to the composer's Host capabilities. */
@MainActor func pickedMedia(_ provider: NSItemProvider, index: Int, caps: PhoneAttachCaps, paste: Bool = false) async -> PhonePicked {
    if let videoType = videoTypeIdentifier(for: provider) {
        let name = provider.suggestedName ?? "视频 \(index + 1)"
        let ext = UTType(videoType)?.preferredFilenameExtension ?? "mov"
        guard caps.takesVideos else {
            return PhonePicked(name: PhoneAttachments.fileName(name, ext: ext, fallback: "视频"), kind: .file, file: nil, size: 1)
        }
        return await pickedVideo(provider, type: videoType, name: name, largest: PhoneAttachments.limit(.file, caps), paste: paste)
    }
    let name = provider.suggestedName ?? (paste ? "截图 \(index + 1)" : "照片 \(index + 1)")
    guard caps.takesImages else {
        return PhonePicked(name: PhoneAttachments.fileName(name, ext: "jpg"), kind: .image, file: nil, size: 1)
    }
    return await pickedImage(provider, name: name, limit: PhoneAttachments.limit(.image, caps), paste: paste)
}

/** The picker and explicit Paste hand over image providers. Use their file while its URL is valid. */
@MainActor func pickedImage(_ provider: NSItemProvider, name: String, limit: Int, paste: Bool = false) async -> PhonePicked {
    let imageTypes = provider.registeredTypeIdentifiers.filter { UTType($0)?.conforms(to: .image) == true }
    let type = imageTypes.first { $0 != UTType.image.identifier } ?? UTType.image.identifier
    let fileBox = ProviderProgressBox()
    let file: PhonePicked? = await withTaskCancellationHandler {
        await withCheckedContinuation { continuation in
            let progress = provider.loadFileRepresentation(forTypeIdentifier: type) { url, _ in
                continuation.resume(returning: url.map { PhoneAttachLoader.image(url: $0, name: name, limit: limit) })
            }
            fileBox.set(progress)
        }
    } onCancel: {
        fileBox.cancel()
    }
    if let file { return file }
    let failure = paste ? "没能粘贴图片。请长按输入框选「粘贴」，或从「＋ → 照片」选择。" : PhoneAttachLoader.unreadable
    let missing = PhonePicked(name: name, kind: .image, file: nil, size: 1, failure: failure)
    guard paste, !Task.isCancelled else { return missing }
    // The iPad keyboard may offer the encoded PNG but deny a temporary file. Request just that representation.
    let dataBox = ProviderProgressBox()
    return await withTaskCancellationHandler {
        await withCheckedContinuation { continuation in
            let progress = provider.loadDataRepresentation(forTypeIdentifier: type) { data, _ in
                guard let data, !data.isEmpty else { continuation.resume(returning: missing); return }
                continuation.resume(returning: PhoneAttachLoader.image(data: data, name: name, limit: limit))
            }
            dataBox.set(progress)
        }
    } onCancel: {
        dataBox.cancel()
    }
}

private struct FilePicker: UIViewControllerRepresentable {
    let imageLimit: Int
    let largest: Int
    let files: Bool
    let remaining: Int
    let onStart: @MainActor @Sendable (Task<Void, Never>) -> Void
    let done: @MainActor @Sendable ([PhonePicked]?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        // A copy into this App's own sandbox: no lasting access to the original.
        let controller = UIDocumentPickerViewController(forOpeningContentTypes: files ? [.data] : [.image, .text], asCopy: true)
        controller.allowsMultipleSelection = remaining > 1; controller.delegate = context.coordinator
        return controller
    }
    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) {}
    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let parent: FilePicker
        /** Held until it answers: SwiftUI may drop the representable before a self-dismissing picker calls back. */
        private var hold: Coordinator?
        init(_ parent: FilePicker) { self.parent = parent; super.init(); hold = self }
        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            let imageLimit = parent.imageLimit, largest = parent.largest, onStart = parent.onStart, done = parent.done
            hold = nil
            let kept = Array(urls.prefix(PhoneAttachments.perMessage))
            for extra in urls.dropFirst(PhoneAttachments.perMessage) { try? FileManager.default.removeItem(at: extra) }
            let task = Task.detached {
                var ordered = Array<PhonePicked?>(repeating: nil, count: kept.count)
                await withTaskGroup(of: (Int, PhonePicked).self) { group in
                    var next = 0
                    func enqueue() {
                        guard next < kept.count else { return }
                        let index = next, url = kept[index]
                        next += 1
                        group.addTask { (index, await PhoneAttachLoader.pickedFile(url: url, imageLimit: imageLimit, largest: largest)) }
                    }
                    for _ in 0..<min(pickerPrepConcurrency, kept.count) { enqueue() }
                    while let (index, item) = await group.next() {
                        ordered[index] = item
                        enqueue()
                    }
                }
                await done(ordered.compactMap { $0 })
            }
            onStart(task)
        }
        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { parent.done(nil); hold = nil }
    }
}

private struct CameraPicker: UIViewControllerRepresentable {
    let limit: Int
    let largest: Int
    let allowsVideos: Bool
    let onStart: @MainActor @Sendable (Task<Void, Never>) -> Void
    let done: @MainActor @Sendable ([PhonePicked]?) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let controller = UIImagePickerController(); controller.sourceType = .camera
        if allowsVideos, let available = UIImagePickerController.availableMediaTypes(for: .camera),
           available.contains(UTType.movie.identifier) {
            controller.mediaTypes = [UTType.image.identifier, UTType.movie.identifier]
            controller.videoQuality = .typeHigh
        }
        controller.delegate = context.coordinator
        return controller
    }
    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        /** Held until it answers: SwiftUI may drop the representable before a self-dismissing picker calls back. */
        private var hold: Coordinator?
        init(_ parent: CameraPicker) { self.parent = parent; super.init(); hold = self }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            let limit = parent.limit, largest = parent.largest, onStart = parent.onStart, done = parent.done
            hold = nil
            if let mediaType = info[.mediaType] as? String, UTType(mediaType)?.conforms(to: .movie) == true,
               let mediaURL = info[.mediaURL] as? URL {
                let task = Task.detached {
                    let picked = await PhoneAttachLoader.video(url: mediaURL, name: "视频", largest: largest, removeSource: true)
                    if Task.isCancelled { PhoneAttachStage.remove(picked.file); return }
                    await done([picked])
                }
                onStart(task)
                return
            }
            let original = (info[.originalImage] as? UIImage)?.jpegData(compressionQuality: 0.95)
            let task = Task.detached {
                // The photo's metadata dictionary is never read; only its pixels are re-encoded.
                let picked = PhoneAttachLoader.camera(original, limit: limit)
                if Task.isCancelled { PhoneAttachStage.remove(picked.file); return }
                await done([picked])
            }
            onStart(task)
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.done(nil); hold = nil }
    }
}

/** What every composer with a ＋ needs: what may be attached, read again as it changes, and the picker it opens. */
struct AttachSupport: ViewModifier {
    @EnvironmentObject private var model: PhoneModel
    /** Nil where this composer takes no attachments. */
    let key: String?
    let selection: NativeJSON?
    let harness: NativeJSON
    @Binding var source: AttachSource?
    func body(content: Content) -> some View {
        content
            // Read again when the selection changes, or the Harness starts or reports what it takes, as the web does.
            .task(id: revision) { if let key { await model.loadAttachCaps(key, selection: selection, harness: harness) } }
            .onChange(of: key) { _, _ in source = nil }
            .onChange(of: model.contentGeneration) { _, _ in source = nil }
            .onChange(of: model.privateSnapshot.epoch) { _, _ in source = nil }
            .sheet(item: $source) { source in
                let host = model.generation, reading = model.contentGeneration, window = model.privateSnapshot.epoch
                let caps = key.flatMap { model.attachState($0).caps }, count = key.map { model.tray($0).items.count } ?? 0
                AttachPicker(source: source, imageLimit: caps.map { PhoneAttachments.limit(.image, $0) } ?? PhoneAttachments.streamBytes,
                    largest: caps.map { PhoneAttachments.limit($0.files ? .file : .text, $0) } ?? 0, files: caps?.files == true,
                    remaining: PhoneAttachments.perMessage - count) { pick, picked in
                    // The rows first, then the sheet goes: a pick never depends on the sheet still being there.
                    if model.finishAttachmentIntake(key, selection: selection, host: host, reading: reading, window: window, pick: pick, picked: picked) {
                        self.source = nil
                    }
                }
            }
    }
    private var revision: String {
        let selected = (try? selection?.encoded()).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        return [key ?? "", selected, PhoneAttachments.revision(harness), model.verifiedUntil == nil ? "closed" : "open", model.connected ? "on" : "off"].joined(separator: "|")
    }
}
