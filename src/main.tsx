import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Capacitor } from "@capacitor/core";
import { CapacitorUpdater } from "@capgo/capacitor-updater";
import { Toaster } from "sonner";
import "./styles.css";
import "./styles/apk-skin.css";
import { AuthProvider } from "./lib/auth";
import { UsersProvider } from "./context/UsersContext";
import { ThemeProvider, useTheme } from "./lib/theme";
import { I18nProvider } from "./lib/i18n";
import { RouterProvider } from "./router";
import { App } from "./App";
import { cleanupLocalStorage } from "./lib/storageManager";
import { ErrorBoundary } from "./components/ErrorBoundary";
import {
  purgeStaleWebViewAndBrowserCaches,
  registerServiceWorker,
  attemptChunkLoadRecovery,
} from "./services/serviceWorkerRegistration";

// Non-visible technical developer metadata
const APP_DEVELOPER_META = Object.freeze({
  app: "Hamko ERP",
  developer: "Rabiul Sabur",
  developerBn: "রবিউল সবুর",
});

// Run lightweight storage cleanup & WebView/PWA cache purge on boot
if (typeof window !== "undefined") {
  try {
    Object.defineProperty(window, "__HAMKO_ERP_META__", {
      value: APP_DEVELOPER_META,
      writable: false,
      configurable: false,
      enumerable: false,
    });
    console.info("Hamko ERP — Developed by Rabiul Sabur (রবিউল সবুর)");
  } catch {
    // Ignore if already defined
  }

  // [PWA-01] Automatic guarded recovery when Vite preload fails on stale chunks after a fresh deployment
  window.addEventListener("vite:preloadError", (event: any) => {
    if (attemptChunkLoadRecovery(event?.payload || new Error("ChunkLoadError: vite preload failed"))) {
      event?.preventDefault?.();
    }
  });

  // Global safety net for unhandled async promise rejections
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    if (attemptChunkLoadRecovery(reason)) {
      event.preventDefault();
      return;
    }
    const msg = reason instanceof Error ? reason.message : String(reason || "Unknown async error");
    console.error("[ERP] Unhandled promise rejection:", msg, reason);
  });

  try {
    purgeStaleWebViewAndBrowserCaches();
    cleanupLocalStorage();
    registerServiceWorker();
  } catch (e) {
    console.warn("[app] Auto cleanup error:", e);
  }

  // Scope mobile APK-only visual skin strictly to native Capacitor builds (desktop/web untouched)
  try {
    if (Capacitor.isNativePlatform()) {
      document.documentElement.classList.add("apk-native-ui");
    }
  } catch {
    // Ignore platform check error
  }

  // Notify Capgo updater that the app initialized successfully
  try {
    if (Capacitor.isNativePlatform()) {
      CapacitorUpdater.notifyAppReady().catch((err) => {
        console.warn("[Capgo] notifyAppReady notice:", err);
      });
    }
  } catch (err) {
    console.warn("[Capgo] Initialization notice:", err);
  }
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30000, refetchOnWindowFocus: false } },
});

function ThemedToaster() {
  const { theme } = useTheme();
  return <Toaster theme={theme} position="top-right" richColors closeButton />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary name="Root">
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <UsersProvider>
            <ThemeProvider>
              <I18nProvider>
                <RouterProvider>
                  <App />
                  <ThemedToaster />
                </RouterProvider>
              </I18nProvider>
            </ThemeProvider>
          </UsersProvider>
        </AuthProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
