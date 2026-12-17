import AVFoundation
import LatchNativeCore
import Speech
import SwiftUI
import UIKit

private enum DictationLanguage: String, CaseIterable {
    static let key = "latchDictationLanguage"
    case system, mandarin, english

    var label: String {
        switch self {
        case .system: "跟随系统"
        case .mandarin: "普通话"
        case .english: "英语"
        }
    }

    var locale: Locale {
        switch self {
        case .system: Locale(identifier: Locale.preferredLanguages.first ?? Locale.current.identifier)
        case .mandarin: Locale(identifier: "zh-CN")
        case .english: Locale(identifier: "en-US")
        }
    }
}

struct DictationLanguageMenu: View {
    var body: some View {
        Menu("听写语言", systemImage: "globe") { DictationLanguagePicker() }
    }
}

struct DictationLanguagePicker: View {
    @AppStorage(DictationLanguage.key) private var language = DictationLanguage.system

    var body: some View {
        Picker("听写语言", selection: $language) {
            ForEach(DictationLanguage.allCases, id: \.self) { option in Text(option.label).tag(option) }
        }
    }
}

@MainActor private final class DictationPreview: ObservableObject {
    @Published var text = ""
}

@MainActor final class LocalDictation: ObservableObject {
    enum Phase { case idle, authorizing, listening, finishing }
    enum Failure: Error {
        case speechPermission, microphonePermission, language, unavailable, input, interrupted, noSpeech

        var message: String {
            switch self {
            case .speechPermission: "在设置中允许 Latch 使用语音识别。"
            case .microphonePermission: "在设置中允许 Latch 使用麦克风。"
            case .language: "当前语言无法在本机听写。可在对话设置里换听写语言。"
            case .unavailable: "本机语音识别暂不可用，请再试一次。"
            case .input: "无法使用麦克风，请检查音频输入后重试。"
            case .interrupted: "听写已中断，请再试一次。"
            case .noSpeech: "没有识别到语音，请再试一次。"
            }
        }

        var opensSettings: Bool { self == .speechPermission || self == .microphonePermission }
    }

    @Published private(set) var phase: Phase = .idle
    @Published private(set) var failure: Failure?
    fileprivate let preview = DictationPreview()
    private var recordingStarted: ContinuousClock.Instant?
    private var recordingEnded: ContinuousClock.Instant?
    private var id: UUID?
    private var revision: PhoneDictationDraft?
    private var deadline: Task<Void, Never>?
    private var capture: DictationCapture?

    var isActive: Bool { phase != .idle }

    var elapsedText: String? {
        guard let recordingStarted else { return nil }
        let seconds = max(0, Int(recordingStarted.duration(to: recordingEnded ?? .now).components.seconds))
        return String(format: "%d:%02d", seconds / 60, seconds % 60)
    }

    private func didStartRecording() {
        recordingStarted = .now
        recordingEnded = nil
        phase = .listening
    }

    func start(_ draft: Binding<String>, selection: NSRange?, permits: @escaping @MainActor () -> Bool,
        didInsert: @escaping @MainActor (String, NSRange) -> Void) {
        guard phase == .idle, permits() else { return }
        let id = UUID()
        self.id = id
        failure = nil
        revision = PhoneDictationDraft(draft.wrappedValue, after: selection)
        phase = .authorizing
        let receive: @MainActor @Sendable (String?, Bool, Bool) -> Void = { [weak self] text, final, failed in
            guard let self, self.id == id else { return }
            guard permits(), UIApplication.shared.applicationState == .active,
                  self.revision?.matches(draft.wrappedValue) == true else { self.cancel(); return }
            if failed { self.cancel(self.phase == .finishing && self.preview.text.isEmpty ? .noSpeech : .unavailable); return }
            if final {
                guard let text, let next = self.revision?.inserting(text, in: draft.wrappedValue) else { self.cancel(.noSpeech); return }
                self.cancel()
                draft.wrappedValue = next.text
                if draft.wrappedValue.utf8.elementsEqual(next.text.utf8) { didInsert(next.text, next.caret) }
            } else if let text {
                self.preview.text = text
            }
        }
        #if LATCH_SCREENS
        if let fixture = DictationFixture.make(receive: receive) {
            capture = fixture
            didStartRecording()
            return
        }
        #endif
        let language = UserDefaults.standard.string(forKey: DictationLanguage.key).flatMap(DictationLanguage.init(rawValue:)) ?? .system
        Task { [weak self] in
            do {
                guard let recognizer = SFSpeechRecognizer(locale: language.locale), recognizer.supportsOnDeviceRecognition else { throw Failure.language }
                let speech = await Self.speechAuthorization()
                guard let self, self.id == id else { return }
                guard speech == .authorized else { throw Failure.speechPermission }
                let mic = await AVAudioApplication.requestRecordPermission()
                guard self.id == id else { return }
                guard mic else { throw Failure.microphonePermission }
                // UIKit can still be inactive when the last system permission panel closes.
                for _ in 0..<20 where UIApplication.shared.applicationState == .inactive && self.id == id {
                    try? await Task.sleep(for: .milliseconds(50))
                }
                guard self.id == id else { return }
                guard permits(), UIApplication.shared.applicationState == .active,
                      self.revision?.matches(draft.wrappedValue) == true else { self.cancel(); return }
                guard recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else { throw Failure.unavailable }
                self.capture = try OnDeviceSpeechCapture(recognizer: recognizer, receive: receive)
                self.didStartRecording()
                self.deadline = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(60))
                    guard !Task.isCancelled, let self, self.id == id else { return }
                    self.stop()
                }
            } catch {
                guard let self, self.id == id else { return }
                self.cancel(error as? Failure ?? .input)
            }
        }
    }

    func stop() {
        guard phase == .listening else { if phase == .authorizing { cancel() }; return }
        recordingEnded = .now
        phase = .finishing
        capture?.finish()
        deadline?.cancel()
        let id = self.id
        deadline = Task { [weak self] in
            try? await Task.sleep(for: .seconds(6))
            guard !Task.isCancelled, let self, self.id == id else { return }
            self.cancel(self.preview.text.isEmpty ? .noSpeech : .unavailable)
        }
    }

    func cancel(_ reason: Failure? = nil) {
        id = nil
        revision = nil
        deadline?.cancel()
        deadline = nil
        capture?.cancel()
        capture = nil
        recordingStarted = nil
        recordingEnded = nil
        phase = .idle
        failure = reason
        preview.text = ""
    }

    func draftChanged(_ text: String) {
        if let revision, !revision.matches(text) { cancel() }
    }

    private static func speechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        let status = SFSpeechRecognizer.authorizationStatus()
        guard status == .notDetermined else { return status }
        return await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { @Sendable status in continuation.resume(returning: status) }
        }
    }
}

@MainActor protocol DictationCapture {
    func finish()
    func cancel()
}

@MainActor private final class OnDeviceSpeechCapture: DictationCapture {
    private let engine = AVAudioEngine()
    private let audio = AVAudioSession.sharedInstance()
    private let request = SFSpeechAudioBufferRecognitionRequest()
    private let recognizer: SFSpeechRecognizer
    private var task: SFSpeechRecognitionTask?
    private var activated = false
    private var tapped = false

    init(recognizer: SFSpeechRecognizer, receive: @escaping @MainActor (String?, Bool, Bool) -> Void) throws {
        self.recognizer = recognizer
        do {
            request.requiresOnDeviceRecognition = true
            request.shouldReportPartialResults = true
            request.taskHint = .dictation
            try audio.setCategory(.record, mode: .measurement)
            try audio.setActive(true)
            activated = true
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else { throw LocalDictation.Failure.input }
            Self.installTap(input, format: format, request: request)
            tapped = true
            engine.prepare()
            try engine.start()
            task = Self.recognitionTask(recognizer, request: request, receive: receive)
        } catch {
            closeMicrophone()
            throw error
        }
    }

    private nonisolated static func installTap(_ input: AVAudioInputNode, format: AVAudioFormat, request: SFSpeechAudioBufferRecognitionRequest) {
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in request.append(buffer) }
    }

    private nonisolated static func recognitionTask(_ recognizer: SFSpeechRecognizer, request: SFSpeechAudioBufferRecognitionRequest,
        receive: @escaping @MainActor (String?, Bool, Bool) -> Void) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            let words = result?.bestTranscription.formattedString, final = result?.isFinal == true, failed = error != nil
            DispatchQueue.main.async { receive(words, final, failed) }
        }
    }

    func finish() {
        closeMicrophone()
        request.endAudio()
        task?.finish()
    }

    func cancel() {
        closeMicrophone()
        task?.cancel()
        task = nil
    }

    private func closeMicrophone() {
        if tapped {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
            tapped = false
        }
        if activated {
            try? audio.setActive(false, options: .notifyOthersOnDeactivation)
            activated = false
        }
    }
}

struct DictationEditor<Editor: View>: View {
    @Environment(\.openURL) private var openURL
    @ScaledMetric(relativeTo: .body) private var textSize: CGFloat = 16
    @ObservedObject var state: LocalDictation
    @ObservedObject private var preview: DictationPreview
    let empty: Bool
    let placeholder: String
    @ViewBuilder let editor: () -> Editor

    init(state: LocalDictation, empty: Bool, placeholder: String, @ViewBuilder editor: @escaping () -> Editor) {
        self.state = state
        self.preview = state.preview
        self.empty = empty
        self.placeholder = placeholder
        self.editor = editor
    }

    private var hasFeedback: Bool { !preview.text.isEmpty || state.failure != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            // The editor keeps its identity and first responder while the preview grows and disappears.
            ZStack(alignment: .topLeading) {
                editor()
                if empty {
                    if hasFeedback { feedback }
                    else if !state.isActive { PromptHint(text: placeholder) }
                }
            }
            if !empty && hasFeedback { feedback }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var feedback: some View {
        if let failure = state.failure {
            VStack(alignment: .leading, spacing: 0) {
                Text(failure.message).foregroundStyle(PhoneTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("dictation.status")
                    .allowsHitTesting(false)
                if failure.opensSettings, let url = URL(string: UIApplication.openSettingsURLString) {
                    Button { openURL(url) } label: {
                        Text("打开设置").foregroundStyle(PhoneTheme.accent)
                            .frame(minWidth: 44, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }.font(.callout)
        } else if !preview.text.isEmpty {
            Text(preview.text).font(.system(size: textSize)).foregroundStyle(PhoneTheme.ink2)
                .lineLimit(3).truncationMode(.head).fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel("听写预览").accessibilityValue(preview.text)
                .accessibilityIdentifier("dictation.preview")
                .allowsHitTesting(false)
        }
    }
}

struct DictationCancelButton: View {
    let state: LocalDictation

    var body: some View {
        Button { state.cancel() } label: {
            Text("取消").font(.footnote).foregroundStyle(PhoneTheme.ink2)
                .fixedSize().frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(DictationPressStyle())
        .accessibilityLabel("取消听写")
        .accessibilityIdentifier("dictation.cancel")
    }
}

struct DictationRecordingStatus: View {
    @ObservedObject var state: LocalDictation
    @ScaledMetric(relativeTo: .footnote) private var iconSize = 13.0

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "mic")
                .font(.system(size: iconSize, weight: .medium))
                .foregroundStyle(state.phase == .listening ? PhoneTheme.ink2 : PhoneTheme.muted)
                .accessibilityHidden(true)
            Text(words).fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("dictation.status")
            if state.phase == .listening {
                TimelineView(.periodic(from: .now, by: 1)) { _ in timer }
            } else if state.phase == .finishing {
                timer
            }
        }
        .font(.footnote).foregroundStyle(PhoneTheme.muted)
    }

    private var words: String {
        switch state.phase {
        case .idle: ""
        case .authorizing: "准备听写…"
        case .listening: "听写中"
        case .finishing: "正在转成文字…"
        }
    }

    @ViewBuilder private var timer: some View {
        if let elapsed = state.elapsedText {
            Text(elapsed).monospacedDigit().fixedSize().accessibilityHidden(true)
        }
    }
}

private struct DictationPressStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .animation(PhoneMotion.fading(.micro, reduce: reduceMotion)) { view in
                view.opacity(configuration.isPressed ? 0.66 : 1)
            }
            .stripButtonReleaseTransaction(isPressed: configuration.isPressed)
    }
}

/// The long press cancels the button's regular touch, so releasing never toggles tap-to-record.
private struct DictationButton: UIViewRepresentable {
    let phase: LocalDictation.Phase
    let enabled: Bool
    let start: @MainActor () -> Void
    let stop: @MainActor () -> Void
    let highlight: @MainActor (Bool) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> TouchButton {
        let button = TouchButton(type: .custom)
        button.addTarget(context.coordinator, action: #selector(Coordinator.tap), for: .primaryActionTriggered)
        let hold = UILongPressGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.hold(_:)))
        hold.minimumPressDuration = 0.3
        button.addGestureRecognizer(hold)
        button.isAccessibilityElement = true
        button.accessibilityIdentifier = "dictation.microphone"
        return button
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: TouchButton, context: Context) -> CGSize? {
        guard let width = proposal.width, let height = proposal.height else { return nil }
        return CGSize(width: width, height: height)
    }

    func updateUIView(_ button: TouchButton, context: Context) {
        context.coordinator.parent = self
        button.highlightChanged = highlight
        let label = switch phase {
        case .idle: "开始听写"
        case .authorizing: "准备听写"
        case .listening: "完成听写"
        case .finishing: "正在转成文字"
        }
        button.isEnabled = enabled
        button.accessibilityTraits = enabled && (phase == .idle || phase == .listening) ? .button : [.button, .notEnabled]
        button.accessibilityLabel = label
        button.accessibilityHint = phase == .idle ? "点按开始，或按住说话" : phase == .listening ? "将识别文字放入草稿" : nil
    }

    final class TouchButton: UIButton {
        var highlightChanged: (@MainActor (Bool) -> Void)?
        override var isHighlighted: Bool {
            didSet { if isHighlighted != oldValue { highlightChanged?(isHighlighted) } }
        }
    }

    @MainActor final class Coordinator: NSObject {
        var parent: DictationButton
        private var held = false
        init(_ parent: DictationButton) { self.parent = parent }

        @objc func tap() {
            if parent.phase == .idle { parent.start() }
            else if parent.phase == .listening { parent.stop() }
        }

        @objc func hold(_ gesture: UILongPressGestureRecognizer) {
            switch gesture.state {
            case .began where parent.enabled && parent.phase == .idle:
                held = true
                parent.start()
            case .ended, .cancelled, .failed:
                if held { held = false; parent.stop() }
            default: break
            }
        }
    }
}

struct DictationControl: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject var state: LocalDictation
    @State private var pressed = false
    let draft: Binding<String>
    let selection: @MainActor () -> NSRange?
    @Binding var selectionRequest: EditorSelectionRequest?
    let enabled: Bool
    let permits: @MainActor () -> Bool

    private func start() {
        state.start(draft, selection: selection(), permits: permits) { text, caret in
            selectionRequest = EditorSelectionRequest(text: text, range: caret)
        }
    }

    var body: some View {
        ZStack { face.accessibilityHidden(true) }
        .animation(PhoneMotion.fading(.enter, reduce: reduceMotion), value: state.isActive)
        .animation(PhoneMotion.fading(.micro, reduce: reduceMotion)) { view in
            view
                .opacity(pressed ? 0.74 : 1)
                .scaleEffect(pressed && !reduceMotion ? 0.97 : 1)
        }
        .frame(minWidth: 44, minHeight: 44)
        .overlay {
            DictationButton(phase: state.phase, enabled: enabled, start: start, stop: state.stop, highlight: { pressed = $0 })
        }
        #if LATCH_SCREENS
        .task(id: scenePhase) {
            guard scenePhase == .active, DictationFixture.showsListeningScene else { return }
            // SwiftUI's scene can become active before UIKit accepts a recognition result.
            for _ in 0..<40 {
                guard !Task.isCancelled else { return }
                if UIApplication.shared.applicationState == .active { start(); return }
                try? await Task.sleep(for: .milliseconds(50))
            }
        }
        #endif
        .onDisappear { state.cancel() }
        .onChange(of: draft.wrappedValue) { _, text in state.draftChanged(text) }
        .onChange(of: enabled) { _, allowed in if !allowed { state.cancel() } }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background || phase == .inactive && state.phase != .authorizing { state.cancel() }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification).receive(on: RunLoop.main)) { notification in
            if state.phase == .listening,
               notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                state.cancel(.interrupted)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification).receive(on: RunLoop.main)) { notification in
            if state.phase == .listening,
               notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
                state.cancel(.interrupted)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.mediaServicesWereResetNotification).receive(on: RunLoop.main)) { _ in
            if state.phase == .listening || state.phase == .finishing { state.cancel(.interrupted) }
        }
    }

    @ViewBuilder private var face: some View {
        if state.isActive {
            Text("完成").font(.footnote.weight(.semibold)).foregroundStyle(PhoneTheme.canvas)
                .fixedSize().padding(.horizontal, 10).padding(.vertical, 5)
                .frame(minWidth: 52, minHeight: 30)
                .background(PhoneTheme.ink, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .opacity(state.phase == .listening ? 1 : 0.38)
                .transition(reduceMotion ? .opacity : .opacity.combined(with: .offset(y: 3)))
        } else {
            Image(systemName: "mic").scaledFont(15, weight: .medium)
                .dynamicTypeSize(...DynamicTypeSize.accessibility2)
                .foregroundStyle(PhoneTheme.ink2).opacity(enabled ? 1 : 0.42)
                .transaction { $0.animation = nil }
        }
    }
}
