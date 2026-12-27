import AVFoundation
import Speech

/// Turns what the user says into text, on this Mac only: if it cannot be done here, it is not done. One page listens at a time.
///
/// Sound and text arrive on other threads. The closures that take them are made in `nonisolated` functions, because one made
/// in a function of the main actor belongs to it, and Swift stops the app when it is called from anywhere else.
@MainActor final class Voice {
  /// The sentence that sound goes to now. The microphone writes from a thread of its own.
  private final class Feed: @unchecked Sendable {
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    func point(to new: SFSpeechAudioBufferRecognitionRequest?) {
      let old = lock.withLock { let old = request; request = new; return old }
      old?.endAudio()
    }
    func add(_ sound: AVAudioPCMBuffer) { lock.withLock { request }?.append(sound) }
  }
  private struct Heard: Sendable { let text: String; let over: Bool; let trouble: Trouble? }
  private struct Trouble: Sendable { let domain: String; let code: Int; let text: String }

  private let feed = Feed()
  private var engine: AVAudioEngine?
  private var recognizer: SFSpeechRecognizer?
  private var task: SFSpeechRecognitionTask?
  private var pause: Timer?
  private var changed: NSObjectProtocol?
  private weak var page: Page?
  /// Which press of the button this is, and which sentence: news of an earlier one is ignored.
  private var session = 0, sentence = 0
  private var text = ""
  private var began = Date(), empty = 0

  /// Listen for this page. Asks for the permissions the first time. Gives what is wrong, or nil once it listens.
  func start(for page: Page) async -> String? {
    stop(for: self.page, telling: self.page !== page)
    session += 1
    let mine = session
    self.page = page
    let trouble = await begin(mine)
    if trouble != nil, mine == session { stop(for: page) }
    return trouble
  }
  private func begin(_ mine: Int) async -> String? {
    // Before macOS asks the user anything: without this there is no use in a yes.
    guard let recognizer = [Locale.current, Locale(identifier: Locale.preferredLanguages.first ?? "en-US")].lazy.compactMap({ SFSpeechRecognizer(locale: $0) }).first(where: \.supportsOnDeviceRecognition) else {
      return "This Mac cannot turn speech in your language into text by itself, and Rinforzo does not send your voice to Apple. macOS may still have to download the language: turn on Dictation in System Settings, Keyboard."
    }
    guard AVCaptureDevice.default(for: .audio) != nil else { return "No microphone was found." }
    guard await AVCaptureDevice.requestAccess(for: .audio) else { return "Rinforzo may not use the microphone. Turn it on in System Settings, Privacy & Security, Microphone." }
    guard await Self.maySpeech() else { return "Rinforzo may not turn speech into text. Turn it on in System Settings, Privacy & Security, Speech Recognition." }
    // The user may have changed their mind while macOS asked.
    guard mine == session else { return "Stopped." }
    guard recognizer.isAvailable else { return "Speech recognition is not available right now. Try again in a moment." }

    let engine = AVAudioEngine()
    let sound = engine.inputNode.outputFormat(forBus: 0)
    guard sound.sampleRate > 0, sound.channelCount > 0 else { return "The microphone gives no sound." }
    self.recognizer = recognizer
    self.engine = engine
    Self.tap(engine.inputNode, into: feed)
    listen()
    engine.prepare()
    do { try engine.start() } catch { return "The microphone could not be used: \(error.localizedDescription)" }
    changed = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.fail("The microphone changed. Press the button to go on.") }
    }
    return nil
  }

  /// Stop, if it is this window that listens. `telling`: the page did not ask for it, so it has to hear of it.
  func stop(for asked: Page?, telling: Bool = false) {
    guard let page, asked === page else { return }
    if telling { page.hear(["stopped": true]) }
    session += 1
    sentence += 1
    self.page = nil
    pause?.invalidate()
    pause = nil
    if let changed { NotificationCenter.default.removeObserver(changed) }
    changed = nil
    if let engine { engine.inputNode.removeTap(onBus: 0); engine.stop() }
    engine = nil
    feed.point(to: nil)
    task?.cancel()
    task = nil
    recognizer = nil
    empty = 0
  }
  private func fail(_ why: String) {
    page?.hear(["error": why])
    stop(for: page)
  }

  // MARK: One sentence after another

  private func listen() {
    guard let recognizer else { return }
    sentence += 1
    let mine = sentence
    text = ""
    began = Date()
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    request.addsPunctuation = true
    request.taskHint = .dictation
    feed.point(to: request)
    task?.cancel()
    task = Self.recognize(request, with: recognizer) { [weak self] in self?.heard($0, in: mine) }
  }
  private func heard(_ news: Heard, in which: Int) {
    guard which == sentence else { return }
    if !news.text.isEmpty, news.text != text {
      // After a silence it may start its text anew by itself. What it had until then is complete.
      if news.text.count * 2 < text.count { page?.hear(["text": text, "final": true]) }
      text = news.text
      page?.hear(["text": text])
      pause?.invalidate()
      pause = Timer.scheduledTimer(withTimeInterval: 1.4, repeats: false) { [weak self] _ in MainActor.assumeIsolated { self?.finish() } }
    }
    if news.over { finish() } else if let trouble = news.trouble {
      // It gives up after a while without a word. That is no reason to stop listening.
      if !text.isEmpty || (trouble.domain == "kAFAssistantErrorDomain" && [203, 216, 1110].contains(trouble.code)) { finish() }
      else if trouble.domain == "kLSRErrorDomain" { fail("macOS could not turn speech into text on this Mac. Turn on Dictation in System Settings, Keyboard, and try again.") }
      else { fail("Listening stopped: \(trouble.text)") }
    }
  }
  /// The user paused. What they said is complete, and the next words begin a new sentence.
  private func finish() {
    pause?.invalidate()
    pause = nil
    if !text.isEmpty { empty = 0; page?.hear(["text": text, "final": true]) }
    else if began.timeIntervalSinceNow > -1 {
      empty += 1
      if empty > 4 { fail("Speech recognition keeps stopping. Try again in a moment."); return }
    } else { empty = 0 }
    listen()
  }

  // MARK: On other threads

  private nonisolated static func maySpeech() async -> Bool {
    await withCheckedContinuation { answer in SFSpeechRecognizer.requestAuthorization { answer.resume(returning: $0 == .authorized) } }
  }
  private nonisolated static func tap(_ microphone: AVAudioNode, into feed: Feed) {
    microphone.installTap(onBus: 0, bufferSize: 1024, format: nil) { sound, _ in feed.add(sound) }
  }
  private nonisolated static func recognize(_ request: SFSpeechAudioBufferRecognitionRequest, with recognizer: SFSpeechRecognizer, _ heard: @escaping @MainActor @Sendable (Heard) -> Void) -> SFSpeechRecognitionTask {
    recognizer.recognitionTask(with: request) { result, error in
      let trouble = error.map { let e = $0 as NSError; return Trouble(domain: e.domain, code: e.code, text: e.localizedDescription) }
      let news = Heard(text: result?.bestTranscription.formattedString ?? "", over: result?.isFinal == true, trouble: trouble)
      DispatchQueue.main.async { MainActor.assumeIsolated { heard(news) } }
    }
  }
}
