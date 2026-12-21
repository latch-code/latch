import AVFoundation
import Darwin
import Foundation
import Speech

@MainActor
private final class Dictation {
  private enum State { case authorizing, authorized, starting, recording, finishing }

  private var state = State.authorizing
  private var modern: (any MacSpeechTranscribing)?
  private var audioInput: DictationAudioInput?
  private var recognizer: SFSpeechRecognizer?
  private var engine: AVAudioEngine?
  private var task: SFSpeechRecognitionTask?

  func authorize(locale: String) async {
    let requested = Locale(identifier: locale)
    #if LATCH_SPEECH_TRANSCRIBER && compiler(>=6.2)
    if #available(macOS 26.0, *) {
      do {
        modern = try await MacSpeechTranscriber.prepareInstalled(for: requested)
      } catch {
        finish(.init(type: "error", reason: "failed"))
      }
    }
    #endif
    if modern == nil { await authorizeLegacy(locale: requested) }
    guard await AVCaptureDevice.requestAccess(for: .audio) else {
      finish(.init(type: "error", reason: "denied", permission: "microphone"))
    }
    state = .authorized
    DictationEvent(type: "authorized").send()
  }

  private func authorizeLegacy(locale requested: Locale) async {
    let available = SFSpeechRecognizer.supportedLocales()
    let matching = available.first { $0.language.maximalIdentifier == requested.language.maximalIdentifier }
    guard let matching, let recognizer = SFSpeechRecognizer(locale: matching), recognizer.supportsOnDeviceRecognition else {
      finish(.init(type: "error", reason: "unavailable"))
    }
    self.recognizer = recognizer
    let speechPermission = await withCheckedContinuation { continuation in
      SFSpeechRecognizer.requestAuthorization { @Sendable status in continuation.resume(returning: status) }
    }
    guard speechPermission == .authorized else { finish(.init(type: "error", reason: "denied", permission: "speech")) }
  }

  private func start() async {
    let engine = AVAudioEngine()
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.channelCount > 0, format.sampleRate > 0 else { finish(.init(type: "error", reason: "unavailable")) }

    if let modern {
      do {
        audioInput = try await modern.start(format: format) { [weak self] event in
          if event.type == "partial" { event.send() }
          else { self?.finish(event) }
        }
      } catch {
        finish(.init(type: "error", reason: "failed"))
      }
    } else {
      audioInput = startLegacy()
    }
    guard let audioInput else { finish(.init(type: "error", reason: "unavailable")) }
    installTap(input: input, format: format, append: audioInput.append)
    self.engine = engine
    do {
      try engine.start()
    } catch {
      finish(.init(type: "error", reason: "failed"))
    }
    state = .recording
    DictationEvent(type: "ready").send()
  }

  private func startLegacy() -> DictationAudioInput {
    guard let recognizer, recognizer.supportsOnDeviceRecognition, recognizer.isAvailable else {
      finish(.init(type: "error", reason: "unavailable"))
    }
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    request.taskHint = .dictation
    recognizer.queue = .main
    task = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
      let text = result?.bestTranscription.formattedString
      let final = result?.isFinal == true
      let failure = (error as NSError?).map { ($0.domain, $0.code) }
      MainActor.assumeIsolated { self?.receive(text: text, final: final, failure: failure) }
    }
    return DictationAudioInput(append: { request.append($0) }, finish: { [weak self] in
      request.endAudio()
      self?.task?.finish()
    })
  }

  private func receive(text: String?, final: Bool, failure: (String, Int)?) {
    if final { finish(.init(type: "final", text: text ?? "")) }
    if let (domain, code) = failure {
      switch (domain, code) {
      case ("kAFAssistantErrorDomain", 1110): finish(.init(type: "final", text: ""))
      case ("kAFAssistantErrorDomain", 1700): finish(.init(type: "error", reason: "denied", permission: "speech"))
      case ("kLSRErrorDomain", 102), ("kLSRErrorDomain", 201): finish(.init(type: "error", reason: "unavailable"))
      default: finish(.init(type: "error", reason: "failed"))
      }
    }
    if let text { DictationEvent(type: "partial", text: text).send() }
  }

  private func stopAudio() {
    if let engine {
      engine.stop()
      engine.inputNode.removeTap(onBus: 0)
      self.engine = nil
    }
  }

  private func finish(_ event: DictationEvent? = nil) -> Never {
    stopAudio()
    task?.cancel()
    event?.send()
    Darwin._exit(0)
  }

  func handle(_ command: String?) {
    switch command {
    case "begin":
      guard state == .authorized else { return }
      state = .starting
      Task { await start() }
    case "stop":
      switch state {
      case .authorizing, .authorized, .starting: finish(.init(type: "final", text: ""))
      case .recording:
        state = .finishing
        stopAudio()
        audioInput?.finish()
      case .finishing: break
      }
    default: finish()
    }
  }
}

// AVAudioEngine serializes its tap callbacks. The main actor ends the request only after removing this tap.
private func installTap(input: AVAudioInputNode, format: AVAudioFormat, append: @escaping (AVAudioPCMBuffer) -> Void) {
  input.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in append(buffer) }
}

@main
private enum LatchDictation {
  static func main() {
    guard CommandLine.arguments.count == 2,
          CommandLine.arguments[1].utf8.count <= 80,
          CommandLine.arguments[1].utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 }),
          !CommandLine.arguments[1].isEmpty else { Darwin._exit(1) }
    let locale = CommandLine.arguments[1]
    let dictation = Dictation()
    DispatchQueue.global(qos: .userInitiated).async {
      while let command = readLine() {
        DispatchQueue.main.async { dictation.handle(command) }
      }
      DispatchQueue.main.async { dictation.handle(nil) }
    }
    Task { await dictation.authorize(locale: locale) }
    dispatchMain()
  }
}
