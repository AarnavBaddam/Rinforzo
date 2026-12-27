import Foundation
import SwiftUI
import UIKit

@MainActor @Observable
final class AppStore {
 let client=APIClient()
 var state:State?; var detail:ThreadDetail?; var selectedThreadId:String?
 var errorMessage:String?; var pairingLink:PairingLink?; var pairingError:String?
 var isPairing=false; var isLoading=false; var draft=""
 var newMode="team"; var newAgent="codex"; var newAccess="look"; var newProjectPath:String?
 private var eventsTask:Task<Void,Never>?; private var defaultsLoaded=false; private var restored=false
 init() {}
 func bootstrap() async {
  guard !restored else { return }; restored=true
  let d=UserDefaults.standard
  if let hosts=d.stringArray(forKey:"hosts"), let pin=d.string(forKey:"pin"), pin.count==64 {
   await client.restore(hosts:hosts,port:d.integer(forKey:"port") == 0 ? 4518 : d.integer(forKey:"port"),pin:pin)
   await client.setUnauthorized { [weak self] in await self?.handleUnauthorized() }
   if await client.isPaired { await refreshState(); startEvents() }
  }
 }
 func handleUnauthorized() async { await client.disconnect(); UserDefaults.standard.removeObject(forKey:"hosts"); state=nil; detail=nil; stopEvents() }
 func openURL(_ url:URL) { do { pairingLink=try PairingLink.parse(url); pairingError=nil } catch { pairingError=error.localizedDescription } }
 func pair() async {
  guard let link=pairingLink else { return }; isPairing=true; pairingError=nil
  do {
   let info=try await client.pair(link,deviceName:UIDevice.current.name)
   UserDefaults.standard.set(link.hosts,forKey:"hosts"); UserDefaults.standard.set(link.port,forKey:"port"); UserDefaults.standard.set(link.pin,forKey:"pin")
   await client.setUnauthorized { [weak self] in await self?.handleUnauthorized() }
   errorMessage=nil; _=info; await refreshState(); startEvents()
  } catch { await client.clearPairing(); UserDefaults.standard.removeObject(forKey:"hosts"); UserDefaults.standard.removeObject(forKey:"pin"); state=nil; detail=nil; selectedThreadId=nil; stopEvents(); pairingError=error.localizedDescription }
  isPairing=false
 }
 func refreshState() async {
  guard await client.isPaired else { return }; isLoading=true
  do { let s=try await client.state(); state=s
   if !defaultsLoaded { newAgent="codex"; newMode=s.defaults.mode; newAccess="look"; newProjectPath=nil; defaultsLoaded=true }
  } catch { errorMessage=error.localizedDescription }; isLoading=false
 }
 func openThread(_ id:String) async { selectedThreadId=id; do { detail=try await client.thread(id) } catch { errorMessage=error.localizedDescription } }
 func refreshDetail() async { if let id=selectedThreadId { await openThread(id) } }
 func sendPrompt() async {
  let prompt=draft.trimmingCharacters(in:.whitespacesAndNewlines); guard !prompt.isEmpty else { return }
  do { let result=try await client.sendRun(prompt:prompt,threadId:selectedThreadId,mode:selectedThreadId == nil ? newMode : nil,agent:selectedThreadId == nil ? newAgent : nil,team:selectedThreadId == nil ? (state?.defaults.team ?? ["claude","codex","local"]) : nil,projectPath:selectedThreadId == nil ? newProjectPath : nil,access:selectedThreadId == nil ? newAccess : nil)
   draft=""; if selectedThreadId == nil { selectedThreadId=result.threadId }; await refreshState(); await refreshDetail()
  } catch { errorMessage=error.localizedDescription }
 }
 func stopRun(_ id:String) async { do { _=try await client.stop(id); await refreshDetail(); await refreshState() } catch { errorMessage=error.localizedDescription } }
 func answerAsk(_ ask:Ask,allowed:Bool?,text:String?) async {
  let answerAllowed:Bool? = ask.mayAllow ? allowed : false
  let answerText:String? = ask.mayAllow ? text : nil
  do { let r=try await client.answer(ask,allowed:answerAllowed,text:answerText); if let note=r.note { errorMessage=note }; await refreshDetail(); await refreshState() } catch { errorMessage=error.localizedDescription }
 }
 func queueNow(_ id:String) async { do { _=try await client.queueNow(id); await refreshDetail() } catch { errorMessage=error.localizedDescription } }
 func queueDelete(_ id:String) async { do { _=try await client.queueDelete(id); await refreshDetail() } catch { errorMessage=error.localizedDescription } }
 func queueResume(_ id:String) async { do { _=try await client.queueResume(id); await refreshDetail() } catch { errorMessage=error.localizedDescription } }
 func unpair() { Task { await client.disconnect() }; UserDefaults.standard.removeObject(forKey:"hosts"); UserDefaults.standard.removeObject(forKey:"pin"); state=nil; detail=nil; selectedThreadId=nil; stopEvents() }
 func startEvents() {
  stopEvents()
  eventsTask=Task { [weak self] in
   guard let self else { return }
   while !Task.isCancelled {
    await self.client.streamEvents { [weak self] payload in
     guard let self, let data=payload.data(using:.utf8), let obj=try? JSONSerialization.jsonObject(with:data) as? [String:Any] else { return }
     await self.handleEvent(obj)
    }
    if Task.isCancelled { return }
    // Each new stream requires an immediate full refresh per the API contract.
    await self.refreshState(); await self.refreshDetail()
    try? await Task.sleep(for:.seconds(1))
   }
  }
 }
 func handleEvent(_ object:[String:Any]) async {
  if object["type"] as? String == "state" { await refreshState() }
  if object["type"] as? String == "changed" {
   await refreshState()
   if let id=object["threadId"] as? String, selectedThreadId == id { await refreshDetail() }
  }
 }
 func stopEvents() { eventsTask?.cancel(); eventsTask=nil }
 func onForeground() async { if await client.isPaired { startEvents(); await refreshState(); await refreshDetail() } }
}
