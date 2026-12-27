import Foundation
import CryptoKit
import Security

struct PairingLink {
 let name: String; let hosts: [String]; let port: Int; let pin: String; let code: String
 static func parse(_ url: URL) throws -> PairingLink {
  guard url.scheme == "rinforzo", url.host == "pair", let c = URLComponents(url:url, resolvingAgainstBaseURL:false) else { throw APIError(error:"Not a rinforzo://pair link.") }
  let q = Dictionary(c.queryItems?.map { ($0.name, $0.value ?? "") } ?? [], uniquingKeysWith: { first, _ in first })
  guard q["v"] == "1" else { throw APIError(error:"This pairing link needs a newer app.") }
  let hosts = (q["hosts"] ?? "").split(separator:",").map(String.init)
  guard !hosts.isEmpty, let port = Int(q["port"] ?? ""), (1...65535).contains(port), let pin = q["pin"], pin.count == 64, pin.allSatisfy({$0.isHexDigit}), let code = q["code"], code.count == 32, code.allSatisfy({$0.isHexDigit}) else { throw APIError(error:"The pairing link is incomplete or invalid.") }
  return PairingLink(name:q["name"] ?? "Mac", hosts:hosts, port:port, pin:pin.lowercased(), code:code.lowercased())
 }
}
final class PinnedDelegate: NSObject, URLSessionDelegate {
 let pin: String
 init(pin:String) { self.pin = pin.lowercased() }
 func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
  guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = challenge.protectionSpace.serverTrust, let cert = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first else { completionHandler(.cancelAuthenticationChallenge,nil); return }
  let hash = SHA256.hash(data: SecCertificateCopyData(cert) as Data).map { String(format:"%02x",$0) }.joined()
  guard hash == pin else { completionHandler(.cancelAuthenticationChallenge,nil); return }
  completionHandler(.useCredential, URLCredential(trust:trust))
 }
}
enum Keychain {
 static let service = "com.rinforzo.phone"
 static func load() -> String? {
  let q:[String:Any] = [kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:service,kSecAttrAccount as String:"token",kSecReturnData as String:true,kSecMatchLimit as String:kSecMatchLimitOne]
  var item:CFTypeRef?; guard SecItemCopyMatching(q as CFDictionary,&item) == errSecSuccess, let data=item as? Data else { return nil }; return String(data:data,encoding:.utf8)
 }
 @discardableResult static func save(_ token:String) -> Bool {
  let q:[String:Any] = [kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:service,kSecAttrAccount as String:"token"]
  SecItemDelete(q as CFDictionary)
  var add=q; add[kSecAttrAccessible as String]=kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly; add[kSecValueData as String]=Data(token.utf8)
  return SecItemAdd(add as CFDictionary,nil) == errSecSuccess
 }
 static func delete() { SecItemDelete([kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:service,kSecAttrAccount as String:"token"] as CFDictionary) }
}
