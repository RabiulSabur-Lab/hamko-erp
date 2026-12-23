import { useEffect, useRef } from "react";
import { pullFreshCloudStateToLocalStore } from "@/utils/cloudSync";
import { isRealtimeConnected } from "@/services/realtimeSync";

/**
 * Automatically triggers a Cloud-First data refresh when:
 * 1. The mobile app/tab becomes visible again (visibilitychange)
 * 2. The window gains focus or restores from BFCache (focus / pageshow)
 * 3. Native Capacitor app resumes from background (resume)
 * 4. The device regains internet connectivity (online)
 * 5. A Realtime CDC patch or cloud sync completes
 *
 * PERF-02: Avoids 18-table pull storms on every focus/CDC event by skipping full cloud
 * pulls when Realtime WebSockets are actively connected and recently synced, and by
 * supporting optional `watchTables` filtering for scoped CDC notifications.
 */
export function useAutoSync(
  onSync: () => void | Promise<void>,
  enabled = true,
  debounceMs = 5000,
  pollIntervalMs = 0, // Disabled periodic polling loop by default; Realtime CDC handles live updates
  watchTables?: readonly string[],
) {
  const lastSyncRef = useRef<number>(0);
  const lastFullPullRef = useRef<number>(0);
  const inFlightRef = useRef<boolean>(false);
  const pendingTrailingRef = useRef<boolean>(false);
  const onSyncRef = useRef(onSync);
  onSyncRef.current = onSync;
  const watchTablesRef = useRef(watchTables);
  watchTablesRef.current = watchTables;

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let eventDebounceTimer: ReturnType<typeof setTimeout> | null = null;

    const runSequentially = async (forceCloudPull: boolean) => {
      if (!active) return;
      if (inFlightRef.current) {
        pendingTrailingRef.current = true;
        return;
      }
      inFlightRef.current = true;
      try {
        if (forceCloudPull) {
          const now = Date.now();
          // PERF-02: If Realtime is healthy & connected, throttle full 18-table focus pulls to at most once every 60s
          const minFullPullGap = isRealtimeConnected() ? 60_000 : 10_000;
          if (now - lastFullPullRef.current >= minFullPullGap) {
            lastFullPullRef.current = now;
            await pullFreshCloudStateToLocalStore({ force: false, silent: true }).catch(() => {});
          }
        }
        if (!active) return;
        await Promise.resolve(onSyncRef.current()).catch((e) => {
          console.warn("AutoSync callback warning:", e);
        });
      } finally {
        inFlightRef.current = false;
        if (pendingTrailingRef.current && active) {
          pendingTrailingRef.current = false;
          setTimeout(() => {
            if (active) void runSequentially(false);
          }, 450);
        }
      }
    };

    const triggerSync = (forceCloudPull = false) => {
      const now = Date.now();
      if (now - lastSyncRef.current > debounceMs) {
        lastSyncRef.current = now;
        void runSequentially(forceCloudPull);
      }
    };

    // Periodic state convergence polling loop (disabled by default; runs only if explicitly configured >= 60s and Realtime disconnected)
    let intervalId: ReturnType<typeof setInterval> | null = null;
    if (pollIntervalMs >= 60000) {
      intervalId = setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
        if (isRealtimeConnected()) return;
        triggerSync(true);
      }, pollIntervalMs);
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerSync(!isRealtimeConnected());
      }
    };

    const handleFocus = () => {
      triggerSync(!isRealtimeConnected());
    };

    const handlePageShow = () => {
      triggerSync(!isRealtimeConnected());
    };

    const handleResume = () => {
      triggerSync(true);
    };

    const handleOnline = () => {
      lastFullPullRef.current = 0;
      triggerSync(true);
    };

    const handleGlobalCloudUpdate = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const eventType = String(detail?.type || "");

      if (eventType === "realtime_cdc" || eventType === "scoped_pull_completed") {
        const watched = watchTablesRef.current;
        if (watched && watched.length > 0) {
          const changedTables: string[] = [];
          if (typeof detail?.table === "string") changedTables.push(detail.table);
          if (Array.isArray(detail?.tables)) {
            for (const t of detail.tables) {
              if (typeof t === "string") changedTables.push(t);
            }
          }
          if (Array.isArray(detail?.updatedTables)) {
            for (const t of detail.updatedTables) {
              if (typeof t === "string") changedTables.push(t);
            }
          }
          if (changedTables.length > 0 && !changedTables.some((t) => watched.includes(t))) {
            return;
          }
        }
      }

      // Debounce reactive UI refresh on cloud pulls, scoped CDC patches, live syncs, and remote broadcasts
      if (
        eventType === "cloud_pull_completed" ||
        eventType === "scoped_pull_completed" ||
        eventType === "cloud_sync_completed" ||
        eventType === "live_sync_forced" ||
        eventType === "realtime_cdc" ||
        (eventType === "erp_mutation" && detail?.fromRemoteBroadcast === true)
      ) {
        if (eventDebounceTimer) clearTimeout(eventDebounceTimer);
        eventDebounceTimer = setTimeout(() => {
          eventDebounceTimer = null;
          if (!active) return;
          lastSyncRef.current = Date.now();
          void runSequentially(false);
        }, 450);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    document.addEventListener("resume", handleResume as EventListener);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("resume", handleResume as EventListener);
    window.addEventListener("online", handleOnline);
    window.addEventListener("sales_erp_storage_update", handleGlobalCloudUpdate);

    return () => {
      active = false;
      if (intervalId) clearInterval(intervalId);
      if (eventDebounceTimer) clearTimeout(eventDebounceTimer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      document.removeEventListener("resume", handleResume as EventListener);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("resume", handleResume as EventListener);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("sales_erp_storage_update", handleGlobalCloudUpdate);
    };
  }, [enabled, debounceMs, pollIntervalMs]);
}
