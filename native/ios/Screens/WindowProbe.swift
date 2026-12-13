import Foundation
import LatchNativeCore

/**
 * `window-teardown` with `-LatchWindowProbe <uuid>`: a settled conversation with pictures and a reply that names a code
 * path. Once a picture is drawn, the content window closes (`verifiedUntil = nil`) while the conversation stays on
 * screen. Rows do not observe the model, so this checks that the window still reaches them: the pictures are dropped,
 * the reply's file lookup ends and the settled turns redraw. What it saw goes to the app's tmp directory.
 */
@MainActor enum WindowProbe {
    static let nonce: String? = {
        guard let value = UserDefaults.standard.string(forKey: "LatchWindowProbe"), UUID(uuidString: value) != nil else { return nil }
        return value
    }()
    static var isOn: Bool { nonce != nil }
    private static var closed = false
    private static var seen: Set<String> = []

    static func picture(shown: Bool) {
        guard isOn else { return }
        if !closed && shown { seen.insert("pictureDrawn") }
        if closed && !shown { seen.insert("pictureCleared") }
    }
    static func reply(looking: Bool) {
        guard isOn else { return }
        if !closed && looking { seen.insert("replyLooked") }
        if closed && !looking { seen.insert("replyStopped") }
    }
    static func turn(open: Bool) {
        if isOn, closed, !open { seen.insert("turnRedrawn") }
    }

    static func stage(_ model: PhoneModel) {
        guard let nonce else { return }
        Task { @MainActor in
            for _ in 0..<100 where !seen.contains("pictureDrawn") { try? await Task.sleep(for: .milliseconds(100)) }
            try? await Task.sleep(for: .milliseconds(500))
            closed = true
            model.verifiedUntil = nil
            try? await Task.sleep(for: .seconds(2))
            var result: [String: Bool] = [:]
            for name in ["pictureDrawn", "replyLooked", "pictureCleared", "replyStopped", "turnRedrawn"] { result[name] = seen.contains(name) }
            result["conversationKept"] = !model.detail["messages"].array.isEmpty
            guard let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]) else { return }
            try? data.write(to: FileManager.default.temporaryDirectory.appendingPathComponent("window-\(nonce).json"))
        }
    }
}
