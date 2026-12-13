import CryptoKit
import Darwin
import Foundation

/** One attachment's bytes waiting on this phone: a file of its own, its size and SHA-256 fixed when it was staged. */
public struct PhoneStagedFile: Equatable, Sendable {
    public let url: URL
    public let size: Int
    public let sha256: String
}

/** What a staged file's bytes are, read once in bounded chunks. */
public struct PhoneStagedScan: Equatable, Sendable {
    public let sha256: String
    /** Valid UTF-8 from start to end, with no NUL. */
    public let utf8: Bool
}

/**
 * Attachments waiting to upload, staged as files rather than held in memory: one folder in this App's temporary
 * directory (never Documents), excluded from backup, each file under a random name with complete protection. A file is
 * read back in chunks of at most 1 MiB; it goes when the Host keeps it, its row goes, or everything is let go (lock,
 * revoke, another computer, the window closing) and at launch.
 */
public enum PhoneAttachStage {
    public static let folderName = "latch-attachments"
    /** The largest chunk read at once, staging or uploading. */
    public static let chunkBytes = 1_048_576
    public static func folder(temporary: URL = FileManager.default.temporaryDirectory) -> URL {
        temporary.appendingPathComponent(folderName, isDirectory: true)
    }
    /** The folder, made private when missing; refused when what is there is a link or not a folder. */
    static func prepare(_ folder: URL) throws {
        let manager = FileManager.default
        if let values = try? folder.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]) {
            guard values.isDirectory == true, values.isSymbolicLink != true else { throw NativeFailure.unavailable }
        } else {
            try manager.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        }
        var excluded = URLResourceValues(); excluded.isExcludedFromBackup = true
        var marked = folder; try marked.setResourceValues(excluded)
    }
    /** Complete protection: the bytes cannot be read while the phone is locked. Required on the phone itself. */
    static func protect(_ url: URL) throws {
        #if os(iOS)
        try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete, .posixPermissions: 0o600], ofItemAtPath: url.path)
        #else
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        #endif
    }
    private static func target(_ folder: URL) -> URL { folder.appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: false) }
    /** A path in the staging folder with a sanitized extension, for intermediate files opened by extension. */
    static func temporaryURL(ext: String, temporary: URL = FileManager.default.temporaryDirectory) throws -> URL {
        let folder = folder(temporary: temporary)
        try prepare(folder)
        let clean = ext.lowercased().filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
        let suffix = clean.isEmpty ? "" : "." + String(clean.prefix(12))
        return folder.appendingPathComponent(UUID().uuidString.lowercased() + suffix, isDirectory: false)
    }
    /**
     * Copies a transient provider file (such as `NSItemProvider.loadFileRepresentation`) into the protected staging
     * folder before the provider deletes it. Refuses links and non-regular files. On APFS this is a copy-on-write clone.
     * The caller removes this copy once staging finishes; a crash leaves it in the folder purged at launch.
     */
    public static func capture(_ source: URL, ext: String? = nil, temporary: URL = FileManager.default.temporaryDirectory) throws -> URL {
        let values = try source.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true else { throw NativeFailure.invalidRecord }
        let url = try temporaryURL(ext: ext ?? source.pathExtension, temporary: temporary)
        try FileManager.default.copyItem(at: source, to: url)
        do { try protect(url) } catch { try? FileManager.default.removeItem(at: url); throw error }
        return url
    }
    /** Bytes already in memory (a re-encoded picture), written as a staged file. */
    public static func write(_ data: Data, temporary: URL = FileManager.default.temporaryDirectory) throws -> PhoneStagedFile {
        let folder = folder(temporary: temporary)
        try prepare(folder)
        let url = target(folder)
        #if os(iOS)
        try data.write(to: url, options: [.withoutOverwriting, .completeFileProtection])
        #else
        try data.write(to: url, options: [.withoutOverwriting])
        #endif
        do { try protect(url) } catch { try? FileManager.default.removeItem(at: url); throw error }
        return PhoneStagedFile(url: url, size: data.count, sha256: LinkBytes.hex(LinkBytes.hash(data)))
    }
    /**
     * A picker's copy in this App's sandbox, moved (not copied again) into the folder and read once: its SHA-256 and,
     * when `checkUTF8` is true, whether it is UTF-8 text. The picker's copy is gone either way.
     */
    public static func adopt(_ source: URL, checkUTF8: Bool = true, temporary: URL = FileManager.default.temporaryDirectory) throws -> (PhoneStagedFile, PhoneStagedScan) {
        let folder = folder(temporary: temporary), manager = FileManager.default
        defer { try? manager.removeItem(at: source) }
        try prepare(folder)
        let url = target(folder)
        do { try manager.moveItem(at: source, to: url) } catch { try manager.copyItem(at: source, to: url) }
        do {
            try protect(url)
            let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? -1
            let scan = try self.scan(url, size: size, checkUTF8: checkUTF8)
            return (PhoneStagedFile(url: url, size: size, sha256: scan.sha256), scan)
        } catch {
            try? manager.removeItem(at: url); throw error
        }
    }
    /**
     * SHA-256 and optional UTF-8 validity in one pass over a single reused buffer (`O_NOFOLLOW`), avoiding per-chunk
     * Objective-C `NSData` allocations on 50 MB files. A sequence split across chunks carries over.
     */
    static func scan(_ url: URL, size: Int, checkUTF8: Bool = true) throws -> PhoneStagedScan {
        guard size >= 0 else { throw NativeFailure.invalidRecord }
        let fd = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { throw NativeFailure.unavailable }
        defer { Darwin.close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size == Int64(size) else {
            throw NativeFailure.invalidRecord
        }
        var hash = SHA256(), utf8 = checkUTF8, carry: [UInt8] = [], totalRead = 0
        if size > 0 {
            let capacity = min(size, chunkBytes)
            var buffer = [UInt8](repeating: 0, count: capacity)
            try buffer.withUnsafeMutableBytes { raw in
                guard let base = raw.baseAddress else { throw NativeFailure.invalidRecord }
                while true {
                    let got = Darwin.read(fd, base, capacity)
                    if got < 0 {
                        if errno == EINTR { continue }
                        throw NativeFailure.unavailable
                    }
                    if got == 0 { break }
                    totalRead += got
                    guard totalRead <= size else { throw NativeFailure.invalidRecord }
                    let slice = UnsafeRawBufferPointer(start: base, count: got)
                    hash.update(bufferPointer: slice)
                    if utf8 {
                        if memchr(base, 0, got) != nil { utf8 = false; carry.removeAll(keepingCapacity: false); continue }
                        let bytes = UnsafeBufferPointer(start: base.assumingMemoryBound(to: UInt8.self), count: got)
                        if carry.isEmpty {
                            let cut = completeLength(bytes)
                            carry = cut < got ? Array(bytes[cut...]) : []
                            if cut > 0, !validUTF8(bytes[..<cut]) { utf8 = false; carry.removeAll(keepingCapacity: false) }
                        } else {
                            let joined = carry + bytes
                            let cut = joined.withUnsafeBufferPointer { completeLength($0) }
                            carry = cut < joined.count ? Array(joined[cut...]) : []
                            if cut > 0, !validUTF8(joined[..<cut]) { utf8 = false; carry.removeAll(keepingCapacity: false) }
                        }
                    }
                }
            }
        }
        guard totalRead == size else { throw NativeFailure.invalidRecord }
        return PhoneStagedScan(sha256: LinkBytes.hex(Data(hash.finalize())), utf8: utf8 && carry.isEmpty)
    }
    private static func validUTF8<S: Sequence>(_ bytes: S) -> Bool where S.Element == UInt8 {
        var decoder = UTF8(), iterator = bytes.makeIterator()
        while true {
            switch decoder.decode(&iterator) {
            case .scalarValue: continue
            case .emptyInput: return true
            case .error: return false
            }
        }
    }
    /** How much of `bytes` ends on a whole UTF-8 sequence: an unfinished lead at the end, up to three bytes back, is left. */
    static func completeLength(_ bytes: UnsafeBufferPointer<UInt8>) -> Int {
        let tail = min(3, bytes.count), base = bytes.count - tail
        for back in 1...max(1, tail) where back <= tail {
            let byte = bytes[bytes.count - back]
            if byte & 0xC0 == 0x80 { continue }
            let needed = byte >= 0xF0 ? 4 : byte >= 0xE0 ? 3 : byte >= 0xC0 ? 2 : 1
            return needed > back ? base + tail - back : bytes.count
        }
        return bytes.count
    }
    /** `count` bytes from `offset` of a staged file, exactly (`O_NOFOLLOW` + `pread`); a file that changed size is refused. */
    public static func read(_ file: PhoneStagedFile, offset: Int, count: Int) throws -> Data {
        guard offset >= 0, count >= 0, count <= chunkBytes, offset + count <= file.size else { throw NativeFailure.invalidRecord }
        let fd = Darwin.open(file.url.path, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { throw NativeFailure.unavailable }
        defer { Darwin.close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_size == Int64(file.size) else {
            throw NativeFailure.invalidRecord
        }
        if count == 0 { return Data() }
        var data = Data(count: count)
        try data.withUnsafeMutableBytes { raw in
            guard let base = raw.baseAddress else { throw NativeFailure.invalidRecord }
            var done = 0
            while done < count {
                let got = Darwin.pread(fd, base.advanced(by: done), count - done, off_t(offset + done))
                if got < 0 {
                    if errno == EINTR { continue }
                    throw NativeFailure.unavailable
                }
                if got == 0 { throw NativeFailure.invalidRecord }
                done += got
            }
        }
        return data
    }
    public static func remove(_ file: PhoneStagedFile?) {
        guard let file else { return }
        try? FileManager.default.removeItem(at: file.url)
    }
    /** Every staged file goes: on lock, revoke, another computer, the window closing, and at launch. Returns how many. */
    @discardableResult public static func purge(temporary: URL = FileManager.default.temporaryDirectory) -> Int {
        let folder = folder(temporary: temporary), manager = FileManager.default
        guard let values = try? folder.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]) else { return 0 }
        guard values.isDirectory == true, values.isSymbolicLink != true else { try? manager.removeItem(at: folder); return 0 }
        var removed = 0
        for item in (try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [] where (try? manager.removeItem(at: item)) != nil { removed += 1 }
        return removed
    }
}
