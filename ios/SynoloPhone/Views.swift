import SwiftUI

struct RootView: View {
 @Environment(AppStore.self) private var store
 @State private var linkText=""
 var body: some View {
  NavigationStack {
   Group {
    if store.selectedThreadId != nil { ThreadScreen() }
    else { HomeScreen() }
   }
   .background(Color.ground.ignoresSafeArea())
   .toolbar {
    ToolbarItem(placement:.topBarLeading) {
     if store.selectedThreadId != nil { Button { store.selectedThreadId=nil; store.detail=nil } label: { Label("Threads",systemImage:"chevron.left") } }
     else { Label { Text("Sýnolo") } icon: { Image("Mark").resizable().frame(width:22,height:22) }.labelStyle(.titleAndIcon).font(.headline).fixedSize() }
    }
    ToolbarItem(placement:.topBarTrailing) {
     if store.state != nil { Button { Task { await store.refreshState() } } label: { Image(systemName:"arrow.clockwise") }.accessibilityLabel("Refresh") }
    }
   }
   .navigationBarTitleDisplayMode(.inline)
   .sheet(isPresented: Binding(get:{ store.pairingLink != nil },set:{ if !$0 { store.pairingLink=nil } })) {
    PairSheet().presentationDetents([.medium,.large])
   }
   .alert("Sýnolo",isPresented:Binding(get:{store.errorMessage != nil},set:{if !$0 {store.errorMessage=nil}})) { Button("OK",role:.cancel) { store.errorMessage=nil } } message:{ Text(store.errorMessage ?? "") }
  }
 }
}
private struct PairSheetItem: Identifiable { let id=UUID() }

struct HomeScreen: View {
 @Environment(AppStore.self) private var store
 @State private var pairInput=""
 var body: some View {
  ScrollView {
   VStack(alignment:.leading,spacing:18) {
    if let s=store.state {
     HStack {
      VStack(alignment:.leading,spacing:4) { Text(s.mac).font(.title2.weight(.semibold)); Text("\(s.busy) active · Sýnolo \(s.version)").font(.subheadline).foregroundStyle(Color.soft) }
      Spacer(); Button("Unpair",role:.destructive) { store.unpair() }.font(.caption.weight(.medium))
     }.cardStyle()
     HStack(spacing:10) { ForEach(["claude","codex","local"],id:\.self) { id in AgentStatus(info:s.agents[id],id:id) } }
     if !s.asks.isEmpty {
      VStack(alignment:.leading,spacing:10) { sectionTitle("Needs your answer",count:s.asks.count)
       ForEach(s.asks) { ask in AskCard(ask:ask) }
      }
     }
     ComposerCard()
     VStack(alignment:.leading,spacing:8) {
      sectionTitle("Threads",count:s.threads.count)
      if s.threads.isEmpty { Text("No conversations yet. Start one above.").font(.subheadline).foregroundStyle(Color.soft).padding(16).frame(maxWidth:.infinity,alignment:.leading).cardStyle() }
      ForEach(s.threads) { thread in Button { Task { await store.openThread(thread.id) } } label:{ ThreadRow(thread:thread) }.buttonStyle(.plain) }
     }
    } else {
     VStack(alignment:.leading,spacing:12) {
      Text("Your Mac, from here.").font(.largeTitle.weight(.semibold))
      Text("Pair with Sýnolo to see conversations, send prompts, and answer permission requests.").font(.body).foregroundStyle(Color.soft)
      TextField("Paste synolo://pair link",text:$pairInput,axis:.vertical).textInputAutocapitalization(.never).autocorrectionDisabled().font(.footnote.monospaced()).padding(12).background(Color.fill,in:RoundedRectangle(cornerRadius:10))
      Button { if let url=URL(string:pairInput.trimmingCharacters(in:.whitespacesAndNewlines)) { store.openURL(url) } } label:{ Label("Review pairing link",systemImage:"lock.shield").frame(maxWidth:.infinity) }.buttonStyle(.borderedProminent).disabled(pairInput.isEmpty)
      if let error=store.pairingError { Text(error).font(.footnote).foregroundStyle(Color.bad) }
     }.cardStyle().padding(.top,30)
    }
   }.padding(16)
  }.refreshable { await store.refreshState() }
 }
}
struct AgentStatus: View {
 let info:AgentInfo?; let id:String
 var body: some View {
  VStack(alignment:.leading,spacing:6) {
   HStack(spacing:5) { Circle().fill(info?.ok == true ? Color.good : Color.soft).frame(width:7,height:7); Text(agentName(id)).font(.caption.weight(.semibold)).lineLimit(1) }
   Text(info?.model ?? (info?.ok == true ? "Ready":"Unavailable")).font(.caption2).foregroundStyle(Color.soft).lineLimit(1)
  }.frame(maxWidth:.infinity,alignment:.leading).padding(10).background(Color.card,in:RoundedRectangle(cornerRadius:10)).overlay(RoundedRectangle(cornerRadius:10).stroke(Color.line))
 }
}
struct ThreadRow: View {
 let thread:ThreadSummary
 var body: some View {
  HStack(alignment:.top,spacing:11) {
   Image(systemName:thread.state == "running" ? "circle.dotted":"bubble.left.and.bubble.right").foregroundStyle(stateColor(thread.state)).frame(width:19).padding(.top,2)
   VStack(alignment:.leading,spacing:5) {
    HStack { Text(thread.title).font(.subheadline.weight(.medium)).lineLimit(2); Spacer(minLength:4); Text(thread.state.replacingOccurrences(of:"_",with:" ")).font(.caption2.weight(.medium)).foregroundStyle(stateColor(thread.state)) }
    if let preview=thread.preview,!preview.isEmpty { Text(preview).font(.caption).foregroundStyle(Color.soft).lineLimit(2) }
    HStack(spacing:10) { Label(agentName(thread.agent),systemImage:"sparkle").foregroundStyle(agentColor(thread.agent)); if thread.workers>0 { Label("\(thread.workers) workers",systemImage:"person.2") }; if thread.asks>0 { Label("\(thread.asks) asks",systemImage:"hand.raised") }; if thread.queued>0 { Label("\(thread.queued) queued",systemImage:"tray") } }
     .font(.caption2).foregroundStyle(Color.faint)
   }
  }.padding(13).frame(maxWidth:.infinity,alignment:.leading).cardStyle()
 }
}
struct ComposerCard: View {
 @Environment(AppStore.self) private var store
 var body: some View {
  VStack(alignment:.leading,spacing:10) {
   Text(store.selectedThreadId == nil ? "New conversation":"Send a message").font(.subheadline.weight(.semibold))
   TextField("What should Codex do?",text:Binding(get:{store.draft},set:{store.draft=$0}),axis:.vertical).lineLimit(3...7).padding(11).background(Color.fill,in:RoundedRectangle(cornerRadius:10))
   if store.selectedThreadId == nil {
    HStack {
     Picker("Lead",selection:Binding(get:{store.newAgent},set:{store.newAgent=$0})) { Text("Codex").tag("codex"); Text("Claude").tag("claude"); Text("Local").tag("local") }.labelsHidden().tint(Color.codex)
     Picker("Mode",selection:Binding(get:{store.newMode},set:{store.newMode=$0})) { Text("Team").tag("team"); Text("Solo").tag("solo") }.labelsHidden()
     Picker("Access",selection:Binding(get:{store.newAccess},set:{store.newAccess=$0})) {
      Text("Look").tag("look"); Text("App").tag("app"); Text("Code").tag("code")
      if store.state?.allow.full == true { Text("Full access").tag("full") }
     }.labelsHidden()
     Spacer()
     Button { Task { await store.sendPrompt() } } label:{ Image(systemName:"arrow.up").font(.headline).frame(width:36,height:36) }.buttonStyle(.borderedProminent).disabled(store.draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty || ((store.newAccess == "app" || store.newAccess == "code") && store.newProjectPath == nil))
    }
    if store.newAccess == "app" || store.newAccess == "code" {
     Picker("Project",selection:Binding(get:{store.newProjectPath},set:{store.newProjectPath=$0})) {
      Text("Choose project").tag(String?.none)
      ForEach(store.state?.projects ?? []) { Text($0.name).tag(Optional($0.path)) }
     }.pickerStyle(.menu)
    }
   } else {
    HStack {
     Text("Run settings are inherited from this conversation.").font(.caption).foregroundStyle(Color.soft)
     Spacer()
     Button { Task { await store.sendPrompt() } } label:{ Image(systemName:"arrow.up").font(.headline).frame(width:36,height:36) }.buttonStyle(.borderedProminent).disabled(store.draft.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty)
    }
   }
  }.padding(14).cardStyle()
 }
}
struct ThreadScreen: View {
 @Environment(AppStore.self) private var store
 var body: some View {
  ScrollView {
   VStack(alignment:.leading,spacing:14) {
    if let d=store.detail {
     VStack(alignment:.leading,spacing:4) { Text(d.title ?? "Conversation").font(.title3.weight(.semibold)); Text([d.project,d.access].compactMap{$0}.joined(separator:" · ")).font(.caption).foregroundStyle(Color.soft) }.padding(.horizontal,2)
     ForEach(d.asks) { AskCard(ask:$0) }
     if !d.queue.isEmpty { VStack(alignment:.leading,spacing:8) { sectionTitle("Queued",count:d.queue.count); ForEach(d.queue) { q in HStack { Text(q.prompt).lineLimit(3); Spacer(); if q.sending { Text("Sending").font(.caption).foregroundStyle(Color.warn) } else { Button("Send next") { Task { await store.queueNow(q.id) } }; Button { Task { await store.queueDelete(q.id) } } label:{ Image(systemName:"xmark.circle") } } }.padding(12).cardStyle() } } }
     ForEach(d.runs) { run in RunCard(run:run) }
     if d.paused != nil { Button("Resume queued messages") { Task { await store.queueResume(d.id) } }.buttonStyle(.bordered) }
     ComposerCard()
    } else { ProgressView().frame(maxWidth:.infinity).padding(40) }
   }.padding(16)
  }.refreshable { await store.refreshDetail() }
 }
}
struct RunCard: View {
 @Environment(AppStore.self) private var store
 let run:Run
 var body: some View {
  VStack(alignment:.leading,spacing:12) {
   HStack { Image(systemName:"sparkle").foregroundStyle(agentColor(run.agent)); Text(run.prompt ?? "Run").font(.subheadline.weight(.medium)); Spacer(); Text(run.state.replacingOccurrences(of:"_",with:" ")).font(.caption).foregroundStyle(stateColor(run.state)) }
   if let plan=run.plan { VStack(alignment:.leading,spacing:5) { if let summary=plan.summary { Text(summary).font(.caption.weight(.semibold)) }; ForEach(Array(plan.steps.enumerated()),id:\.offset) { _,step in Label(step.text,systemImage:step.done ? "checkmark.circle.fill":"circle").font(.caption).foregroundStyle(step.done ? Color.good:Color.soft) } } }
   if !run.workers.isEmpty { ForEach(run.workers) { worker in HStack { Image(systemName:"person.fill").foregroundStyle(agentColor(worker.agent)); VStack(alignment:.leading) { Text(worker.title ?? agentName(worker.agent)).font(.caption.weight(.medium)); Text(worker.state ?? "").font(.caption2).foregroundStyle(Color.soft) }; Spacer(); if let s=worker.lastStep { Text(s).font(.caption2).lineLimit(2) } } } }
   if let answer=run.answer,!answer.isEmpty { Text(answer).font(.body).textSelection(.enabled).frame(maxWidth:.infinity,alignment:.leading) }
   if let error=run.error { Text(error).font(.footnote).foregroundStyle(Color.bad) }
   ForEach(run.feed) { item in HStack(alignment:.top,spacing:8) { Text(item.kind.uppercased()).font(.system(size:9,weight:.semibold)).foregroundStyle(agentColor(item.agent)).frame(width:42,alignment:.leading); Text(item.text).font(.caption).foregroundStyle(Color.soft).textSelection(.enabled) }.frame(maxWidth:.infinity,alignment:.leading) }
   if run.state == "running" || run.state == "queued" { Button(role:.destructive) { Task { await store.stopRun(run.id) } } label:{ Label("Stop run",systemImage:"stop.fill") }.buttonStyle(.bordered) }
  }.padding(14).cardStyle()
 }
}
struct AskCard: View {
 @Environment(AppStore.self) private var store
 let ask:Ask
 @State private var reply=""
 var body: some View {
  VStack(alignment:.leading,spacing:10) {
   Label(ask.title,systemImage:ask.kind == "question" ? "questionmark.circle":"hand.raised.fill").font(.subheadline.weight(.semibold))
   Text(ask.text).font(ask.kind == "command" ? .system(.body, design: .monospaced) : .body).textSelection(.enabled).frame(maxWidth:.infinity,alignment:.leading).padding(10).background(Color.fill,in:RoundedRectangle(cornerRadius:9))
   if let reason=ask.reason,!reason.isEmpty { Text(reason).font(.caption).foregroundStyle(Color.soft) }
   if ask.full { Label("This request uses full access on your Mac.",systemImage:"exclamationmark.shield").font(.caption.weight(.medium)).foregroundStyle(Color.warn) }
   if ask.mayAllow == false {
    HStack {
     Button("No",role:.destructive) { Task { await store.answerAsk(ask,allowed:false,text:nil) } }.buttonStyle(.bordered)
     Text("Only the Mac can allow or answer this.").font(.caption).foregroundStyle(Color.soft)
    }
    if let runId=ask.runId ?? (ask.threadId.isEmpty ? nil : ask.threadId) {
     Button(role:.destructive) { Task { await store.stopRun(runId) } } label:{ Label("Stop run",systemImage:"stop.fill") }.buttonStyle(.bordered)
    }
   } else if ask.kind == "question" {
    TextField("Your answer",text:$reply,axis:.vertical).lineLimit(2...4).padding(9).background(Color.fill,in:RoundedRectangle(cornerRadius:8))
    HStack { Spacer(); Button("Send answer") { Task { await store.answerAsk(ask,allowed:nil,text:reply) } }.buttonStyle(.borderedProminent).disabled(reply.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty) }
   } else {
    HStack {
     Button("No",role:.destructive) { Task { await store.answerAsk(ask,allowed:false,text:"Declined from phone.") } }.buttonStyle(.bordered)
     Button("Allow") { Task { await store.answerAsk(ask,allowed:true,text:nil) } }.buttonStyle(.borderedProminent)
    }
   }
  }.padding(14).background(Color.card,in:RoundedRectangle(cornerRadius:12)).overlay(RoundedRectangle(cornerRadius:12).stroke(ask.full ? Color.warn.opacity(0.6):Color.line))
 }
}
private extension View {
 func cardStyle() -> some View { self.background(Color.card,in:RoundedRectangle(cornerRadius:12)).overlay(RoundedRectangle(cornerRadius:12).stroke(Color.line)) }
}
private func sectionTitle(_ title:String,count:Int) -> some View { HStack { Text(title).font(.headline); Spacer(); Text("\(count)").font(.caption.weight(.medium)).foregroundStyle(Color.soft) }.padding(.horizontal,2) }
