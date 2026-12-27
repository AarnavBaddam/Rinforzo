// Says how the Finder shows the disk image, by writing its .DS_Store: swift layout.swift <volume> <picture on it>
// The usual way is to script the Finder, which needs the user's permission and opens windows on their screen.
import Foundation

let volume = CommandLine.arguments[1]
let picture = CommandLine.arguments[2]

func big32(_ n: Int) -> Data { withUnsafeBytes(of: UInt32(n).bigEndian) { Data($0) } }
func plist(_ value: [String: Any]) -> Data { try! PropertyListSerialization.data(fromPropertyList: value, format: .binary, options: 0) }

/// The Finder still wants the picture as a classic alias, which only these old calls make.
func alias(_ path: String) -> Data {
  typealias MakeRef = @convention(c) (UnsafePointer<CChar>, UnsafeMutableRawPointer, UnsafeMutableRawPointer?) -> Int32
  typealias MakeAlias = @convention(c) (UnsafeRawPointer?, UnsafeRawPointer, UnsafeMutablePointer<UnsafeMutablePointer<UnsafeMutableRawPointer>?>) -> Int16
  typealias Size = @convention(c) (UnsafeMutablePointer<UnsafeMutableRawPointer>) -> Int
  let library = dlopen("/System/Library/Frameworks/CoreServices.framework/CoreServices", RTLD_NOW)
  guard let ref = dlsym(library, "FSPathMakeRef"), let make = dlsym(library, "FSNewAlias"), let size = dlsym(library, "GetAliasSize") else { fatalError("This macOS cannot make an alias.") }
  let file = UnsafeMutableRawPointer.allocate(byteCount: 80, alignment: 8)
  guard unsafeBitCast(ref, to: MakeRef.self)(path, file, nil) == 0 else { fatalError("No picture at \(path)") }
  var handle: UnsafeMutablePointer<UnsafeMutableRawPointer>?
  guard unsafeBitCast(make, to: MakeAlias.self)(nil, file, &handle) == 0, let handle else { fatalError("The alias could not be made.") }
  return Data(bytes: handle.pointee, count: unsafeBitCast(size, to: Size.self)(handle))
}

let window: [String: Any] = ["WindowBounds": "{{240, 160}, {640, 428}}", "ShowToolbar": false, "ShowSidebar": false, "ContainerShowSidebar": false, "ShowStatusBar": false, "ShowPathbar": false, "ShowTabView": false]
let view: [String: Any] = [
  "viewOptionsVersion": 1, "arrangeBy": "none", "iconSize": 112.0, "textSize": 13.0, "labelOnBottom": true, "showIconPreview": true, "showItemInfo": false,
  "gridOffsetX": 0.0, "gridOffsetY": 0.0, "gridSpacing": 100.0, "scrollPositionX": 0.0, "scrollPositionY": 0.0,
  "backgroundType": 2, "backgroundColorRed": 0.96, "backgroundColorGreen": 0.96, "backgroundColorBlue": 0.965, "backgroundImageAlias": alias(picture),
]
let bookmark = try! URL(fileURLWithPath: picture).bookmarkData()
func place(_ x: Int, _ y: Int) -> Data { big32(x) + big32(y) + Data([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0]) }

func record(_ name: String, _ kind: String, _ type: String, _ data: Data) -> Data {
  big32(name.utf16.count) + name.data(using: .utf16BigEndian)! + Data(kind.utf8) + Data(type.utf8) + (type == "blob" ? big32(data.count) : Data()) + data
}
// In the order the Finder looks them up: by name, then by kind.
let records = [
  record(".", "bwsp", "blob", plist(window)), record(".", "icvp", "blob", plist(view)), record(".", "pBBk", "blob", bookmark), record(".", "vSrn", "long", big32(1)),
  record("Applications", "Iloc", "blob", place(460, 188)), record("Rinforzo.app", "Iloc", "blob", place(180, 188)),
]

// The file is a small allocator holding a one-page tree. Block 0 lists the blocks, 1 describes the tree, 2 is its page.
let page = big32(0) + big32(records.count) + records.reduce(Data(), +)
precondition(page.count <= 4096, "The records do not fit in one page.")
let tree = big32(2) + big32(0) + big32(records.count) + big32(1) + big32(4096)
var list = big32(3) + big32(0) + big32(2048 | 11) + big32(32 | 5) + big32(4096 | 12)
list += Data(count: 8 + 256 * 4 - list.count)
list += big32(1) + Data([4]) + Data("DSDB".utf8) + big32(1)
for power in 0..<32 { list += (6...10).contains(power) || (13...30).contains(power) ? big32(1) + big32(1 << power) : big32(0) }

var file = Data(count: 8192)
func put(_ data: Data, at offset: Int) { file.replaceSubrange(offset..<offset + data.count, with: data) }
put(Data("Bud1".utf8) + big32(2048) + big32(2048) + big32(2048) + Data([0, 0, 0x10, 0x0c, 0, 0, 0, 0x87, 0, 0, 0x20, 0x0b, 0, 0, 0, 0]), at: 0)
put(tree, at: 32)
put(list, at: 2048)
put(page, at: 4096)
try! (big32(1) + file).write(to: URL(fileURLWithPath: volume).appendingPathComponent(".DS_Store"))
