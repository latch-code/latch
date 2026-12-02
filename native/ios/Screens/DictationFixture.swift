import Foundation

@MainActor final class DictationFixture: DictationCapture {
    private static let utterance = "检查相关测试，再看看移动端的布局。"
    private let receive: (String?, Bool, Bool) -> Void

    static var showsListeningScene: Bool {
        !PhoneLive.isOn && ["dictation-listening", "dictation-draft", "dictation-running"].contains(ScreensStage.scene)
    }

    static var previewWidth: CGFloat? {
        guard showsListeningScene else { return nil }
        let width = UserDefaults.standard.double(forKey: "LatchDictationWidth")
        return width > 0 ? width : nil
    }

    static func make(receive: @escaping (String?, Bool, Bool) -> Void) -> DictationFixture? {
        guard !PhoneLive.isOn, showsListeningScene || UserDefaults.standard.bool(forKey: "LatchDictationFixture") else { return nil }
        return DictationFixture(receive: receive)
    }

    private init(receive: @escaping (String?, Bool, Bool) -> Void) {
        self.receive = receive
        Task {
            try? await Task.sleep(for: .milliseconds(120))
            receive("检查相关", false, false)
            try? await Task.sleep(for: .milliseconds(700))
            receive(Self.utterance, false, false)
        }
    }

    func finish() {
        Task {
            try? await Task.sleep(for: .milliseconds(150))
            receive(Self.utterance, true, false)
        }
    }

    // Leave scheduled deliveries alive so the composer must discard results from a stopped capture.
    func cancel() {}
}
