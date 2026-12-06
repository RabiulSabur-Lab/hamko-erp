import { useEffect, useRef } from "react";
import { pullFreshCloudStateToLocalStore } from "@/utils/cloudSync";

/**
 * Automatically triggers a Cloud-First data refresh when:
 * 1. Periodic background state convergence polling loop fires (every 7s)
 * 2. The mobile app/tab becomes visible again (visibilitychange)
 * 3. The window gains focus or restores from BFCache (focus / pageshow)
 * 4. Native Capacitor app resumes from background (resume)
 * 5. The device regains internet connectivity (online)
 */
export function useAutoSync(
  onSync: () => void | Promise<void>,
  enabled = true,
  debounceMs = 5000,
  pollIntervalMs = 0, // Disabled periodic polling loop to prevent Supabase Disk IO exhaustion; real-time CDC handles live updates
) {
  const lastSyncRef = useRef<number>(0);
  const inFlightRef = useRef<boolean>(false);
  const pendingTrailingRef = useRef<boolean>(false);
  const onSyncRef = useRef(onSync);
  onSyncRef.current = onSync;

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
          await pullFreshCloudStateToLocalStore({ force: false, silent: true }).catch(() => {});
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

    // Periodic state convergence polling loop (disabled by default; runs only if explicitly configured >= 60s)
    let intervalId: ReturnType<typeof setInterval> | null = null;
    if (pollIntervalMs >= 60000) {
      intervalId = setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
        triggerSync(true);
      }, pollIntervalMs);
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerSync(true);
      }
    };

    const handleFocus = () => {
      triggerSync(true);
    };

    const handlePageShow = () => {
      triggerSync(true);
    };

    const handleResume = () => {
      triggerSync(true);
    };

    const handleOnline = () => {
      triggerSync(true);
    };

    const handleGlobalCloudUpdate = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const eventType = String(detail?.type || "");
      // Debounce reactive UI refresh on cloud pulls, live syncs, remote broadcasts, and Realtime CDC patches
      if (
        eventType === "cloud_pull_completed" ||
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
