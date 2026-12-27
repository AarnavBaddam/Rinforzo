import Foundation
import Security

/// The Rinforzo server this window shows: one that is already running, or one started here.
@MainActor final class Server {
  /// Where Rinforzo is inside this app.
  static let resources = Bundle.main.resourceURL!.appendingPathComponent("rinforzo")
  static let node = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/node")
  static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""

  /// How macOS knows this copy again: what its designated requirement says. Permissions belong to that, not to the name.
  private static let signature: String = {
    var me: SecCode?, file: SecStaticCode?, requirement: SecRequirement?, text: CFString?
    guard SecCodeCopySelf([], &me) == errSecSuccess, let me, SecCodeCopyStaticCode(me, [], &file) == errSecSuccess, let file,
          SecCodeCopyDesignatedRequirement(file, [], &requirement) == errSecSuccess, let requirement, SecRequirementCopyString(requirement, [], &text) == errSecSuccess else { return "" }
    return text as String? ?? ""
  }()

  private(set) var url: URL?
  /// Set only for a server this app started, which it also stops.
  private var process: Process?
  /// Called when a server started here stops without being asked to.
  var died: (() -> Void)?

  struct Failure: LocalizedError {
    let text: String
    var errorDescription: String? { text }
  }

  private var home: URL {
    if let path = ProcessInfo.processInfo.environment["RINFORZO_HOME"] { return URL(fileURLWithPath: path) }
    return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".rinforzo")
  }

  func start() async throws -> URL {
    if let found = await find() {
      // An older one may lack what this window needs. It is replaced, unless agents are working in it.
      if found.version == Server.version { url = found.url; return found.url }
      if await working(found.url) ?? 0 > 0 { url = found.url; return found.url }
      await stop(found.url)
    }
    do { return try await launch([]) }
    // Something else has the usual port, so take any that is free.
    catch let error as Failure where error.text.contains("is taken") { return try await launch(["--port", "0"]) }
  }

  private func launch(_ arguments: [String]) async throws -> URL {
    let files = FileManager.default
    try files.createDirectory(at: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let log = home.appendingPathComponent("server.log")
    if !files.fileExists(atPath: log.path) { files.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600]) }
    let output = try FileHandle(forWritingTo: log)
    let before = try output.seekToEnd()

    let process = Process()
    process.executableURL = Server.node
    process.arguments = ["--disable-warning=ExperimentalWarning", Server.resources.appendingPathComponent("src/cli.ts").path, "serve"] + arguments
    process.currentDirectoryURL = home
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = output
    process.standardError = output
    var environment = ProcessInfo.processInfo.environment
    environment["PATH"] = await Task.detached { Server.userPath }.value
    // System Settings lists what agents may do on this Mac under this app.
    environment["RINFORZO_APP"] = "1"
    environment["RINFORZO_SIGNED"] = Server.signature
    process.environment = environment
    process.terminationHandler = { [weak self] ended in
      DispatchQueue.main.async {
        guard let self, self.process === ended else { return }
        self.process = nil
        // Before it is up, start() reports the problem itself.
        if self.url != nil { self.url = nil; self.died?() }
      }
    }
    url = nil
    try process.run()
    self.process = process
    for _ in 0..<200 {
      try await Task.sleep(for: .milliseconds(75))
      if let found = await find(), found.pid == process.processIdentifier { url = found.url; return found.url }
      if !process.isRunning { break }
    }
    process.terminate()
    let input = try FileHandle(forReadingFrom: log)
    try input.seek(toOffset: before)
    let said = String(decoding: try input.readToEnd() ?? Data(), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    throw Failure(text: said.isEmpty ? "It gave no reason. Its log is \(log.path)" : String(said.suffix(600)))
  }

  /// An app opened from the Finder gets a bare PATH, so ask the user's shell for theirs: agents run commands with it.
  private nonisolated static let userPath: String = {
    let fallback = "\(NSHomeDirectory())/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    let shell = Process()
    let pipe = Pipe()
    shell.executableURL = URL(fileURLWithPath: ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh")
    shell.arguments = ["-lic", "/usr/bin/printf '\\n__PATH__%s\\n' \"$PATH\""]
    shell.standardInput = FileHandle.nullDevice
    shell.standardOutput = pipe
    shell.standardError = FileHandle.nullDevice
    guard (try? shell.run()) != nil else { return fallback }
    // A profile that waits for something must not keep the app from opening.
    let limit = DispatchWorkItem { kill(shell.processIdentifier, SIGKILL) }
    DispatchQueue.global().asyncAfter(deadline: .now() + 5, execute: limit)
    let text = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    limit.cancel()
    let line = text.split(separator: "\n").last { $0.hasPrefix("__PATH__/") }
    return line.map { String($0.dropFirst(8)) } ?? fallback
  }()

  // MARK: Talking to it

  private func find() async -> (url: URL, version: String, pid: Int32)? {
    guard let data = try? Data(contentsOf: home.appendingPathComponent("server.json")),
          let file = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let port = file["port"] as? Int,
          let url = URL(string: "http://127.0.0.1:\(port)"),
          let answer = await call(url, "GET", "api/ping") as? [String: Any], answer["name"] as? String == "rinforzo" else { return nil }
    return (url, answer["version"] as? String ?? "", (answer["pid"] as? NSNumber)?.int32Value ?? 0)
  }

  private func call(_ base: URL, _ method: String, _ path: String) async -> Any? {
    var request = URLRequest(url: base.appendingPathComponent(path), timeoutInterval: 3)
    request.httpMethod = method
    request.setValue("1", forHTTPHeaderField: "x-rinforzo")
    guard let (data, _) = try? await URLSession.shared.data(for: request) else { return nil }
    return try? JSONSerialization.jsonObject(with: data)
  }

  /// Nil if it does not say.
  private func working(_ url: URL) async -> Int? {
    guard let runs = await call(url, "GET", "api/runs") as? [[String: Any]] else { return nil }
    return runs.filter { ["queued", "running"].contains($0["state"] as? String) }.count
  }
  /// How many tasks would stop if this app quit now. Nil if the server does not say.
  func wouldStop() async -> Int? {
    guard process != nil, let url else { return 0 }
    return await working(url)
  }

  private func stop(_ url: URL) async {
    _ = await call(url, "POST", "api/shutdown")
    for _ in 0..<80 {
      try? await Task.sleep(for: .milliseconds(100))
      if await call(url, "GET", "api/ping") == nil { return }
    }
  }
  /// Stop the server, if this app started it. A server started from the terminal stays.
  func quit() async {
    guard let process, let url else { return }
    self.process = nil
    await stop(url)
    if process.isRunning { process.terminate() }
  }
}
