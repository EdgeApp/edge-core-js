import Foundation

// Prints each body the way `EdgeNative.swift` sends it over the bridge.
let bodies: [Data?] = [
  nil,
  Data(),
  Data("Café".utf8),
  Data([0x43, 0x61, 0x66, 0xe9]),
]
for data in bodies {
  let body = ResponseBody(data)
  print("\(body.isBase64) \(body.text)")
}
