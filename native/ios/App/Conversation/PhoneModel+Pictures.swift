import LatchNativeCore
import UIKit

/**
 * Pictures drawn in the conversation, by attachment or project path, for the window they were read in. Memory only: no
 * plaintext file is written, and the whole set goes whenever the conversation's content is cleared (lock, background,
 * removal, another computer) or on memory pressure.
 */
@MainActor enum PhonePictures {
    private struct Entry {
        let lease: BodyLease
        let image: UIImage
        let bytes: Int
    }
    private static var images: [String: Entry] = [:]
    /** Oldest first: evicted past `kept` entries or `maxMemoryBytes` decoded pixel budget. */
    private static var order: [String] = []
    private static var totalBytes = 0
    private static let kept = 64
    private static let maxMemoryBytes = 48 * 1024 * 1024
    private static var loading: [String: Task<UIImage?, Never>] = [:]
    private static var draftThumbnails: [UUID: UIImage] = [:]
    private static var active = 0
    private static let maxConcurrent = 4
    private static var waiters: [CheckedContinuation<Void, Never>] = []
    private static var memoryObserverInstalled = false
    #if LATCH_SCREENS
    static var staged: [String: UIImage] = [:]
    #endif

    private static func installMemoryObserverIfNeeded() {
        guard !memoryObserverInstalled else { return }
        memoryObserverInstalled = true
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated {
                images = [:]; order = []; totalBytes = 0; draftThumbnails = [:]
            }
        }
    }

    private static func acquireSlot() async -> Bool {
        if Task.isCancelled { return false }
        if active < maxConcurrent {
            active += 1
            return true
        }
        await withCheckedContinuation { continuation in
            waiters.append(continuation)
        }
        if Task.isCancelled {
            releaseSlot()
            return false
        }
        return true
    }

    private static func releaseSlot() {
        if !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.resume()
        } else {
            active = max(0, active - 1)
        }
    }

    private static func estimatedBytes(_ image: UIImage) -> Int {
        guard let cg = image.cgImage else { return 256 * 1024 }
        return max(16_384, cg.bytesPerRow * cg.height)
    }

    private static func store(_ image: UIImage, for key: String, lease: BodyLease) {
        installMemoryObserverIfNeeded()
        if let old = images.removeValue(forKey: key) { totalBytes = max(0, totalBytes - old.bytes) }
        let bytes = estimatedBytes(image)
        images[key] = Entry(lease: lease, image: image, bytes: bytes)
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

    static func clear() {
        for task in loading.values { task.cancel() }
        images = [:]; order = []; totalBytes = 0; loading = [:]; draftThumbnails = [:]
        ReplyFileCache.clear()
    }

    static func draftThumbnail(id: UUID, data: Data) -> UIImage? {
        if let hit = draftThumbnails[id] { return hit }
        guard let image = UIImage(data: data) else { return nil }
        if draftThumbnails.count >= 64 { draftThumbnails.removeAll() }
        draftThumbnails[id] = image
        return image
    }

    static func cached(_ id: String, lease: BodyLease) -> UIImage? {
        guard let hit = images[id], hit.lease.sameWindow(as: lease), hit.lease.valid else { return nil }
        return hit.image
    }

    fileprivate static func load(_ id: String, lease: BodyLease, workspace: NativeWorkspace) async -> UIImage? {
        if let hit = cached(id, lease: lease) { return hit }
        if let running = loading[id] { return await running.value }
        let task = Task { @MainActor () -> UIImage? in
            guard await acquireSlot() else { return nil }
            defer { releaseSlot() }
            guard lease.valid, let image = try? await PreviewFiles.picture(attachment: id, lease: lease, workspace: workspace),
                  !Task.isCancelled, lease.valid else { return nil }
            store(image, for: id, lease: lease)
            return image
        }
        loading[id] = task
        let image = await task.value
        if loading[id] == task { loading[id] = nil }
        return image
    }

    fileprivate static func loadFile(key: String, reference: String, session: String, lease: BodyLease, workspace: NativeWorkspace, access: NativeFileAccess?) async -> UIImage? {
        if let hit = cached(key, lease: lease) { return hit }
        if let running = loading[key] { return await running.value }
        let task = Task { @MainActor () -> UIImage? in
            guard await acquireSlot() else { return nil }
            defer { releaseSlot() }
            guard lease.valid, let image = try? await PreviewFiles.picture(reference: reference, session: session, lease: lease, workspace: workspace, access: access),
                  !Task.isCancelled, lease.valid else { return nil }
            store(image, for: key, lease: lease)
            return image
        }
        loading[key] = task
        let image = await task.value
        if loading[key] == task { loading[key] = nil }
        return image
    }
}

extension PhoneModel {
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
        return PhonePictures.cached("file:\(session):\(reference)", lease: lease)
    }
    /** A drawn attachment, only while a content window is already open; nil leaves its tile as it is. */
    func picture(attachment id: String) async -> UIImage? {
        if let hit = cachedPicture(attachment: id) { return hit }
        guard hasContentWindow, let lease = bodyLease, lease.valid, let workspace else { return nil }
        return await PhonePictures.load(id, lease: lease, workspace: workspace)
    }
    /** A local Markdown image (`![alt](path)`), resolved under the session's file rules and kept in memory for this window. */
    func picture(file reference: String, session: String) async -> UIImage? {
        if let hit = cachedPicture(file: reference, session: session) { return hit }
        guard hasContentWindow, let lease = bodyLease, lease.valid, let workspace else { return nil }
        let key = "file:\(session):\(reference)"
        return await PhonePictures.loadFile(key: key, reference: reference, session: session, lease: lease, workspace: workspace, access: currentFileAccess)
    }
}
