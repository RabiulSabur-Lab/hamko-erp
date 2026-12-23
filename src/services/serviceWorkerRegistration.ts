import { toast } from "sonner";

export const ACTIVE_SW_CACHE_NAME = "hamko-erp-cache-v29-20261223";
export const APP_BUNDLE_VERSION = "v29-20261223";
const BUNDLE_VERSION_STORAGE_KEY = "hamko_erp_bundle_version";
const RELOAD_GUARD_SESSION_KEY = "hamko_sw_reloaded_version";
const CHUNK_RECOVERY_SESSION_KEY = "hamko_chunk_reload_at";
const SW_UPDATE_COOLDOWN_MS = 5 * 60 * 1000; // Debounce SW update probes to at most once per 5 minutes

/**
 * [PWA-01] Detects Vite/Rollup dynamic import & stale chunk load failures after a new Vercel deployment.
 */
export function isChunkLoadError(errLike: unknown): boolean {
  if (!errLike) return false;
  const msg = String(
    (errLike as any)?.message ||
      (errLike as any)?.reason?.message ||
      (typeof errLike === "string" ? errLike : ""),
  ).toLowerCase();
  const name = String((errLike as any)?.name || "").toLowerCase();
  return (
    name === "chunkloaderror" ||
    msg.includes("chunkloaderror") ||
    msg.includes("loading chunk") ||
    msg.includes("failed to fetch dynamically imported module") ||
    msg.includes("importing a module script failed") ||
    msg.includes("error loading dynamically imported module") ||
    msg.includes("unable to preload css")
  );
}

/**
 * [PWA-01] Automatically purges stale caches and performs a single guarded reload when a
 * stale deployment chunk fails to load (at most once per 60 seconds to prevent reload loops).
 */
export function attemptChunkLoadRecovery(errLike: unknown): boolean {
  if (typeof window === "undefined") return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  if (!isChunkLoadError(errLike)) return false;

  try {
    const lastAttemptAt = Number(window.sessionStorage?.getItem(CHUNK_RECOVERY_SESSION_KEY) || "0");
    if (Number.isFinite(lastAttemptAt) && Date.now() - lastAttemptAt < 60_000) {
      return false;
    }
    window.sessionStorage?.setItem(CHUNK_RECOVERY_SESSION_KEY, String(Date.now()));
  } catch {
    // ignore sessionStorage restrictions
  }

  console.warn("[PWA] Stale JS chunk detected after deployment; clearing cache & reloading cleanly...");
  try {
    if (typeof caches !== "undefined") {
      caches
        .keys()
        .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
        .catch(() => null)
        .finally(() => {
          window.location.reload();
        });
      return true;
    }
  } catch {
    // fallback directly to reload
  }
  window.location.reload();
  return true;
}

/**
 * Purges ALL outdated Cache Storage buckets on both Web/PWA browsers and Capacitor WebViews
 * whenever a newer app bundle version boots, without clearing auth tokens or offline data.
 */
export function purgeStaleWebViewAndBrowserCaches(): void {
  if (typeof window === "undefined") return;
  try {
    const prevVersion = window.localStorage?.getItem(BUNDLE_VERSION_STORAGE_KEY);
    const versionChanged = prevVersion !== APP_BUNDLE_VERSION;

    if (typeof caches !== "undefined") {
      caches
        .keys()
        .then((keys) => {
          return Promise.all(
            keys
              .filter((key) => key !== ACTIVE_SW_CACHE_NAME)
              .map((key) => {
                console.log("[CacheGuard] Purging outdated cache bucket:", key);
                return caches.delete(key);
              }),
          );
        })
        .catch(() => null);
    }

    if (versionChanged) {
      window.localStorage?.setItem(BUNDLE_VERSION_STORAGE_KEY, APP_BUNDLE_VERSION);
    }
  } catch (err) {
    console.warn("[CacheGuard] Boot cache purge notice:", err);
  }
}

/**
 * Registers the production service worker, configures aggressive update checks,
 * purges all legacy caches, and handles safe auto-reload for mobile/PWA browsers.
 */
export function registerServiceWorker(): void {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return;
  }

  // Avoid registering SW inside Capacitor native webviews where assets are local bundled files
  try {
    const isCapacitor = Boolean(
      (window as any).Capacitor?.isNativePlatform && (window as any).Capacitor.isNativePlatform(),
    );
    if (isCapacitor) return;
  } catch {
    // Safe fallback
  }

  const triggerSafeHardReload = (reason: string) => {
    try {
      const alreadyReloaded = window.sessionStorage?.getItem(RELOAD_GUARD_SESSION_KEY);
      if (alreadyReloaded === APP_BUNDLE_VERSION) return;
      window.sessionStorage?.setItem(RELOAD_GUARD_SESSION_KEY, APP_BUNDLE_VERSION);
    } catch {
      // Ignore sessionStorage restrictions
    }
    console.log(`[SW] ${reason}. Reloading page for fresh ${APP_BUNDLE_VERSION} bundle...`);
    window.location.reload();
  };

  window.addEventListener("load", async () => {
    try {
      // Wildcard purge of ALL non-current caches on load so stale desktop/mobile bundles never persist
      purgeStaleWebViewAndBrowserCaches();

      const registration = await navigator.serviceWorker.register("/sw.js?v=29", {
        scope: "/",
        updateViaCache: "none",
      });

      console.log("[SW] Registered with scope:", registration.scope);

      let userRequestedReload = false;
      let refreshing = false;
      let updateToastShown = false;

      const requestWorkerActivation = (worker: ServiceWorker) => {
        userRequestedReload = true;
        try {
          worker.postMessage({ type: "SKIP_WAITING" });
        } catch {
          // Fallback to reload directly if worker messaging fails
          triggerSafeHardReload("Manual update reload");
        }
      };

      const promptUserForUpdate = (worker: ServiceWorker) => {
        if (updateToastShown) return;
        updateToastShown = true;
        notifyNewVersionAvailable(worker, requestWorkerActivation);
      };

      // If an updated worker is already waiting from a previous visit, prompt cleanly instead of interrupting forms
      if (registration.waiting) {
        promptUserForUpdate(registration.waiting);
      }

      // 1. Check for updates on install and state change (NEVER force-reload mid-form!)
      registration.onupdatefound = () => {
        const installingWorker = registration.installing;
        if (!installingWorker) return;

        installingWorker.onstatechange = () => {
          if (installingWorker.state === "installed") {
            if (navigator.serviceWorker.controller) {
              console.log("[SW] New update installed and waiting for user confirmation.");
              promptUserForUpdate(installingWorker);
            }
          }
        };
      };

      // 2. Reload ONLY when the user explicitly confirmed the update toast
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (userRequestedReload && !refreshing) {
          refreshing = true;
          triggerSafeHardReload("User-confirmed service worker update");
        }
      });

      // 3. Debounced foreground/online update check (at most once every 5 minutes; no aggressive 60s interval)
      let lastUpdateCheckAt = Date.now();
      const checkForUpdate = () => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
        const now = Date.now();
        if (now - lastUpdateCheckAt < SW_UPDATE_COOLDOWN_MS) return;
        lastUpdateCheckAt = now;
        registration.update().catch((err) => {
          console.debug("[SW] Background update check notice:", err);
        });
      };

      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          checkForUpdate();
        }
      });
      window.addEventListener("online", checkForUpdate);
    } catch (err) {
      console.warn("[SW] Registration notice:", err);
    }
  });
}

function notifyNewVersionAvailable(
  worker: ServiceWorker,
  onActivate: (worker: ServiceWorker) => void,
): void {
  toast.info("A new version of Hamko ERP is available!", {
    description: "Save any active form, then tap Reload Now to apply the update.",
    duration: 20000,
    action: {
      label: "Reload Now",
      onClick: () => {
        onActivate(worker);
      },
    },
  });
}

