import Foundation

/// Native module that exports constants for edge-core-js.
/// Accessible via NativeModules.EdgeCoreModule.getConstants() in JavaScript.
@objc(EdgeCoreModule)
class EdgeCoreModule: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool { return false }

  @objc func constantsToExport() -> [AnyHashable: Any]! {
    // Derive the app root URI using the same two-level Bundle lookup that
    // plugin native modules use: find a .bundle resource, create a sub-Bundle,
    // then call url(forResource:) on the sub-Bundle. This produces file:// URLs
    // without /private, matching the plugin sourceUri values.
    var rootBaseUri = Bundle.main.bundleURL.absoluteString
    if let bundleUrl = Bundle.main.url(forResource: "edge-core-js", withExtension: "bundle"),
      let bundle = Bundle(url: bundleUrl),
      let coreUrl = bundle.url(forResource: "edge-core", withExtension: "js")
    {
      // Go up two levels: edge-core.js -> edge-core-js.bundle/ -> Edge.app/
      rootBaseUri = coreUrl
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .absoluteString
    }
    return [
      "bundleBaseUri": BUNDLE_BASE_URI,
      "rootBaseUri": rootBaseUri,
    ]
  }

  /// Damages the account databases, in builds made for tests. All others reject.
  @objc(damageAccountDatabases:resolver:rejecter:)
  func damageAccountDatabases(
    _ mode: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    #if EDGE_CORE_TESTING
      do {
        resolve(try DatabaseDamage.run(mode))
      } catch {
        reject("EdgeCoreModule", error.localizedDescription, error)
      }
    #else
      reject("EdgeCoreModule", "Database damage is not in this build", nil)
    #endif
  }
}

#if EDGE_CORE_TESTING
  /// Damages the account databases on this device, for tests.
  /// An app's own test builds set this flag. The podspec never does.
  private enum DatabaseDamage {
    static let marker = Data(
      "EDGE-CORE-TEST-DAMAGED-DATABASE-THIS-FILE-WAS-DAMAGED-BY-A-TEST!".utf8)

    /// Returns how many account databases there are, and how many of them hold the marker.
    static func run(_ mode: String) throws -> [String: Int] {
      guard ["header", "pages", "check"].contains(mode) else {
        throw failure("Unknown database damage: \(mode)")
      }

      let files = try listAccountDatabases()
      if mode != "check" {
        // Check them all first, so a refusal leaves every file alone:
        for file in files where fileSize(file.path + "-wal") > 0 {
          throw failure("An account database is still open")
        }
        for file in files {
          var data = try Data(contentsOf: file)
          if mode == "header" {
            overwrite(&data, 0..<min(4096, data.count))
          } else if data.count > 4096 {
            overwrite(&data, 4096..<data.count)
          }
          try data.write(to: file)
        }
      }

      var marked = 0
      for file in files {
        let data = try Data(contentsOf: file)
        if hasMarker(data, 0) || hasMarker(data, 4096) { marked += 1 }
      }
      return ["files": files.count, "marked": marked]
    }

    /// Skips the files every account shares, and the ones that only last one login or sweep.
    static func listAccountDatabases() throws -> [URL] {
      let paths = NSSearchPathForDirectoriesInDomains(
        .documentDirectory, .userDomainMask, true)
      let folder = URL(fileURLWithPath: paths[0]).appendingPathComponent("databases")
      guard FileManager.default.fileExists(atPath: folder.path) else { return [] }
      let files = try FileManager.default.contentsOfDirectory(
        at: folder, includingPropertiesForKeys: nil)
      return files.filter { file in
        let name = file.lastPathComponent
        return name.hasSuffix(".db") && name != "rates.db" && name != "plugins.db"
          && !name.contains("-temporary") && !name.hasPrefix("scratch-")
      }
    }

    static func fileSize(_ path: String) -> Int {
      let attributes = try? FileManager.default.attributesOfItem(atPath: path)
      return (attributes?[.size] as? NSNumber)?.intValue ?? 0
    }

    /// Repeats the marker over a range, without changing the length.
    static func overwrite(_ data: inout Data, _ range: Range<Int>) {
      var fill = Data()
      while fill.count < range.count { fill.append(marker) }
      data.replaceSubrange(range, with: fill.prefix(range.count))
    }

    static func hasMarker(_ data: Data, _ offset: Int) -> Bool {
      let end = offset + marker.count
      return data.count >= end && data.subdata(in: offset..<end) == marker
    }

    static func failure(_ message: String) -> NSError {
      return NSError(
        domain: "EdgeCoreModule", code: 1,
        userInfo: [NSLocalizedDescriptionKey: message])
    }
  }
#endif
