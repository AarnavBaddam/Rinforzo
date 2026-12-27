import SwiftUI

struct PairSheet: View {
 @Environment(AppStore.self) private var store
 @Environment(\.dismiss) private var dismiss
 var body: some View {
  NavigationStack {
   VStack(alignment:.leading,spacing:18) {
    Image(systemName:"lock.shield.fill").font(.system(size:34)).foregroundStyle(Color.accent)
    Text("Pair with this Mac").font(.title2.weight(.semibold))
    if let link=store.pairingLink {
     Text(link.name).font(.headline)
     Text(link.hosts.joined(separator:"\n")+"\nPort \(link.port)").font(.caption.monospaced()).foregroundStyle(Color.soft).textSelection(.enabled)
     Text("The app checks the Mac’s certificate fingerprint before sending the one-time pairing code. The access token is stored in this iPhone’s Keychain.").font(.subheadline).foregroundStyle(Color.soft)
    }
    if let message=store.pairingError { Text(message).font(.footnote).foregroundStyle(Color.bad) }
    Spacer(minLength:0)
    Button { Task { await store.pair(); if store.state != nil { dismiss() } } } label: {
     if store.isPairing { ProgressView().frame(maxWidth:.infinity) }
     else { Text("Pair securely").frame(maxWidth:.infinity) }
    }.buttonStyle(.borderedProminent).disabled(store.isPairing || store.pairingLink == nil)
   }.padding(22)
   .toolbar { ToolbarItem(placement:.topBarTrailing) { Button("Close") { dismiss(); store.pairingLink=nil } } }
  }
 }
}
