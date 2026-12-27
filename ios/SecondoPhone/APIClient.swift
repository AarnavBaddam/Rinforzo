import Foundation

actor APIClient {
 private var delegate: PinnedDelegate?
 private var session: URLSession?
 private var base: URL?
 private(set) var hosts:[String] = []; private(set) var port=4518; private(set) var pin=""; private(set) var token:String?
 private var unauthorized: (@Sendable () async -> Void)?
 func setUnauthorized(_ f:@escaping @Sendable () async -> Void) { unauthorized=f }
 private func makeSession(_ value:String) -> URLSession {
  let d = PinnedDelegate(pin: value); delegate = d
  let cfg = URLSessionConfiguration.default; cfg.timeoutIntervalForRequest = 40; cfg.timeoutIntervalForResource = 40; cfg.waitsForConnectivity = true
  return URLSession(configuration:cfg,delegate:d,delegateQueue:nil)
 }
 func configure(hosts:[String],port:Int,pin:String,token:String?) { self.hosts=hosts; self.port=port; self.pin=pin; self.token=token; base=nil; session=makeSession(pin) }
 func restore(hosts:[String],port:Int,pin:String) { configure(hosts:hosts,port:port,pin:pin,token:Keychain.load()) }
 var isPaired:Bool { token != nil && !hosts.isEmpty }
 private func root() async throws -> URL {
  if let base { return base }
  for host in hosts {
   guard let url=URL(string:"https://\(host):\(port)/remote/state") else { continue }
   do { let (_,r)=try await (session ?? makeSession(pin)).data(for:URLRequest(url:url)); if let h=r as? HTTPURLResponse, h.statusCode == 200 || h.statusCode == 401 { let b=url.deletingLastPathComponent(); base=b; return b } } catch { continue }
  }
  throw URLError(.cannotConnectToHost)
 }
 private func call<T:Decodable>(_ path:String,method:String="GET",body:[String:Any]?=nil,type:T.Type) async throws -> T {
  let safeToRetry = method == "GET" || method == "HEAD"
  let first = try await root()
  var candidates = [first]
  if safeToRetry {
   for host in hosts {
    if let url=URL(string:"https://\(host):\(port)"), !candidates.contains(url) { candidates.append(url) }
   }
  }
  var lastError:Error=URLError(.cannotConnectToHost)
  for candidate in candidates {
   var req=URLRequest(url:candidate.appendingPathComponent(path)); req.httpMethod=method
   req.setValue("Bearer \(token ?? "")",forHTTPHeaderField:"Authorization")
   if let body { req.httpBody=try JSONSerialization.data(withJSONObject:body); req.setValue("application/json",forHTTPHeaderField:"Content-Type") }
   do {
    let (data,response)=try await (session ?? makeSession(pin)).data(for:req)
    let status=(response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 401 { await unauthorized?(); throw APIError(error:"This phone is no longer paired. Pair it again.") }
    guard status == 200 else { throw (try? decode(APIError.self,data)) ?? APIError(error:"Request failed (HTTP \\(status)).") }
    base=candidate
    return try decode(type,data)
   } catch let apiError as APIError {
    throw apiError
   } catch {
    lastError=error
    if !safeToRetry { base=nil; throw error }
    base=nil
   }
  }
  throw lastError
 }
 func pair(_ link:PairingLink,deviceName:String) async throws -> PairingInfo {
  var last:Error=URLError(.cannotConnectToHost)
  for host in link.hosts {
   guard let url=URL(string:"https://\(host):\(link.port)/remote/pair") else { continue }
   let s=makeSession(link.pin); var req=URLRequest(url:url); req.httpMethod="POST"; req.setValue("application/json",forHTTPHeaderField:"Content-Type")
   req.httpBody=try JSONSerialization.data(withJSONObject:["code":link.code,"name":String(deviceName.prefix(60))])
   do { let (data,response)=try await s.data(for:req); let status=(response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 200 { let info=try decode(PairingInfo.self,data); configure(hosts:link.hosts,port:link.port,pin:link.pin,token:info.token); guard Keychain.save(info.token) else { clearPairing(); throw APIError(error:"Could not securely save the pairing token.") }; return info }
    last=(try? decode(APIError.self,data)) ?? APIError(error:"Pairing failed (HTTP \(status)).")
   } catch let apiError as APIError { throw apiError }
   catch { last=error }
  }; throw last
 }
 func state() async throws -> State { try await call("remote/state",type:State.self) }
 func thread(_ id:String) async throws -> ThreadDetail { try await call("remote/threads/\(id)",type:ThreadDetail.self) }
 func sendRun(prompt:String,threadId:String?,mode:String?,agent:String?,team:[String]?,projectPath:String?,access:String?) async throws -> RunResult {
  var b:[String:Any]=["prompt":prompt]
  if let threadId { b["threadId"]=threadId }
  else {
   if let mode { b["mode"]=mode }; if let agent { b["agent"]=agent }
   if let team { b["team"]=team }; if let access { b["access"]=access }
   if let projectPath { b["projectPath"]=projectPath }
  }
  return try await call("remote/runs",method:"POST",body:b,type:RunResult.self)
 }
 func stop(_ id:String) async throws -> SimpleResult { try await call("remote/runs/\(id)/stop",method:"POST",body:[:],type:SimpleResult.self) }
 func answer(_ ask:Ask,allowed:Bool?,text:String?) async throws -> AskResult {
  var b:[String:Any]=[:]; if let allowed { b["allowed"]=allowed }; if let text, !text.isEmpty { b["text"]=text }
  return try await call("remote/asks/\(ask.id)",method:"POST",body:b,type:AskResult.self)
 }
 func queueNow(_ id:String) async throws -> SimpleResult { try await call("remote/queue/\(id)/now",method:"POST",body:[:],type:SimpleResult.self) }
 func queueDelete(_ id:String) async throws -> SimpleResult { try await call("remote/queue/\(id)",method:"DELETE",type:SimpleResult.self) }
 func queueResume(_ id:String) async throws -> SimpleResult { try await call("remote/queue/resume",method:"POST",body:["threadId":id],type:SimpleResult.self) }
 func clearPairing() { token=nil; hosts=[]; base=nil; session?.invalidateAndCancel(); session=nil; Keychain.delete() }
 func disconnect() { token=nil; Keychain.delete(); base=nil; session?.invalidateAndCancel(); session=nil }
 func streamEvents(onEvent:@escaping @Sendable (String) async -> Void) async {
  guard let b=try? await root(), let session else { return }
  var req=URLRequest(url:b.appendingPathComponent("remote/events")); req.setValue("Bearer \(token ?? "")",forHTTPHeaderField:"Authorization")
  do {
   let (bytes,response)=try await session.bytes(for:req)
   if (response as? HTTPURLResponse)?.statusCode == 401 { await unauthorized?(); return }
   guard (response as? HTTPURLResponse)?.statusCode == 200 else { return }
   for try await line in bytes.lines {
    if Task.isCancelled { return }
    if line.hasPrefix("data:") { let value=line.dropFirst(5).trimmingCharacters(in:.whitespaces); if !value.isEmpty { await onEvent(value) } }
   }
  } catch { }
 }
}
