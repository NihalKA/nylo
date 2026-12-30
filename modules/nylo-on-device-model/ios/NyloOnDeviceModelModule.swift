import ExpoModulesCore
import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

/// Chat with Apple's built-in model. Nothing leaves the phone and no key is needed.
public final class NyloOnDeviceModelModule: Module {
  private let lock = NSLock()
  private var runs: [String: Task<Void, Never>] = [:]

  public func definition() -> ModuleDefinition {
    Name("NyloOnDeviceModel")
    Events("partial")

    Function("status") { () -> String in
      Self.status()
    }

    // Resolves with "" when finished or a short error code. Text arrives through "partial".
    AsyncFunction("generate") {
      (
        token: String, instructions: String, history: [[String: String]], prompt: String,
        maxTokens: Int, promise: Promise
      ) in
      #if canImport(FoundationModels)
      if #available(iOS 26.0, *) {
        let task = Task { [weak self] in
          let result = await Self.run(
            instructions: instructions, history: history, prompt: prompt, maxTokens: maxTokens
          ) { text in
            self?.sendEvent("partial", ["token": token, "text": text])
          }
          self?.store(nil, for: token)
          promise.resolve(result)
        }
        self.store(task, for: token)
        return
      }
      #endif
      promise.resolve("unsupported")
    }

    Function("cancel") { (token: String) in
      self.take(token)?.cancel()
    }

    OnDestroy {
      self.cancelAll()
    }
  }

  private func store(_ task: Task<Void, Never>?, for token: String) {
    lock.lock()
    defer { lock.unlock() }
    runs[token] = task
  }

  private func take(_ token: String) -> Task<Void, Never>? {
    lock.lock()
    defer { lock.unlock() }
    return runs.removeValue(forKey: token)
  }

  private func cancelAll() {
    lock.lock()
    let tasks = Array(runs.values)
    runs.removeAll()
    lock.unlock()
    for task in tasks { task.cancel() }
  }

  private static func status() -> String {
    #if canImport(FoundationModels)
    if #available(iOS 26.0, *) {
      switch SystemLanguageModel.default.availability {
      case .available: return "available"
      case .unavailable(.appleIntelligenceNotEnabled): return "not-enabled"
      case .unavailable(.modelNotReady): return "preparing"
      default: return "unsupported"
      }
    }
    #endif
    return "unsupported"
  }

  #if canImport(FoundationModels)
  @available(iOS 26.0, *)
  private static func run(
    instructions: String, history: [[String: String]], prompt: String, maxTokens: Int,
    onText: @escaping (String) -> Void
  ) async -> String {
    var entries: [Transcript.Entry] = [
      .instructions(
        Transcript.Instructions(
          segments: [.text(Transcript.TextSegment(content: instructions))], toolDefinitions: []))
    ]
    for turn in history {
      let segments: [Transcript.Segment] = [
        .text(Transcript.TextSegment(content: turn["text"] ?? ""))
      ]
      if turn["role"] == "assistant" {
        entries.append(.response(Transcript.Response(assetIDs: [], segments: segments)))
      } else {
        entries.append(.prompt(Transcript.Prompt(segments: segments)))
      }
    }
    let session = LanguageModelSession(transcript: Transcript(entries: entries))
    do {
      let stream = session.streamResponse(
        to: prompt, options: GenerationOptions(maximumResponseTokens: maxTokens))
      for try await partial in stream {
        if Task.isCancelled { return "cancelled" }
        onText(partial.content)
      }
      return Task.isCancelled ? "cancelled" : ""
    } catch let error as LanguageModelSession.GenerationError {
      if Task.isCancelled { return "cancelled" }
      if case .exceededContextWindowSize = error { return "too-long" }
      if case .guardrailViolation = error { return "declined" }
      if case .unsupportedLanguageOrLocale = error { return "language" }
      if case .assetsUnavailable = error { return "preparing" }
      if case .rateLimited = error { return "busy" }
      if String(describing: error).hasPrefix("refusal") { return "declined" }
      return "failed"
    } catch {
      return Task.isCancelled ? "cancelled" : "failed"
    }
  }
  #endif
}
