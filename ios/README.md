# Secondo Phone

Native SwiftUI companion. Open `SecondoPhone.xcodeproj`, run on an iPhone simulator/device. No third-party dependencies.

Pair by opening a `secondo://pair` link (or pasting it) from Secondo Settings > Phone. The certificate is pinned by SHA-256 DER before any code/token is sent; the token lives in the Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`). Default lead: **Codex** (`codex`).
