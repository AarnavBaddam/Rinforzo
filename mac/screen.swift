import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ScreenCaptureKit

// Sýnolo's eyes and hands on this Mac. It reads one JSON request a line and answers each with one line.
//
// Four ideas come from Freefall (MIT, github.com/walidboulanouar/freefall): number what is on screen so that
// any model can point at it, take short steps in batches, stop when Esc is pressed twice, and step back when
// the user takes the mouse or keyboard.

struct Fail: Error { let text: String; init(_ text: String) { self.text = text } }

/// Marks the events sent from here, to tell them from the user's own.
let mark: Int64 = 0x4841_524E
let synolo = "dev.synolo.app"
/// Left out of every picture, and never worked.
let vaults: Set<String> = ["com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop", "org.keepassxc.keepassxc", "com.dashlane.Dashlane", "com.lastpass.LastPass", "me.proton.pass.electron", "com.apple.keychainaccess", "com.apple.Passwords", "com.apple.SecurityAgent"]

func onMain<T>(_ work: () -> T) -> T { Thread.isMainThread ? work() : DispatchQueue.main.sync(execute: work) }
func pause(_ seconds: Double) { Thread.sleep(forTimeInterval: seconds) }
func now() -> Double { ProcessInfo.processInfo.systemUptime }
func squash(_ s: String, _ most: Int = 160) -> String {
  let line = s.split(whereSeparator: \.isWhitespace).joined(separator: " ")
  return line.count > most ? line.prefix(most) + "…" : line
}

// MARK: The user: Esc twice, and taking over

final class Watcher {
  private let lock = NSLock()
  private var tap: CFMachPort?
  private var lastEscape = -10.0
  private var moved: [(Double, CGPoint)] = []
  private var _touched = -100.0, _acted = -100.0, _stopped = false
  var onStop: (() -> Void)?

  /// When the user last moved the mouse on purpose, and when they last clicked, scrolled or typed.
  var touched: Double { lock.withLock { _touched } }
  var acted: Double { lock.withLock { _acted } }
  var stopped: Bool { lock.withLock { _stopped } }

  func start() -> Bool {
    lock.withLock { _stopped = false; _touched = -100; _acted = -100; lastEscape = -10 }
    if tap != nil { return true }
    let kinds: [CGEventType] = [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .mouseMoved, .leftMouseDragged, .scrollWheel]
    let mask = kinds.reduce(CGEventMask(0)) { $0 | 1 << $1.rawValue }
    tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, type, event, me in
      let watcher = Unmanaged<Watcher>.fromOpaque(me!).takeUnretainedValue()
      if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput { if let tap = watcher.tap { CGEvent.tapEnable(tap: tap, enable: true) } }
      else if event.getIntegerValueField(.eventSourceUserData) != mark { watcher.saw(type, event) }
      return Unmanaged.passUnretained(event)
    }, userInfo: Unmanaged.passUnretained(self).toOpaque())
    guard let tap else { return false }
    CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    // Without permission macOS may give one that hears nothing. That would mean no way to stop.
    if !CGEvent.tapIsEnabled(tap: tap) { CFMachPortInvalidate(tap); self.tap = nil; return false }
    return true
  }
  private func saw(_ type: CGEventType, _ event: CGEvent) {
    let t = now()
    var stop = false
    lock.withLock {
      if type == .mouseMoved {
        // A bumped trackpad is not someone taking over.
        moved = moved.filter { t - $0.0 < 0.4 } + [(t, event.location)]
        if let first = moved.first?.1, hypot(event.location.x - first.x, event.location.y - first.y) > 24 { _touched = t }
        return
      }
      _touched = t; _acted = t
      if type == .keyDown, event.getIntegerValueField(.keyboardEventKeycode) == 53 {
        if t - lastEscape < 1 { _stopped = true; stop = true }
        lastEscape = t
      }
    }
    if stop { onStop?() }
  }
}

// MARK: Hands

final class Hands {
  private let source: CGEventSource? = {
    let s = CGEventSource(stateID: .privateState)
    s?.userData = mark
    s?.localEventsSuppressionInterval = 0
    return s
  }()
  private(set) var at = CGEvent(source: nil)?.location ?? .zero

  private func send(_ event: CGEvent?, _ flags: CGEventFlags = []) {
    event?.setIntegerValueField(.eventSourceUserData, value: mark)
    event?.flags = flags
    event?.post(tap: .cghidEventTap)
  }
  private func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton = .left, count: Int64 = 1) {
    let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: button)
    if type != .mouseMoved { event?.setIntegerValueField(.mouseEventClickState, value: count) }
    send(event)
  }
  func move(to p: CGPoint, dragging: Bool = false) {
    let from = CGEvent(source: nil)?.location ?? at
    let steps = max(2, min(14, Int(hypot(p.x - from.x, p.y - from.y) / 40)))
    for i in 1...steps {
      let k = CGFloat(i) / CGFloat(steps), ease = k * k * (3 - 2 * k)
      mouse(dragging ? .leftMouseDragged : .mouseMoved, CGPoint(x: from.x + (p.x - from.x) * ease, y: from.y + (p.y - from.y) * ease))
      pause(0.01)
    }
    at = p
  }
  func click(_ p: CGPoint, right: Bool = false, count: Int = 1) {
    move(to: p)
    pause(0.03)
    for n in 1...count {
      mouse(right ? .rightMouseDown : .leftMouseDown, p, right ? .right : .left, count: Int64(n))
      pause(0.03)
      mouse(right ? .rightMouseUp : .leftMouseUp, p, right ? .right : .left, count: Int64(n))
      pause(0.05)
    }
  }
  func drag(_ a: CGPoint, _ b: CGPoint) {
    move(to: a)
    mouse(.leftMouseDown, a)
    pause(0.15)
    move(to: b, dragging: true)
    pause(0.15)
    mouse(.leftMouseUp, b)
  }
  func scroll(_ dx: Int32, _ dy: Int32, at p: CGPoint) {
    move(to: p)
    for _ in 0..<6 {
      let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: dy / 6, wheel2: dx / 6, wheel3: 0)
      event?.location = p
      send(event)
      pause(0.02)
    }
  }
  func type(_ text: String) {
    for (i, line) in text.components(separatedBy: "\n").enumerated() {
      if i > 0 { press(36, []) }
      for (j, cell) in line.components(separatedBy: "\t").enumerated() {
        if j > 0 { press(48, []) }
        var rest = Substring(cell)
        while !rest.isEmpty {
          // Whole characters only: half an emoji is no character at all.
          let part = Array(String(rest.prefix(8)).utf16)
          rest = rest.dropFirst(8)
          for down in [true, false] {
            let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
            event?.keyboardSetUnicodeString(stringLength: part.count, unicodeString: part)
            send(event)
          }
          pause(0.012)
        }
      }
    }
  }
  func press(_ code: CGKeyCode, _ flags: CGEventFlags) {
    for down in [true, false] { send(CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down), flags); pause(0.02) }
  }

  private static let named: [String: CGKeyCode] = [
    "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "esc": 53, "escape": 53, "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126, "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
  ]
  /// Which key gives a character on the keyboard layout in use.
  private static func code(for character: String) -> CGKeyCode? {
    onMain {
      guard let layout = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(), let raw = TISGetInputSourceProperty(layout, kTISPropertyUnicodeKeyLayoutData) else { return nil }
      let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
      return data.withUnsafeBytes { bytes -> CGKeyCode? in
        guard let table = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return nil }
        for key in CGKeyCode(0)..<128 {
          var dead: UInt32 = 0, length = 0, out = [UniChar](repeating: 0, count: 4)
          if UCKeyTranslate(table, key, UInt16(kUCKeyActionDisplay), 0, UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysBit), &dead, 4, &length, &out) == noErr, length > 0, String(utf16CodeUnits: out, count: length) == character { return key }
        }
        return nil
      }
    }
  }
  /// "cmd+shift+s"
  func press(_ combo: String) throws {
    var flags: CGEventFlags = []
    // "cmd++" is the plus key.
    var parts = combo.lowercased().replacingOccurrences(of: " ", with: "").components(separatedBy: "+")
    if parts.suffix(2) == ["", ""] { parts = parts.dropLast(2) + ["+"] }
    guard var key = parts.popLast(), !key.isEmpty else { throw Fail("press needs a key, such as cmd+s.") }
    for m in parts {
      switch m {
      case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
      case "shift": flags.insert(.maskShift)
      case "alt", "opt", "option": flags.insert(.maskAlternate)
      case "ctrl", "control": flags.insert(.maskControl)
      case "fn": flags.insert(.maskSecondaryFn)
      default: throw Fail("\(m) is not a key to hold down. Use cmd, shift, option or ctrl.")
      }
    }
    if key == "+" { key = "="; flags.insert(.maskShift) }
    guard let code = Self.named[key] ?? Self.code(for: key) else { throw Fail("There is no key called \(key).") }
    if (123...126).contains(code) { flags.formUnion([.maskNumericPad, .maskSecondaryFn]) }
    press(code, flags)
  }
}

// MARK: Reading what an app shows

struct Node {
  let element: AXUIElement
  var role = "", subrole = "", title = "", about = "", value = "", hint = "", placeholder = ""
  var frame: CGRect?
  var enabled = true, selected = false
  var children: [AXUIElement] = []

  static let names = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXEnabledAttribute, kAXSelectedAttribute, kAXChildrenAttribute] as CFArray

  init?(_ element: AXUIElement) {
    self.element = element
    var out: CFArray?
    // All in one question: apps answer each one separately, and slowly.
    guard AXUIElementCopyMultipleAttributeValues(element, Self.names, [], &out) == .success, let v = out as? [AnyObject], v.count == 12 else { return nil }
    let text = { (i: Int) in v[i] as? String ?? (v[i] as? NSNumber)?.stringValue ?? "" }
    (role, subrole, title, about, value, hint, placeholder) = (text(0), text(1), text(2), text(3), text(4), text(5), text(6))
    var point = CGPoint.zero, size = CGSize.zero
    if CFGetTypeID(v[7]) == AXValueGetTypeID(), CFGetTypeID(v[8]) == AXValueGetTypeID(), AXValueGetValue(v[7] as! AXValue, .cgPoint, &point), AXValueGetValue(v[8] as! AXValue, .cgSize, &size) { frame = CGRect(origin: point, size: size) }
    enabled = v[9] as? Bool ?? true
    selected = v[10] as? Bool ?? false
    children = v[11] as? [AXUIElement] ?? []
  }
  var secure: Bool { subrole == kAXSecureTextFieldSubrole }
  var isText: Bool { ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"].contains(role) }
  var label: String { [title, about, placeholder, hint].first { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? "" }
}
func attribute(_ e: AXUIElement, _ name: String) -> AnyObject? {
  var out: AnyObject?
  return AXUIElementCopyAttributeValue(e, name as CFString, &out) == .success ? out : nil
}
func element(_ e: AXUIElement, _ name: String) -> AXUIElement? {
  guard let v = attribute(e, name), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}

struct Item { let element: AXUIElement; let label: String; let value: String; let kind: String; let frame: CGRect; let secure: Bool; let pid: pid_t }

/// One app's window as text, with a number for everything that can be used.
final class Outline {
  static let kinds: [String: String] = [
    "AXButton": "button", "AXCheckBox": "checkbox", "AXRadioButton": "radio button", "AXPopUpButton": "menu button", "AXMenuButton": "menu button", "AXLink": "link", "AXTextField": "text field", "AXTextArea": "text area", "AXSearchField": "search field", "AXComboBox": "combo box",
    "AXSlider": "slider", "AXIncrementor": "stepper", "AXDisclosureTriangle": "triangle", "AXTab": "tab", "AXMenuItem": "menu item", "AXRow": "row", "AXColorWell": "color", "AXDateTimeArea": "date",
  ]
  static let skipped: Set<String> = ["AXScrollBar", "AXMenuBar", "AXGrowArea", "AXSplitter", "AXRuler", "AXValueIndicator"]
  var items: [Item] = []
  var lines: [String] = []
  private var size = 0, seen = 0
  private let most: Int, end = now() + 3, pid: pid_t
  private let toPicture: (CGPoint) -> CGPoint
  private(set) var cut = false
  /// Sýnolo's own page, open in some browser.
  private(set) var ownPage = false
  private let port: Int

  init(pid: pid_t, most: Int, port: Int, toPicture: @escaping (CGPoint) -> CGPoint) { self.pid = pid; self.most = most; self.port = port; self.toPicture = toPicture }

  private func add(_ line: String) { if size > most { cut = true; return }; lines.append(line); size += line.count + 1 }
  /// The words inside something, for what has no name of its own.
  private func words(_ node: Node, _ depth: Int = 0) -> String {
    if depth > 5 || seen > 6000 || now() > end { return "" }
    return node.children.prefix(12).compactMap { child -> String? in
      seen += 1
      guard let n = Node(child) else { return nil }
      let own = n.role == "AXStaticText" ? (n.value.isEmpty ? n.label : n.value) : n.isText && !n.secure ? n.value : n.label
      let text = own.isEmpty ? words(n, depth + 1) : own
      return text.isEmpty ? nil : text
    }.joined(separator: " ")
  }
  func walk(_ e: AXUIElement, clip: CGRect, inRow: Bool = false, depth: Int = 0) {
    seen += 1
    if seen > 6000 || depth > 60 || now() > end { cut = true; return }
    guard let n = Node(e), !Self.skipped.contains(n.role) else { return }
    if n.role == "AXWebArea", let url = attribute(e, "AXURL") as? URL, url.port == port, ["localhost", "127.0.0.1"].contains(url.host) { ownPage = true; return }
    var clip = clip
    if let f = n.frame, f.width > 0, f.height > 0 {
      guard f.intersects(clip) else { return }
      if ["AXScrollArea", "AXWebArea", "AXWindow", "AXSheet"].contains(n.role) { clip = clip.intersection(f) }
    }
    if let kind = Self.kinds[n.role], let f = n.frame, f.width > 1, f.height > 1 {
      let visible = f.intersection(clip)
      var label = squash(n.label)
      if label.isEmpty, !n.isText { label = squash(words(n)) }
      var line = "[\(items.count + 1)] \(kind) \"\(label)\""
      if n.secure { line += " (a password: only the user may fill this in)" }
      else if n.isText { line += " holds \"\(squash(n.value, n.role == "AXTextArea" ? 1500 : 200))\"" }
      else if ["AXCheckBox", "AXRadioButton"].contains(n.role) { line += n.value == "1" ? " on" : " off" }
      else if ["AXPopUpButton", "AXSlider", "AXIncrementor", "AXComboBox"].contains(n.role), !n.value.isEmpty { line += " set to \"\(squash(n.value, 80))\"" }
      if n.selected { line += " selected" }
      if !n.enabled { line += " (off limits right now)" }
      if label.isEmpty { let p = toPicture(CGPoint(x: visible.midX, y: visible.midY)); line += " at \(Int(p.x)),\(Int(p.y))" }
      items.append(Item(element: e, label: label, value: n.secure || n.role == "AXTextArea" ? "" : n.value, kind: kind, frame: visible, secure: n.secure, pid: pid))
      add(line)
      if n.role != "AXRow" { return }
      for child in n.children { walk(child, clip: clip, inRow: true, depth: depth + 1) }
      return
    }
    if n.role == "AXStaticText" || n.role == "AXHeading" {
      let text = squash(n.value.isEmpty || n.role == "AXHeading" ? (n.label.isEmpty ? words(n) : n.label) : n.value, 600)
      // A row has said its words already.
      if !inRow, !text.isEmpty { add(n.role == "AXHeading" ? "# \(text)" : text) }
      if n.role == "AXStaticText" { return }
      for child in n.children { if let c = Node(child), c.role != "AXStaticText" { walk(child, clip: clip, inRow: inRow, depth: depth + 1) } }
      return
    }
    if n.role == "AXImage", !n.label.isEmpty, !inRow { add("(picture: \(squash(n.label, 100)))") }
    for child in n.children { walk(child, clip: clip, inRow: inRow, depth: depth + 1) }
  }
}

// MARK: What the user sees while an agent works

final class Overlay {
  private var window: NSWindow?
  private let pill = NSTextField(labelWithString: "")
  private let ring = CAShapeLayer()
  private var said = ""

  func show(_ text: String, color: NSColor) {
    onMain {
      hide()
      guard let screen = NSScreen.main ?? NSScreen.screens.first else { return }
      let w = NSWindow(contentRect: screen.frame, styleMask: .borderless, backing: .buffered, defer: false)
      w.level = .screenSaver
      w.isOpaque = false
      w.backgroundColor = .clear
      w.hasShadow = false
      w.ignoresMouseEvents = true
      w.isReleasedWhenClosed = false
      w.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
      let view = NSView(frame: NSRect(origin: .zero, size: screen.frame.size))
      view.wantsLayer = true
      let edge = CALayer()
      edge.frame = view.bounds
      edge.borderWidth = 3
      edge.cornerRadius = 12
      edge.borderColor = color.withAlphaComponent(0.85).cgColor
      view.layer?.addSublayer(edge)
      ring.path = CGPath(ellipseIn: CGRect(x: -16, y: -16, width: 32, height: 32), transform: nil)
      ring.fillColor = color.withAlphaComponent(0.22).cgColor
      ring.strokeColor = color.cgColor
      ring.lineWidth = 2.5
      ring.opacity = 0
      view.layer?.addSublayer(ring)
      let box = NSView()
      box.wantsLayer = true
      box.layer?.backgroundColor = NSColor(white: 0.09, alpha: 0.94).cgColor
      box.layer?.cornerRadius = 17
      pill.font = .systemFont(ofSize: 13, weight: .medium)
      pill.textColor = .white
      let dot = NSView(frame: NSRect(x: 14, y: 12.5, width: 9, height: 9))
      dot.wantsLayer = true
      dot.layer?.backgroundColor = color.cgColor
      dot.layer?.cornerRadius = 3
      box.addSubview(dot)
      box.addSubview(pill)
      view.addSubview(box)
      w.contentView = view
      window = w
      said = text
      write(text)
      w.orderFrontRegardless()
    }
  }
  private func write(_ text: String) {
    guard let window, let box = pill.superview else { return }
    pill.stringValue = text
    pill.sizeToFit()
    pill.setFrameOrigin(NSPoint(x: 31, y: 9))
    let size = NSSize(width: pill.frame.width + 47, height: 34)
    let bottom = (window.screen?.visibleFrame.minY ?? 0) - window.frame.minY
    box.frame = NSRect(x: (window.frame.width - size.width) / 2, y: bottom + 14, width: size.width, height: size.height)
  }
  /// Say something else for a while. Nil goes back.
  func say(_ text: String?) { onMain { write(text ?? said) } }
  func point(at p: CGPoint) {
    onMain {
      guard let window, let top = NSScreen.screens.first?.frame.height else { return }
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      ring.position = CGPoint(x: p.x - window.frame.minX, y: top - p.y - window.frame.minY)
      CATransaction.commit()
      let fade = CABasicAnimation(keyPath: "opacity")
      (fade.fromValue, fade.toValue, fade.duration) = (1, 0, 0.7)
      let grow = CABasicAnimation(keyPath: "transform.scale")
      (grow.fromValue, grow.toValue, grow.duration) = (0.5, 1.5, 0.7)
      ring.add(fade, forKey: "fade")
      ring.add(grow, forKey: "grow")
    }
  }
  func hide() { onMain { window?.orderOut(nil); window = nil } }
}

// MARK: The work itself

final class Screen {
  let watcher = Watcher(), hands = Hands(), overlay = Overlay()
  private var items: [Item] = []
  private var display = CGRect.zero
  private var scale: CGFloat = 1
  private var awake: NSObjectProtocol?
  private var opened: Set<pid_t> = []
  private var most = 20_000, port = 0
  /// A browser that shows Sýnolo's own page, where an agent could answer for the user.
  private var offLimits: pid_t?

  static var allowed: [String: Bool] { ["accessibility": AXIsProcessTrusted() && CGPreflightPostEventAccess(), "screen": CGPreflightScreenCaptureAccess()] }

  func begin(_ r: [String: Any]) throws {
    let may = Self.allowed
    guard may["accessibility"]!, may["screen"]! else { throw Fail("macOS has not allowed this yet: \(may.filter { !$0.value }.map { $0.key == "screen" ? "Screen Recording" : "Accessibility" }.sorted().joined(separator: " and ")). The user can turn it on in Sýnolo, under Settings, Your Mac.") }
    guard onMain({ watcher.start() }) else { throw Fail("Sýnolo cannot hear the Esc key, so there would be no way to stop. Nothing was done.") }
    most = r["most"] as? Int ?? most
    port = r["port"] as? Int ?? 0
    let hex = UInt32(r["color"] as? String ?? "", radix: 16) ?? 0x3D7FE6
    overlay.show("\(r["name"] as? String ?? "An agent") is using your Mac.  Press Esc twice to stop.", color: NSColor(srgbRed: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1))
    awake = ProcessInfo.processInfo.beginActivity(options: [.idleDisplaySleepDisabled, .userInitiated], reason: "An agent is using the screen")
  }
  func end() {
    overlay.hide()
    if let awake { ProcessInfo.processInfo.endActivity(awake) }
    awake = nil
  }

  private func check() throws {
    if watcher.stopped { throw Fail("The user pressed Esc twice to stop. Do not use the screen again.") }
    if let session = CGSessionCopyCurrentDictionary() as? [String: Any], session["CGSSessionScreenIsLocked"] as? Bool == true { throw Fail("The Mac is locked. Only the user can unlock it.") }
  }
  /// Wait while the user has the mouse or keyboard. True if they did more than move it.
  private func yield(since: Double) throws -> Bool {
    var waited = false
    let limit = now() + 180
    while now() - watcher.touched < 1.6 {
      try check()
      if !waited { overlay.say("Paused while you use your Mac"); waited = true }
      if now() > limit { overlay.say(nil); throw Fail("The user has been using the Mac themselves for three minutes, so this was not done. Try again later, or ask them.") }
      pause(0.1)
    }
    if waited { overlay.say(nil) }
    return watcher.acted > since
  }

  // --- Looking ---

  private var front: NSRunningApplication? { onMain { NSWorkspace.shared.frontmostApplication } }
  private func windows() -> [(pid: pid_t, app: String, title: String, frame: CGRect)] {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    return list.compactMap { w in
      // Others float for a reason of their own. Sýnolo's small window does too, and must be known to be refused.
      guard let pid = w[kCGWindowOwnerPID as String] as? pid_t, w[kCGWindowLayer as String] as? Int == 0 || bundle(pid) == synolo, let b = w[kCGWindowBounds as String] as? NSDictionary, let f = CGRect(dictionaryRepresentation: b), f.width > 60, f.height > 40 else { return nil }
      return (pid, w[kCGWindowOwnerName as String] as? String ?? "", w[kCGWindowName as String] as? String ?? "", f)
    }
  }
  private func bundle(_ pid: pid_t) -> String { NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? "" }

  private func capture(width: Int) throws -> CGImage {
    let ready = DispatchSemaphore(value: 0)
    var picture: CGImage?
    var why = "no answer in time"
    let middle = display
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
      guard let content, let screen = content.displays.first(where: { $0.frame == middle }) ?? content.displays.first else { why = error?.localizedDescription ?? "no display"; ready.signal(); return }
      let hidden = content.applications.filter { $0.processID == getpid() || vaults.contains($0.bundleIdentifier) }
      let settings = SCStreamConfiguration()
      settings.width = width
      settings.height = Int((CGFloat(width) * screen.frame.height / screen.frame.width).rounded())
      settings.showsCursor = width > 400
      SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: screen, excludingApplications: hidden, exceptingWindows: []), configuration: settings) { image, error in
        picture = image
        if let error { why = error.localizedDescription }
        ready.signal()
      }
    }
    _ = ready.wait(timeout: .now() + 10)
    guard let picture else { throw Fail("The screen could not be read: \(why)") }
    return picture
  }
  /// Wait until the screen holds still, for two and a half seconds at most.
  private func settle() {
    pause(0.25)
    var last: Data?
    let limit = now() + 2.5
    while now() < limit {
      guard let small = try? capture(width: 200), let data = small.dataProvider?.data as Data? else { return }
      if let last, last.count == data.count {
        let changed = zip(last, data).reduce(0) { $0 + (abs(Int($1.0) - Int($1.1)) > 24 ? 1 : 0) }
        if changed < data.count / 400 { return }
      }
      last = data
      pause(0.15)
    }
  }

  func look(app wanted: String?) throws -> [String: Any] {
    try check()
    if let wanted, !wanted.isEmpty {
      guard let app = onMain({ NSWorkspace.shared.runningApplications.first { $0.localizedName?.lowercased() == wanted.lowercased() || $0.bundleIdentifier == wanted } }) else { throw Fail("\(wanted) is not running. Start it with the step: open \(wanted)") }
      _ = try yield(since: now())
      raise(app)
      settle()
    }
    let (name, text) = read()
    let width = Int((display.width * scale).rounded())
    let picture = try capture(width: width)
    guard let jpeg = NSBitmapImageRep(cgImage: picture).representation(using: .jpeg, properties: [.compressionFactor: 0.7]) else { throw Fail("The picture could not be made.") }
    return ["text": text, "image": jpeg.base64EncodedString(), "label": name]
  }
  /// What the app in front shows, in words. Numbers everything in it anew.
  private func read() -> (name: String, text: String) {
    let app = front
    let pid = app?.processIdentifier ?? 0
    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 1.5)
    if opened.insert(pid).inserted, let id = app?.bundleIdentifier, !id.hasPrefix("com.apple.") {
      // Apps built on a browser describe themselves only when asked to.
      AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
      if id.contains("hrome") || id.contains("Browser") || id.contains("edgemac") { AXUIElementSetAttributeValue(root, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue) }
      pause(0.5)
    }
    let window = element(root, kAXFocusedWindowAttribute) ?? element(root, kAXMainWindowAttribute) ?? (attribute(root, kAXWindowsAttribute) as? [AXUIElement])?.first
    let node = window.flatMap(Node.init)
    let area = node?.frame
    let screens = onMain { () -> [CGRect] in
      let top = NSScreen.screens.first?.frame.height ?? 0
      return NSScreen.screens.map { CGRect(x: $0.frame.minX, y: top - $0.frame.maxY, width: $0.frame.width, height: $0.frame.height) }
    }
    display = screens.first { s in area.map { s.contains(CGPoint(x: $0.midX, y: $0.midY)) } ?? false } ?? screens.first ?? .zero
    let width = min(1440, Int(display.width))
    scale = CGFloat(width) / display.width

    var mine = app?.bundleIdentifier == synolo
    let vault = vaults.contains(app?.bundleIdentifier ?? "")
    let outline = Outline(pid: pid, most: most, port: port) { [display, scale] p in CGPoint(x: (p.x - display.minX) * scale, y: (p.y - display.minY) * scale) }
    if !mine, !vault {
      // A menu that is open comes first: it is what a click would reach.
      for child in attribute(root, kAXChildrenAttribute) as? [AXUIElement] ?? [] where attribute(child, kAXRoleAttribute) as? String == "AXMenu" { outline.walk(child, clip: display) }
      if let window { outline.walk(window, clip: display) }
    }
    items = outline.ownPage ? [] : outline.items
    offLimits = outline.ownPage ? pid : nil

    if outline.ownPage { mine = true }
    let name = app?.localizedName ?? "Nothing"
    var text = ["In front: \(name)\(node.map { $0.title.isEmpty ? "" : ", window \"\(squash($0.title, 100))\"" } ?? ", with no window open")."]
    var others: [String] = []
    for w in windows() where w.pid != pid && bundle(w.pid) != synolo && !vaults.contains(bundle(w.pid)) {
      let line = w.app + (w.title.isEmpty ? "" : " \"\(squash(w.title, 60))\"")
      if !others.contains(line), others.count < 12 { others.append(line) }
    }
    if !others.isEmpty { text.append("Behind it: \(others.joined(separator: "; ")).") }
    if let bar = element(root, kAXMenuBarAttribute).flatMap(Node.init) { text.append("Menus: \(bar.children.dropFirst().compactMap { Node($0)?.title }.filter { !$0.isEmpty }.joined(separator: ", ")).") }
    if let focus = element(root, kAXFocusedUIElementAttribute).flatMap(Node.init), focus.isText { text.append(focus.secure ? "The cursor is in a password field. Only the user may type there: ask them to." : "Typing goes into: \(Outline.kinds[focus.role] ?? "text") \"\(squash(focus.label, 60))\".") }
    text.append("The picture is \(width) by \(Int((display.height * scale).rounded())). Points are counted in it, from the top left.")
    if mine { text.append("This is Sýnolo's own window, which you may not use. Open the app you need.") }
    else if vault { text.append("This app keeps passwords, so you cannot see or use it.") }
    else if !outline.lines.isEmpty { text.append("\n" + outline.lines.joined(separator: "\n") + (outline.cut ? "\n[There is more than fits here.]" : "")) }
    else { text.append("The app does not describe what is in its window. Go by the picture, and click at points in it.") }
    return (name, text.joined(separator: "\n"))
  }

  // --- Doing ---

  private func raise(_ app: NSRunningApplication) {
    AXUIElementSetAttributeValue(AXUIElementCreateApplication(app.processIdentifier), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    _ = onMain { app.activate() }
  }
  private func guarded(_ pid: pid_t) throws {
    let id = bundle(pid)
    if id == synolo || pid == getpid() || pid == offLimits { throw Fail("That is Sýnolo's own window. Only the user may use it.") }
    if vaults.contains(id) { throw Fail("That app keeps passwords. Only the user may use it.") }
  }
  /// Never type where a password goes.
  private func mayType() throws {
    guard let app = front else { throw Fail("No app is in front to type into.") }
    try guarded(app.processIdentifier)
    try mayPress()
    let focus = element(AXUIElementCreateApplication(app.processIdentifier), kAXFocusedUIElementAttribute).flatMap(Node.init)
    if focus?.secure == true || (IsSecureEventInputEnabled() && focus?.isText != true) { throw Fail("The cursor is in a password field. Ask the user to type it themselves, then go on.") }
  }
  /// Sýnolo's small window has the keyboard without its app being in front.
  private func mayPress() throws {
    guard let has = element(AXUIElementCreateSystemWide(), kAXFocusedApplicationAttribute) else { return }
    var pid: pid_t = 0
    if AXUIElementGetPid(has, &pid) == .success, bundle(pid) == synolo { throw Fail("Sýnolo's own window has the keyboard. Click in the app you want to type in first.") }
  }
  private func find(_ target: String) throws -> (point: CGPoint, item: Item?) {
    let t = target.trimmingCharacters(in: .whitespaces)
    if let m = t.wholeMatch(of: #/\(?\s*(\d+)\s*[, ]\s*(\d+)\s*\)?/#), let x = Double(m.1), let y = Double(m.2) {
      let p = CGPoint(x: display.minX + x / scale, y: display.minY + y / scale)
      guard display.contains(p) else { throw Fail("\(t) is outside the picture.") }
      return (p, nil)
    }
    var found: Item?
    if let m = t.wholeMatch(of: #/\[?(\d+)\]?/#), let n = Int(m.1) {
      guard n >= 1, n <= items.count else { throw Fail("There is no [\(n)]. Use screen_look for the current numbers.") }
      found = items[n - 1]
    } else {
      let name = t.trimmingCharacters(in: CharacterSet(charactersIn: "\"“”")).lowercased()
      guard !name.isEmpty else { throw Fail("Say what to use: a number, a point such as 640,380, or a name in quotes.") }
      let match = { [self] in items.first { $0.label.lowercased() == name } ?? items.first { $0.value.lowercased() == name } ?? items.first { $0.label.lowercased().hasPrefix(name) } ?? items.first { $0.label.lowercased().contains(name) } }
      found = match()
      // An earlier step may have brought up something new.
      if found == nil { _ = read(); found = match() }
      if found == nil { throw Fail("Nothing here is called \"\(name)\".") }
    }
    let item = found!
    // An earlier step may have moved it.
    guard let frame = Node(item.element)?.frame, frame.width > 0 else { throw Fail("\"\(item.label)\" is no longer there.") }
    let seen = item.frame.width > 0 && abs(frame.minX - item.frame.minX) < 2 && abs(frame.minY - item.frame.minY) < 2 ? item.frame : frame.intersection(display)
    guard !seen.isEmpty else { throw Fail("\"\(item.label)\" is out of view. Scroll to it first.") }
    return (CGPoint(x: seen.midX, y: seen.midY), item)
  }
  private func touch(_ target: String) throws -> CGPoint {
    let (p, item) = try find(target)
    var top = windows().first { $0.frame.contains(p) }
    if let item, let over = top, over.pid != item.pid, let app = NSRunningApplication(processIdentifier: item.pid) {
      raise(app)
      pause(0.3)
      top = windows().first { $0.frame.contains(p) }
    }
    if let top { try guarded(top.pid) }
    overlay.point(at: p)
    return p
  }
  private func open(_ what: String) throws {
    let name = what.trimmingCharacters(in: CharacterSet(charactersIn: "\"“” "))
    guard !name.isEmpty else { throw Fail("open needs an app, a file or a web address.") }
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    let path = (name as NSString).expandingTildeInPath
    if name.wholeMatch(of: #/https?:\/\/\S+/#) != nil { task.arguments = [name] }
    else if path.hasPrefix("/") { task.arguments = [path] }
    else {
      if name.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil) == "synolo" { throw Fail("Sýnolo is not for agents to use.") }
      task.arguments = ["-a", name]
    }
    task.standardError = FileHandle.nullDevice
    task.standardOutput = FileHandle.nullDevice
    try task.run()
    task.waitUntilExit()
    offLimits = nil
    if task.terminationStatus != 0 { throw Fail(path.hasPrefix("/") ? "\(name) could not be opened." : "There is no app called \(name).") }
    // Starting takes a moment, and what comes next needs its window.
    let limit = now() + 8
    while now() < limit {
      pause(0.2)
      if let app = front, app.isFinishedLaunching, path.hasPrefix("/") || name.contains("://") || app.localizedName?.lowercased() == name.lowercased() || app.bundleURL?.deletingPathExtension().lastPathComponent.lowercased() == name.lowercased(),
         element(AXUIElementCreateApplication(app.processIdentifier), kAXFocusedWindowAttribute) != nil { return }
    }
  }
  private func menu(_ path: String) throws {
    guard let app = front else { throw Fail("No app is in front.") }
    try guarded(app.processIdentifier)
    guard var at = element(AXUIElementCreateApplication(app.processIdentifier), kAXMenuBarAttribute) else { throw Fail("\(app.localizedName ?? "This app") has no menus.") }
    let plain = { (s: String) in s.lowercased().replacingOccurrences(of: "…", with: "").replacingOccurrences(of: "...", with: "").trimmingCharacters(in: .whitespaces) }
    let names = path.components(separatedBy: ">").map(plain).filter { !$0.isEmpty }
    guard names.count > 1 else { throw Fail("Give the whole way, such as: menu File > Save") }
    for name in names {
      var inside = Node(at)?.children ?? []
      if inside.count == 1, let only = Node(inside[0]), only.role == "AXMenu" { inside = only.children }
      let choices = inside.compactMap(Node.init)
      guard let next = choices.first(where: { plain($0.title) == name }) else { throw Fail("There is no \"\(name)\" there. There is: \(choices.map(\.title).filter { !$0.isEmpty }.prefix(40).joined(separator: ", ")).") }
      if !next.enabled { throw Fail("\"\(next.title)\" cannot be chosen right now.") }
      at = next.element
    }
    // One that opens a box answers only once the box is closed, so silence is not failure.
    let result = AXUIElementPerformAction(at, kAXPressAction as CFString)
    if result != .success, result != .cannotComplete { throw Fail("The menu did not respond.") }
  }

  private func step(_ line: String) throws {
    let verb = line.prefix { !$0.isWhitespace }.lowercased()
    let rest = line.dropFirst(verb.count).trimmingCharacters(in: .whitespaces)
    switch verb {
    case "open": try open(rest)
    case "click": hands.click(try touch(rest))
    case "double_click": hands.click(try touch(rest), count: 2)
    case "right_click": hands.click(try touch(rest), right: true)
    case "hover": hands.move(to: try touch(rest))
    case "type":
      try mayType()
      var text = rest
      if text.count > 1, text.hasPrefix("\""), text.hasSuffix("\"") { text = String(text.dropFirst().dropLast()).replacingOccurrences(of: "\\\"", with: "\"") }
      hands.type(text.replacingOccurrences(of: "\\n", with: "\n").replacingOccurrences(of: "\\t", with: "\t"))
    case "press":
      if let app = front { try guarded(app.processIdentifier) }
      try mayPress()
      try hands.press(rest)
    case "scroll":
      guard let m = rest.lowercased().wholeMatch(of: #/(up|down|left|right)(?:\s+(\d+))?(?:\s+at\s+(.+))?/#) else { throw Fail("Write it like: scroll down 5, or: scroll down 5 at 12") }
      let far = Int32(min(Int(m.2 ?? "5") ?? 5, 100)) * 90
      let area = front.flatMap { app in windows().first { $0.pid == app.processIdentifier }?.frame } ?? display
      let p = try m.3.map { try touch(String($0)) } ?? CGPoint(x: area.midX, y: area.midY)
      hands.scroll(m.1 == "left" ? far : m.1 == "right" ? -far : 0, m.1 == "up" ? far : m.1 == "down" ? -far : 0, at: p)
    case "drag":
      let ends = rest.components(separatedBy: " to ")
      guard ends.count == 2 else { throw Fail("Write it like: drag 12 to 640,380") }
      let from = try touch(ends[0]), to = try touch(ends[1])
      hands.drag(from, to)
    case "menu": try menu(rest)
    case "wait":
      let limit = now() + min(max(Double(rest) ?? 1, 0.1), 30)
      while now() < limit { try check(); pause(0.1) }
    default: throw Fail("There is no step called \(verb). There is: open, click, double_click, right_click, hover, type, press, scroll, drag, menu, wait.")
    }
  }
  func act(_ steps: [String]) throws -> [String: Any] {
    if display == .zero { _ = try look(app: nil) }
    let began = now()
    var done = 0
    var trouble: String?
    for line in steps {
      do {
        try check()
        if try yield(since: began) { throw Fail("The user clicked or typed something themselves, so the rest was not done. See how things are now, and go on from there.") }
        try step(line)
        done += 1
        pause(0.12)
        // What came to the front may be Sýnolo's own page.
        if line.hasPrefix("open") { _ = read() }
      } catch let fail as Fail {
        if watcher.stopped { throw fail }
        trouble = "Step \(done + 1) (\(squash(line, 80))) did not work: \(fail.text)\(steps.count > done + 1 ? " The steps after it were not done." : "")"
        break
      }
    }
    settle()
    var out = try look(app: nil)
    out["text"] = "\(trouble ?? (done == 1 ? "Done." : "Did all \(done) steps."))\n\n\(out["text"]!)"
    out["ok"] = trouble == nil
    if let trouble { out["note"] = trouble }
    return out
  }
}

// MARK: Requests

let output = NSLock()
func reply(_ value: [String: Any]) {
  guard var data = try? JSONSerialization.data(withJSONObject: value) else { return }
  data.append(10)
  output.withLock { FileHandle.standardOutput.write(data) }
}

switch CommandLine.arguments.dropFirst().first {
case "status":
  reply(Screen.allowed)
  exit(0)
case "request":
  // Puts the app on the list in System Settings, and shows macOS's own question.
  if CommandLine.arguments.last == "screen" { CGRequestScreenCaptureAccess() }
  else { _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) }
  reply(Screen.allowed)
  exit(0)
default: break
}

signal(SIGPIPE, SIG_IGN)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let screen = Screen()
screen.watcher.onStop = { screen.overlay.say("Stopped"); reply(["event": "stopped"]) }
Thread.detachNewThread {
  while let line = readLine() {
    guard let r = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { continue }
    autoreleasepool {
      var out: [String: Any]
      do {
        switch r["do"] as? String {
        case "begin": try screen.begin(r); out = ["text": ""]
        case "end": screen.end(); out = ["text": ""]
        case "look": out = try screen.look(app: r["app"] as? String)
        case "act": out = try screen.act(r["steps"] as? [String] ?? [])
        default: throw Fail("Unknown request.")
        }
        if out["ok"] == nil { out["ok"] = true }
      } catch { out = ["ok": false, "text": (error as? Fail)?.text ?? error.localizedDescription] }
      out["id"] = r["id"]
      reply(out)
    }
  }
  // Sýnolo has gone, so nobody is in charge any more.
  exit(0)
}
app.run()
