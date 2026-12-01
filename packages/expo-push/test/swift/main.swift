// Test driver for ios/EmberNotificationService/EmberPushCrypto.swift on macOS (test/swift.test.ts builds and runs it):
// reads { "keys": <stored key JSON string>, "cases": [{ "userInfo": {...}, "now"?, "maxAgeSec"?, "skewSec"? }] } and
// prints one JSON result per case. With `now`, the opened content must also pass `isFresh` (the NSE's check).
import Foundation

let input = try! JSONSerialization.jsonObject(with: try! Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))) as! [String: Any]
// `settings`: [{ "plist": "<integer>300</integer>", "min": 1 }]: each value read from a real property list, as the NSE
// reads its Info.plist, through `intSetting`; prints the results (null: the default applies).
if let settings = input["settings"] as? [[String: Any]] {
  let out: [Any] = settings.map { c in
    let xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>v</key>\(c["plist"] as! String)</dict></plist>"
    let dict = try! PropertyListSerialization.propertyList(from: xml.data(using: .utf8)!, format: nil) as! [String: Any]
    return EmberPushCrypto.intSetting(dict["v"], min: c["min"] as? Int ?? 0).map { $0 as Any } ?? NSNull()
  }
  print(String(data: try! JSONSerialization.data(withJSONObject: out), encoding: .utf8)!)
  exit(0)
}
let keys = EmberPushCrypto.parseKeys((input["keys"] as! String).data(using: .utf8)!)
var results: [[String: Any]] = []
for c in input["cases"] as! [[String: Any]] {
  let userInfo = c["userInfo"] as! [String: Any]
  guard let envelope = EmberPushCrypto.envelope(in: userInfo) else {
    results.append(["error": "noEnvelope"])
    continue
  }
  do {
    let o = try EmberPushCrypto.open(envelope: envelope, keys: keys)
    if let now = c["now"] as? Int {
      let maxAge = c["maxAgeSec"] as? Int ?? 300
      let skew = c["skewSec"] as? Int ?? 60
      guard EmberPushCrypto.isFresh(o, maxAgeSec: maxAge, skewSec: skew, now: now) else { throw EmberPushError.staleContent }
    }
    var r: [String: Any] = ["iat": o.iat]
    if let t = o.title { r["title"] = t }
    if let s = o.subtitle { r["subtitle"] = s }
    if let b = o.body { r["body"] = b }
    if let d = o.data { r["data"] = d }
    if let pub = keys.first?.publicKey { r["keyId"] = EmberPushCrypto.keyId(pub) }
    results.append(r)
  } catch {
    results.append(["error": String(describing: error)])
  }
}
print(String(data: try! JSONSerialization.data(withJSONObject: results, options: [.sortedKeys]), encoding: .utf8)!)
