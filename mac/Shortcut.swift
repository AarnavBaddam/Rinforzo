import Carbon.HIToolbox

/// A shortcut that works in every app: Control-Option-Space. macOS wants no permission for this one.
@MainActor final class Shortcut {
  static let name = "Control-Option-Space"
  private static let key = UInt32(kVK_Space), modifiers = UInt32(controlKey | optionKey)
  private let pressed: () -> Void
  private var held: EventHotKeyRef?

  init(pressed: @escaping () -> Void) { self.pressed = pressed }

  /// False if it is taken. Known only for macOS's own shortcuts, and for apps that insist on being the only one.
  func register() -> Bool {
    if held != nil { return true }
    guard !Self.systemUsesIt else { return false }
    var kind = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    let me = Unmanaged.passUnretained(self).toOpaque()
    let status = RegisterEventHotKey(Self.key, Self.modifiers, EventHotKeyID(signature: 0x5343_4E44, id: 1), GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &held)
    guard status == noErr else { held = nil; return false }
    // Events come on the main thread.
    InstallEventHandler(GetApplicationEventTarget(), { _, _, me in
      MainActor.assumeIsolated { Unmanaged<Shortcut>.fromOpaque(me!).takeUnretainedValue().pressed() }
      return noErr
    }, 1, &kind, me, nil)
    return true
  }

  /// Turned on in System Settings, Keyboard, for something of macOS's own: switching the input source, for one.
  private static var systemUsesIt: Bool {
    var list: Unmanaged<CFArray>?
    guard CopySymbolicHotKeys(&list) == noErr, let keys = list?.takeRetainedValue() as? [[String: Any]] else { return false }
    return keys.contains { $0[kHISymbolicHotKeyEnabled] as? Bool == true && $0[kHISymbolicHotKeyCode] as? UInt32 == key && $0[kHISymbolicHotKeyModifiers] as? UInt32 == modifiers }
  }
}
