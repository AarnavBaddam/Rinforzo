import SwiftUI

@main
struct RinforzoPhoneApp: App {
 @State private var store=AppStore()
 var body: some Scene {
  WindowGroup {
   RootView().environment(store)
    .preferredColorScheme(nil)
    .onOpenURL { store.openURL($0) }
    .onChange(of: scenePhase) { _, phase in Task { if phase == .active { await store.onForeground() } else { store.stopEvents() } } }
    .task { await store.bootstrap() }
  }
 }
 @Environment(\.scenePhase) private var scenePhase
}
