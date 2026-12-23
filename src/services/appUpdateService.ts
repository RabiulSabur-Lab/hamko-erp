import { App } from "@capacitor/app";
import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { supabase } from "@/lib/supabase";
import pkgJson from "../../package.json";

export interface ApkDownloadProgress {
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  indeterminate: boolean;
}

export type InAppUpdateOutcome =
  | { status: "installing"; filePath: string }
  | { status: "needs_permission"; filePath: string }
  | { status: "cancelled" }
  | { status: "fallback_browser"; reason?: string };

interface NativeApkInstallerPlugin {
  canRequestPackageInstalls(): Promise<{ granted: boolean }>;
  openUnknownSourcesSettings(): Promise<{ granted: boolean }>;
  hasCachedApk(options: { filePath: string }): Promise<{ exists: boolean; sizeBytes: number }>;
  downloadApk(options: { url: string; fileName?: string }): Promise<{ filePath: string; sizeBytes: number }>;
  cancelDownload(): Promise<{ cancelled: boolean }>;
  installApk(options: { filePath: string }): Promise<{
    started: boolean;
    needsPermission: boolean;
    filePath: string;
  }>;
  addListener(
    eventName: "downloadProgress",
    listenerFunc: (progress: ApkDownloadProgress) => void,
  ): Promise<PluginListenerHandle>;
}

const NativeApkInstaller = registerPlugin<NativeApkInstallerPlugin>("ApkInstaller");
const PENDING_APK_STORAGE_KEY = "hamko_pending_native_apk_install";

const BUNDLED_APP_VERSION = String((pkgJson as any)?.version || "1.2.3").trim();
const BUNDLED_APP_VERSION_CODE = Number((pkgJson as any)?.versionCode) || 123;

export interface AppVersionMetadata {
  id?: string;
  version: string;
  versionCode: number;
  minSupportedVersion?: string;
  forceUpdate?: boolean;
  apkUrl: string;
  releaseNotes?: string;
  releasedAt?: string;
  platform?: "android" | "ios" | "all";
}

export interface CurrentAppInfo {
  name: string;
  id: string;
  version: string;
  build: string | number;
  isNative: boolean;
}

export interface AppUpdateCheckResult {
  hasUpdate: boolean;
  isForced: boolean;
  currentVersion: string;
  currentBuild: string | number;
  latestVersion: string;
  latestVersionCode: number;
  metadata: AppVersionMetadata | null;
  error?: string | null;
}

export const GITHUB_RAW_VERSION_URL =
  "https://raw.githubusercontent.com/RabiulSabur-Lab/hamko-erp/main/public/version.json";
export const GITHUB_ROOT_VERSION_URL =
  "https://raw.githubusercontent.com/RabiulSabur-Lab/hamko-erp/main/version.json";
export const HOSTED_VERSION_URL =
  "https://hamko-erp.vercel.app/version.json";
export const GITHUB_LATEST_RELEASE_API_URL =
  "https://api.github.com/repos/RabiulSabur-Lab/hamko-erp/releases/latest";
export const GITHUB_LATEST_RELEASE_APK =
  "https://github.com/RabiulSabur-Lab/hamko-erp/releases/latest/download/Hamko.Erp.apk";

const DISMISSED_VERSION_KEY = "hamko_app_update_dismissed_version";
const DISMISSED_AT_KEY = "hamko_app_update_dismissed_at";
const UPDATE_DISMISS_TTL_MS = 12 * 60 * 60 * 1000; // Re-remind after 12 hours

export function getUpdateVersionKey(version: string, versionCode: number | string): string {
  return `${String(version || "").trim()}:${Number(versionCode) || 0}`;
}

export function dismissAppUpdatePrompt(version: string, versionCode: number | string): void {
  try {
    localStorage.setItem(DISMISSED_VERSION_KEY, getUpdateVersionKey(version, versionCode));
    localStorage.setItem(DISMISSED_AT_KEY, Date.now().toString());
  } catch {
    // Storage unavailable
  }
}

export function isAppUpdateDismissedRecently(version: string, versionCode: number | string): boolean {
  try {
    const dismissed = localStorage.getItem(DISMISSED_VERSION_KEY);
    if (!dismissed) return false;
    const expectedKey = getUpdateVersionKey(version, versionCode);
    const matchesCurrent = dismissed === expectedKey || dismissed === String(version || "").trim();
    if (!matchesCurrent) return false;

    const dismissedAt = Number(localStorage.getItem(DISMISSED_AT_KEY) || "0");
    if (!Number.isFinite(dismissedAt) || dismissedAt <= 0) {
      return false;
    }
    return Date.now() - dismissedAt < UPDATE_DISMISS_TTL_MS;
  } catch {
    return false;
  }
}

export const DEFAULT_FALLBACK_METADATA: AppVersionMetadata = {
  version: BUNDLED_APP_VERSION,
  versionCode: BUNDLED_APP_VERSION_CODE,
  minSupportedVersion: "1.0.0",
  forceUpdate: false,
  apkUrl: GITHUB_LATEST_RELEASE_APK,
  releaseNotes: "• Hardened cloud sync engine, optimistic rollbacks, in-flight delete locks & Realtime debouncing\n• Added atomic Postgres lifecycle & deletion RPCs on live production database\n• Enabled Android App Links (https://hamko-erp.vercel.app) and Evening Handover MFS schema alignment",
  releasedAt: "2026-12-10T08:15:00Z",
  platform: "android",
};

const ALLOWED_APK_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "raw.githubusercontent.com",
  "hamko-erp.vercel.app",
]);

/**
 * Ensures APK URL is strictly HTTPS, points to a trusted release host/repository,
 * and blocks arbitrary URLs or javascript:/data: injection vectors (SEC-04).
 */
export function sanitizeApkUrl(url?: string | null): string {
  if (!url || typeof url !== "string") {
    return GITHUB_LATEST_RELEASE_APK;
  }
  const trimmed = url.trim();
  if (
    !trimmed ||
    trimmed.includes("raw.githubusercontent.com/hamko-erp") ||
    trimmed.includes("hamko-erp/releases/main")
  ) {
    return GITHUB_LATEST_RELEASE_APK;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") {
      return GITHUB_LATEST_RELEASE_APK;
    }
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_APK_HOSTS.has(host)) {
      return GITHUB_LATEST_RELEASE_APK;
    }
    // Enforce repository ownership on GitHub release URLs
    if (
      (host === "github.com" || host === "raw.githubusercontent.com") &&
      !parsed.pathname.toLowerCase().startsWith("/rabiulsabur-lab/hamko-erp/")
    ) {
      return GITHUB_LATEST_RELEASE_APK;
    }
    return parsed.toString();
  } catch {
    return GITHUB_LATEST_RELEASE_APK;
  }
}

/**
 * [AND-06] Compares two semantic version strings cleanly (supports v-prefix, build metadata `+...`,
 * and pre-release suffixes where stable `1.2.0` > pre-release `1.2.0-beta.1`).
 * Returns 1 if v1 > v2, -1 if v1 < v2, and 0 if equal.
 */
export function compareSemver(v1: string, v2: string): number {
  const parse = (raw: string) => {
    const trimmed = String(raw || "")
      .replace(/^v/i, "")
      .trim()
      .split("+")[0]; // ignore +build metadata per SemVer 2.0.0
    const dashIdx = trimmed.indexOf("-");
    const coreStr = dashIdx >= 0 ? trimmed.slice(0, dashIdx) : trimmed;
    const preStr = dashIdx >= 0 ? trimmed.slice(dashIdx + 1) : "";
    const core = coreStr.split(".").map((p) => {
      const num = parseInt(p.replace(/\D/g, ""), 10);
      return Number.isFinite(num) ? num : 0;
    });
    return { core, pre: preStr ? preStr.split(".") : [] };
  };

  const a = parse(v1);
  const b = parse(v2);
  const len = Math.max(a.core.length, b.core.length, 3);

  for (let i = 0; i < len; i++) {
    const av = a.core[i] ?? 0;
    const bv = b.core[i] ?? 0;
    if (av > bv) return 1;
    if (av < bv) return -1;
  }

  // Stable release > pre-release with same core version
  if (a.pre.length === 0 && b.pre.length > 0) return 1;
  if (a.pre.length > 0 && b.pre.length === 0) return -1;
  const preLen = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < preLen; i++) {
    const ap = a.pre[i];
    const bp = b.pre[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    const an = /^\d+$/.test(ap) ? Number(ap) : null;
    const bn = /^\d+$/.test(bp) ? Number(bp) : null;
    if (an !== null && bn !== null) {
      if (an !== bn) return an > bn ? 1 : -1;
    } else if (ap !== bp) {
      return ap > bp ? 1 : -1;
    }
  }
  return 0;
}

/**
 * Retrieves current installed app info via Capacitor App plugin,
 * with graceful fallback for web/desktop browser environments.
 */
export async function getCurrentAppInfo(): Promise<CurrentAppInfo> {
  const isNative = Capacitor.isNativePlatform();
  if (isNative) {
    try {
      const info = await App.getInfo();
      return {
        name: info.name || "Hamko ERP",
        id: info.id || "com.hamko.erp",
        version: info.version || BUNDLED_APP_VERSION,
        build: info.build || String(BUNDLED_APP_VERSION_CODE),
        isNative: true,
      };
    } catch (err) {
      console.warn("[AppUpdate] Error reading native app info via @capacitor/app:", err);
    }
  }

  return {
    name: "Hamko ERP",
    id: "com.hamko.erp",
    version: BUNDLED_APP_VERSION,
    build: String(BUNDLED_APP_VERSION_CODE),
    isNative: false,
  };
}

/**
 * Queries GitHub's Latest Release API (CORS-enabled, 60s max-age) as a live fallback
 * when raw version.json endpoints are unreachable or briefly CDN-cached during a manual check.
 */
async function fetchLatestFromGitHubReleaseApi(): Promise<AppVersionMetadata | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  try {
    const url = `${GITHUB_LATEST_RELEASE_API_URL}?_t=${Date.now()}`;
    const res = await fetch(url, {
      signal: controller.signal,
      cache: "no-store",
    });
    if (!res.ok) return null;
    const rel = await res.json();
    const rawTag = String(rel?.tag_name || "").trim();
    if (!rawTag) return null;

    const cleanVersion = rawTag.replace(/^v/i, "").trim();
    const nameStr = String(rel?.name || "");
    const buildMatch = nameStr.match(/build\s*#?\s*(\d+)/i);
    let versionCode = buildMatch ? parseInt(buildMatch[1], 10) : 0;
    if (!Number.isFinite(versionCode) || versionCode <= 0) {
      const parts = cleanVersion.replace(/[^0-9.]/g, "").split(".");
      const major = parseInt(parts[0] || "1", 10) || 1;
      const minor = parseInt(parts[1] || "0", 10) || 0;
      const patch = parseInt(parts[2] || "0", 10) || 0;
      versionCode = major * 100 + minor * 10 + patch;
    }

    const assets = Array.isArray(rel?.assets) ? rel.assets : [];
    const apkAsset = assets.find((a: any) => /\.apk$/i.test(String(a?.name || "")));
    const apkUrl = sanitizeApkUrl(apkAsset?.browser_download_url || GITHUB_LATEST_RELEASE_APK);

    const rawBody = String(rel?.body || "");
    const cleanedNotes = rawBody
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && !l.startsWith("- **Direct APK") && !l.startsWith("- **Released At"))
      .join("\n")
      .trim();

    return {
      version: cleanVersion,
      versionCode,
      minSupportedVersion: "1.0.0",
      forceUpdate: false,
      apkUrl,
      releaseNotes: cleanedNotes || undefined,
      releasedAt: rel?.published_at || undefined,
      platform: "android",
    };
  } catch (err) {
    console.debug("[AppUpdate] GitHub Release API fallback notice:", err);
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Fetches the latest version metadata by querying hosted dynamic endpoints,
 * with fallbacks to GitHub Releases API, Supabase app_versions table, and bundled asset fallbacks.
 */
export async function fetchLatestAppVersion(options?: {
  forceFresh?: boolean;
}): Promise<AppVersionMetadata | null> {
  const candidateEndpoints = [
    GITHUB_RAW_VERSION_URL,
    GITHUB_ROOT_VERSION_URL,
    HOSTED_VERSION_URL,
  ];

  let bestCandidate: AppVersionMetadata | null = null;

  // 1. Primary: Query hosted dynamic endpoints with timeout (no custom headers to avoid cross-origin CORS preflight failures)
  for (const endpoint of candidateEndpoints) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4500);
    try {
      const url = `${endpoint}${endpoint.includes("?") ? "&" : "?"}_t=${Date.now()}`;
      const res = await fetch(url, {
        signal: controller.signal,
        cache: "no-store",
      });

      if (res.ok) {
        const json = await res.json();
        if (json && json.version) {
          const apkUrl = sanitizeApkUrl(json.apkUrl);
          bestCandidate = {
            version: String(json.version).trim(),
            versionCode: Number(json.versionCode) || 1,
            minSupportedVersion: json.minSupportedVersion ? String(json.minSupportedVersion).trim() : undefined,
            forceUpdate: Boolean(json.forceUpdate),
            apkUrl,
            releaseNotes: json.releaseNotes || undefined,
            releasedAt: json.releasedAt || undefined,
            platform: json.platform || "android",
          };
          break;
        }
      }
    } catch (err) {
      // Continue to next candidate endpoint
      console.debug(`[AppUpdate] Endpoint ${endpoint} failed, trying next:`, err);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // On manual check (or if all raw endpoints failed), also verify against GitHub Latest Release API
  // so newly auto-released APKs are discovered immediately even if raw CDN is briefly cached.
  if (!bestCandidate || options?.forceFresh) {
    const apiRelease = await fetchLatestFromGitHubReleaseApi();
    if (apiRelease) {
      if (
        !bestCandidate ||
        apiRelease.versionCode > bestCandidate.versionCode ||
        compareSemver(apiRelease.version, bestCandidate.version) > 0
      ) {
        bestCandidate = apiRelease;
      }
    }
  }

  if (bestCandidate) {
    return bestCandidate;
  }

  // 2. Secondary: Query Supabase app_versions table
  try {
    if (supabase?.from) {
      const { data, error } = await supabase
        .from("app_versions")
        .select("id, version, version_code, min_supported_version, force_update, apk_url, release_notes, released_at, platform")
        .in("platform", ["android", "all"])
        .order("version_code", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!error && data && data.version) {
        return {
          id: data.id,
          version: String(data.version).trim(),
          versionCode: Number(data.version_code) || 1,
          minSupportedVersion: data.min_supported_version ? String(data.min_supported_version).trim() : undefined,
          forceUpdate: Boolean(data.force_update),
          apkUrl: sanitizeApkUrl(data.apk_url),
          releaseNotes: data.release_notes || undefined,
          releasedAt: data.released_at || undefined,
          platform: data.platform || "android",
        };
      }
    }
  } catch (err) {
    console.info("[AppUpdate] Supabase query notice:", err);
  }

  // 3. Tertiary: Local /version.json
  try {
    const res = await fetch("/version.json", {
      cache: "no-cache",
      headers: { "Cache-Control": "no-cache" },
    });
    if (res.ok) {
      const json = await res.json();
      if (json && json.version) {
        return {
          version: String(json.version).trim(),
          versionCode: Number(json.versionCode) || 1,
          minSupportedVersion: json.minSupportedVersion ? String(json.minSupportedVersion).trim() : undefined,
          forceUpdate: Boolean(json.forceUpdate),
          apkUrl: sanitizeApkUrl(json.apkUrl),
          releaseNotes: json.releaseNotes || undefined,
          releasedAt: json.releasedAt || undefined,
          platform: json.platform || "android",
        };
      }
    }
  } catch (err) {
    console.info("[AppUpdate] Local version.json fetch notice:", err);
  }

  // 4. Final: In-memory fallback
  return DEFAULT_FALLBACK_METADATA;
}

/**
 * Checks whether remote version is strictly newer than current installed version.
 */
export function isUpdateAvailable(
  remote: AppVersionMetadata,
  current: CurrentAppInfo,
): boolean {
  // If remote version code and local build are numbers and remoteCode > localBuild, definitely newer
  const rCode = Number(remote.versionCode);
  const lBuild = Number(current.build);
  if (!isNaN(rCode) && !isNaN(lBuild) && rCode > 0 && lBuild > 0) {
    if (rCode > lBuild) return true;
    if (rCode < lBuild) return false;
  }

  // Otherwise compare semantic version strings
  return compareSemver(remote.version, current.version) > 0;
}

/**
 * Checks whether the update is mandatory / non-dismissible.
 */
export function isForceUpdateRequired(
  remote: AppVersionMetadata,
  current: CurrentAppInfo,
): boolean {
  if (remote.forceUpdate) return true;
  if (remote.minSupportedVersion) {
    return compareSemver(remote.minSupportedVersion, current.version) > 0;
  }
  return false;
}

/**
 * High-level update checker that performs full discovery and comparison.
 * In web browsers, by default it avoids prompting unless allowWeb is explicitly passed.
 */
export async function checkForAppUpdate(options?: {
  allowWeb?: boolean;
  forceFresh?: boolean;
}): Promise<AppUpdateCheckResult> {
  try {
    const isNative = Capacitor.isNativePlatform();
    const current = await getCurrentAppInfo();

    // If running in regular web / desktop browser and web updates are not enabled, return no update
    if (!isNative && !options?.allowWeb) {
      return {
        hasUpdate: false,
        isForced: false,
        currentVersion: current.version,
        currentBuild: current.build,
        latestVersion: current.version,
        latestVersionCode: Number(current.build) || 1,
        metadata: null,
      };
    }

    const latest = await fetchLatestAppVersion({ forceFresh: options?.forceFresh });

    if (!latest) {
      return {
        hasUpdate: false,
        isForced: false,
        currentVersion: current.version,
        currentBuild: current.build,
        latestVersion: current.version,
        latestVersionCode: Number(current.build) || 1,
        metadata: null,
      };
    }

    const hasUpdate = isUpdateAvailable(latest, current);
    const isForced = hasUpdate && isForceUpdateRequired(latest, current);

    return {
      hasUpdate,
      isForced,
      currentVersion: current.version,
      currentBuild: current.build,
      latestVersion: latest.version,
      latestVersionCode: latest.versionCode,
      metadata: latest,
    };
  } catch (err: any) {
    console.warn("[AppUpdate] Version check exception:", err);
    return {
      hasUpdate: false,
      isForced: false,
      currentVersion: "1.0.0",
      currentBuild: "1",
      latestVersion: "1.0.0",
      latestVersionCode: 1,
      metadata: null,
      error: err?.message || String(err),
    };
  }
}

/**
 * Formats byte counts cleanly for in-app APK download progress display.
 */
export function formatDownloadBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

/**
 * Checks whether the custom native Android ApkInstaller plugin is registered and available.
 */
export function isNativeApkInstallerAvailable(): boolean {
  try {
    return (
      Capacitor.isNativePlatform() &&
      Capacitor.getPlatform() === "android" &&
      Capacitor.isPluginAvailable("ApkInstaller")
    );
  } catch {
    return false;
  }
}

function savePendingDownloadedApk(version: string, versionCode: number, filePath: string): void {
  try {
    localStorage.setItem(
      PENDING_APK_STORAGE_KEY,
      JSON.stringify({ version, versionCode, filePath, savedAt: Date.now() }),
    );
  } catch {
    // Ignore storage unavailability
  }
}

export function clearPendingDownloadedApk(): void {
  try {
    localStorage.removeItem(PENDING_APK_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

/**
 * Checks if a previously downloaded APK for this exact target version is still cached on device.
 */
export async function getPendingDownloadedApk(
  version: string,
  versionCode: number,
): Promise<string | null> {
  if (!isNativeApkInstallerAvailable()) return null;
  try {
    const raw = localStorage.getItem(PENDING_APK_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      version?: string;
      versionCode?: number;
      filePath?: string;
      savedAt?: number;
    };
    const isFresh = typeof parsed.savedAt === "number" && Date.now() - parsed.savedAt < 24 * 60 * 60 * 1000;
    if (
      !isFresh ||
      !parsed.filePath ||
      parsed.version !== version ||
      Number(parsed.versionCode) !== Number(versionCode)
    ) {
      clearPendingDownloadedApk();
      return null;
    }

    const check = await NativeApkInstaller.hasCachedApk({ filePath: parsed.filePath });
    if (check?.exists) {
      return parsed.filePath;
    }
    clearPendingDownloadedApk();
    return null;
  } catch {
    return null;
  }
}

/**
 * Downloads the signed APK natively inside the Android app with progress callbacks,
 * then immediately triggers the native Android PackageInstaller dialog.
 * Automatically falls back to opening the download URL in the system browser on any native failure.
 */
export async function downloadAndInstallNativeApk(
  apkUrl: string,
  options?: {
    version?: string;
    versionCode?: number;
    onProgress?: (progress: ApkDownloadProgress) => void;
  },
): Promise<InAppUpdateOutcome> {
  const cleanUrl = sanitizeApkUrl(apkUrl);
  if (!cleanUrl) {
    return { status: "fallback_browser", reason: "Invalid APK URL" };
  }

  if (!isNativeApkInstallerAvailable()) {
    triggerApkDownload(cleanUrl);
    return { status: "fallback_browser", reason: "Native APK installer plugin not available" };
  }

  const version = options?.version || "";
  const versionCode = Number(options?.versionCode) || 0;
  let progressHandle: PluginListenerHandle | null = null;

  try {
    // Reuse already-downloaded APK for this exact version if present on disk
    let filePath = version && versionCode > 0
      ? await getPendingDownloadedApk(version, versionCode)
      : null;

    if (filePath) {
      options?.onProgress?.({
        percent: 100,
        downloadedBytes: 0,
        totalBytes: 0,
        indeterminate: false,
      });
    } else {
      if (options?.onProgress) {
        progressHandle = await NativeApkInstaller.addListener("downloadProgress", (progress) => {
          options.onProgress?.({
            percent: Number(progress?.percent) || 0,
            downloadedBytes: Number(progress?.downloadedBytes) || 0,
            totalBytes: Number(progress?.totalBytes) || -1,
            indeterminate: Boolean(progress?.indeterminate),
          });
        });
      }

      const safeVer = (version || "latest").replace(/[^A-Za-z0-9._-]/g, "-");
      const safeCode = versionCode > 0 ? `-${versionCode}` : "";
      const fileName = `Hamko-Erp-v${safeVer}${safeCode}.apk`;

      const downloaded = await NativeApkInstaller.downloadApk({
        url: cleanUrl,
        fileName,
      });

      filePath = downloaded?.filePath;
      if (!filePath) {
        throw new Error("Native download completed without filePath");
      }

      if (version && versionCode > 0) {
        savePendingDownloadedApk(version, versionCode, filePath);
      }
    }

    const installResult = await NativeApkInstaller.installApk({ filePath });
    if (installResult?.needsPermission) {
      return { status: "needs_permission", filePath };
    }
    if (installResult?.started) {
      return { status: "installing", filePath };
    }

    throw new Error("Android installer intent did not start");
  } catch (err: any) {
    const code = String(err?.code || "");
    const message = String(err?.message || err || "");
    if (code === "DOWNLOAD_CANCELLED" || message.toLowerCase().includes("cancel")) {
      return { status: "cancelled" };
    }

    if (code === "INVALID_APK") {
      clearPendingDownloadedApk();
    }

    console.warn("[AppUpdate] Native in-app APK install failed, falling back to browser:", err);
    triggerApkDownload(cleanUrl);
    return { status: "fallback_browser", reason: message || "Native update failed" };
  } finally {
    if (progressHandle) {
      try {
        await progressHandle.remove();
      } catch {
        // Ignore listener removal error
      }
    }
  }
}

/**
 * Cancels an active native in-app APK download if one is running.
 */
export async function cancelNativeApkDownload(): Promise<void> {
  if (!isNativeApkInstallerAvailable()) return;
  try {
    await NativeApkInstaller.cancelDownload();
  } catch (err) {
    console.warn("[AppUpdate] Cancel download notice:", err);
  }
}

/**
 * Opens Android "Install unknown apps" settings for Hamko ERP, and immediately
 * launches the native install dialog upon return if permission was granted.
 */
export async function requestUnknownSourcesAndInstall(
  filePath: string,
  fallbackApkUrl?: string,
): Promise<InAppUpdateOutcome> {
  if (!isNativeApkInstallerAvailable()) {
    if (fallbackApkUrl) triggerApkDownload(fallbackApkUrl);
    return { status: "fallback_browser", reason: "Native APK installer plugin not available" };
  }

  try {
    const perm = await NativeApkInstaller.openUnknownSourcesSettings();
    if (!perm?.granted) {
      return { status: "needs_permission", filePath };
    }

    const installResult = await NativeApkInstaller.installApk({ filePath });
    if (installResult?.needsPermission) {
      return { status: "needs_permission", filePath };
    }
    if (installResult?.started) {
      return { status: "installing", filePath };
    }

    throw new Error("Android installer did not launch after permission grant");
  } catch (err: any) {
    console.warn("[AppUpdate] Permission/install flow failed, falling back to browser:", err);
    if (fallbackApkUrl) {
      triggerApkDownload(fallbackApkUrl);
    }
    return { status: "fallback_browser", reason: err?.message || String(err) };
  }
}

/**
 * Re-checks install permission and triggers the Android PackageInstaller dialog
 * for an already-downloaded APK file (used when returning from Settings or re-tapping Install).
 */
export async function retryInstallNativeApk(
  filePath: string,
  fallbackApkUrl?: string,
): Promise<InAppUpdateOutcome> {
  if (!isNativeApkInstallerAvailable()) {
    if (fallbackApkUrl) triggerApkDownload(fallbackApkUrl);
    return { status: "fallback_browser", reason: "Native APK installer plugin not available" };
  }

  try {
    const installResult = await NativeApkInstaller.installApk({ filePath });
    if (installResult?.needsPermission) {
      return { status: "needs_permission", filePath };
    }
    if (installResult?.started) {
      return { status: "installing", filePath };
    }

    throw new Error("Android installer intent did not start");
  } catch (err: any) {
    if (String(err?.code || "") === "INVALID_APK") {
      clearPendingDownloadedApk();
    }
    console.warn("[AppUpdate] Retry native APK install failed, falling back to browser:", err);
    if (fallbackApkUrl) {
      triggerApkDownload(fallbackApkUrl);
    }
    return { status: "fallback_browser", reason: err?.message || String(err) };
  }
}

/**
 * Triggers APK download directly in the system browser / download manager.
 * Used as fallback if the native in-app APK installer is unavailable or fails.
 */
export function triggerApkDownload(apkUrl: string): void {
  const cleanUrl = sanitizeApkUrl(apkUrl);
  if (!cleanUrl || !cleanUrl.startsWith("https://")) return;

  try {
    if (Capacitor.isNativePlatform()) {
      // [AND-06] In Capacitor native Android, delegate once to the system browser / Download Manager
      const opened = window.open(cleanUrl, "_system", "noopener,noreferrer");
      if (opened) {
        try {
          opened.opener = null;
        } catch {
          // ignore
        }
        return;
      }
      const link = document.createElement("a");
      link.href = cleanUrl;
      link.target = "_system";
      link.rel = "noopener noreferrer";
      link.setAttribute("download", "Hamko Erp.apk");
      document.body.appendChild(link);
      link.click();
      setTimeout(() => {
        if (document.body.contains(link)) {
          document.body.removeChild(link);
        }
      }, 300);
      return;
    }

    // Web fallback
    const link = document.createElement("a");
    link.href = cleanUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.setAttribute("download", "Hamko Erp.apk");
    document.body.appendChild(link);
    link.click();
    setTimeout(() => {
      if (document.body.contains(link)) {
        document.body.removeChild(link);
      }
    }, 200);
  } catch {
    window.open(cleanUrl, "_blank", "noopener,noreferrer");
  }
}

/**
 * Closes the native application if update is mandatory and user opts to exit.
 */
export async function exitMobileApp(): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    try {
      await App.exitApp();
    } catch (e) {
      console.warn("[AppUpdate] exitApp failed:", e);
    }
  }
}
