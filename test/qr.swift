// Reads QR codes back, to prove what src/qr.ts draws: swift test/qr.swift <file.svg> ...
// Prints one line of JSON for each file, with what Vision and CoreImage each read, and the bytes inside.
import AppKit
import CoreImage
import Vision

func read(_ path: String) -> [String: Any] {
  guard let picture = NSImage(contentsOfFile: path) else { return ["error": "not a picture"] }
  // Drawn on a dark ground, so that a code without its own white edge would fail here.
  let side = Int(picture.size.width), edge = 40
  let context = CGContext(data: nil, width: side + edge * 2, height: side + edge * 2, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  context.setFillColor(CGColor(gray: 0.06, alpha: 1))
  context.fill(CGRect(x: 0, y: 0, width: context.width, height: context.height))
  NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
  picture.draw(in: CGRect(x: edge, y: edge, width: side, height: side))
  let image = context.makeImage()!

  let request = VNDetectBarcodesRequest()
  request.symbologies = [.qr]
  try? VNImageRequestHandler(cgImage: image).perform([request])
  let vision = (request.results ?? []).compactMap(\.payloadStringValue)
  // The bytes in the code after its own repair. Readers skip the padding, so it has to be looked at by itself.
  let raw = (request.results ?? []).compactMap { $0.barcodeDescriptor as? CIQRCodeDescriptor }
  let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: nil, options: [CIDetectorAccuracy: CIDetectorAccuracyHigh])!
  let core = detector.features(in: CIImage(cgImage: image)).compactMap { ($0 as? CIQRCodeFeature)?.messageString }
  return ["vision": vision, "coreImage": core, "version": raw.first?.symbolVersion ?? 0, "level": raw.first.map { $0.errorCorrectionLevel == .levelM ? "M" : "other" } ?? "",
          "bytes": raw.first.map { $0.errorCorrectedPayload.map { String(format: "%02x", $0) }.joined() } ?? ""]
}

for path in CommandLine.arguments.dropFirst() {
  print(String(decoding: try! JSONSerialization.data(withJSONObject: read(path)), as: UTF8.self))
}
