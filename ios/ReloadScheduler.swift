import Foundation

/// Decides when to load a failed page again.
/// The first few tries are immediate, but a page that keeps failing
/// waits longer each time, so it cannot drain the battery.
class ReloadScheduler {
  private let visitPage: () -> Void
  private let getUptime: () -> TimeInterval
  private let schedule: (TimeInterval, DispatchWorkItem) -> Void

  /// How many times in a row a page has failed soon after it started.
  private var quickFailures = 0
  private var lastVisit: TimeInterval = 0

  /// A page load that is waiting for its turn.
  private var pendingVisit: DispatchWorkItem?

  /// The clock and the timer are parameters so that the tests can replace them.
  init(
    visitPage: @escaping () -> Void,
    getUptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    schedule: @escaping (TimeInterval, DispatchWorkItem) -> Void = { delay, visit in
      DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: visit)
    }
  ) {
    self.visitPage = visitPage
    self.getUptime = getUptime
    self.schedule = schedule
  }

  /// Call this when a page starts loading, whatever the reason.
  func pageStarted() {
    pendingVisit?.cancel()
    pendingVisit = nil
    lastVisit = getUptime()
  }

  /// Call this when a page fails. Loads it again now or later.
  func pageFailed() {
    if pendingVisit != nil { return }

    quickFailures = getUptime() - lastVisit < 10 ? quickFailures + 1 : 0
    if quickFailures <= 3 { return visitPage() }

    let delay = min(pow(2, TimeInterval(quickFailures - 4)), 30)
    let visit = DispatchWorkItem { [weak self] in self?.visitPage() }
    pendingVisit = visit
    schedule(delay, visit)
  }
}
