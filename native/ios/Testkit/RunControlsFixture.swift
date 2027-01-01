import Foundation
import LatchNativeCore

/** What a session's background, its stop and its queue are told, from the phone's workspace against a real Host. */
@MainActor func runNativeRunControls(_ input: [String: Any]) async throws -> [String: Any] {
    guard let rest = input["rest"] as? String, let held = input["held"] as? String, let queued = input["queued"] as? String else { throw NativeFailure.invalidRecord }
    let paired = try await reconnectDevice(input)
    defer { try? FileManager.default.removeItem(at: paired.directory) }
    let workspace = try paired.workspace(prefetch: false)
    func failure(_ body: () async throws -> Void) async -> String {
        do { try await body(); return "none" } catch { return String(describing: error) }
    }
    _ = try await workspace.install { try await paired.open() }
    var result = ["closed": await failure { _ = try await workspace.stopBackground(sessionId: rest, workId: "command-1") }] as [String: Any]
    _ = try await workspace.verify()
    let catalog = try await workspace.snapshot()["catalog"]
    let detail = try await workspace.detail(rest)
    let work = PhoneBackgroundWork.list(detail, stops: PhoneSubagentStops())
    result["work"] = work.map { [$0.id, $0.label, $0.stoppable ? "stop" : "-"].joined(separator: "|") }
    result["stopped"] = try await workspace.stopBackground(sessionId: rest, workId: "command-1")["accepted"].bool
    result["stopGone"] = await failure { _ = try await workspace.stopBackground(sessionId: rest, workId: "ended-before") }
    result["moved"] = try await workspace.moveToBackground(sessionId: rest, messageId: "waits")["accepted"].bool
    result["moveLate"] = await failure { _ = try await workspace.moveToBackground(sessionId: rest, messageId: "read-by-now") }

    var warmth = PhoneSessionWarmth()
    if warmth.begin(detail["summary"], catalog: catalog, now: Date()) { await workspace.warmSession(rest) }

    // The stop itself is still on its way and stays what it was.
    let running = try await workspace.detail(held)["summary"]
    guard let run = PhoneForcedStop.offered(running, catalog: catalog, stopping: true) else { throw FixtureStage(name: "forced stop") }
    let request = UUID().uuidString
    try await workspace.forceStop(sessionId: held, runId: run, requestId: request)
    try await workspace.forceStop(sessionId: held, runId: run, requestId: request)

    let waiting = try await workspace.detail(queued)
    guard let item = waiting["queue"].array.first, let row = PhoneQueueEdit(session: queued, item: item),
          let action = PhoneQueueDelivery(item: item, detail: waiting, summary: waiting["summary"], control: true, stopping: false,
              interrupts: catalog["features"]["queueInterrupt"].bool), case .interrupt = action else { throw FixtureStage(name: "queue interrupt") }
    let write = try action.request(session: queued, row: row)
    let answer = try await workspace.submit(write, timeoutSeconds: 60, explain: true)
    result["interrupted"] = answer["accepted"].bool
    await workspace.closeOpening()
    return result
}
