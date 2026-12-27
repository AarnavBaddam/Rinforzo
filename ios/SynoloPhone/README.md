# Sýnolo Phone

Native SwiftUI remote for Sýnolo. Open `SynoloPhone.xcodeproj` and run the `SynoloPhone` scheme on an iPhone simulator.

Pair by opening or pasting a `synolo://pair` link from Sýnolo Settings → Phone. The app pins the SHA-256 hash of the leaf certificate’s DER bytes before sending the one-time code, and stores the returned token in Keychain with `AfterFirstUnlockThisDeviceOnly`.

The composer defaults to Codex as lead. Full access appears only when the state API reports `allow.full`. A request with `mayAllow: false` only offers decline; a yes response is never sent for it. SSE streams reconnect after interruption and refresh state and the selected thread when reconnecting or returning to foreground.
