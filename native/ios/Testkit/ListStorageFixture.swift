import Darwin
import Foundation
@testable import LatchNativeCore

/** An unchanged list reading leaves the list, and its stored offline copy, as they were; a changed one replaces both. */
func listStorageFixture() async throws -> [String: Any] {
    let list = NativeJSON.object(["instanceId": .string("inst"), "revision": .number(4), "hostTime": .string("2026-12-08T10:00:00.000Z"),
        "tasks": .array([.object(["id": .string("ses_a"), "status": .string("idle")])])])
    func with(_ key: String, _ value: NativeJSON?) -> NativeJSON { var fields = list.object; fields[key] = value; return .object(fields) }
    let clockOnly = PhoneSessions.sameListing(list, with("hostTime", .string("2026-12-08T10:00:15.000Z")))
    let taskChanged = PhoneSessions.sameListing(list, with("tasks", .array([])))
    let clockDropped = PhoneSessions.sameListing(list, with("hostTime", nil))
    var swapped = with("hostTime", nil).object; swapped["other"] = .null
    let clockSwapped = PhoneSessions.sameListing(list, .object(swapped))

    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("latch-list-storage-" + UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let vault = try EncryptedVault(directory: directory, key: LinkBytes.random(32), binding: "fixture")
    let file = directory.appendingPathComponent("meta-snapshot.lcache").path
    func inode() -> UInt64 { var value = stat(); return stat(file, &value) == 0 ? UInt64(value.st_ino) : 0 }
    var order: UInt64 = 0
    func write(_ value: NativeJSON, revision: UInt64) throws -> NativeSnapshotWrite {
        order += 1
        var content = value.object; content.removeValue(forKey: "hostTime")
        return NativeSnapshotWrite(order: order, instance: "inst", revision: revision, bytes: try value.encoded(), content: .object(content))
    }
    try await vault.storeSnapshot(write(list, revision: 4))
    let first = inode()
    try await vault.storeSnapshot(write(with("hostTime", .string("2026-12-08T10:00:15.000Z")), revision: 4))
    let unchangedKept = inode() == first
    let storedTime = try await vault.metadata(name: "snapshot").map { try NativeJSON.decode($0)["hostTime"].string ?? "" } ?? ""
    let closing = try write(with("hostTime", .string("2026-12-08T10:00:30.000Z")), revision: 4)
    try await vault.storeSnapshot(closing)
    try await vault.storeSnapshot(closing, force: true)
    let forcedWritten = inode() != first
    let forcedTime = try await vault.metadata(name: "snapshot").map { try NativeJSON.decode($0)["hostTime"].string ?? "" } ?? ""
    let beforeChange = inode()
    try await vault.storeSnapshot(write(with("tasks", .array([])), revision: 4))
    let sameRevisionChangeWritten = inode() != beforeChange
    let beforeRevision = inode()
    try await vault.storeSnapshot(write(with("tasks", .array([])), revision: 5))
    let newRevisionWritten = inode() != beforeRevision
    try await vault.remove(name: "snapshot", body: false)
    try await vault.storeSnapshot(write(with("tasks", .array([])), revision: 5))
    let rewrittenAfterRemoval = inode() != 0
    return ["clockOnlySame": clockOnly, "taskChangeSame": taskChanged, "clockDroppedSame": clockDropped, "extraKeySame": clockSwapped,
        "unchangedKept": unchangedKept, "keptOlderClock": storedTime == "2026-12-08T10:00:00.000Z",
        "forcedWritten": forcedWritten, "forcedClock": forcedTime == "2026-12-08T10:00:30.000Z",
        "sameRevisionChangeWritten": sameRevisionChangeWritten, "newRevisionWritten": newRevisionWritten,
        "rewrittenAfterRemoval": rewrittenAfterRemoval]
}
