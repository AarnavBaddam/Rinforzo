// Draws the app's icon and the picture behind the disk image: swift art.swift <folder>
import AppKit

let out = URL(fileURLWithPath: CommandLine.arguments[1])
let space = CGColorSpace(name: CGColorSpace.sRGB)!
func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> CGColor { CGColor(colorSpace: space, components: [CGFloat(hex >> 16 & 255) / 255, CGFloat(hex >> 8 & 255) / 255, CGFloat(hex & 255) / 255, alpha])! }
func picture(_ width: Int, _ height: Int, _ name: String, dpi: CGFloat = 72, alpha: CGImageAlphaInfo = .premultipliedLast, _ draw: (CGContext) -> Void) {
  let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: alpha.rawValue)!
  draw(context)
  let image = NSBitmapImageRep(cgImage: context.makeImage()!)
  image.size = NSSize(width: CGFloat(width) * 72 / dpi, height: CGFloat(height) * 72 / dpi)
  try! image.representation(using: .png, properties: [:])!.write(to: out.appendingPathComponent(name))
}

func shade(_ c: CGContext, _ stops: [(UInt32, CGFloat, CGFloat)], from: CGPoint, to: CGPoint) {
  c.drawLinearGradient(CGGradient(colorsSpace: space, colors: stops.map { color($0.0, $0.1) } as CFArray, locations: stops.map(\.2))!, start: from, end: to, options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
}
/// A sigma, the first letter of σύνολο: three strokes, one after the other, that make up one whole. Drawn from the last stroke
/// to the first, so that each begins under the round end of the one before. web/icon.svg is the same drawing.
func mark(_ c: CGContext) {
  let middle = CGPoint(x: 478, y: 476), r: CGFloat = 178
  func angle(_ degrees: CGFloat) -> CGFloat { degrees * .pi / 180 }
  c.setLineCap(.round); c.setLineWidth(124)
  for (from, to, tone) in [(-14.0, 90.0, 0x7f99ff), (-140, -14, 0xb4c3ff)] as [(CGFloat, CGFloat, UInt32)] {
    c.addArc(center: middle, radius: r, startAngle: angle(from), endAngle: angle(to), clockwise: false)
    c.setStrokeColor(color(tone)); c.strokePath()
  }
  c.move(to: CGPoint(x: 752, y: middle.y + r)); c.addLine(to: CGPoint(x: middle.x, y: middle.y + r))
  c.addArc(center: middle, radius: r, startAngle: angle(90), endAngle: angle(220), clockwise: false)
  c.setStrokeColor(color(0xffffff)); c.strokePath()
}
let blues: [(UInt32, CGFloat, CGFloat)] = [(0x2a49ff, 1, 0), (0x0d22b8, 1, 1)]
func icon(_ c: CGContext, _ size: CGFloat) {
  c.scaleBy(x: size / 1024, y: size / 1024)
  let shape = CGPath(roundedRect: CGRect(x: 100, y: 100, width: 824, height: 824), cornerWidth: 186, cornerHeight: 186, transform: nil)
  c.saveGState()
  c.setShadow(offset: CGSize(width: 0, height: -10 * size / 1024), blur: 24 * size / 1024, color: color(0x000000, 0.35))
  c.addPath(shape); c.setFillColor(color(0x1c37e6)); c.fillPath()
  c.restoreGState()
  c.saveGState()
  c.addPath(shape); c.clip()
  shade(c, blues, from: CGPoint(x: 0, y: 924), to: CGPoint(x: 0, y: 100))
  mark(c)
  c.restoreGState()
}
try! FileManager.default.createDirectory(at: out.appendingPathComponent("icon.iconset"), withIntermediateDirectories: true)
for size in [16, 32, 128, 256, 512] {
  picture(size, size, "icon.iconset/icon_\(size)x\(size).png") { icon($0, CGFloat(size)) }
  picture(size * 2, size * 2, "icon.iconset/icon_\(size)x\(size)@2x.png") { icon($0, CGFloat(size * 2)) }
}

// For the iPhone app, which rounds the corners itself: copy it to ios/SynoloPhone/Assets.xcassets/AppIcon.appiconset.
picture(1024, 1024, "phone.png", alpha: .noneSkipLast) { c in
  shade(c, blues, from: CGPoint(x: 0, y: 1024), to: .zero)
  c.translateBy(x: 512, y: 512); c.scaleBy(x: 1.18, y: 1.18); c.translateBy(x: -512, y: -512)
  mark(c)
}

// Light in both themes, because the Finder writes the names under the icons in black over a picture.
for scale in [1, 2] {
  picture(640 * scale, 400 * scale, "back@\(scale)x.png", dpi: 72 * CGFloat(scale)) { c in
    c.scaleBy(x: CGFloat(scale), y: CGFloat(scale))
    c.setFillColor(color(0xf4f4f5)); c.fill(CGRect(x: 0, y: 0, width: 640, height: 400))
    c.setStrokeColor(color(0xa9aab2)); c.setLineWidth(3); c.setLineCap(.round); c.setLineJoin(.round)
    c.move(to: CGPoint(x: 290, y: 212)); c.addLine(to: CGPoint(x: 350, y: 212)); c.strokePath()
    c.move(to: CGPoint(x: 336, y: 226)); c.addLine(to: CGPoint(x: 350, y: 212)); c.addLine(to: CGPoint(x: 336, y: 198)); c.strokePath()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: c, flipped: false)
    let text = NSAttributedString(string: "Drag Sýnolo to Applications", attributes: [.font: NSFont.systemFont(ofSize: 19, weight: .semibold), .foregroundColor: NSColor(cgColor: color(0x18181b))!])
    text.draw(at: NSPoint(x: (640 - text.size().width) / 2, y: 322))
  }
}
