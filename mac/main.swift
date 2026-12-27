import AppKit
import WebKit
import UserNotifications

@MainActor final class App: NSObject, NSApplicationDelegate, NSMenuItemValidation, UNUserNotificationCenterDelegate {
  private let server = Server()
  /// The page in the big window.
  private var page: Page!
  /// Skydive's own window. Made when it is first wanted.
  private var small: Page?
  private let voice = Voice()
  private lazy var shortcut = Shortcut { [weak self] in self?.toggleSmall() }
  private var reopening = false
  private var restarts: [Date] = []

  func applicationDidFinishLaunching(_ notification: Notification) {
    let mine = shortcut.register()
    NSApp.mainMenu = menu(shortcut: mine)
    refuseAgents()
    UNUserNotificationCenter.current().delegate = self
    page = connect(Page())
    server.died = { [weak self] in self?.restart() }
    page.window.makeKeyAndOrderFront(nil)
    NSApp.activate()
    open()
  }

  private func connect(_ page: Page) -> Page {
    page.retry = { [weak self] in self?.open() }
    page.closed = { [weak self, unowned page] in self?.voice.stop(for: page, telling: true) }
    page.reset = { [weak self, unowned page] in self?.voice.stop(for: page) }
    page.asked = { [weak self, unowned page] what, about in await self?.answer(what, about, for: page) }
    return page
  }
  /// The part that works the screen refuses Rinforzo's windows. This holds also when one comes up while an agent is typing.
  private func refuseAgents() {
    NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .leftMouseDown, .leftMouseUp, .leftMouseDragged, .rightMouseDown, .rightMouseUp, .scrollWheel]) { event in
      // The mark that screen.swift puts on everything it does.
      event.cgEvent?.getIntegerValueField(.eventSourceUserData) == 0x4841_524E ? nil : event
    }
  }

  private func open() {
    page.say("Starting…")
    Task { @MainActor in
      do {
        let url = try await server.start()
        page.show(url)
        small?.show(url, at: "#/skydive")
      }
      catch { page.say("Rinforzo could not start", error.localizedDescription, button: "Try again") }
    }
  }
  /// Once or twice may be bad luck. More often, say so instead of trying forever.
  private func restart() {
    restarts = restarts.filter { $0.timeIntervalSinceNow > -60 } + [Date()]
    if restarts.count <= 3 { open() } else { page.say("Rinforzo keeps stopping", "Its log is ~/.rinforzo/server.log", button: "Try again") }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
    page.window.makeKeyAndOrderFront(nil)
    return true
  }
  func applicationDidHide(_ notification: Notification) { for p in [page, small] { voice.stop(for: p, telling: true) } }
  /// Agents go on working with the window closed.
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
  func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    Task { @MainActor in
      let count = await server.wouldStop() ?? 0
      if count > 0 {
        let alert = NSAlert()
        alert.messageText = count == 1 ? "An agent is still working" : "\(count) tasks are still being worked on"
        alert.informativeText = "Quitting stops the work. You can close the window instead, and it goes on."
        alert.addButton(withTitle: "Keep Working")
        alert.addButton(withTitle: "Quit Anyway")
        if alert.runModal() == .alertFirstButtonReturn { reopening = false; sender.reply(toApplicationShouldTerminate: false); return }
      }
      await server.quit()
      if reopening { openAgain() }
      sender.reply(toApplicationShouldTerminate: true)
    }
    return .terminateLater
  }

  /// Quit and come back: macOS shows a running app some permissions only after that.
  private func reopen() async -> [String: Any] {
    guard let count = await server.wouldStop() else { return ["ok": false, "error": "Rinforzo's server does not answer, so it is not known whether agents are working. Try again in a moment."] }
    guard count == 0 else { return ["ok": false, "error": "Agents are still working, and reopening would stop them. Try again when they are done."] }
    reopening = true
    // After the page has its answer, and from a timer: called from the main queue, quitting would wait for that queue forever.
    NSApp.perform(#selector(NSApplication.terminate), with: nil, afterDelay: 0.1)
    return ["ok": true]
  }
  /// Leaves behind a small command that waits for this app to be gone, and opens this same copy.
  private func openAgain() {
    let wait = Process()
    wait.executableURL = URL(fileURLWithPath: "/bin/sh")
    let home = ProcessInfo.processInfo.environment["RINFORZO_HOME"].map { ["--env", "RINFORZO_HOME=\($0)"] } ?? []
    wait.arguments = ["-c", "while kill -0 \"$0\" 2>/dev/null; do sleep 0.1; done; exec /usr/bin/open -n \"$@\"", String(ProcessInfo.processInfo.processIdentifier)] + home + [Bundle.main.bundlePath]
    wait.standardInput = FileHandle.nullDevice
    wait.standardOutput = FileHandle.nullDevice
    wait.standardError = FileHandle.nullDevice
    try? wait.run()
  }

  // MARK: What the pages ask for

  private func answer(_ what: String, _ about: [String: Any], for from: Page) async -> [String: Any]? {
    let place = about["at"] as? String ?? ""
    let known = place.range(of: "^#/[a-z]+(/[a-z0-9]+)?$", options: .regularExpression) != nil
    switch what {
    case "listen":
      guard about["on"] as? Bool == true else { voice.stop(for: from); return ["ok": true] }
      if let trouble = await voice.start(for: from) { return ["ok": false, "error": trouble] }
      return ["ok": true]
    case "skydive": return showSmall(at: known ? place : nil) ? ["ok": true] : nil
    // The small window keeps to Skydive. Everything else is for the big one.
    case "open":
      NSApp.activate()
      page.window.makeKeyAndOrderFront(nil)
      if known { page.go(to: place) }
      return ["ok": true]
    case "reopen": return await reopen()
    default: return nil
    }
  }

  // MARK: Skydive's own window

  @objc private func toggleSmall() {
    if let small, small.window.isVisible, !NSApp.isHidden { small.window.close() } else if !showSmall() { NSApp.activate(); page.window.makeKeyAndOrderFront(nil) }
  }
  private func showSmall(at place: String? = nil) -> Bool {
    guard let url = server.url else { return false }
    if let small { if let place { small.go(to: place) } } else {
      small = connect(Page(small: true))
      small!.show(url, at: place ?? "#/skydive")
    }
    // Hidden with the rest of Rinforzo: a window of a hidden app stays out of sight.
    if NSApp.isHidden { NSApp.unhideWithoutActivation() }
    if small!.window.isMiniaturized { small!.window.deminiaturize(nil) }
    small!.window.makeKeyAndOrderFront(nil)
    return true
  }

  // MARK: Notifications

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
    let thread = response.notification.request.content.userInfo["thread"] as? String ?? ""
    await MainActor.run {
      NSApp.activate()
      page.window.makeKeyAndOrderFront(nil)
      if thread.range(of: "^[a-z0-9]+$", options: .regularExpression) != nil { page.go(to: "#/thread/\(thread)") }
    }
  }

  // MARK: Menus

  @objc private func pageCommand(_ sender: NSMenuItem) {
    page.window.makeKeyAndOrderFront(nil)
    page.command(sender.representedObject as! String)
  }
  private var web: WKWebView { (small?.window.isKeyWindow == true ? small! : page).web }
  @objc private func reload() { web.reload() }
  @objc private func larger() { web.pageZoom = min(web.pageZoom + 0.1, 2) }
  @objc private func smaller() { web.pageZoom = max(web.pageZoom - 0.1, 0.6) }
  @objc private func actualSize() { web.pageZoom = 1 }

  private var command: URL { FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin/rinforzo") }
  /// The same rinforzo from the terminal. An existing one is never replaced.
  @objc private func installCommand() {
    let alert = NSAlert()
    let files = FileManager.default
    if (try? files.attributesOfItem(atPath: command.path)) != nil {
      alert.messageText = "The rinforzo command is already there"
      alert.informativeText = "It is at ~/.local/bin/rinforzo and was left as it is."
    } else {
      do {
        try files.createDirectory(at: command.deletingLastPathComponent(), withIntermediateDirectories: true)
        try files.createSymbolicLink(at: command, withDestinationURL: Server.resources.appendingPathComponent("bin/rinforzo"))
        alert.messageText = "The rinforzo command is ready"
        alert.informativeText = "Open a new terminal window and type: rinforzo\n\nIf it is not found, add ~/.local/bin to your PATH."
      } catch {
        alert.messageText = "The command could not be installed"
        alert.informativeText = error.localizedDescription
      }
    }
    alert.beginSheetModal(for: page.window)
  }
  func validateMenuItem(_ item: NSMenuItem) -> Bool {
    if item.action == #selector(toggleSmall) { item.title = small?.window.isVisible == true ? "Hide Hands-on Window" : "Show Hands-on Window" }
    return page != nil
  }

  private func menu(shortcut mine: Bool) -> NSMenu {
    func item(_ title: String, _ action: Selector?, _ key: String = "", _ modifiers: NSEvent.ModifierFlags = .command, page: String? = nil) -> NSMenuItem {
      let item = NSMenuItem(title: title, action: page == nil ? action : #selector(pageCommand), keyEquivalent: key)
      item.keyEquivalentModifierMask = modifiers
      item.representedObject = page
      return item
    }
    func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
      let holder = NSMenuItem()
      holder.submenu = NSMenu(title: title)
      items.forEach(holder.submenu!.addItem)
      return holder
    }
    let bar = NSMenu()
    // The shortcut works in every app, so what stands in the menu is there to be read.
    let skydive = [item("Show Hands-on Window", #selector(toggleSmall), mine ? " " : "", [.control, .option])]
      + (mine ? [] : [item("\(Shortcut.name) is taken by macOS or another app", nil)])
    let windows = menu("Window", [item("Minimize", #selector(NSWindow.performMiniaturize), "m"), item("Zoom", #selector(NSWindow.performZoom)), .separator(), item("Bring All to Front", #selector(NSApplication.arrangeInFront))])
    let parts = [
      menu("Rinforzo", [
        item("About Rinforzo", #selector(NSApplication.orderFrontStandardAboutPanel(_:))), .separator(), item("Settings…", nil, ",", page: "settings"), item("Install Terminal Command…", #selector(installCommand)), .separator(),
        item("Hide Rinforzo", #selector(NSApplication.hide), "h"), item("Hide Others", #selector(NSApplication.hideOtherApplications), "h", [.command, .option]), item("Show All", #selector(NSApplication.unhideAllApplications)), .separator(),
        item("Quit Rinforzo", #selector(NSApplication.terminate), "q")]),
      menu("File", [item("New Task", nil, "n", page: "new"), item("Search…", nil, "k", page: "find"), .separator(), item("Close Window", #selector(NSWindow.performClose), "w")]),
      menu("Edit", [
        item("Undo", Selector(("undo:")), "z"), item("Redo", Selector(("redo:")), "z", [.command, .shift]), .separator(),
        item("Cut", #selector(NSText.cut), "x"), item("Copy", #selector(NSText.copy(_:)), "c"), item("Paste", #selector(NSText.paste), "v"), item("Select All", #selector(NSText.selectAll), "a")]),
      menu("View", [
        item("Sidebar", nil, "b", page: "side"), item("Workspace", nil, "j", page: "work"), .separator(), item("Usage", nil, "u", page: "usage"), item("Model Speed", nil, page: "speed"), .separator()] + skydive + [.separator(),
        item("Actual Size", #selector(actualSize), "0"), item("Zoom In", #selector(larger), "+"), item("Zoom Out", #selector(smaller), "-"), .separator(),
        item("Reload", #selector(reload), "r"), item("Enter Full Screen", #selector(NSWindow.toggleFullScreen), "f", [.command, .control])]),
      windows,
    ]
    parts.forEach(bar.addItem)
    NSApp.windowsMenu = windows.submenu
    return bar
  }
}

let app = NSApplication.shared
let delegate = MainActor.assumeIsolated { App() }
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
