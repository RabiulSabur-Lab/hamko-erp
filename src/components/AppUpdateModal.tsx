import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import {
  Download,
  Sparkles,
  AlertTriangle,
  Smartphone,
  ExternalLink,
  LogOut,
  X,
  CheckCircle2,
  RefreshCw,
  Loader2,
  ShieldAlert,
  Settings,
  PackageCheck,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { pushBackButtonModalHandler } from "@/components/ui/dialog";
import { useI18n } from "@/lib/i18n";
import {
  type AppUpdateCheckResult,
  type ApkDownloadProgress,
  downloadAndInstallNativeApk,
  cancelNativeApkDownload,
  requestUnknownSourcesAndInstall,
  retryInstallNativeApk,
  getPendingDownloadedApk,
  dismissAppUpdatePrompt,
  formatDownloadBytes,
  triggerApkDownload,
  exitMobileApp,
} from "@/services/appUpdateService";

interface AppUpdateModalProps {
  open: boolean;
  updateInfo: AppUpdateCheckResult | null;
  onClose: () => void;
}

type UpdatePhase =
  | "idle"
  | "downloading"
  | "needs_permission"
  | "installing"
  | "fallback_browser";

const INITIAL_PROGRESS: ApkDownloadProgress = {
  percent: 0,
  downloadedBytes: 0,
  totalBytes: -1,
  indeterminate: true,
};

export function AppUpdateModal({ open, updateInfo, onClose }: AppUpdateModalProps) {
  const { lang } = useI18n();
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [progress, setProgress] = useState<ApkDownloadProgress>(INITIAL_PROGRESS);
  const [downloadedFilePath, setDownloadedFilePath] = useState<string | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const settingsOpeningRef = useRef(false);
  const mountedRef = useRef(true);

  const isForced = Boolean(updateInfo?.isForced);
  const metadata = updateInfo?.metadata;
  const isDownloading = phase === "downloading";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setPhase("idle");
      setProgress(INITIAL_PROGRESS);
      setDownloadedFilePath(null);
      setFallbackNotice(null);
      settingsOpeningRef.current = false;
      return;
    }

    if (isForced || isDownloading) {
      document.body.style.overflow = "hidden";
      return () => {
        document.body.style.overflow = "";
      };
    }

    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isForced && !isDownloading) {
        onClose();
      }
    };
    const unregisterBack = pushBackButtonModalHandler(() => {
      if (!isForced && !isDownloading) onClose();
    });
    window.addEventListener("keydown", handler);
    document.body.style.overflow = "hidden";
    return () => {
      unregisterBack();
      window.removeEventListener("keydown", handler);
      document.body.style.overflow = "";
    };
  }, [open, isForced, isDownloading, onClose]);

  // If the APK was already downloaded before returning from Settings / OS restart, detect it cleanly
  useEffect(() => {
    if (!open || !updateInfo?.hasUpdate || !Capacitor.isNativePlatform()) return;
    let active = true;
    void getPendingDownloadedApk(updateInfo.latestVersion, updateInfo.latestVersionCode).then(
      (cachedPath) => {
        if (!active || !mountedRef.current || !cachedPath) return;
        setDownloadedFilePath(cachedPath);
      },
    );
    return () => {
      active = false;
    };
  }, [open, updateInfo?.hasUpdate, updateInfo?.latestVersion, updateInfo?.latestVersionCode]);

  // Auto-resume native APK installation if user enabled "Install unknown apps" and returned to foreground
  useEffect(() => {
    if (
      !open ||
      phase !== "needs_permission" ||
      !downloadedFilePath ||
      !metadata ||
      !Capacitor.isNativePlatform()
    ) {
      return;
    }

    let listenerHandle: { remove: () => Promise<void> } | null = null;
    let active = true;

    CapacitorApp.addListener("appStateChange", (state) => {
      if (!active || !state.isActive || settingsOpeningRef.current) return;
      void retryInstallNativeApk(downloadedFilePath, metadata.apkUrl).then((outcome) => {
        if (!active || !mountedRef.current) return;
        if (outcome.status === "installing") {
          setPhase("installing");
        } else if (outcome.status === "fallback_browser") {
          setFallbackNotice(outcome.reason || null);
          setPhase("fallback_browser");
        }
      });
    })
      .then((handle) => {
        if (!active) {
          void handle.remove();
          return;
        }
        listenerHandle = handle;
      })
      .catch(() => null);

    return () => {
      active = false;
      if (listenerHandle) {
        void listenerHandle.remove();
      }
    };
  }, [open, phase, downloadedFilePath, metadata]);

  // APK updates are strictly targeted at native Capacitor Android/iOS builds
  if (!open || !updateInfo || !updateInfo.hasUpdate || !metadata || !Capacitor.isNativePlatform()) {
    return null;
  }

  const isNative = Capacitor.isNativePlatform();

  const handleUpdateAction = async () => {
    if (!isNative) {
      if (typeof window !== "undefined") {
        if ("serviceWorker" in navigator) {
          navigator.serviceWorker.getRegistrations().then((regs) => {
            regs.forEach((r) => r.unregister());
          });
          if (typeof caches !== "undefined") {
            caches.keys().then((keys) => keys.forEach((k) => caches.delete(k)));
          }
        }
        window.location.reload();
      }
      return;
    }

    if (isDownloading) return;

    // If user is in permission-needed state, open Android Settings directly
    if (phase === "needs_permission" && downloadedFilePath) {
      await handleOpenPermissionSettings();
      return;
    }

    // If APK is already downloaded & waiting for install dialog re-open
    if (phase === "installing" && downloadedFilePath) {
      const outcome = await retryInstallNativeApk(downloadedFilePath, metadata.apkUrl);
      if (!mountedRef.current) return;
      if (outcome.status === "needs_permission") {
        setPhase("needs_permission");
      } else if (outcome.status === "fallback_browser") {
        setFallbackNotice(outcome.reason || null);
        setPhase("fallback_browser");
      }
      return;
    }

    setFallbackNotice(null);
    setProgress(INITIAL_PROGRESS);
    setPhase("downloading");

    const outcome = await downloadAndInstallNativeApk(metadata.apkUrl, {
      version: updateInfo.latestVersion,
      versionCode: updateInfo.latestVersionCode,
      onProgress: (nextProgress) => {
        if (!mountedRef.current) return;
        setProgress(nextProgress);
      },
    });

    if (!mountedRef.current) return;

    if (outcome.status === "installing") {
      setDownloadedFilePath(outcome.filePath);
      setProgress((prev) => ({ ...prev, percent: 100, indeterminate: false }));
      setPhase("installing");
    } else if (outcome.status === "needs_permission") {
      setDownloadedFilePath(outcome.filePath);
      setProgress((prev) => ({ ...prev, percent: 100, indeterminate: false }));
      setPhase("needs_permission");
    } else if (outcome.status === "cancelled") {
      setPhase("idle");
      setProgress(INITIAL_PROGRESS);
    } else if (outcome.status === "fallback_browser") {
      setFallbackNotice(outcome.reason || null);
      setPhase("fallback_browser");
    }
  };

  const handleOpenPermissionSettings = async () => {
    if (!downloadedFilePath) return;
    settingsOpeningRef.current = true;
    try {
      const outcome = await requestUnknownSourcesAndInstall(downloadedFilePath, metadata.apkUrl);
      if (!mountedRef.current) return;
      if (outcome.status === "installing") {
        setPhase("installing");
      } else if (outcome.status === "needs_permission") {
        setPhase("needs_permission");
      } else if (outcome.status === "fallback_browser") {
        setFallbackNotice(outcome.reason || null);
        setPhase("fallback_browser");
      }
    } finally {
      settingsOpeningRef.current = false;
    }
  };

  const handleCancelDownload = async () => {
    await cancelNativeApkDownload();
    if (!mountedRef.current) return;
    setPhase("idle");
    setProgress(INITIAL_PROGRESS);
  };

  const handleBrowserFallback = () => {
    setFallbackNotice(null);
    setPhase("fallback_browser");
    triggerApkDownload(metadata.apkUrl);
  };

  const handleDismiss = () => {
    if (isForced || isDownloading) return;
    dismissAppUpdatePrompt(updateInfo.latestVersion, updateInfo.latestVersionCode);
    onClose();
  };

  const handleExit = async () => {
    await exitMobileApp();
  };

  const releaseNotesList = (metadata.releaseNotes || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const progressSizeLabel =
    progress.totalBytes > 0
      ? `${formatDownloadBytes(progress.downloadedBytes)} / ${formatDownloadBytes(progress.totalBytes)}`
      : progress.downloadedBytes > 0
      ? `${formatDownloadBytes(progress.downloadedBytes)}`
      : lang === "bn"
      ? "সার্ভারের সাথে সংযোগ হচ্ছে..."
      : "Connecting to release server...";

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 print:hidden animate-in fade-in duration-200">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={isForced || isDownloading ? undefined : handleDismiss}
      />

      {/* Modal Dialog Card */}
      <div
        role="dialog"
        aria-modal="true"
        className="relative z-50 w-full max-w-md rounded-2xl border bg-card p-6 shadow-2xl overflow-hidden animate-in zoom-in-95 duration-200"
      >
        {/* Close Button (Hidden if Forced or Actively Downloading) */}
        {!isForced && !isDownloading && (
          <button
            type="button"
            onClick={handleDismiss}
            className="absolute right-4 top-4 rounded-full p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
            aria-label="Close"
          >
            <X className="h-5 w-5" />
          </button>
        )}

        {/* Header Icon & Title */}
        <div className="flex items-center gap-3.5 mb-4">
          <div
            className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-xl ${
              isForced
                ? "bg-rose-500/10 text-rose-600 dark:bg-rose-950/30 dark:text-rose-400"
                : "bg-primary/10 text-primary"
            }`}
          >
            {isForced ? <AlertTriangle className="h-6 w-6" /> : <Smartphone className="h-6 w-6" />}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-bold leading-tight">
                {isForced
                  ? lang === "bn"
                    ? "জরুরি সিস্টেম আপডেট প্রয়োজন"
                    : "Mandatory Update Required"
                  : lang === "bn"
                  ? "নতুন আপডেট পাওয়া গেছে"
                  : "New Update Available"}
              </h2>
              {isForced && (
                <Badge variant="destructive" className="text-[10px] uppercase font-bold tracking-wider px-1.5 py-0">
                  Required
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground mt-0.5">
              Hamko ERP Mobile App
            </p>
          </div>
        </div>

        {/* Version Badges */}
        <div className="flex items-center justify-between rounded-xl bg-muted/60 p-3 mb-4 text-xs">
          <div className="flex flex-col">
            <span className="text-[11px] text-muted-foreground">
              {lang === "bn" ? "বর্তমান ভার্সন" : "Current Version"}
            </span>
            <span className="font-mono font-semibold text-foreground">
              v{updateInfo.currentVersion} ({lang === "bn" ? "বিল্ড" : "Build"} #{updateInfo.currentBuild})
            </span>
          </div>

          <div className="flex items-center gap-1.5 text-primary font-bold">
            <Sparkles className="h-4 w-4 shrink-0 text-amber-500 animate-pulse" />
            <span className="text-muted-foreground">→</span>
            <span className="font-mono bg-primary/15 text-primary px-2 py-0.5 rounded-md text-xs">
              v{updateInfo.latestVersion}
            </span>
          </div>
        </div>

        {/* Forced Warning Alert if Mandatory */}
        {isForced && (
          <div className="rounded-xl border border-rose-200 bg-rose-50/80 p-3 mb-4 text-xs text-rose-900 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
            <p className="font-medium">
              {lang === "bn"
                ? "আপনার বর্তমান অ্যাপ সংস্করণটি ডেপ্রিকেটেড। সিস্টেমে ডেটা সমন্বয় এবং নিরবচ্ছিন্ন ব্যবহারের জন্য অনুগ্রহ করে সর্বশেষ সংস্করণে আপডেট করুন।"
                : "Your current app version is out of date. To ensure database synchronization and security, please install the latest version."}
            </p>
          </div>
        )}

        {/* Release Notes */}
        <div className="space-y-2 mb-4">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {lang === "bn" ? "নতুন যা থাকছে" : "What's New in this Version"}
          </h4>
          <div className="rounded-xl border bg-muted/30 p-3 max-h-36 overflow-y-auto text-xs space-y-1.5">
            {releaseNotesList.length > 0 ? (
              releaseNotesList.map((item, idx) => (
                <div key={idx} className="flex items-start gap-2">
                  <span className="text-primary font-bold shrink-0">•</span>
                  <span className="text-foreground/90">{item.replace(/^[-•*]\s*/, "")}</span>
                </div>
              ))
            ) : (
              <p className="text-muted-foreground italic">
                {lang === "bn" ? "পারফরম্যান্স ও বাগ ফিক্স।" : "Performance improvements and bug fixes."}
              </p>
            )}
          </div>
        </div>

        {/* Live In-App Download Progress */}
        {phase === "downloading" && (
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-3 mb-4 space-y-2">
            <div className="flex items-center justify-between text-xs font-medium">
              <span className="flex items-center gap-2 text-primary">
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                {lang === "bn" ? "অ্যাপের ভেতরে ডাউনলোড হচ্ছে..." : "Downloading update in app..."}
              </span>
              <span className="font-mono font-bold text-primary">
                {progress.indeterminate ? "..." : `${progress.percent}%`}
              </span>
            </div>

            <div className="h-2 w-full overflow-hidden rounded-full bg-primary/15">
              {progress.indeterminate ? (
                <div className="h-full w-1/2 rounded-full bg-primary animate-pulse" />
              ) : (
                <div
                  className="h-full rounded-full bg-primary transition-all duration-150 ease-out"
                  style={{ width: `${Math.max(4, Math.min(100, progress.percent))}%` }}
                />
              )}
            </div>

            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>{progressSizeLabel}</span>
              <span>
                {lang === "bn"
                  ? "ডাউনলোড শেষ হলে ইনস্টল পপ-আপ আসবে"
                  : "Install prompt opens automatically"}
              </span>
            </div>
          </div>
        )}

        {/* First-time Android "Install Unknown Apps" Permission Prompt */}
        {phase === "needs_permission" && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 mb-4 text-xs text-amber-900 dark:text-amber-200 space-y-1.5">
            <div className="flex items-center gap-2 font-semibold">
              <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span>
                {lang === "bn"
                  ? "ইনস্টল পারমিশন প্রয়োজন (একবার)"
                  : "Install Permission Required (One-Time)"}
              </span>
            </div>
            <p className="leading-relaxed opacity-90">
              {lang === "bn"
                ? "আপডেট ফাইল ডাউনলোড সম্পন্ন হয়েছে। Android সেটিংসে 'Allow from this source' চালু করে ফিরে এলেই ইনস্টল ডায়ালগ চালু হবে।"
                : "Update downloaded! Enable 'Allow from this source' in Android Settings, then return to launch the installer automatically."}
            </p>
          </div>
        )}

        {/* Native Installer Opened Confirmation */}
        {phase === "installing" && (
          <div className="flex items-start gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 p-3 mb-4 text-xs text-emerald-800 dark:text-emerald-300">
            <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
            <span>
              {lang === "bn"
                ? "ডাউনলোড সম্পন্ন (১০০%)! Android ইনস্টল ডায়ালগ ওপেন হয়েছে — আপডেট সম্পূর্ণ করতে 'Install' চাপুন।"
                : "Download complete (100%)! The Android install dialog is open — tap 'Install' to complete the update."}
            </span>
          </div>
        )}

        {/* Browser Download Fallback Notification */}
        {phase === "fallback_browser" && (
          <div className="flex items-start gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 p-3 mb-4 text-xs text-emerald-800 dark:text-emerald-300">
            <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
            <div className="space-y-0.5">
              <p>
                {lang === "bn"
                  ? "ব্রাউজারে APK ডাউনলোড শুরু হয়েছে! ডাউনলোড শেষ হলে নোটিফিকেশন বার বা Downloads ফোল্ডার থেকে ফাইলটি ওপেন করে ইনস্টল করুন।"
                  : "Browser APK download started as fallback! When finished, open the downloaded file from notifications to install."}
              </p>
              {fallbackNotice && (
                <p className="text-[10px] opacity-75 break-words">{fallbackNotice}</p>
              )}
            </div>
          </div>
        )}

        {/* Action Buttons */}
        <div className="flex flex-col gap-2">
          <Button
            type="button"
            disabled={isDownloading}
            onClick={() => void handleUpdateAction()}
            className="w-full h-11 text-sm font-semibold gap-2 shadow-md"
          >
            {isNative ? (
              phase === "downloading" ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {lang === "bn"
                    ? `ডাউনলোড হচ্ছে... ${progress.indeterminate ? "" : `${progress.percent}%`}`
                    : `Downloading... ${progress.indeterminate ? "" : `${progress.percent}%`}`}
                </>
              ) : phase === "needs_permission" ? (
                <>
                  <Settings className="h-4 w-4" />
                  {lang === "bn" ? "সেটিংস খুলুন ও অনুমতি দিন" : "Open Settings & Allow"}
                </>
              ) : phase === "installing" ? (
                <>
                  <PackageCheck className="h-4 w-4" />
                  {lang === "bn" ? "আবার ইনস্টল ডায়ালগ খুলুন" : "Open Installer Again"}
                </>
              ) : (
                <>
                  <Download className="h-4 w-4" />
                  {downloadedFilePath
                    ? lang === "bn"
                      ? "এখনই ইনস্টল করুন"
                      : "Install Now"
                    : lang === "bn"
                    ? "এখনই আপডেট করুন"
                    : "Update Now"}
                </>
              )
            ) : (
              <>
                <RefreshCw className="h-4 w-4 animate-spin-hover" />
                {lang === "bn" ? "আপডেট প্রয়োগ করতে রিলোড করুন" : "Reload to Apply Update"}
              </>
            )}
          </Button>

          {phase === "downloading" && (
            <Button
              type="button"
              variant="outline"
              onClick={() => void handleCancelDownload()}
              className="w-full text-xs text-muted-foreground"
            >
              {lang === "bn" ? "ডাউনলোড বাতিল করুন" : "Cancel Download"}
            </Button>
          )}

          {(phase === "needs_permission" || phase === "installing") && (
            <Button
              type="button"
              variant="outline"
              onClick={handleBrowserFallback}
              className="w-full text-xs text-muted-foreground gap-1.5"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {lang === "bn" ? "ব্রাউজারে APK ডাউনলোড করুন" : "Download APK via Browser"}
            </Button>
          )}

          {!isDownloading &&
            (isForced ? (
              <Button
                type="button"
                variant="outline"
                onClick={handleExit}
                className="w-full text-xs text-muted-foreground gap-1.5"
              >
                <LogOut className="h-3.5 w-3.5" />
                {lang === "bn" ? "অ্যাপ বন্ধ করুন" : "Exit App"}
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                onClick={handleDismiss}
                className="w-full text-xs text-muted-foreground"
              >
                {lang === "bn" ? "পরে মনে করিয়ে দিন" : "Remind Me Later"}
              </Button>
            ))}
        </div>
      </div>
    </div>,
    document.body
  );
}

interface AppUpdateBannerProps {
  visible: boolean;
  updateInfo: AppUpdateCheckResult | null;
  onOpenModal: () => void;
  onDismissSession: () => void;
}

/**
 * Compact 1-click floating update notification banner shown on native Android
 * when a newer version is available and the full update modal is minimized.
 */
export function AppUpdateBanner({
  visible,
  updateInfo,
  onOpenModal,
  onDismissSession,
}: AppUpdateBannerProps) {
  const { lang } = useI18n();

  if (!visible || !updateInfo?.hasUpdate || !Capacitor.isNativePlatform()) {
    return null;
  }

  return createPortal(
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-20 left-3 right-3 z-40 mx-auto max-w-md print:hidden animate-in slide-in-from-bottom-4 fade-in duration-200"
    >
      <div className="flex items-center gap-2.5 rounded-2xl border border-primary/30 bg-card/95 px-3.5 py-2.5 shadow-xl backdrop-blur-md">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
          <Sparkles className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-bold text-foreground truncate">
            {lang === "bn"
              ? `নতুন আপডেট v${updateInfo.latestVersion} এসেছে`
              : `New update v${updateInfo.latestVersion} available`}
          </p>
          <p className="text-[11px] text-muted-foreground truncate">
            {lang === "bn"
              ? "এক ক্লিকেই ইন-অ্যাপ আপডেট করুন"
              : "Tap to update directly inside the app"}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          onClick={onOpenModal}
          className="h-8 shrink-0 rounded-xl px-3 text-xs font-semibold gap-1"
        >
          <Download className="h-3.5 w-3.5" />
          {lang === "bn" ? "আপডেট" : "Update"}
        </Button>
        {!updateInfo.isForced && (
          <button
            type="button"
            onClick={onDismissSession}
            className="rounded-full p-1 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors shrink-0"
            aria-label="Dismiss update notification"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}

export default AppUpdateModal;
