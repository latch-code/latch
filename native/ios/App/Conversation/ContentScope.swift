import LatchNativeCore
import SwiftUI

/**
 * The content window as plain values, for a conversation's rows. Rows read these instead of observing `PhoneModel`, so a
 * streaming delta redraws only the turn it changed, while a window that closes or moves still reaches every row: each
 * value changes with it and SwiftUI compares them before redrawing.
 */
struct PhoneContentWindow: Equatable {
    var open = false
    var host: UUID?
    var selection: UUID?
    var epoch: UUID?
    var session: String?
    var pictureRevision: UInt64 = 0
}

/**
 * The model, for work a row does later (a tap, a finished load). Reading it does not observe it, so whatever such work
 * depends on is checked again when it runs.
 */
struct PhoneModelReference: Equatable {
    weak var model: PhoneModel?
    nonisolated static func == (a: Self, b: Self) -> Bool { a.model === b.model }
}

/** Settled replies may look up the code paths they name only while this window may read the session's files. */
struct ReplyFileScope: Equatable {
    let session: String
    let context: SessionFilesContext
    let dataScope: String?
    @MainActor static func current(_ model: PhoneModel) -> ReplyFileScope? {
        #if LATCH_SCREENS
        // A staged window has no file access; the window probe stands one in so a reply's lookup can be seen to end.
        if model.staged, WindowProbe.isOn {
            guard model.hasContentWindow, let session = model.sessionId else { return nil }
            return ReplyFileScope(session: session, context: model.filesContext(session), dataScope: nil)
        }
        #endif
        guard let session = model.sessionId, model.currentFileAccess != nil, model.privateSnapshot.confirmed,
              (!model.detailCached || model.revalidatingDetail),
              PhoneWorkItems.canReadFiles(model.snapshot), PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: session) else { return nil }
        return ReplyFileScope(session: session, context: model.filesContext(session), dataScope: model.snapshot["device"]["dataScope"].string)
    }

    /** File-reference lookup scope for a side session shown outside the active Code conversation (e.g. an Agent Room reply). */
    @MainActor static func forSession(_ model: PhoneModel, session: String) -> ReplyFileScope? {
        guard !session.isEmpty, model.currentFileAccess != nil, model.privateSnapshot.confirmed,
              PhoneWorkItems.canReadFiles(model.snapshot), PhoneSessions.mayReadBody(snapshot: model.snapshot, sessionId: session) else { return nil }
        return ReplyFileScope(session: session, context: model.filesContext(session), dataScope: model.snapshot["device"]["dataScope"].string)
    }

    /** O(1) variant when caller already confirmed `session` exists in the current snapshot's task index. */
    @MainActor static func forKnownSession(_ model: PhoneModel, session: String) -> ReplyFileScope? {
        guard !session.isEmpty, model.currentFileAccess != nil, model.privateSnapshot.confirmed,
              PhoneWorkItems.canReadFiles(model.snapshot),
              model.snapshot["device"]["status"].string == "active",
              model.snapshot["device"]["scopes"].array.contains(.string("view")) else { return nil }
        return ReplyFileScope(session: session, context: model.filesContext(session), dataScope: model.snapshot["device"]["dataScope"].string)
    }
}

/** What a subagent row shows besides its message: the run's approvals, stops already asked for, and whether 停止 is offered. */
struct PhoneSubagentState: Equatable {
    var approvals: [NativeJSON] = []
    var stops = PhoneSubagentStops()
    var canStop = false
    var connected = false
}

extension EnvironmentValues {
    @Entry var phoneContentWindow = PhoneContentWindow()
    @Entry var phoneModel = PhoneModelReference()
    @Entry var replyFileScope: ReplyFileScope? = nil
    @Entry var phoneSubagents = PhoneSubagentState()
}

/** The one observer of the model that hands the values above down; apply it inside `.environmentObject(model)`. */
struct PhoneContentScope: ViewModifier {
    @EnvironmentObject private var model: PhoneModel
    func body(content: Content) -> some View {
        content
            .environment(\.phoneContentWindow, PhoneContentWindow(open: model.hasContentWindow, host: model.generation,
                selection: model.contentGeneration, epoch: model.privateSnapshot.epoch, session: model.sessionId,
                pictureRevision: model.pictureRevision))
            .environment(\.replyFileScope, ReplyFileScope.current(model))
            .environment(\.phoneModel, PhoneModelReference(model: model))
            .environment(\.phoneSubagents, PhoneSubagentState(approvals: model.detail["approvals"].array, stops: model.subagentStops,
                canStop: model.connected && model.hasScope("view") && model.verifiedUntil != nil, connected: model.connected))
    }
}
