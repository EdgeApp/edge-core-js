// Tests for the native iOS code. Run these with `npm run test.ios` on a Mac.

import Foundation

var failures = 0

func expectEqual(_ actual: [TimeInterval], _ expected: [TimeInterval], _ name: String) {
  if actual == expected {
    print("ok: \(name)")
  } else {
    failures += 1
    print("FAILED: \(name)\n  expected \(expected)\n  actual   \(actual)")
  }
}

/// Stands in for the WebView, with a clock that only moves when told to.
class FakeWebView {
  var uptime: TimeInterval = 1000
  var visits: TimeInterval = 0
  var delays: [TimeInterval] = []
  var timers: [DispatchWorkItem] = []

  lazy var scheduler = ReloadScheduler(
    visitPage: { [unowned self] in self.visitPage() },
    getUptime: { [unowned self] in self.uptime },
    schedule: { [unowned self] delay, visit in
      self.delays.append(delay)
      self.timers.append(visit)
    }
  )

  func visitPage() {
    visits += 1
    scheduler.pageStarted()
  }

  /// Fails the page after a while. Returns the delay before the next visit.
  func failPage(after lifetime: TimeInterval) -> TimeInterval {
    uptime += lifetime
    let oldCount = timers.count
    scheduler.pageFailed()
    if timers.count == oldCount { return 0 }
    uptime += delays.last!
    timers.last!.perform()
    return delays.last!
  }
}

func delays(lifetimes: [TimeInterval]) -> [TimeInterval] {
  let webView = FakeWebView()
  webView.visitPage()
  return lifetimes.map { webView.failPage(after: $0) }
}

/// Returns a WebView that is waiting to load its page again.
func makeWaitingWebView() -> FakeWebView {
  let webView = FakeWebView()
  webView.visitPage()
  for _ in 1...4 { webView.scheduler.pageFailed() }
  return webView
}

expectEqual(
  delays(lifetimes: Array(repeating: 1, count: 10)),
  [0, 0, 0, 1, 2, 4, 8, 16, 30, 30],
  "waits longer each time a page fails quickly"
)
expectEqual(
  delays(lifetimes: [1, 1, 1, 1, 10, 1, 1, 1, 1]),
  [0, 0, 0, 1, 0, 0, 0, 0, 1],
  "starts over once a page survives for ten seconds"
)
expectEqual(
  delays(lifetimes: Array(repeating: 9.9, count: 4)),
  [0, 0, 0, 1],
  "counts a page that fails just before ten seconds"
)

do {
  let webView = makeWaitingWebView()
  webView.scheduler.pageFailed()
  expectEqual(webView.delays, [1], "ignores more failures while waiting")
}

do {
  let webView = makeWaitingWebView()
  webView.visitPage()
  webView.timers[0].perform()
  expectEqual([webView.visits], [5], "cancels the wait if another load starts")
}

exit(failures == 0 ? 0 : 1)
