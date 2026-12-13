import CryptoKit
import LatchNativeCore
import UIKit

/**
 * Pictures drawn in the conversation, by attachment or project path, for the window they were read in.
 *
 * L1 (here, RAM only): decoded `UIImage` thumbnails, full-res previews, Markdown image dimensions, and Mermaid diagrams.
 * Cleared immediately on lock, background, window expiry, computer switch, scope change, or memory warning.
 * L2 (EncryptedVault): authenticated AES-GCM thumbnails & per-session image metadata indices, strictly requiring a live
 * `BodyLease` on every read and write. No plaintext image file is ever written to disk.
 */
@MainActor enum PhonePictures {
    enum Priority { case visible, prefetch }

    private struct Entry {
        let lease: BodyLease
        let image: UIImage
        let bytes: Int
        let etag: String?
    }

    struct ImageIndexItem: Codable {
        let etag: String
        let width: Int?
        let height: Int?
    }

    private struct ResolvedEntry {
        let lease: BodyLease
        let dataScope: String
        let meta: PreviewFiles.ResolvedImageFile
    }

    private struct Waiter {
        let id: UUID
        let priority: Priority
        let continuation: CheckedContinuation<Bool, Never>
    }

    // L1 decoded conversation thumbnails
    private static var images: [String: Entry] = [:]
    private static var order: [String] = []
    private static var totalBytes = 0
    private static let kept = 128
    private static let maxMemoryBytes = 72 * 1024 * 1024

    // L1 full-screen image previews
    private static var previews: [String: Entry] = [:]
    private static var previewOrder: [String] = []
    private static var previewBytes = 0
    private static let previewKept = 8
    private static let previewMaxBytes = 32 * 1024 * 1024

    // Window-scoped resolved file metadata & natural dimensions (prevents 56pt -> 360pt layout jumps)
    private static var dimensions: [String: CGSize] = [:]
    private static var resolvedFiles: [String: ResolvedEntry] = [:]
    private static var sessionIndexes: [String: [String: ImageIndexItem]] = [:]
    private static var hydratedSessions: Set<String> = []
    private static var resolvingBatches: Set<String> = []

    // Window-scoped Mermaid raster cache
    private struct MermaidEntry {
        let lease: BodyLease
        let diagram: MermaidDiagramImage
        let bytes: Int
    }
    private static var mermaidImages: [String: MermaidEntry] = [:]
    private static var mermaidOrder: [String] = []
    private static var mermaidBytes = 0
    private static var mermaidSizes: [String: CGSize] = [:]
    private static let mermaidKept = 24
    private static let mermaidMaxBytes = 24 * 1024 * 1024

    private static var loading: [String: Task<UIImage?, Never>] = [:]
    private static var draftThumbnails: [UUID: UIImage] = [:]
    private static var active = 0
    private static var activePrefetch = 0
    private static let maxVisibleConcurrent = 6
    private static let maxPrefetchConcurrent = 3
    private static var waiters: [Waiter] = []
    private static var memoryObserverInstalled = false
    #if LATCH_SCREENS
    static var staged: [String: UIImage] = [:]
    #endif

    private static func installMemoryObserverIfNeeded() {
        guard !memoryObserverInstalled else { return }
        memoryObserverInstalled = true
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated {
                images = [:]; order = []; totalBytes = 0
                previews = [:]; previewOrder = []; previewBytes = 0
                mermaidImages = [:]; mermaidOrder = []; mermaidBytes = 0
                draftThumbnails = [:]
            }
        }
    }

    private static func canStart(_ priority: Priority) -> Bool {
        if priority == .visible { return active < maxVisibleConcurrent }
        return active < maxVisibleConcurrent && activePrefetch < maxPrefetchConcurrent
    }

    private static func acquireSlot(_ priority: Priority) async -> Bool {
        if Task.isCancelled { return false }
        if canStart(priority) {
            active += 1
            if priority == .prefetch { activePrefetch += 1 }
            return true
        }
        let waiterId = UUID()
        let acquired = await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                if Task.isCancelled {
                    continuation.resume(returning: false)
                    return
                }
                if canStart(priority) {
                    active += 1
                    if priority == .prefetch { activePrefetch += 1 }
                    continuation.resume(returning: true)
                    return
                }
                waiters.append(Waiter(id: waiterId, priority: priority, continuation: continuation))
            }
        } onCancel: {
            Task { @MainActor in
                if let index = waiters.firstIndex(where: { $0.id == waiterId }) {
                    let removed = waiters.remove(at: index)
                    removed.continuation.resume(returning: false)
                }
            }
        }
        if !acquired || Task.isCancelled {
            if acquired { releaseSlot(priority) }
            return false
        }
        return true
    }

    private static func releaseSlot(_ priority: Priority) {
        active = max(0, active - 1)
        if priority == .prefetch { activePrefetch = max(0, activePrefetch - 1) }
        // Always wake visible waiters before prefetch waiters.
        if let index = waiters.firstIndex(where: { $0.priority == .visible && canStart(.visible) }) {
            let next = waiters.remove(at: index)
            active += 1
            next.continuation.resume(returning: true)
            return
        }
        if let index = waiters.firstIndex(where: { $0.priority == .prefetch && canStart(.prefetch) }) {
            let next = waiters.remove(at: index)
            active += 1
            activePrefetch += 1
            next.continuation.resume(returning: true)
        }
    }

    private static func estimatedBytes(_ image: UIImage) -> Int {
        guard let cg = image.cgImage else { return 256 * 1024 }
        return max(16_384, cg.bytesPerRow * cg.height)
    }

    private static func store(_ image: UIImage, for key: String, lease: BodyLease, etag: String? = nil) {
        installMemoryObserverIfNeeded()
        if let old = images.removeValue(forKey: key) { totalBytes = max(0, totalBytes - old.bytes) }
        let bytes = estimatedBytes(image)
        images[key] = Entry(lease: lease, image: image, bytes: bytes, etag: etag)
        totalBytes += bytes
        order.removeAll { $0 == key }
        order.append(key)
        while (order.count > kept || totalBytes > maxMemoryBytes), !order.isEmpty {
            let victim = order.removeFirst()
            if victim == key { continue }
            if let dropped = images.removeValue(forKey: victim) {
                totalBytes = max(0, totalBytes - dropped.bytes)
            }
        }
    }

    static func cachedPreview(_ key: String, lease: BodyLease) -> UIImage? {
        guard let hit = previews[key], hit.lease.sameWindow(as: lease), hit.lease.valid else { return nil }
        previewOrder.removeAll { $0 == key }
        previewOrder.append(key)
        return hit.image
    }

    static func storePreview(_ image: UIImage, for key: String, lease: BodyLease) {
        installMemoryObserverIfNeeded()
        if let old = previews.removeValue(forKey: key) { previewBytes = max(0, previewBytes - old.bytes) }
        let bytes = estimatedBytes(image)
        previews[key] = Entry(lease: lease, image: image, bytes: bytes, etag: nil)
        previewBytes += bytes
        previewOrder.removeAll { $0 == key }
        previewOrder.append(key)
        while (previewOrder.count > previewKept || previewBytes > previewMaxBytes), !previewOrder.isEmpty {
            let victim = previewOrder.removeFirst()
            if victim == key { continue }
            if let dropped = previews.removeValue(forKey: victim) {
                previewBytes = max(0, previewBytes - dropped.bytes)
            }
        }
    }

    // MARK: - Window-Bound Mermaid Cache

    private static func mermaidKey(source: String, dark: Bool) -> String {
        let digest = SHA256.hash(data: Data(source.utf8))
        let hex = digest.prefix(16).map { String(format: "%02x", $0) }.joined()
        return "\(dark ? "d" : "l"):\(hex)"
    }

    static func cachedMermaid(source: String, dark: Bool, lease: BodyLease) -> MermaidDiagramImage? {
        let key = mermaidKey(source: source, dark: dark)
        guard let hit = mermaidImages[key], hit.lease.sameWindow(as: lease), hit.lease.valid else { return nil }
        mermaidOrder.removeAll { $0 == key }
        mermaidOrder.append(key)
        return hit.diagram
    }

    static func cachedMermaidSize(source: String, dark: Bool) -> CGSize? {
        mermaidSizes[mermaidKey(source: source, dark: dark)]
    }

    static func storeMermaid(_ diagram: MermaidDiagramImage, source: String, dark: Bool, lease: BodyLease) {
        guard lease.valid else { return }
        installMemoryObserverIfNeeded()
        let key = mermaidKey(source: source, dark: dark)
        mermaidSizes[key] = diagram.size
        if mermaidSizes.count > 128 { mermaidSizes.removeAll(); mermaidSizes[key] = diagram.size }
        if let old = mermaidImages.removeValue(forKey: key) { mermaidBytes = max(0, mermaidBytes - old.bytes) }
        let bytes = estimatedBytes(diagram.image)
        mermaidImages[key] = MermaidEntry(lease: lease, diagram: diagram, bytes: bytes)
        mermaidBytes += bytes
        mermaidOrder.removeAll { $0 == key }
        mermaidOrder.append(key)
        while (mermaidOrder.count > mermaidKept || mermaidBytes > mermaidMaxBytes), !mermaidOrder.isEmpty {
            let victim = mermaidOrder.removeFirst()
            if victim == key { continue }
            if let dropped = mermaidImages.removeValue(forKey: victim) {
                mermaidBytes = max(0, mermaidBytes - dropped.bytes)
            }
        }
    }

    // MARK: - Clear & Lifecycle

    static func clear() {
        for task in loading.values { task.cancel() }
        let pending = waiters
        waiters = []
        for waiter in pending { waiter.continuation.resume(returning: false) }
        images = [:]; order = []; totalBytes = 0
        previews = [:]; previewOrder = []; previewBytes = 0
        dimensions = [:]; resolvedFiles = [:]; sessionIndexes = [:]; hydratedSessions = []; resolvingBatches = []
        mermaidImages = [:]; mermaidOrder = []; mermaidBytes = 0; mermaidSizes = [:]
        loading = [:]; draftThumbnails = [:]
        ReplyFileCache.clear()
    }

    static func draftThumbnail(id: UUID, data: Data) -> UIImage? {
        if let hit = draftThumbnails[id] { return hit }
        guard let image = UIImage(data: data) else { return nil }
        if draftThumbnails.count >= 64 { draftThumbnails.removeAll() }
        draftThumbnails[id] = image
        return image
    }

    // MARK: - Lookups & Dimensions

    static func fileKey(session: String, reference: String) -> String { "file:\(session):\(reference)" }

    static func cached(_ id: String, lease: BodyLease) -> UIImage? {
        guard let hit = images[id], hit.lease.sameWindow(as: lease), hit.lease.valid else { return nil }
        order.removeAll { $0 == id }
        order.append(id)
        return hit.image
    }

    static func knownDimensions(forFile reference: String, session: String) -> CGSize? {
        let key = fileKey(session: session, reference: reference)
        if let size = dimensions[key] { return size }
        if let hit = images[key] { return hit.image.size }
        return nil
    }

    private static func recordDimensions(_ size: CGSize?, for key: String) {
        guard let size, size.width > 0, size.height > 0 else { return }
        if dimensions.count > 512 { dimensions.removeAll() }
        dimensions[key] = size
    }

    // MARK: - Encrypted Session Image Metadata Index

    private static func indexAssetName(session: String, dataScope: String) -> String {
        let digest = SHA256.hash(data: Data("\(session)\0\(dataScope)".utf8))
        let hex = digest.prefix(16).map { String(format: "%02x", $0) }.joined()
        return "imgmeta-\(hex)"
    }

    static func hydrateSessionIndex(session: String, dataScope: String, lease: BodyLease, workspace: NativeWorkspace) async {
        let scopeKey = "\(session)|\(dataScope)"
        guard !hydratedSessions.contains(scopeKey), lease.valid else { return }
        hydratedSessions.insert(scopeKey)
        let name = indexAssetName(session: session, dataScope: dataScope)
        guard let data = await workspace.cachedAsset(name: name, lease: lease), lease.valid,
              let decoded = try? JSONDecoder().decode([String: ImageIndexItem].self, from: data) else { return }
        sessionIndexes[scopeKey] = decoded
        for (reference, item) in decoded {
            if let w = item.width, let h = item.height, w > 0, h > 0 {
                recordDimensions(CGSize(width: w, height: h), for: fileKey(session: session, reference: reference))
            }
        }
    }

    private static func persistSessionIndex(session: String, dataScope: String, lease: BodyLease, workspace: NativeWorkspace) {
        let scopeKey = "\(session)|\(dataScope)"
        guard lease.valid, var map = sessionIndexes[scopeKey], !map.isEmpty else { return }
        if map.count > 128 {
            let trimmed = Dictionary(uniqueKeysWithValues: Array(map.prefix(128)))
            map = trimmed
            sessionIndexes[scopeKey] = map
        }
        guard let data = try? JSONEncoder().encode(map), data.count <= 65_536 else { return }
        let name = indexAssetName(session: session, dataScope: dataScope)
        Task { await workspace.storeCachedAsset(data, name: name, lease: lease) }
    }

    // MARK: - Batched Markdown Image Resolution

    /**
     * Resolves up to 64 local Markdown image references in one HTTP POST, caches their handles/ETags/dimensions, and
     * evicts any stale cached thumbnail whose file changed or became unreadable on the Host.
     */
    static func batchResolveFiles(references: [String], session: String, dataScope: String, lease: BodyLease,
                                  workspace: NativeWorkspace, access: NativeFileAccess?) async -> Bool {
        guard !references.isEmpty, lease.valid else { return false }
        let scopeKey = "\(session)|\(dataScope)"
        var toResolve: [String] = []
        var seen = Set<String>()
        for ref in references where !ref.isEmpty && seen.insert(ref).inserted {
            let key = fileKey(session: session, reference: ref)
            if let existing = resolvedFiles[key], existing.lease.sameWindow(as: lease), existing.dataScope == dataScope { continue }
            if resolvingBatches.contains(key) { continue }
            toResolve.append(ref)
        }
        guard !toResolve.isEmpty else { return false }
        let batchKeys = toResolve.map { fileKey(session: session, reference: $0) }
        for key in batchKeys { resolvingBatches.insert(key) }
        defer { for key in batchKeys { resolvingBatches.remove(key) } }

        var anyInvalidated = false
        var indexChanged = false
        for start in stride(from: 0, to: toResolve.count, by: 64) {
            guard !Task.isCancelled, lease.valid else { return anyInvalidated }
            let chunk = Array(toResolve[start..<min(start + 64, toResolve.count)])
            guard let response = try? await workspace.resolveFiles(sessionId: session, references: chunk, rootId: nil, access: access),
                  !Task.isCancelled, lease.valid else { continue }
            var index = sessionIndexes[scopeKey] ?? [:]
            for entry in response["files"].array {
                guard let input = entry["input"].string else { continue }
                let key = fileKey(session: session, reference: input)
                if entry["status"].string == "ok", let meta = PreviewFiles.parseResolvedImage(entry["file"]) {
                    resolvedFiles[key] = ResolvedEntry(lease: lease, dataScope: dataScope, meta: meta)
                    recordDimensions(meta.pixels, for: key)
                    // If an earlier cached thumbnail came from a different ETag, evict it so the fresh version renders.
                    if let cachedEntry = images[key], let oldEtag = cachedEntry.etag, oldEtag != meta.etagHex {
                        if let dropped = images.removeValue(forKey: key) { totalBytes = max(0, totalBytes - dropped.bytes) }
                        order.removeAll { $0 == key }
                        anyInvalidated = true
                    }
                    let nextItem = ImageIndexItem(etag: meta.etagHex,
                        width: meta.pixels.map { Int($0.width) }, height: meta.pixels.map { Int($0.height) })
                    if index[input]?.etag != nextItem.etag || index[input]?.width != nextItem.width || index[input]?.height != nextItem.height {
                        index[input] = nextItem
                        indexChanged = true
                    }
                } else {
                    // File became missing, outside folders, or secret: withdraw any previously cached thumbnail immediately.
                    if let dropped = images.removeValue(forKey: key) {
                        totalBytes = max(0, totalBytes - dropped.bytes)
                        order.removeAll { $0 == key }
                        anyInvalidated = true
                    }
                    if index.removeValue(forKey: input) != nil { indexChanged = true }
                }
            }
            if indexChanged {
                sessionIndexes[scopeKey] = index
            }
        }
        if indexChanged {
            persistSessionIndex(session: session, dataScope: dataScope, lease: lease, workspace: workspace)
        }
        return anyInvalidated
    }

    /** Pure local EncryptedVault -> L1 RAM warm for already-cached attachments (zero network calls). */
    static func warmAttachmentFromVault(_ id: String, sha256: String?, lease: BodyLease, workspace: NativeWorkspace) async {
        guard let sha256, sha256.count >= 32, lease.valid, cached(id, lease: lease) == nil, loading[id] == nil else { return }
        let attKey = PreviewFiles.attachmentCacheKey(id: id, etagPrefix: String(sha256.prefix(32)), maxPixels: 960)
        if let hit = await PreviewFiles.cachedPictureFromVault(cacheName: attKey, maxPixels: 1200, lease: lease, workspace: workspace),
           !Task.isCancelled, lease.valid {
            store(hit, for: id, lease: lease, etag: String(sha256.prefix(32)))
        }
    }

    // MARK: - Attachment & File Loaders

    fileprivate static func load(_ id: String, sha256: String?, lease: BodyLease, workspace: NativeWorkspace, priority: Priority) async -> UIImage? {
        if let hit = cached(id, lease: lease) { return hit }
        if let running = loading[id] { return await running.value }
        let task = Task { @MainActor () -> UIImage? in
            // Fast local EncryptedVault hit bypasses network concurrency slots entirely (~2 ms off-main decode).
            if let sha256, sha256.count >= 32, lease.valid {
                let attKey = PreviewFiles.attachmentCacheKey(id: id, etagPrefix: String(sha256.prefix(32)), maxPixels: 960)
                if let hit = await PreviewFiles.cachedPictureFromVault(cacheName: attKey, maxPixels: 1200, lease: lease, workspace: workspace),
                   !Task.isCancelled, lease.valid {
                    store(hit, for: id, lease: lease, etag: String(sha256.prefix(32)))
                    return hit
                }
            }
            guard await acquireSlot(priority) else { return nil }
            defer { releaseSlot(priority) }
            guard lease.valid, let image = try? await PreviewFiles.picture(attachment: id, sha256: sha256, lease: lease, workspace: workspace),
                  !Task.isCancelled, lease.valid else { return nil }
            store(image, for: id, lease: lease, etag: sha256.map { String($0.prefix(32)) })
            return image
        }
        loading[id] = task
        let image = await task.value
        if loading[id] == task { loading[id] = nil }
        return image
    }

    fileprivate static func loadFile(reference: String, session: String, dataScope: String, lease: BodyLease,
                                     workspace: NativeWorkspace, access: NativeFileAccess?, priority: Priority) async -> UIImage? {
        let key = fileKey(session: session, reference: reference)
        if let hit = cached(key, lease: lease) { return hit }
        if let running = loading[key] { return await running.value }
        let task = Task { @MainActor () -> UIImage? in
            let scopeKey = "\(session)|\(dataScope)"
            await hydrateSessionIndex(session: session, dataScope: dataScope, lease: lease, workspace: workspace)
            guard !Task.isCancelled, lease.valid else { return nil }

            // Fast path 1: already batch-resolved in this window -> vault or direct thumbnail fetch (no extra resolve RTT).
            if let entry = resolvedFiles[key], entry.lease.sameWindow(as: lease), entry.dataScope == dataScope {
                let cacheName = PreviewFiles.thumbCacheKey(etag: entry.meta.etag, maxPixels: 960)
                if let hit = await PreviewFiles.cachedPictureFromVault(cacheName: cacheName, maxPixels: 1200, lease: lease, workspace: workspace),
                   !Task.isCancelled, lease.valid {
                    recordDimensions(entry.meta.pixels ?? hit.size, for: key)
                    store(hit, for: key, lease: lease, etag: entry.meta.etagHex)
                    return hit
                }
                guard await acquireSlot(priority) else { return nil }
                defer { releaseSlot(priority) }
                guard lease.valid, let image = try? await PreviewFiles.picture(resolved: entry.meta, lease: lease, workspace: workspace, access: access),
                      !Task.isCancelled, lease.valid else { return nil }
                recordDimensions(entry.meta.pixels ?? image.size, for: key)
                store(image, for: key, lease: lease, etag: entry.meta.etagHex)
                return image
            }

            // Fast path 2: known ETag in encrypted session index -> instant EncryptedVault hit (0 network wait!).
            if let indexed = sessionIndexes[scopeKey]?[reference] {
                let cacheName = PreviewFiles.thumbCacheKey(etag: indexed.etag, maxPixels: 960)
                if let hit = await PreviewFiles.cachedPictureFromVault(cacheName: cacheName, maxPixels: 1200, lease: lease, workspace: workspace),
                   !Task.isCancelled, lease.valid {
                    if let w = indexed.width, let h = indexed.height { recordDimensions(CGSize(width: w, height: h), for: key) }
                    else { recordDimensions(hit.size, for: key) }
                    store(hit, for: key, lease: lease, etag: indexed.etag)
                    return hit
                }
            }

            // Slow path: resolve on Host + fetch thumbnail.
            guard await acquireSlot(priority) else { return nil }
            defer { releaseSlot(priority) }
            guard lease.valid, let (image, meta) = try? await PreviewFiles.picture(reference: reference, session: session, lease: lease, workspace: workspace, access: access),
                  !Task.isCancelled, lease.valid else { return nil }
            resolvedFiles[key] = ResolvedEntry(lease: lease, dataScope: dataScope, meta: meta)
            recordDimensions(meta.pixels ?? image.size, for: key)
            store(image, for: key, lease: lease, etag: meta.etagHex)
            var index = sessionIndexes[scopeKey] ?? [:]
            index[reference] = ImageIndexItem(etag: meta.etagHex, width: meta.pixels.map { Int($0.width) }, height: meta.pixels.map { Int($0.height) })
            sessionIndexes[scopeKey] = index
            persistSessionIndex(session: session, dataScope: dataScope, lease: lease, workspace: workspace)
            return image
        }
        loading[key] = task
        let image = await task.value
        if loading[key] == task { loading[key] = nil }
        return image
    }
}

extension PhoneModel {
    private var pictureDataScope: String { snapshot["device"]["dataScope"].string ?? "" }

    /** Synchronous in-memory cache lookup so LazyVStack scroll-back never flashes placeholders. */
    func cachedPicture(attachment id: String) -> UIImage? {
        #if LATCH_SCREENS
        if staged { return PhonePictures.staged[id] }
        #endif
        guard hasContentWindow, let lease = bodyLease, lease.valid else { return nil }
        return PhonePictures.cached(id, lease: lease)
    }
    func cachedPicture(file reference: String, session: String) -> UIImage? {
        #if LATCH_SCREENS
        if staged { return PhonePictures.staged[reference] }
        #endif
        guard hasContentWindow, let lease = bodyLease, lease.valid else { return nil }
        return PhonePictures.cached(PhonePictures.fileKey(session: session, reference: reference), lease: lease)
    }
    func knownPictureSize(file reference: String, session: String) -> CGSize? {
        guard hasContentWindow, let lease = bodyLease, lease.valid else { return nil }
        return PhonePictures.knownDimensions(forFile: reference, session: session)
    }
    /** A drawn attachment, only while a content window is already open; nil leaves its tile as it is. */
    func picture(attachment id: String, sha256: String? = nil, priority: PhonePictures.Priority = .visible) async -> UIImage? {
        if let hit = cachedPicture(attachment: id) { return hit }
        guard hasContentWindow, let lease = bodyLease, lease.valid, let workspace else { return nil }
        return await PhonePictures.load(id, sha256: sha256, lease: lease, workspace: workspace, priority: priority)
    }
    /** A local Markdown image (`![alt](path)`), resolved under the session's file rules and kept in memory for this window. */
    func picture(file reference: String, session: String, priority: PhonePictures.Priority = .visible) async -> UIImage? {
        if let hit = cachedPicture(file: reference, session: session) { return hit }
        guard hasContentWindow, let lease = bodyLease, lease.valid, let workspace else { return nil }
        return await PhonePictures.loadFile(reference: reference, session: session, dataScope: pictureDataScope,
                                            lease: lease, workspace: workspace, access: currentFileAccess, priority: priority)
    }
    /** Hydrates the encrypted per-session image dimension/ETag index and batch-resolves Markdown image paths. */
    func prepareMarkdownImages(_ references: [String], session: String) async {
        guard hasContentWindow, let lease = bodyLease, lease.valid, let workspace,
              PhoneWorkItems.canReadFiles(snapshot), PhoneSessions.mayReadBody(snapshot: snapshot, sessionId: session) else { return }
        let scope = pictureDataScope
        await PhonePictures.hydrateSessionIndex(session: session, dataScope: scope, lease: lease, workspace: workspace)
        guard !references.isEmpty, lease.valid else { return }
        let invalidated = await PhonePictures.batchResolveFiles(references: references, session: session, dataScope: scope,
                                                                lease: lease, workspace: workspace, access: currentFileAccess)
        if invalidated && sessionId == session {
            pictureRevision &+= 1
        }
    }
    /** Window-bound Mermaid diagram lookup and storage. */
    func cachedMermaid(source: String, dark: Bool) -> MermaidDiagramImage? {
        guard hasContentWindow, let lease = bodyLease, lease.valid else { return nil }
        return PhonePictures.cachedMermaid(source: source, dark: dark, lease: lease)
    }
    func cachedMermaidSize(source: String, dark: Bool) -> CGSize? {
        guard hasContentWindow, let lease = bodyLease, lease.valid else { return nil }
        return PhonePictures.cachedMermaidSize(source: source, dark: dark)
    }
    func storeMermaid(_ diagram: MermaidDiagramImage, source: String, dark: Bool) {
        guard hasContentWindow, let lease = bodyLease, lease.valid else { return }
        PhonePictures.storeMermaid(diagram, source: source, dark: dark, lease: lease)
    }
}
