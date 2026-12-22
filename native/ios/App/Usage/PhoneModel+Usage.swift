import Foundation
import LatchNativeCore

extension PhoneModel {
    /** The Host keeps the record 用量 reads; without it the sheet shows 额度 alone, as the desktop does. */
    var usageOffered: Bool { snapshot["catalog"]["features"]["modelUsage"].bool }

    /**
     * Looking at 额度 asks the Host to read the limits again. It needs `run` and an open window, and is skipped silently
     * without them: what the Host reads arrives with the catalog, so nothing waits on the answer.
     */
    func refreshQuota(retry: Bool = false) async {
        #if LATCH_SCREENS
        if staged { return }
        #endif
        guard canRun, hasContentWindow, let workspace, let transport = installedTransport, transport.valid else { return }
        try? await workspace.refreshQuota(retry: retry)
    }

    func cachedUsage(period: String, group: String) -> PhoneUsageSummary? {
        windowCache.usage(period: period, group: group, key: currentWindowKey)
    }

    /** Pre-warms default 30d usage silently in the background once per verified window so opening 用量 renders in 0ms. */
    func warmDefaultUsageIfNeeded(lease: BodyLease) {
        #if LATCH_SCREENS
        if staged { return }
        #endif
        guard usageOffered, connected, transportReady, hasContentWindow, lease.valid,
              usageWarmupLease?.sameWindow(as: lease) != true else { return }
        usageWarmupLease = lease
        let current = generation
        let delay = relayCoverBackoff(minimum: .milliseconds(450))
        Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled, self.generation == current,
                  self.connected, self.transportReady, self.hasContentWindow,
                  self.bodyLease?.sameWindow(as: lease) == true, lease.valid,
                  self.cachedUsage(period: "30", group: "harness") == nil else { return }
            await BackgroundStreamGate.shared.acquire()
            defer { Task { await BackgroundStreamGate.shared.release() } }
            guard !Task.isCancelled, self.generation == current,
                  self.bodyLease?.sameWindow(as: lease) == true, lease.valid else { return }
            _ = try? await self.readUsage(period: "30", group: "harness")
        }
    }

    /** One read of 用量 inside the open window; a late answer from another connection or window is dropped. */
    func readUsage(period: String, group: String) async throws -> PhoneUsageSummary {
        let value: NativeJSON
        #if LATCH_SCREENS
        if staged {
            value = try ScreensStage.usage(period: period, group: group)
            guard let summary = PhoneUsage.summary(value, catalog: snapshot["catalog"]) else { throw NativeFailure.invalidRecord }
            return summary
        }
        #endif
        guard let workspace, let transport = installedTransport, transport.valid else { throw NativeFailure.unavailable }
        guard hasContentWindow, let lease = bodyLease else { throw NativeFailure.expired }
        let current = generation
        value = try await workspace.usageSummary(period: period, group: group)
        guard current == generation, installedTransport === transport, transport.valid, bodyLease?.sameWindow(as: lease) == true,
              !Task.isCancelled else { throw CancellationError() }
        guard let summary = PhoneUsage.summary(value, catalog: snapshot["catalog"]) else { throw NativeFailure.invalidRecord }
        windowCache.storeUsage(summary, period: period, group: group, key: currentWindowKey)
        return summary
    }

    /** 「查看用量」: opens the content window only because the person asked. */
    func openUsageWindow() async {
        do { try await ensureVerified() } catch {
            guard !(error is CancellationError), (error as? NativeFailure) != .declined, !wentAway(error) else { return }
            report(error, retry: { @MainActor [weak self] in await self?.openUsageWindow() })
        }
    }
}
