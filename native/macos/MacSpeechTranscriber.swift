import AVFoundation
import Foundation

struct DictationEvent: Encodable {
  let type: String
  var text: String? = nil
  var reason: String? = nil
  /// With `denied`: which system permission refused, so the app can open that pane.
  var permission: String? = nil

  func send() {
    guard let data = try? JSONEncoder().encode(self) else { return }
    FileHandle.standardOutput.write(data + Data([10]))
  }
}

struct DictationAudioInput {
  let append: (AVAudioPCMBuffer) -> Void
  let finish: () -> Void
}

@MainActor
protocol MacSpeechTranscribing {
  func start(format: AVAudioFormat, report: @escaping @MainActor @Sendable (DictationEvent) -> Void) async throws -> DictationAudioInput
}

#if LATCH_SPEECH_TRANSCRIBER && compiler(>=6.2)
import Speech

@available(macOS 26.0, *)
struct MacSpeechTranscriber: MacSpeechTranscribing {
  private let transcriber: SpeechTranscriber
  private let analyzer: SpeechAnalyzer
  private let target: AVAudioFormat

  static func prepareInstalled(for requested: Locale) async throws -> Self? {
    guard SpeechTranscriber.isAvailable,
          let locale = await SpeechTranscriber.installedLocales.first(where: {
            $0.language.maximalIdentifier == requested.language.maximalIdentifier
          }) else { return nil }
    let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    guard let target = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else { throw InputError.format }
    try await analyzer.prepareToAnalyze(in: target)
    return Self(transcriber: transcriber, analyzer: analyzer, target: target)
  }

  func start(format: AVAudioFormat, report: @escaping @MainActor @Sendable (DictationEvent) -> Void) async throws -> DictationAudioInput {
    guard let converter = AVAudioConverter(from: format, to: target) else { throw InputError.format }
    converter.primeMethod = .none
    let (stream, audio) = AsyncThrowingStream<AnalyzerInput, Error>.makeStream(bufferingPolicy: .bufferingOldest(64))
    try await analyzer.start(inputSequence: stream)
    Task {
      do {
        let final = try await withThrowingTaskGroup(of: String?.self) { group in
          group.addTask {
            try await analyzer.finalizeAndFinishThroughEndOfInput()
            return nil
          }
          group.addTask {
            var finalized = ""
            for try await result in transcriber.results {
              // Phrases arrive in order. Each new hypothesis replaces the previous one for its phrase.
              let phrase = String(result.text.characters)
              let text = finalized + phrase
              guard text.utf16.count <= 16_384 else { throw InputError.length }
              if result.isFinal { finalized = text }
              await report(.init(type: "partial", text: text))
            }
            return finalized
          }
          var text = ""
          for try await result in group {
            if let result { text = result }
          }
          return text
        }
        report(.init(type: "final", text: final))
      } catch {
        report(.init(type: "error", reason: "failed"))
      }
    }

    // The tap delivers one buffer at a time. Convert synchronously into owned storage before Apple can reuse the input.
    return DictationAudioInput(append: { buffer in
      guard buffer.frameLength > 0 else { return }
      do {
        let owned = try convert(buffer, to: target, using: converter)
        if owned.frameLength > 0, case .dropped = audio.yield(AnalyzerInput(buffer: owned)) {
          audio.finish(throwing: InputError.backlog)
        }
      } catch {
        audio.finish(throwing: error)
      }
    }, finish: { audio.finish() })
  }
}

@available(macOS 26.0, *)
private enum InputError: Error { case format, backlog, length }

@available(macOS 26.0, *)
private func convert(_ input: AVAudioPCMBuffer, to format: AVAudioFormat, using converter: AVAudioConverter) throws -> AVAudioPCMBuffer {
  let capacity = ceil(Double(input.frameLength) * format.sampleRate / input.format.sampleRate)
  guard (1...65_536).contains(capacity),
        let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(capacity)) else { throw InputError.format }
  var error: NSError?
  var supplied = false
  let status = converter.convert(to: output, error: &error) { _, state in
    if supplied {
      state.pointee = .noDataNow
      return nil
    }
    supplied = true
    state.pointee = .haveData
    return input
  }
  guard status != .error else { throw InputError.format }
  return output
}
#endif
