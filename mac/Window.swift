import AppKit
import UserNotifications
import WebKit

extension NSColor {
  convenience init(light: UInt32, dark: UInt32) {
    self.init(name: nil) { appearance in
      let hex = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
      return NSColor(srgbRed: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1)
    }
  }
}

/// The big window.
private final class Big: NSWindow {
  weak var page: Page?
  override func sendEvent(_ event: NSEvent) { if page?.takes(event) != true { super.sendEvent(event) } }
}
/// Skydive's small one. A panel gets the keyboard without bringing Sýnolo to the front, so the app that the user wants
/// worked stays there. It is also the only kind of window that may lie over another app's full screen.
private final class Small: NSPanel {
  weak var page: Page?
  override var canBecomeKey: Bool { true }
  override func sendEvent(_ event: NSEvent) { if page?.takes(event) != true { super.sendEvent(event) } }
}

/// Sýnolo's own page, and the window that it fills to the edges.
@MainActor final class Page: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply, NSWindowDelegate {
  let web: WKWebView
  let window: NSWindow
  private var home: URL?
  private var pressed: NSEvent?
  var retry: (() -> Void)?
  /// Its window is no longer seen.
  var closed: (() -> Void)?
  /// The page lost what it knew, because it loads anew.
  var reset: (() -> Void)?
  /// What the page asks for that is not about this window alone.
  var asked: ((_ what: String, _ about: [String: Any]) async -> [String: Any]?)?
  private let small: Bool
  /// Covers the page until it can be used.
  private var opening: Opening?

  init(small: Bool = false) {
    self.small = small
    let settings = WKWebViewConfiguration()
    settings.websiteDataStore = .default()
    if small { settings.userContentController.addUserScript(WKUserScript(source: "window.synoloSmall = true", injectionTime: .atDocumentStart, forMainFrameOnly: true)) }
    web = WKWebView(frame: .zero, configuration: settings)
    let style: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
    let big = small ? nil : Big(contentRect: NSRect(x: 0, y: 0, width: 1360, height: 860), styleMask: style, backing: .buffered, defer: false)
    let panel = small ? Small(contentRect: NSRect(x: 0, y: 0, width: 420, height: 560), styleMask: style.union(.nonactivatingPanel), backing: .buffered, defer: false) : nil
    window = big ?? panel!
    super.init()
    big?.page = self
    panel?.page = self
    settings.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "synolo")
    window.title = small ? "Hands-on" : "Sýnolo"
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.isReleasedWhenClosed = false
    window.tabbingMode = .disallowed
    window.minSize = small ? NSSize(width: 340, height: 380) : NSSize(width: 640, height: 480)
    // The same as the page behind, so that nothing flashes while it loads.
    window.backgroundColor = NSColor(light: 0xf4f4f5, dark: 0x08080a)
    window.appearance = Page.look(UserDefaults.standard.string(forKey: "theme"))
    web.setValue(false, forKey: "drawsBackground")
    web.navigationDelegate = self
    web.uiDelegate = self
    web.allowsMagnification = false
    window.contentView = web
    window.delegate = self
    if let panel {
      panel.level = .floating
      panel.hidesOnDeactivate = false
      panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
      // Out of the way, until the user finds a better place.
      if let area = NSScreen.main?.visibleFrame { panel.setFrameTopLeftPoint(NSPoint(x: area.maxX - panel.frame.width - 20, y: area.maxY - 20)) }
    } else { window.center() }
    window.setFrameAutosaveName(small ? "Skydive" : "Synolo")
    // The page says when it wants to be dragged by. By then the click that began it is in the past.
    NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { [weak self] event in
      if let self, event.window === self.window { self.pressed = event }
      return event
    }
    placeButtons()
  }

  /// The animation the app opens with. Nobody gets it who asked macOS for less motion.
  func open() {
    guard opening == nil, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
    let opening = Opening(frame: web.bounds)
    opening.over = { [weak self] in self?.opening = nil }
    web.addSubview(opening)
    self.opening = opening
    opening.play()
  }

  func show(_ url: URL, at hash: String = "") {
    home = url
    web.load(URLRequest(url: URL(string: hash, relativeTo: url) ?? url))
    // The page says itself when it is ready. One from an older server does not, and one with trouble has to be seen.
    DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak opening] in opening?.ready() }
  }
  func go(to hash: String) { run("location.hash = '\(hash)'") }
  func command(_ name: String) { run("window.dispatchEvent(new CustomEvent('synolo', { detail: '\(name)' }))") }
  /// What the microphone heard, for the page.
  func hear(_ news: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: news) else { return }
    run("window.dispatchEvent(new CustomEvent('synolo-voice', { detail: \(String(decoding: data, as: UTF8.self)) }))")
  }
  private func run(_ script: String) { web.evaluateJavaScript(script, completionHandler: nil) }

  /// A page of the app's own, for when there is no server to show.
  func say(_ title: String, _ detail: String = "", button: String? = nil) {
    home = nil
    // Something the user has to read, and act on.
    if button != nil { opening?.leave() }
    let safe = { (s: String) in s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;") }
    web.loadHTMLString("""
      <!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>
      body { margin: 0; height: 100vh; display: grid; place-content: center; justify-items: center; gap: 14px; padding: 0 40px; box-sizing: border-box; font: 13.5px/1.5 system-ui; color: light-dark(#55555e, #a7a7b0); background: light-dark(#f4f4f5, #08080a); cursor: default; text-align: center }
      h1 { margin: 0; font: 600 22px/1.3 system-ui; letter-spacing: -.02em; color: light-dark(#17171a, #f1f1f3) } pre { margin: 0; max-width: 620px; white-space: pre-wrap; text-align: left; font: 12px/1.6 ui-monospace }
      a { padding: 7px 14px; border-radius: 8px; background: #3366f0; color: #fff; text-decoration: none; font-weight: 500 }
      </style><h1>\(safe(title))</h1>\(detail.isEmpty ? "" : "<pre>\(safe(detail))</pre>")\(button.map { "<a href=\"synolo-retry:\">\(safe($0))</a>" } ?? "")
      """, baseURL: nil)
  }

  // MARK: Window buttons, level with the page's own top row

  private func placeButtons() {
    guard !window.styleMask.contains(.fullScreen), let close = window.standardWindowButton(.closeButton), let bar = close.superview?.superview else { return }
    let height: CGFloat = 52
    bar.frame = NSRect(x: 0, y: window.frame.height - height, width: bar.frame.width, height: height)
    for (i, kind) in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].enumerated() {
      guard let button = window.standardWindowButton(kind) else { continue }
      button.setFrameOrigin(NSPoint(x: 18 + CGFloat(i) * 21, y: (height - button.frame.height) / 2))
    }
  }
  /// The title bar lies over the page's top row and would take its clicks. They go to the page, which asks to be dragged where it has no button.
  private var toPage = false
  fileprivate func takes(_ event: NSEvent) -> Bool {
    switch event.type {
    case .leftMouseDown where opening == nil && window.attachedSheet == nil && !window.styleMask.contains(.fullScreen) && inTopRow(event.locationInWindow):
      toPage = true
      if !window.isKeyWindow { window.makeKeyAndOrderFront(nil) }
      if window.firstResponder !== web { window.makeFirstResponder(web) }
      web.mouseDown(with: event)
    case .leftMouseDragged where toPage: web.mouseDragged(with: event)
    case .leftMouseUp where toPage:
      toPage = false
      web.mouseUp(with: event)
    default: return false
    }
    return true
  }
  private func inTopRow(_ point: NSPoint) -> Bool {
    let frame = window.frame
    // The outer edge stays for resizing, and the corner for the window's buttons.
    guard point.y > frame.height - 52, point.y < frame.height - 5, point.x > 5, point.x < frame.width - 5 else { return false }
    return point.x > (window.standardWindowButton(.zoomButton)?.frame.maxX ?? 0) + 6
  }
  func windowDidResize(_ notification: Notification) { placeButtons() }
  func windowDidBecomeKey(_ notification: Notification) { placeButtons() }
  func windowDidResignKey(_ notification: Notification) { placeButtons() }
  func windowWillClose(_ notification: Notification) { closed?() }
  func windowDidExitFullScreen(_ notification: Notification) { placeButtons() }

  // MARK: What the page asks for

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
    guard let body = message.body as? [String: Any], message.frameInfo.isMainFrame, let from = message.frameInfo.request.url, from.host == home?.host, from.port == home?.port else { return (nil, "Not allowed.") }
    switch body["type"] as? String {
    case "drag": if let pressed, NSEvent.pressedMouseButtons & 1 == 1 { window.performDrag(with: pressed) }
    case "zoom": window.performZoom(nil)
    // Both windows hear all news. The big one passes it on.
    case "badge":
      if small { break }
      let count = body["count"] as? Int ?? 0
      NSApp.dockTile.badgeLabel = count > 0 ? String(count) : nil
    case "started": _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
    case "notify": if !small, !NSApp.isActive { await notify(body) }
    case "theme":
      let name = body["name"] as? String
      window.appearance = Page.look(name)
      // For the next start, when the window is there before the page can say it.
      UserDefaults.standard.set(name, forKey: "theme")
    case "ready": opening?.ready()
    case "folder": return (["path": await chooseFolder() ?? ""], nil)
    case "files": return (await chooseFiles(in: body["folder"] as? String ?? ""), nil)
    case let what?: return (await asked?(what, body), nil)
    default: break
    }
    return (nil, nil)
  }

  /// Nil follows the Mac.
  private static func look(_ name: String?) -> NSAppearance? { switch name { case "light": NSAppearance(named: .aqua); case "dark": NSAppearance(named: .darkAqua); default: nil } }

  private func notify(_ body: [String: Any]) async {
    let content = UNMutableNotificationContent()
    content.title = body["title"] as? String ?? "Sýnolo"
    content.body = String((body["body"] as? String ?? "").prefix(200))
    content.sound = .default
    let thread = body["thread"] as? String ?? ""
    content.userInfo = ["thread": thread]
    // One for each conversation: newer news replaces older.
    try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: thread, content: content, trigger: nil))
  }

  private func chooseFolder() async -> String? {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.canCreateDirectories = true
    panel.prompt = "Choose"
    panel.message = "Choose the project folder"
    return await panel.beginSheetModal(for: window) == .OK ? panel.url?.path : nil
  }

  /// Files to go with a message. Only their paths: the server reads them, and refuses what is private.
  private func chooseFiles(in folder: String) async -> [String: Any] {
    let panel = NSOpenPanel()
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = true
    panel.prompt = "Attach"
    panel.message = "Choose files for the agents to read"
    if folder.hasPrefix("/") { panel.directoryURL = URL(fileURLWithPath: folder, isDirectory: true) }
    return ["paths": await panel.beginSheetModal(for: window) == .OK ? panel.urls.map(\.path) : []]
  }

  // MARK: Staying on Sýnolo

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
    guard let url = action.request.url else { return .cancel }
    if url.scheme == "synolo-retry" { retry?(); return .cancel }
    if url.scheme == "about" || (url.scheme == "http" && url.host == home?.host && url.port == home?.port) { return .allow }
    openOutside(url)
    return .cancel
  }
  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
    if let url = action.request.url { openOutside(url) }
    return nil
  }
  private func openOutside(_ url: URL) {
    if ["http", "https"].contains(url.scheme) { NSWorkspace.shared.open(url) }
  }
  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) { reset?() }
  /// Ready to type in at once.
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { window.makeFirstResponder(webView) }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }
}
