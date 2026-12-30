import { useState, useEffect, useRef, type ReactNode } from "react";
import {
  Menu, X, Moon, Sun, Globe, Bell, LogOut, ChevronDown,
  LayoutDashboard, Users, Package, ShoppingCart, Truck, Warehouse,
  Wallet, MapPin, BarChart3, UserCog, Download, BookOpen, Plus, ArrowLeft,
  Fingerprint, Lock,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { withQueryTimeout } from "@/lib/supabaseQuery";
import {
  useAuth,
  hasActiveSessionToken,
  ensureValidSession,
  doesProfileMatchAuthUser,
  resolveVerifiedRole,
} from "@/lib/auth";
import { getUserDisplayCode } from "@/services/userService";
import { useTheme } from "@/lib/theme";
import { useI18n } from "@/lib/i18n";
import { useRouter } from "@/router";
import { cn, initials } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { STORAGE_KEYS, getLocalData, ensureCrossPlatformCacheConsistency } from "@/utils/localStore";
import { pullFreshCloudStateToLocalStore } from "@/utils/cloudSync";
import { initRealtimeSync, isRealtimeConnected } from "@/services/realtimeSync";

import { Sidebar, navItems, type NavItem } from "@/components/Sidebar";
export type { NavItem };

export function AppLayout({ children }: { children: ReactNode }) {
  const {
    profile,
    user,
    session,
    sessionVerified,
    signOut,
    biometricStatus,
    enableBiometricLogin,
    disableBiometricLogin,
    lockWithBiometric,
  } = useAuth();
  const userId = session?.user?.id ?? null;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const { theme, toggleTheme } = useTheme();
  const { lang, setLang, t } = useI18n();
  const { path, navigate } = useRouter();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [availableUpdateVersion, setAvailableUpdateVersion] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    const existing = (window as any).__HAMKO_AVAILABLE_UPDATE__;
    return existing?.hasUpdate && existing?.latestVersion ? String(existing.latestVersion) : null;
  });
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 1024 : false,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onUpdateAvailable = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      setAvailableUpdateVersion(
        detail?.hasUpdate && detail?.latestVersion ? String(detail.latestVersion) : null,
      );
    };
    window.addEventListener("hamko_app_update_available", onUpdateAvailable);
    return () => {
      window.removeEventListener("hamko_app_update_available", onUpdateAvailable);
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mql = window.matchMedia("(max-width: 1023px)");
    const updateViewport = () => setIsMobileViewport(mql.matches || window.innerWidth < 1024);
    updateViewport();
    mql.addEventListener?.("change", updateViewport);
    window.addEventListener("resize", updateViewport);
    return () => {
      mql.removeEventListener?.("change", updateViewport);
      window.removeEventListener("resize", updateViewport);
    };
  }, []);

  const [unreadCount, setUnreadCount] = useState<number>(() => {
    const list = getLocalData<any>(STORAGE_KEYS.NOTIFICATIONS, []);
    return list.filter((n: any) => !n.is_read).length;
  });

  useEffect(() => {
    if (!sessionVerified || !userId) return;
    let isMounted = true;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;

    const fetchUnread = async () => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        const list = getLocalData<any>(STORAGE_KEYS.NOTIFICATIONS, []);
        if (isMounted) {
          const nextCount = list.filter((n: any) => !n.is_read).length;
          setUnreadCount((prev) => (prev === nextCount ? prev : nextCount));
        }
        return;
      }
      try {
        if (!hasActiveSessionToken(sessionRef.current)) {
          const refreshed = await ensureValidSession();
          if (!refreshed.session || refreshed.offline) return;
        }
        if (supabase?.from) {
          const { count, error } = await withQueryTimeout(
            supabase
              .from("notifications")
              .select("id", { count: "exact", head: true })
              .eq("is_read", false),
            8500,
            "Notifications unread count",
          );
          if (!error && count !== null && isMounted) {
            setUnreadCount((prev) => (prev === count ? prev : count));
            return;
          }
        }
      } catch {
        // Fallback to local storage if network dropped or supabase unavailable
      }
      const list = getLocalData<any>(STORAGE_KEYS.NOTIFICATIONS, []);
      if (isMounted) {
        const nextCount = list.filter((n: any) => !n.is_read).length;
        setUnreadCount((prev) => (prev === nextCount ? prev : nextCount));
      }
    };

    const scheduleUnreadFetch = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (isMounted) void fetchUnread();
      }, 300);
    };

    void fetchUnread();

    // PERF-02: Reuse the single global RealtimeSyncManager notifications stream via storage events
    // instead of opening a duplicate `app-layout-notifications` Supabase Realtime channel.
    const handleCustomUpdate = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const detailKey = detail?.key;
      const detailTable = detail?.table;
      const detailTables: string[] = Array.isArray(detail?.tables) ? detail.tables : [];
      if (
        detailKey &&
        detailKey !== STORAGE_KEYS.NOTIFICATIONS &&
        detailKey !== STORAGE_KEYS.DELETED_NOTIFICATIONS &&
        detailTable !== "notifications" &&
        !detailTables.includes("notifications")
      ) {
        return;
      }
      if (
        !detailKey &&
        detailTable &&
        detailTable !== "notifications" &&
        !detailTables.includes("notifications")
      ) {
        return;
      }
      scheduleUnreadFetch();
    };

    const handleStorage = (e: StorageEvent) => {
      if (e.key && e.key !== STORAGE_KEYS.NOTIFICATIONS && e.key !== STORAGE_KEYS.DELETED_NOTIFICATIONS) {
        return;
      }
      scheduleUnreadFetch();
    };

    // Mobile foreground resume hooks: immediately re-fetch unread count upon unlocking or tab switch
    const handleResumeOrFocus = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      scheduleUnreadFetch();
    };

    document.addEventListener("visibilitychange", handleResumeOrFocus);
    window.addEventListener("focus", handleResumeOrFocus);
    window.addEventListener("pageshow", handleResumeOrFocus);
    window.addEventListener("online", handleResumeOrFocus);
    document.addEventListener("resume", handleResumeOrFocus as EventListener);
    window.addEventListener("resume", handleResumeOrFocus as EventListener);

    // Native Capacitor App Plugin resume hook
    let capHandle: any = null;
    try {
      const cap = (window as any).Capacitor;
      if (cap?.Plugins?.App?.addListener) {
        cap.Plugins.App.addListener("appStateChange", (state: { isActive: boolean }) => {
          if (state.isActive) {
            handleResumeOrFocus();
          }
        }).then((h: any) => {
          capHandle = h;
        }).catch(() => null);
      }
    } catch {
      // Safe fallback
    }

    // PERF-02: Pause redundant 15s unread polling while Realtime WebSocket is actively connected;
    // automatically resumes as fallback if Realtime disconnects.
    const pollInterval = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (isRealtimeConnected()) return;
      scheduleUnreadFetch();
    }, 15000);

    window.addEventListener("storage", handleStorage);
    window.addEventListener("sales_erp_storage_update", handleCustomUpdate);
    return () => {
      isMounted = false;
      if (debounceTimer) clearTimeout(debounceTimer);
      clearInterval(pollInterval);
      if (capHandle?.remove) {
        capHandle.remove();
      }
      document.removeEventListener("visibilitychange", handleResumeOrFocus);
      window.removeEventListener("focus", handleResumeOrFocus);
      window.removeEventListener("pageshow", handleResumeOrFocus);
      window.removeEventListener("online", handleResumeOrFocus);
      document.removeEventListener("resume", handleResumeOrFocus as EventListener);
      window.removeEventListener("resume", handleResumeOrFocus as EventListener);
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("sales_erp_storage_update", handleCustomUpdate);
    };
  }, [userId, sessionVerified]);

  const startupSyncedUserRef = useRef<string | null>(null);

  // Global Cross-Platform Synchronization (Web <-> Mobile):
  // SYNC-06: Strictly gated on `sessionVerified && userId` so startup never fires duplicate back-to-back 18-table pulls.
  useEffect(() => {
    if (!sessionVerified || !userId) return;
    if (startupSyncedUserRef.current === userId) return;
    startupSyncedUserRef.current = userId;

    let isMounted = true;

    ensureCrossPlatformCacheConsistency();
    void initRealtimeSync();

    const runStartupSync = async (force = true) => {
      if (!isMounted || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
      const sessionCheck = await ensureValidSession();
      if (!isMounted || sessionCheck.offline || !sessionCheck.session) return;
      if (isMounted) {
        await pullFreshCloudStateToLocalStore({ force, silent: false });
      }
    };

    void runStartupSync(true);

    return () => {
      isMounted = false;
    };
  }, [userId, sessionVerified]);

  const activeRoute = path === "/" ? "dashboard" : path.replace(/^\//, "").split("/")[0];

  // Strictly validate displayed user identity against the authenticated Supabase session user
  const verifiedProfile = doesProfileMatchAuthUser(profile, user) ? profile : null;
  const verifiedRole = resolveVerifiedRole(verifiedProfile, user);
  const displayEmail = user?.email || verifiedProfile?.email || "";
  const displayFullName =
    (verifiedProfile?.full_name || "").trim() ||
    (verifiedRole.isSuperAdmin ? "Super Admin" : displayEmail ? displayEmail.split("@")[0] : "User");
  const roleI18nKeyMap: Record<string, string> = {
    "Super Admin": "superAdmin",
    "Sales Manager": "salesManager",
    "Sales Officer": "salesOfficer",
    Distributor: "distributor",
    Accountant: "accountant",
  };
  const displayRoleLabel = verifiedRole.roleName
    ? t(roleI18nKeyMap[verifiedRole.roleName] || "salesOfficer")
    : verifiedRole.roleName;
  const displayEmployeeCode = user?.id
    ? getUserDisplayCode({
        id: user.id,
        email: displayEmail,
        role_name: verifiedRole.roleName,
        employee_code: verifiedProfile?.employee_code ?? undefined,
        employee_id: verifiedProfile?.employee_id ?? undefined,
      })
    : "";

  return (
    <div className="relative min-h-screen erp-glass-canvas">
      {/* Soft Airy Ambient Glowing Orbs for Apple Liquid Glass Refraction */}
      <div className="fixed inset-0 z-0 pointer-events-none overflow-hidden print:hidden" aria-hidden="true">
        <div className="absolute -top-28 -left-20 h-[480px] w-[480px] rounded-full bg-sky-100/70 dark:bg-cyan-500/20 blur-[110px]" />
        <div className="absolute -top-24 right-[-6%] h-[520px] w-[520px] rounded-full bg-indigo-100/60 dark:bg-sky-500/18 blur-[120px]" />
        <div className="absolute top-[36%] left-[32%] h-[420px] w-[500px] rounded-full bg-blue-100/50 dark:bg-cyan-600/14 blur-[120px]" />
        <div className="absolute -bottom-24 left-[12%] h-[460px] w-[460px] rounded-full bg-indigo-100/45 dark:bg-slate-700/30 blur-[120px]" />
        <div className="absolute -bottom-20 right-[6%] h-[480px] w-[480px] rounded-full bg-sky-100/60 dark:bg-cyan-400/16 blur-[115px]" />
      </div>

      {/* Mobile overlay */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/60 backdrop-blur-xs transition-opacity duration-300 lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Sidebar */}
      <Sidebar
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        unreadCount={unreadCount}
      />

      {/* Main content */}
      <div className="relative z-10 lg:pl-56 xl:pl-60 min-w-0">
        {isMobileViewport ? (
          /* Mobile & Tablet Top Header (<1024px): Uncluttered Stitch Fintech App Bar with 44dp touch targets */
          <header data-apk-header="" className="lg:hidden sticky top-0 z-20 flex min-h-14 pt-[env(safe-area-inset-top)] items-center gap-1 sm:gap-1.5 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-950/95 text-foreground px-2.5 sm:px-3.5 backdrop-blur-md shadow-2xs">
            {activeRoute !== "dashboard" && (
              <Button
                variant="ghost"
                size="icon"
                className="h-10 w-10 rounded-full bg-slate-50 dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shrink-0"
                onClick={() => navigate("dashboard")}
                title={lang === "bn" ? "ড্যাশবোর্ডে ফিরুন" : "Back to Dashboard"}
              >
                <ArrowLeft className="h-4 w-4" />
              </Button>
            )}

            <div className="flex-1 min-w-0 px-0.5">
              <h1 className="text-[15px] sm:text-base font-bold leading-tight truncate text-foreground">
                {t(navItems.find((n) => String(n.path) === String(activeRoute))?.key ?? "dashboard")}
              </h1>
              <p className="text-[10.5px] sm:text-[11px] font-medium text-muted-foreground leading-tight whitespace-nowrap">
                {lang === "bn" ? "হামকো কুকওয়্যার ERP" : "HAMKO Cookware ERP"}
              </p>
            </div>

            <Button
              variant="ghost"
              size="sm"
              onClick={() => setLang(lang === "en" ? "bn" : "en")}
              className="gap-1 h-10 px-2.5 rounded-full bg-slate-50 dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shrink-0"
            >
              <Globe className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
              <span className="text-xs font-semibold">{lang === "en" ? "EN" : "বাং"}</span>
            </Button>

            <Button
              variant="ghost"
              size="icon"
              onClick={toggleTheme}
              className="h-10 w-10 rounded-full bg-slate-50 dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shrink-0"
              aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            >
              {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </Button>

            <Button
              variant="ghost"
              size="icon"
              onClick={() => navigate("notifications")}
              className="relative h-10 w-10 rounded-full bg-slate-50 dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shrink-0"
            >
              <Bell className="h-4 w-4" />
              {unreadCount > 0 && (
                <span className="absolute right-2 top-2 h-2 w-2 rounded-full bg-destructive ring-2 ring-background" />
              )}
            </Button>

            <div className="relative">
              <button
                onClick={() => setUserMenuOpen(!userMenuOpen)}
                className="relative flex items-center rounded-full p-0.5 hover:bg-accent transition-colors"
              >
                <div className="flex h-9 w-9 items-center justify-center rounded-full bg-sky-100 dark:bg-sky-950/70 text-sky-800 dark:text-sky-200 border border-sky-200 dark:border-sky-800/70 text-xs font-bold shadow-2xs">
                  {initials(displayFullName)}
                </div>
                {availableUpdateVersion && (
                  <span
                    className="absolute right-0.5 top-0.5 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-background animate-pulse"
                    title={`Update v${availableUpdateVersion} available`}
                  />
                )}
              </button>
              {userMenuOpen && (
                <>
                  <div className="fixed inset-0 z-30" onClick={() => setUserMenuOpen(false)} />
                  <div className="absolute right-0 top-full z-40 mt-2 w-60 rounded-lg border bg-popover text-popover-foreground p-1 shadow-lg">
                    <div className="px-3 py-2 border-b mb-1">
                      <p className="text-sm font-medium truncate">{displayFullName}</p>
                      <p className="text-xs text-muted-foreground truncate">{displayEmail}</p>
                      <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                        <Badge variant="secondary" className="text-[10px]">{displayRoleLabel}</Badge>
                        {displayEmployeeCode && (
                          <Badge variant="outline" className="text-[10px] font-mono">{displayEmployeeCode}</Badge>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setUserMenuOpen(false);
                        window.dispatchEvent(new CustomEvent("hamko_check_app_update", { detail: { manual: true } }));
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-foreground hover:bg-accent transition-colors"
                    >
                      <Download className="h-4 w-4 text-primary" />
                      <span className="flex-1 text-left">
                        {lang === "bn" ? "অ্যাপ আপডেট চেক করুন" : "Check for Updates"}
                      </span>
                      {availableUpdateVersion && (
                        <Badge className="text-[10px] px-1.5 py-0 bg-emerald-600 text-white">
                          v{availableUpdateVersion}
                        </Badge>
                      )}
                    </button>
                    {biometricStatus.isNative && biometricStatus.available && (
                      <>
                        {biometricStatus.enrolled ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setUserMenuOpen(false);
                                lockWithBiometric();
                                navigate("/login");
                              }}
                              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-foreground hover:bg-accent transition-colors"
                            >
                              <Lock className="h-4 w-4 text-primary" />
                              <span className="flex-1 text-left">
                                {lang === "bn" ? "অ্যাপ লক করুন" : "Lock App"}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                setUserMenuOpen(false);
                                await disableBiometricLogin();
                                toast.info(
                                  lang === "bn"
                                    ? "ফিঙ্গারপ্রিন্ট লগইন বন্ধ করা হয়েছে।"
                                    : "Fingerprint Login disabled.",
                                );
                              }}
                              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-muted-foreground hover:bg-accent transition-colors"
                            >
                              <Fingerprint className="h-4 w-4" />
                              <span className="flex-1 text-left">
                                {lang === "bn" ? "ফিঙ্গারপ্রিন্ট বন্ধ করুন" : "Disable Fingerprint"}
                              </span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={async () => {
                              setUserMenuOpen(false);
                              const res = await enableBiometricLogin(lang);
                              if (res.enrolled) {
                                toast.success(
                                  lang === "bn"
                                    ? "ফিঙ্গারপ্রিন্ট লগইন চালু হয়েছে!"
                                    : "Fingerprint Login enabled!",
                                );
                              } else if (!res.cancelled) {
                                toast.error(res.message || "Could not enable Fingerprint Login.");
                              }
                            }}
                            className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-foreground hover:bg-accent transition-colors"
                          >
                            <Fingerprint className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                            <span className="flex-1 text-left">
                              {lang === "bn" ? "ফিঙ্গারপ্রিন্ট লগইন চালু করুন" : "Enable Fingerprint Login"}
                            </span>
                          </button>
                        )}
                      </>
                    )}
                    <button
                      onClick={async () => {
                        setUserMenuOpen(false);
                        await signOut();
                        navigate("/login");
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-destructive hover:bg-destructive/10"
                    >
                      <LogOut className="h-4 w-4" />
                      {t("signOut")}
                    </button>
                    {biometricStatus.isNative && biometricStatus.enrolled && (
                      <button
                        type="button"
                        onClick={async () => {
                          setUserMenuOpen(false);
                          await signOut({ forgetDevice: true });
                          navigate("/login");
                        }}
                        className="flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                        <span>{lang === "bn" ? "ডিভাইস ভুলুন ও সাইন আউট" : "Sign Out & Forget Device"}</span>
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          </header>
        ) : (
          /* Desktop-Only Classic Enterprise Web ERP Header (>=1024px) */
          <header className="hidden lg:flex sticky top-0 z-20 h-14 items-center border-b border-white/75 dark:border-white/12 bg-white/45 dark:bg-slate-950/45 px-4 sm:px-6 lg:px-8 backdrop-blur-2xl backdrop-saturate-200 shadow-[0_4px_24px_0_rgba(31,38,135,0.05)] dark:shadow-[0_4px_24px_0_rgba(0,0,0,0.3)]">
            <div className="mx-auto flex w-full max-w-[1520px] items-center gap-3">
            <Button variant="ghost" size="icon" className="lg:hidden" onClick={() => setSidebarOpen(true)}>
              <Menu className="h-5 w-5" />
            </Button>

            <div className="flex-1 min-w-0">
              <h1 className="text-base font-semibold lg:text-lg truncate">
                {t(navItems.find((n) => String(n.path) === String(activeRoute))?.key ?? "dashboard")}
              </h1>
            </div>

            <Button
              variant="ghost"
              size="sm"
              onClick={() => setLang(lang === "en" ? "bn" : "en")}
              className="gap-1.5"
            >
              <Globe className="h-4 w-4" />
              <span className="text-xs font-semibold">{lang === "en" ? "EN" : "বাং"}</span>
            </Button>

            <Button variant="ghost" size="icon" onClick={toggleTheme}>
              {theme === "dark" ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
            </Button>

            <Button variant="ghost" size="icon" onClick={() => navigate("notifications")} className="relative">
              <Bell className="h-5 w-5" />
              {unreadCount > 0 && (
                <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-destructive" />
              )}
            </Button>

            <div className="relative">
              <button
                onClick={() => setUserMenuOpen(!userMenuOpen)}
                className="flex items-center gap-2 rounded-lg p-1 pr-2 hover:bg-accent"
              >
                <div className="flex h-8 w-8 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
                  {initials(displayFullName)}
                </div>
                <div className="hidden text-left sm:block">
                  <p className="text-xs font-medium leading-tight max-w-[140px] truncate">{displayFullName}</p>
                  <p className="text-[10px] text-muted-foreground">
                    {displayRoleLabel}
                  </p>
                </div>
                <ChevronDown className="h-3 w-3 text-muted-foreground" />
              </button>

              {userMenuOpen && (
                <>
                  <div className="fixed inset-0 z-30" onClick={() => setUserMenuOpen(false)} />
                  <div className="absolute right-0 top-full z-40 mt-2 w-60 rounded-lg border bg-popover text-popover-foreground p-1 shadow-lg">
                    <div className="px-3 py-2 border-b mb-1">
                      <p className="text-sm font-medium truncate">{displayFullName}</p>
                      <p className="text-xs text-muted-foreground truncate">{displayEmail}</p>
                      <div className="mt-1.5 flex items-center gap-1.5 flex-wrap">
                        <Badge variant="secondary" className="text-[10px]">{displayRoleLabel}</Badge>
                        {displayEmployeeCode && (
                          <Badge variant="outline" className="text-[10px] font-mono">{displayEmployeeCode}</Badge>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setUserMenuOpen(false);
                        window.dispatchEvent(new CustomEvent("hamko_check_app_update", { detail: { manual: true } }));
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-foreground hover:bg-accent transition-colors"
                    >
                      <Download className="h-4 w-4 text-primary" />
                      <span className="flex-1 text-left">
                        {lang === "bn" ? "অ্যাপ আপডেট চেক করুন" : "Check for Updates"}
                      </span>
                      {availableUpdateVersion && (
                        <Badge className="text-[10px] px-1.5 py-0 bg-emerald-600 text-white">
                          v{availableUpdateVersion}
                        </Badge>
                      )}
                    </button>
                    {biometricStatus.isNative && biometricStatus.available && (
                      <>
                        {biometricStatus.enrolled ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setUserMenuOpen(false);
                                lockWithBiometric();
                                navigate("/login");
                              }}
                              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-foreground hover:bg-accent transition-colors"
                            >
                              <Lock className="h-4 w-4 text-primary" />
                              <span className="flex-1 text-left">
                                {lang === "bn" ? "অ্যাপ লক করুন" : "Lock App"}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                setUserMenuOpen(false);
                                await disableBiometricLogin();
                                toast.info(
                                  lang === "bn"
                                    ? "ফিঙ্গারপ্রিন্ট লগইন বন্ধ করা হয়েছে।"
                                    : "Fingerprint Login disabled.",
                                );
                              }}
                              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-muted-foreground hover:bg-accent transition-colors"
                            >
                              <Fingerprint className="h-4 w-4" />
                              <span className="flex-1 text-left">
                                {lang === "bn" ? "ফিঙ্গারপ্রিন্ট বন্ধ করুন" : "Disable Fingerprint"}
                              </span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={async () => {
                              setUserMenuOpen(false);
                              const res = await enableBiometricLogin(lang);
                              if (res.enrolled) {
                                toast.success(
                                  lang === "bn"
                                    ? "ফিঙ্গারপ্রিন্ট লগইন চালু হয়েছে!"
                                    : "Fingerprint Login enabled!",
                                );
                              } else if (!res.cancelled) {
                                toast.error(res.message || "Could not enable Fingerprint Login.");
                              }
                            }}
                            className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-foreground hover:bg-accent transition-colors"
                          >
                            <Fingerprint className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                            <span className="flex-1 text-left">
                              {lang === "bn" ? "ফিঙ্গারপ্রিন্ট লগইন চালু করুন" : "Enable Fingerprint Login"}
                            </span>
                          </button>
                        )}
                      </>
                    )}
                    <button
                      onClick={async () => {
                        setUserMenuOpen(false);
                        await signOut();
                        navigate("/login");
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-destructive hover:bg-destructive/10"
                    >
                      <LogOut className="h-4 w-4" />
                      {t("signOut")}
                    </button>
                    {biometricStatus.isNative && biometricStatus.enrolled && (
                      <button
                        type="button"
                        onClick={async () => {
                          setUserMenuOpen(false);
                          await signOut({ forgetDevice: true });
                          navigate("/login");
                        }}
                        className="flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive transition-colors"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                        <span>{lang === "bn" ? "ডিভাইস ভুলুন ও সাইন আউট" : "Sign Out & Forget Device"}</span>
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
            </div>
          </header>
        )}

        {/* Page content */}
        <main
          data-apk-main={isMobileViewport ? "" : undefined}
          className={isMobileViewport ? "p-3.5 pb-[calc(6rem+env(safe-area-inset-bottom))]" : "px-4 py-4 sm:px-6 lg:px-8 lg:py-5"}
        >
          <div className={isMobileViewport ? "w-full min-w-0" : "mx-auto w-full max-w-[1520px] min-w-0"}>
            {children}
          </div>
        </main>
      </div>

      {/* Fixed Mobile/Tablet Bottom Navigation Bar — STRICTLY mounted on < 1024px only */}
      {isMobileViewport && (
      <nav
        data-apk-bottom-nav=""
        aria-label="Mobile quick navigation"
        className="fixed bottom-0 inset-x-0 z-30 lg:hidden pb-[env(safe-area-inset-bottom)] border-t border-white/75 dark:border-white/12 bg-white/75 dark:bg-slate-950/75 backdrop-blur-2xl backdrop-saturate-200 shadow-[0_-4px_24px_rgba(31,38,135,0.06)] dark:shadow-[0_-4px_24px_rgba(0,0,0,0.35)] print:hidden"
      >
        <div className="grid grid-cols-5 items-center h-16 px-2 max-w-lg mx-auto">
          {/* 1. Home / Dashboard */}
          <button
            type="button"
            data-apk-nav-active={activeRoute === "dashboard" ? "true" : "false"}
            onClick={() => {
              setSidebarOpen(false);
              navigate("dashboard");
            }}
            className={cn(
              "flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl transition-colors",
              activeRoute === "dashboard"
                ? "text-primary font-bold"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <LayoutDashboard className="h-5 w-5" />
            <span className="text-[10px] leading-tight">{lang === "bn" ? "হোম" : "Home"}</span>
          </button>

          {/* 2. Orders */}
          <button
            type="button"
            data-apk-nav-active={activeRoute === "orders" && path !== "/orders/create" ? "true" : "false"}
            onClick={() => {
              setSidebarOpen(false);
              navigate("orders");
            }}
            className={cn(
              "flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl transition-colors",
              activeRoute === "orders" && path !== "/orders/create"
                ? "text-primary font-bold"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <ShoppingCart className="h-5 w-5" />
            <span className="text-[10px] leading-tight">{lang === "bn" ? "অর্ডার" : "Orders"}</span>
          </button>

          {/* 3. Center Floating Brand Action: + New Order */}
          <div className="flex flex-col items-center justify-center">
            <button
              type="button"
              data-apk-fab=""
              onClick={() => {
                setSidebarOpen(false);
                navigate("orders/create");
              }}
              className="-mt-5 flex h-12 w-12 items-center justify-center rounded-full bg-gradient-to-br from-sky-500 via-primary to-blue-600 text-white shadow-lg shadow-primary/30 ring-4 ring-white/90 dark:ring-slate-950/90 active:scale-95 transition-transform"
              title={lang === "bn" ? "+ নতুন অর্ডার" : "+ New Order"}
            >
              <Plus className="h-6 w-6" />
            </button>
            <span className="text-[10px] font-bold text-primary leading-tight mt-0.5">
              {lang === "bn" ? "+ নতুন" : "+ New"}
            </span>
          </div>

          {/* 4. Customers (CRM) */}
          <button
            type="button"
            data-apk-nav-active={activeRoute === "customers" ? "true" : "false"}
            onClick={() => {
              setSidebarOpen(false);
              navigate("customers");
            }}
            className={cn(
              "flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl transition-colors",
              activeRoute === "customers"
                ? "text-primary font-bold"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Users className="h-5 w-5" />
            <span className="text-[10px] leading-tight">{lang === "bn" ? "কাস্টমার" : "Customers"}</span>
          </button>

          {/* 5. Menu / More Drawer */}
          <button
            type="button"
            data-apk-nav-active={sidebarOpen ? "true" : "false"}
            onClick={() => setSidebarOpen((prev) => !prev)}
            className={cn(
              "flex flex-col items-center justify-center gap-0.5 py-1 rounded-xl transition-colors",
              sidebarOpen
                ? "text-primary font-bold"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Menu className="h-5 w-5" />
            <span className="text-[10px] leading-tight">{lang === "bn" ? "মেনু" : "Menu"}</span>
          </button>
        </div>
      </nav>
      )}
    </div>
  );
}
