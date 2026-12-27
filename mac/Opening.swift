import AppKit

/// What covers the window while Sýnolo starts. An ensemble takes its seats around a conductor, tunes up, plays as one, and
/// comes together as the logo: the players are its white bar, the conductor the blue one. They play for as long as the
/// start takes. A click or a key skips it.
///
/// Core Animation runs all of it outside this process, so it stays smooth while the page loads. What comes next hangs on
/// timers and never on a frame, because a window in the background gets none.
@MainActor final class Opening: NSView {
  /// Someone with a seat. `pitch` and `phase` are how they tune up, `delay` is when the conductor's beat reaches them.
  private struct Player { let layer: CALayer, seat: CGPoint, tint: NSColor, enters, delay, pitch, phase: Double }

  private static let ground = NSColor(light: 0xf4f4f5, dark: 0x08080a)
  private static let ink = NSColor(light: 0x17171a, dark: 0xf1f1f3)
  /// Claude, Codex and the local model, as in web/style.css.
  private static let sections = [NSColor(light: 0xb8860b, dark: 0xe3b341), NSColor(light: 0x0d958a, dark: 0x28b6a6), NSColor(light: 0x7a3fb0, dark: 0x9a66db)]
  /// When all are seated and tuned and the conductor gives the first beat, and how long a beat is.
  private static let downbeat = 0.95, beat = 0.52
  /// The logo as mac/art.swift draws it, on a tile this wide.
  private static let tile: CGFloat = 112, middle = CGPoint(x: 0, y: 26)
  private static func logo(_ units: CGFloat) -> CGFloat { units / 824 * tile }
  private static let bar = CGSize(width: logo(160), height: logo(370))
  private static let whiteBar = CGPoint(x: middle.x - logo(116), y: middle.y + logo(67)), blueBar = CGPoint(x: middle.x + logo(116), y: middle.y - logo(67))
  private static let podium = CGPoint(x: 0, y: -84), wide: CGFloat = 12

  /// Everything is placed around its middle.
  private let stage = CALayer()
  private let plate = CAGradientLayer(), together = CAGradientLayer(), conductor = CAGradientLayer(), name = CATextLayer()
  private var players: [Player] = []
  private var keys: Any?
  private var began = 0.0
  private enum Part { case waiting, playing, gathering, leaving }
  private var part = Part.waiting
  private var isReady = false, skipped = false
  /// It is gone, and the page can be used.
  var over: (() -> Void)?

  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    autoresizingMask = [.width, .height]
    setAccessibilityElement(false)
    layer!.addSublayer(stage)
    build()
  }
  required init?(coder: NSCoder) { nil }

  private func build() {
    let gradient = { (layer: CAGradientLayer, colours: [UInt32]) in
      layer.colors = colours.map { NSColor(light: $0, dark: $0).cgColor }
      layer.startPoint = CGPoint(x: 0.5, y: 1); layer.endPoint = CGPoint(x: 0.5, y: 0)
    }
    gradient(plate, [0x26262c, 0x121215, 0x0b0b0d])
    plate.bounds.size = CGSize(width: Opening.tile, height: Opening.tile)
    plate.cornerRadius = Opening.logo(186); plate.position = Opening.middle; plate.opacity = 0
    plate.borderWidth = 1; plate.borderColor = NSColor(white: 1, alpha: 0.14).cgColor
    gradient(together, [0xffffff, 0xe4e4ea])
    together.bounds.size = Opening.bar; together.cornerRadius = Opening.bar.width / 2; together.position = Opening.whiteBar; together.opacity = 0
    gradient(conductor, [0x6b94ff, 0x3366f0])
    conductor.bounds.size = CGSize(width: Opening.wide, height: 38); conductor.cornerRadius = Opening.wide / 2; conductor.position = Opening.podium; conductor.opacity = 0
    name.bounds.size = CGSize(width: 240, height: 40); name.position = CGPoint(x: 0, y: Opening.middle.y - Opening.tile / 2 - 38); name.alignmentMode = .center; name.opacity = 0

    // Three rows around the conductor, seen from above. Who sits where decides the section.
    for (row, many) in [6, 10, 14].enumerated() {
      for i in 0..<many {
        let across = Double(i) / Double(many - 1), angle = (166 - 152 * across) * .pi / 180, away = 98 + 52 * Double(row)
        let n = players.count, layer = CALayer()
        layer.bounds.size = CGSize(width: Opening.wide, height: Opening.wide); layer.cornerRadius = Opening.wide / 2; layer.opacity = 0
        let seat = CGPoint(x: Opening.podium.x + CGFloat(cos(angle) * away), y: Opening.podium.y + CGFloat(sin(angle) * away))
        layer.position = seat
        players.append(Player(layer: layer, seat: seat, tint: Opening.sections[min(Int(across * 3), 2)], enters: 0.07 * Double(row) + 0.32 * across, delay: 0.10 * Double(row),
                              pitch: 2.1 + Double(n * 7 % 11) * 0.19, phase: Double(n * 5 % 13) / 13))
      }
    }
    ([plate] + players.map(\.layer) + [together, conductor, name]).forEach(stage.addSublayer)
  }

  // MARK: Fitting the window

  override func layout() {
    super.layout()
    still {
      stage.position = CGPoint(x: bounds.midX, y: bounds.midY)
      stage.setAffineTransform(CGAffineTransform(scaleX: size, y: size))
      sharpen()
    }
  }
  /// It grows with the window, within reason.
  private var size: CGFloat { min(max(min(bounds.width / 1000, bounds.height / 640), 0.85), 1.35) }
  private func sharpen() { name.contentsScale = (window?.backingScaleFactor ?? 2) * size }
  override func viewDidChangeBackingProperties() { super.viewDidChangeBackingProperties(); still { sharpen() } }
  override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); paint() }
  private func paint() {
    effectiveAppearance.performAsCurrentDrawingAppearance {
      still {
        layer!.backgroundColor = Opening.ground.cgColor
        if part == .waiting || part == .playing { for p in players { p.layer.backgroundColor = p.tint.cgColor } }
        name.string = NSAttributedString(string: "Sýnolo", attributes: [.font: NSFont.systemFont(ofSize: 26, weight: .semibold), .kern: -0.5, .foregroundColor: NSColor(cgColor: Opening.ink.cgColor)!])
      }
    }
  }
  private func still(_ change: () -> Void) { CATransaction.begin(); CATransaction.setDisableActions(true); change(); CATransaction.commit() }

  // MARK: The music

  /// How far a player is stretched by a beat that reached them `x` of its length ago: up fast, down slowly.
  private static func swell(_ x: Double) -> Double { x <= 0 || x >= 1 ? 0 : pow(sin(.pi * pow(x, 0.62)), 2) }
  /// Before the first beat everybody tunes for themselves, then it is quiet for a moment.
  private static func tuning(_ p: Player, _ t: Double) -> Double {
    let since = t - p.enters - 0.12, left = downbeat - 0.16 - t
    guard since > 0, left > 0 else { return 0 }
    return min(since / 0.15, 1) * min(left / 0.15, 1) * pow(sin(.pi * (p.pitch * since + p.phase)), 2)
  }
  private static func height(_ p: Player, _ t: Double) -> CGFloat { wide + CGFloat(17 * tuning(p, t) + 30 * swell((t - downbeat - p.delay) / 0.44)) }
  /// The baton goes from side to side, one beat each way, after being raised in the quiet.
  private static func lean(_ t: Double) -> Double {
    if t < downbeat { return 0.42 * ease((t - downbeat + 0.3) / 0.3) }
    return 0.42 * cos(.pi * (t - downbeat) / beat)
  }
  private static func ease(_ x: Double) -> Double { let x = min(max(x, 0), 1); return x * x * (3 - 2 * x) }
  /// Grows a little too large first, then settles.
  private static func pop(_ x: Double) -> Double { let x = min(max(x, 0), 1) - 1; return 1 + 2.4 * x * x * x + 1.4 * x * x }

  /// An animation that follows a function of the time since the start.
  private func follow(_ layer: CALayer, _ path: String, from: Double, to: Double, forever: Bool = false, _ value: (Double) -> Double) {
    let steps = max(Int(((to - from) * 60).rounded()), 1)
    let a = CAKeyframeAnimation(keyPath: path)
    a.values = (0...steps).map { value(from + (to - from) * Double($0) / Double(steps)) }
    a.calculationMode = .linear
    a.duration = to - from
    a.beginTime = layer.convertTime(began + from, from: nil)
    a.repeatCount = forever ? .infinity : 0
    // Two on the same path: the later one takes over when it begins.
    a.fillMode = forever ? .forwards : .both
    a.isRemovedOnCompletion = false
    layer.add(a, forKey: "\(path) \(from)")
  }

  func play() {
    guard part == .waiting else { return }
    part = .playing
    paint()
    // The window itself takes a moment to appear.
    began = CACurrentMediaTime() + 0.12
    let down = Opening.downbeat, beat = Opening.beat
    for p in players {
      follow(p.layer, "opacity", from: 0, to: down) { Opening.ease(($0 - p.enters) / 0.14) }
      follow(p.layer, "transform.scale", from: 0, to: down) { Opening.pop(($0 - p.enters) / 0.34) }
      follow(p.layer, "bounds.size.height", from: 0, to: down + beat) { Double(Opening.height(p, $0)) }
      // From the second beat on it repeats. The end of the beat before still sounds in the last rows.
      follow(p.layer, "bounds.size.height", from: down + beat, to: down + 2 * beat, forever: true) { Double(max(Opening.height(p, $0), Opening.height(p, $0 - beat))) }
    }
    follow(conductor, "opacity", from: 0, to: down) { Opening.ease(($0 - 0.18) / 0.2) }
    follow(conductor, "transform.scale", from: 0, to: down) { Opening.pop(($0 - 0.18) / 0.36) }
    follow(conductor, "transform.rotation.z", from: 0, to: down) { Opening.lean($0) }
    follow(conductor, "transform.rotation.z", from: down, to: down + 2 * beat, forever: true) { Opening.lean($0) }
    keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
      if let self, event.window === self.window { self.skip() }
      return event
    }
    after(0.12 + down + 2 * beat) { $0.gather() }
  }

  // MARK: What comes after

  /// The page is there. It is shown once the ensemble has come together.
  func ready() { isReady = true; if skipped { leave() } else if part == .playing { gather() } }
  /// The user would rather go on. Before the page is there, there is nothing to go on to.
  func skip() { skipped = true; if isReady { leave() } }
  override func mouseDown(with event: NSEvent) { skip() }
  /// Also when the click brings Sýnolo to the front.
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  private func after(_ seconds: Double, _ then: @escaping @MainActor (Opening) -> Void) {
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in MainActor.assumeIsolated { if let self { then(self) } } }
  }

  /// Everybody comes together. Not before the page is there, and not before two beats have been heard.
  private func gather() {
    guard part == .playing, isReady, CACurrentMediaTime() >= began + Opening.downbeat + 2 * Opening.beat - 0.02 else { return }
    part = .gathering
    let now = CACurrentMediaTime()
    let soft = CAMediaTimingFunction(controlPoints: 0.55, 0, 0.15, 1), lively = CAMediaTimingFunction(controlPoints: 0.2, 0.9, 0.25, 1.12)
    /// From where it is seen at this moment to where it belongs in the logo.
    func move(_ layer: CALayer, _ path: String, to value: Any, from first: Any? = nil, wait: Double, takes: Double, _ timing: CAMediaTimingFunction) {
      let a = CABasicAnimation(keyPath: path)
      a.fromValue = first ?? (layer.presentation() ?? layer).value(forKeyPath: path)
      a.toValue = value
      a.beginTime = layer.convertTime(now + wait, from: nil); a.duration = takes; a.timingFunction = timing; a.fillMode = .both
      moves.append((layer, path, a, value))
    }
    var moves: [(CALayer, String, CAAnimation, Any)] = []
    for (n, p) in players.enumerated() {
      let wait = 0.16 * p.enters / 0.46 + 0.02 * Double(n % 3)
      // On the way they curve around the conductor. In the bar they spread over its length, hidden behind it.
      let place = CGPoint(x: Opening.whiteBar.x, y: Opening.whiteBar.y + (Opening.bar.height - Opening.bar.width) * (CGFloat(n * 11 % 30) / 29 - 0.5))
      let path = CGMutablePath(), here = p.layer.presentation()?.position ?? p.seat
      path.move(to: here)
      path.addQuadCurve(to: place, control: CGPoint(x: (here.x + place.x) / 2 + (place.y - here.y) * 0.32, y: (here.y + place.y) / 2 - (place.x - here.x) * 0.32))
      let fly = CAKeyframeAnimation(keyPath: "position")
      fly.path = path
      fly.beginTime = p.layer.convertTime(now + wait, from: nil); fly.duration = 0.46; fly.timingFunction = soft; fly.fillMode = .both
      moves.append((p.layer, "position", fly, NSValue(point: place)))
      move(p.layer, "bounds.size.height", to: Opening.wide, wait: wait, takes: 0.3, soft)
      move(p.layer, "backgroundColor", to: NSColor(light: 0xf6f6f8, dark: 0xf6f6f8).cgColor, wait: wait + 0.2, takes: 0.2, soft)
      move(p.layer, "opacity", to: 0, from: 1, wait: 0.8, takes: 0.01, soft)
    }
    move(plate, "opacity", to: 1, wait: 0.1, takes: 0.26, soft)
    move(plate, "transform.scale", to: 1, from: 0.72, wait: 0.1, takes: 0.5, lively)
    move(together, "opacity", to: 1, wait: 0.3, takes: 0.06, soft)
    move(together, "transform.scale", to: 1, from: 0.4, wait: 0.3, takes: 0.24, soft)
    move(together, "bounds.size.height", to: Opening.bar.height, from: Opening.bar.width, wait: 0.38, takes: 0.4, lively)
    move(conductor, "opacity", to: 1, from: 1, wait: 0, takes: 0.01, soft)
    move(conductor, "transform.rotation.z", to: 0, wait: 0.06, takes: 0.4, soft)
    move(conductor, "position", to: NSValue(point: Opening.blueBar), wait: 0.06, takes: 0.5, soft)
    move(conductor, "bounds.size.width", to: Opening.bar.width, wait: 0.16, takes: 0.42, soft)
    move(conductor, "cornerRadius", to: Opening.bar.width / 2, wait: 0.16, takes: 0.42, soft)
    move(conductor, "bounds.size.height", to: Opening.bar.height, wait: 0.24, takes: 0.5, lively)
    move(name, "opacity", to: 1, wait: 0.5, takes: 0.3, soft)
    move(name, "position.y", to: name.position.y, from: name.position.y - 8, wait: 0.5, takes: 0.36, soft)
    still {
      for layer in players.map(\.layer) + [conductor] { layer.removeAllAnimations() }
      for (layer, path, animation, value) in moves { layer.setValue(value, forKeyPath: path); layer.add(animation, forKey: "gather \(path)") }
    }
    after(1.15) { $0.leave() }
  }

  /// Off the page. Also in the middle of it, when the user skips it or something went wrong.
  func leave() {
    guard part != .leaving else { return }
    part = .leaving
    if let keys { NSEvent.removeMonitor(keys) }
    keys = nil
    NSAnimationContext.runAnimationGroup { $0.duration = 0.26; animator().alphaValue = 0 }
    let grow = CABasicAnimation(keyPath: "transform.scale")
    grow.toValue = size * 1.05; grow.duration = 0.3; grow.timingFunction = CAMediaTimingFunction(name: .easeIn); grow.fillMode = .forwards; grow.isRemovedOnCompletion = false
    stage.add(grow, forKey: "leave")
    after(0.28) { $0.removeFromSuperview(); $0.over?() }
  }
}
