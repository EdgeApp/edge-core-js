import Foundation

/// The body of an HTTP reply, in the form the JavaScript side reads.
struct ResponseBody {
  let text: String
  let isBase64: Bool

  /// The data is missing when the server sent no body, which is an empty one.
  init(_ data: Data?) {
    let data = data ?? Data()
    if let text = String(bytes: data, encoding: .utf8) {
      self.text = text
      isBase64 = false
    } else {
      text = data.base64EncodedString()
      isBase64 = true
    }
  }
}
