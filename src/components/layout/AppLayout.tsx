import { useState, useEffect, useRef, type ReactNode } from "react";
import {
  Menu, X, Moon, Sun, Globe, Bell, LogOut, ChevronDown, ChevronRight,
  LayoutDashboard, Users, Package, ShoppingCart, Truck, Warehouse,
  Wallet, MapPin, BarChart3, UserCog, Download, BookOpen, Plus, ArrowLeft,
  Fingerprint, Lock, ShieldCheck, UserX, ClipboardList,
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
import { pushBackButtonModalHandler } from "@/components/ui/dialog";
import { STORAGE_KEYS, getLocalData, ensureCrossPlatformCacheConsistency } from "@/utils/localStore";
import { pullFreshCloudStateToLocalStore } from "@/utils/cloudSync";
import { initRealtimeSync, isRealtimeConnected } from "@/services/realtimeSync";

import { Sidebar, navItems, type NavItem } from "@/components/Sidebar";
export type { NavItem };

function getDhakaGreeting(lang: string): string {
  let hour = new Date().getHours();
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Dhaka",
      hour: "numeric",
      hour12: false,
    }).formatToParts(new Date());
    const hr = Number(parts.find((p) => p.type === "hour")?.value);
    if (Number.isFinite(hr)) hour = hr % 24;
  } catch {
    // Fallback to local clock
  }
  if (hour >= 5 && hour < 12) return lang === "bn" ? "শুভ সকাল" : "Good Morning";
  if (hour >= 12 && hour < 17) return lang === "bn" ? "শুভ অপরাহ্ণ" : "Good Afternoon";
  if (hour >= 17 && hour < 21) return lang === "bn" ? "শুভ সন্ধ্যা" : "Good Evening";
  return lang === "bn" ? "শুভ রাত্রি" : "Good Night";
}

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
  const [quickNewOpen, setQuickNewOpen] = useState(false);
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

  // Register Android hardware back button handler for mobile Account Sheet & Drawer (< 1024px)
  useEffect(() => {
    if (!isMobileViewport || !userMenuOpen) return;
    const unregister = pushBackButtonModalHandler(() => setUserMenuOpen(false));
    document.body.style.overflow = "hidden";
    return () => {
      unregister();
      document.body.style.overflow = "";
    };
  }, [isMobileViewport, userMenuOpen]);

  useEffect(() => {
    if (!isMobileViewport || !sidebarOpen) return;
    const unregister = pushBackButtonModalHandler(() => setSidebarOpen(false));
    return () => unregister();
  }, [isMobileViewport, sidebarOpen]);

  useEffect(() => {
    if (!isMobileViewport || !quickNewOpen) return;
    const unregister = pushBackButtonModalHandler(() => setQuickNewOpen(false));
    document.body.style.overflow = "hidden";
    return () => {
      unregister();
      document.body.style.overflow = "";
    };
  }, [isMobileViewport, quickNewOpen]);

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

  const cleanMobilePath = (path || "/").split("?")[0].split("#")[0];
  const activeRoute = cleanMobilePath === "/" ? "dashboard" : cleanMobilePath.replace(/^\//, "").split("/")[0];
  const isCreateOrderRoute =
    cleanMobilePath === "/orders/create" ||
    cleanMobilePath.startsWith("/orders/create") ||
    activeRoute === "order-create" ||
    activeRoute === "create-order" ||
    cleanMobilePath === "/sales/entry" ||
    cleanMobilePath === "/sales-entry" ||
    cleanMobilePath === "/sales/new" ||
    cleanMobilePath === "/sales-order";
  const isCreateProcurementRoute =
    cleanMobilePath === "/procurement/new" ||
    cleanMobilePath === "/procurement/entry" ||
    cleanMobilePath === "/procurement-entry" ||
    cleanMobilePath === "/purchases/new" ||
    cleanMobilePath === "/purchase-invoice";

  // Strictly validate displayed user identity against the authenticated Supabase session user
  const verifiedProfile = doesProfileMatchAuthUser(profile, user) ? profile : null;
  const verifiedRole = resolveVerifiedRole(verifiedProfile, user);
  const canAccessAccounts =
    verifiedRole.isSuperAdmin ||
    verifiedRole.isManagerOrAdmin ||
    verifiedRole.isSalesOfficer ||
    verifiedRole.normalizedRole.includes("accountant");
  const canAccessSfa =
    verifiedRole.isSuperAdmin || verifiedRole.isManagerOrAdmin || verifiedRole.isSalesOfficer;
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
          /* Mobile & Tablet Top Header (<1024px): bKash/Nagad-inspired Profile/Greeting Bar + Bordered Circular Utility Icons */
          <header data-apk-header="" className="lg:hidden sticky top-0 z-20 flex min-h-14 pt-[env(safe-area-inset-top)] items-center gap-2 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-950/95 text-foreground px-3 sm:px-4 backdrop-blur-md shadow-2xs">
            {activeRoute !== "dashboard" ? (
              <Button
                variant="ghost"
                size="icon"
                className="h-10 w-10 rounded-full bg-slate-50 dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shrink-0"
                onClick={() => {
                  if (isCreateOrderRoute) {
                    navigate("/orders");
                  } else if (isCreateProcurementRoute) {
                    navigate("/procurement");
                  } else {
                    navigate("/dashboard");
                  }
                }}
                title={
                  isCreateOrderRoute
                    ? lang === "bn"
                      ? "অর্ডার তালিকায় ফিরুন"
                      : "Back to Orders"
                    : lang === "bn"
                      ? "ড্যাশবোর্ডে ফিরুন"
                      : "Back to Dashboard"
                }
              >
                <ArrowLeft className="h-4 w-4" />
              </Button>
            ) : (
              <button
                type="button"
                onClick={() => setUserMenuOpen(true)}
                aria-label={lang === "bn" ? "অ্যাকাউন্ট ও সেটিংস খুলুন" : "Open account & settings"}
                className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-sky-500 to-blue-600 text-white text-xs font-bold shadow-sm ring-2 ring-sky-100 dark:ring-sky-900/60 active:scale-95 transition-transform"
              >
                {initials(displayFullName)}
                {availableUpdateVersion && (
                  <span
                    className="absolute -right-0.5 -top-0.5 h-3 w-3 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-slate-950 animate-pulse"
                    title={`Update v${availableUpdateVersion} available`}
                  />
                )}
              </button>
            )}

            <div className="flex-1 min-w-0">
              {activeRoute === "dashboard" ? (
                <button
                  type="button"
                  onClick={() => setUserMenuOpen(true)}
                  className="flex flex-col text-left min-w-0 w-full focus:outline-none"
                >
                  <span className="text-[11px] font-medium text-muted-foreground leading-tight truncate">
                    {getDhakaGreeting(lang)}
                  </span>
                  <h1 className="text-[15px] font-bold leading-tight truncate text-foreground">
                    {displayFullName}
                  </h1>
                </button>
              ) : (
                <>
                  <h1 className="text-[15px] sm:text-base font-bold leading-tight truncate text-foreground">
                    {t(navItems.find((n) => String(n.path) === String(activeRoute))?.key ?? "dashboard")}
                  </h1>
                  <p className="text-[10.5px] sm:text-[11px] font-medium text-muted-foreground leading-tight truncate">
                    {lang === "bn" ? "হামকো কুকওয়্যার ERP" : "HAMKO Cookware ERP"}
                  </p>
                </>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                variant="ghost"
                size="icon"
                onClick={() => navigate("notifications")}
                className="relative h-9 w-9 rounded-full bg-slate-50 dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shrink-0"
                aria-label={lang === "bn" ? "নোটিফিকেশন" : "Notifications"}
              >
                <Bell className="h-4 w-4" />
                {unreadCount > 0 && (
                  <span className="absolute -right-1 -top-1 inline-flex min-w-[18px] h-[18px] items-center justify-center rounded-full bg-rose-600 px-1 text-[10px] font-bold leading-none text-white tabular-nums ring-2 ring-white dark:ring-slate-950">
                    {unreadCount > 99 ? "99+" : unreadCount}
                  </span>
                )}
              </Button>

              {activeRoute !== "dashboard" && (
                <button
                  type="button"
                  onClick={() => setUserMenuOpen(true)}
                  aria-label={lang === "bn" ? "অ্যাকাউন্ট ও সেটিংস" : "Account & Settings"}
                  className="relative flex items-center rounded-full p-0.5 hover:bg-accent transition-colors shrink-0"
                >
                  <div className="flex h-9 w-9 items-center justify-center rounded-full bg-sky-100 dark:bg-sky-950/70 text-sky-800 dark:text-sky-200 border border-sky-200 dark:border-sky-800/70 text-xs font-bold shadow-2xs">
                    {initials(displayFullName)}
                  </div>
                  {availableUpdateVersion && (
                    <span
                      className="absolute right-0 top-0 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-background animate-pulse"
                      title={`Update v${availableUpdateVersion} available`}
                    />
                  )}
                </button>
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

      {/* Fixed Mobile/Tablet Bottom Navigation Bar — STRICTLY mounted on < 1024px only (Nagad-style Center Floating Action + Clear Active State) */}
      {isMobileViewport && (
      <nav
        data-apk-bottom-nav=""
        aria-label="Mobile quick navigation"
        className="fixed bottom-0 inset-x-0 z-30 lg:hidden pb-[env(safe-area-inset-bottom)] border-t border-slate-200 dark:border-slate-800 bg-white/98 dark:bg-[#0F1829]/98 backdrop-blur-xl shadow-[0_-4px_24px_rgba(15,23,42,0.08)] dark:shadow-[0_-6px_28px_rgba(0,0,0,0.5)] print:hidden"
      >
        <div className="grid grid-cols-5 items-end h-[66px] px-1.5 pb-1 max-w-lg mx-auto">
          {/* 1. Home / Dashboard */}
          <button
            type="button"
            data-apk-nav-active={activeRoute === "dashboard" && !quickNewOpen && !sidebarOpen ? "true" : "false"}
            onClick={() => {
              setSidebarOpen(false);
              setUserMenuOpen(false);
              setQuickNewOpen(false);
              navigate("/dashboard");
            }}
            className={cn(
              "relative flex flex-col items-center justify-center gap-0.5 py-1.5 min-h-[48px] rounded-2xl transition-all",
              activeRoute === "dashboard" && !quickNewOpen && !sidebarOpen
                ? "text-sky-700 dark:text-sky-300 font-bold"
                : "text-slate-500 dark:text-slate-400 hover:text-foreground",
            )}
          >
            <LayoutDashboard className="h-[20px] w-[20px]" />
            <span className="text-[10.5px] leading-tight">{lang === "bn" ? "হোম" : "Home"}</span>
          </button>

          {/* 2. Orders List / History */}
          <button
            type="button"
            data-apk-nav-active={activeRoute === "orders" && !isCreateOrderRoute && !quickNewOpen && !sidebarOpen ? "true" : "false"}
            onClick={() => {
              setSidebarOpen(false);
              setUserMenuOpen(false);
              setQuickNewOpen(false);
              navigate("/orders");
            }}
            className={cn(
              "relative flex flex-col items-center justify-center gap-0.5 py-1.5 min-h-[48px] rounded-2xl transition-all",
              activeRoute === "orders" && !isCreateOrderRoute && !quickNewOpen && !sidebarOpen
                ? "text-sky-700 dark:text-sky-300 font-bold"
                : "text-slate-500 dark:text-slate-400 hover:text-foreground",
            )}
          >
            <ClipboardList className="h-[20px] w-[20px]" />
            <span className="text-[10.5px] leading-tight">{lang === "bn" ? "অর্ডার" : "Orders"}</span>
          </button>

          {/* 3. Center Elevated Floating Action Trigger: Quick Create Sheet (+ New) */}
          <div className="flex flex-col items-center justify-end pb-0.5">
            <button
              type="button"
              data-apk-fab=""
              aria-expanded={quickNewOpen}
              onClick={() => {
                setSidebarOpen(false);
                setUserMenuOpen(false);
                setQuickNewOpen((prev) => !prev);
              }}
              aria-label={lang === "bn" ? "দ্রুত নতুন তৈরি করুন" : "Quick Create Actions"}
              className="-mt-6 flex h-14 w-14 items-center justify-center rounded-full bg-gradient-to-br from-sky-500 via-sky-600 to-blue-700 text-white shadow-lg shadow-sky-600/35 ring-4 ring-[#F4F6FA] dark:ring-[#070D19] active:scale-95 transition-transform"
              title={lang === "bn" ? "দ্রুত নতুন তৈরি করুন" : "Quick Create"}
            >
              <Plus className={cn("h-6 w-6 stroke-[2.5] transition-transform duration-200", quickNewOpen && "rotate-45")} />
            </button>
            <span className="text-[10px] font-bold text-sky-700 dark:text-sky-300 leading-tight mt-0.5">
              {lang === "bn" ? "নতুন" : "New"}
            </span>
          </div>

          {/* 4. Customers (CRM) */}
          <button
            type="button"
            data-apk-nav-active={activeRoute === "customers" && !quickNewOpen && !sidebarOpen ? "true" : "false"}
            onClick={() => {
              setSidebarOpen(false);
              setUserMenuOpen(false);
              setQuickNewOpen(false);
              navigate("/customers");
            }}
            className={cn(
              "relative flex flex-col items-center justify-center gap-0.5 py-1.5 min-h-[48px] rounded-2xl transition-all",
              activeRoute === "customers" && !quickNewOpen && !sidebarOpen
                ? "text-sky-700 dark:text-sky-300 font-bold"
                : "text-slate-500 dark:text-slate-400 hover:text-foreground",
            )}
          >
            <Users className="h-[20px] w-[20px]" />
            <span className="text-[10.5px] leading-tight">{lang === "bn" ? "কাস্টমার" : "Customers"}</span>
          </button>

          {/* 5. Menu / Modules Drawer */}
          <button
            type="button"
            data-apk-nav-active={sidebarOpen ? "true" : "false"}
            onClick={() => {
              setUserMenuOpen(false);
              setQuickNewOpen(false);
              setSidebarOpen((prev) => !prev);
            }}
            className={cn(
              "relative flex flex-col items-center justify-center gap-0.5 py-1.5 min-h-[48px] rounded-2xl transition-all",
              sidebarOpen
                ? "text-sky-700 dark:text-sky-300 font-bold"
                : "text-slate-500 dark:text-slate-400 hover:text-foreground",
            )}
          >
            <Menu className="h-[20px] w-[20px]" />
            <span className="text-[10.5px] leading-tight">{lang === "bn" ? "মেনু" : "Menu"}</span>
          </button>
        </div>
      </nav>
      )}

      {/* Mobile Quick-Action Creation Sheet (< 1024px ONLY — triggered by Center + New FAB) */}
      {isMobileViewport && quickNewOpen && (
        <div
          className="fixed inset-0 z-50 lg:hidden flex flex-col justify-end bg-slate-950/55 backdrop-blur-xs animate-in fade-in duration-150 print:hidden"
          onClick={() => setQuickNewOpen(false)}
        >
          <div
            data-apk-quick-new-sheet=""
            role="dialog"
            aria-modal="true"
            aria-label={lang === "bn" ? "দ্রুত নতুন তৈরি করুন" : "Quick Create"}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-h-[82dvh] overflow-y-auto overscroll-contain rounded-t-3xl bg-[#F4F6FA] dark:bg-[#070D19] border-t border-slate-200 dark:border-slate-800 shadow-[0_-12px_40px_rgba(15,23,42,0.22)] dark:shadow-[0_-14px_44px_rgba(0,0,0,0.68)] pb-[max(1.5rem,calc(env(safe-area-inset-bottom)+1rem))] animate-in slide-in-from-bottom-4 duration-200"
          >
            <div className="flex items-center justify-between gap-3 px-4 pt-3.5 pb-3 border-b border-slate-200/80 dark:border-slate-800/80 bg-white/95 dark:bg-[#0F1829]/95 rounded-t-3xl">
              <div>
                <h2 className="text-sm font-bold text-foreground leading-tight">
                  {lang === "bn" ? "দ্রুত নতুন তৈরি করুন" : "Quick Create"}
                </h2>
                <p className="text-[11px] text-muted-foreground leading-tight mt-0.5">
                  {lang === "bn" ? "পছন্দের অ্যাকশনটি নির্বাচন করুন" : "Choose a creation flow"}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setQuickNewOpen(false)}
                aria-label={lang === "bn" ? "বন্ধ করুন" : "Close quick create"}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 text-muted-foreground hover:text-foreground active:scale-95 transition-transform"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-4 space-y-2.5">
              {/* 1. New Order */}
              <button
                type="button"
                onClick={() => {
                  setQuickNewOpen(false);
                  navigate("/orders/create");
                }}
                className="flex w-full items-center gap-3.5 rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-[#0F1829] p-3.5 text-left shadow-2xs hover:border-sky-400/60 active:scale-[0.98] transition-all"
              >
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border bg-sky-50 text-sky-700 border-sky-200/80 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/25">
                  <ShoppingCart className="h-5 w-5" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[14px] font-bold text-foreground leading-snug">
                    {lang === "bn" ? "নতুন অর্ডার" : "New Order"}
                  </p>
                  <p className="text-xs text-muted-foreground leading-snug mt-0.5">
                    {lang === "bn" ? "সেলস ইনভয়েস ও পণ্য যুক্ত করুন" : "Create sales invoice & line items"}
                  </p>
                </div>
                <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
              </button>

              {/* 2. Cash Collection */}
              {canAccessAccounts && (
                <button
                  type="button"
                  onClick={() => {
                    setQuickNewOpen(false);
                    navigate("/accounts?tab=collections&action=new");
                  }}
                  className="flex w-full items-center gap-3.5 rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-[#0F1829] p-3.5 text-left shadow-2xs hover:border-emerald-400/60 active:scale-[0.98] transition-all"
                >
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border bg-emerald-50 text-emerald-700 border-emerald-200/80 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/25">
                    <Wallet className="h-5 w-5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-[14px] font-bold text-foreground leading-snug">
                      {lang === "bn" ? "নগদ কালেকশন" : "Cash Collection"}
                    </p>
                    <p className="text-xs text-muted-foreground leading-snug mt-0.5">
                      {lang === "bn" ? "কাস্টমারের বকেয়া ও নগদ আদায় এন্ট্রি" : "Record customer payment & receipt"}
                    </p>
                  </div>
                  <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                </button>
              )}

              {/* 3. Field Visit */}
              {canAccessSfa && (
                <button
                  type="button"
                  onClick={() => {
                    setQuickNewOpen(false);
                    navigate("/sfa");
                  }}
                  className="flex w-full items-center gap-3.5 rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-[#0F1829] p-3.5 text-left shadow-2xs hover:border-teal-400/60 active:scale-[0.98] transition-all"
                >
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border bg-teal-50 text-teal-700 border-teal-200/80 dark:bg-teal-500/15 dark:text-teal-300 dark:border-teal-500/25">
                    <MapPin className="h-5 w-5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-[14px] font-bold text-foreground leading-snug">
                      {lang === "bn" ? "ফিল্ড ভিজিট" : "Field Visit"}
                    </p>
                    <p className="text-xs text-muted-foreground leading-snug mt-0.5">
                      {lang === "bn" ? "দোকান ভিজিট ও জিপিএস চেক-ইন" : "Log outlet check-in & daily route"}
                    </p>
                  </div>
                  <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                </button>
              )}

              {/* 4. Purchase Chalan (Financial Auditor / Admin only) */}
              {verifiedRole.isFinancialAuditor && (
                <button
                  type="button"
                  onClick={() => {
                    setQuickNewOpen(false);
                    navigate("/procurement/new");
                  }}
                  className="flex w-full items-center gap-3.5 rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-[#0F1829] p-3.5 text-left shadow-2xs hover:border-cyan-400/60 active:scale-[0.98] transition-all"
                >
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border bg-cyan-50 text-cyan-700 border-cyan-200/80 dark:bg-cyan-500/15 dark:text-cyan-300 dark:border-cyan-500/25">
                    <Truck className="h-5 w-5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-[14px] font-bold text-foreground leading-snug">
                      {lang === "bn" ? "পারচেজ চালান" : "Purchase Chalan"}
                    </p>
                    <p className="text-xs text-muted-foreground leading-snug mt-0.5">
                      {lang === "bn" ? "ফ্যাক্টরি পারচেজ ও স্টক ইন এন্ট্রি" : "Record supplier purchase & stock in"}
                    </p>
                  </div>
                  <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Nagad-Style Grouped Mobile Account & Settings Sheet (< 1024px ONLY — mounted outside backdrop-filter header) */}
      {isMobileViewport && userMenuOpen && (
        <div
          className="fixed inset-0 z-50 lg:hidden flex flex-col justify-end sm:items-center sm:justify-center bg-slate-950/55 backdrop-blur-xs animate-in fade-in duration-150 print:hidden"
          onClick={() => setUserMenuOpen(false)}
        >
          <div
            data-apk-account-sheet=""
            onClick={(e) => e.stopPropagation()}
            className="w-full sm:max-w-md max-h-[88dvh] overflow-y-auto rounded-t-3xl sm:rounded-3xl bg-[#F4F6FA] dark:bg-[#070D19] border-t sm:border border-slate-200 dark:border-slate-800 shadow-2xl pb-[max(1.25rem,env(safe-area-inset-bottom))]"
          >
            {/* Sheet Header */}
            <div className="sticky top-0 z-10 flex items-center justify-between px-4 pt-3.5 pb-2.5 bg-[#F4F6FA]/95 dark:bg-[#070D19]/95 backdrop-blur-md border-b border-slate-200/80 dark:border-slate-800/80">
              <span className="text-sm font-bold text-foreground">
                {lang === "bn" ? "আমার অ্যাকাউন্ট ও সেটিংস" : "My Account & Settings"}
              </span>
              <button
                type="button"
                onClick={() => setUserMenuOpen(false)}
                aria-label="Close account settings"
                className="flex h-9 w-9 items-center justify-center rounded-full bg-white dark:bg-[#0F1829] border border-slate-200 dark:border-slate-800 text-muted-foreground hover:text-foreground active:scale-95 transition-transform"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-4 space-y-4">
              {/* 1. Profile Identity Card */}
              <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1829] p-4 shadow-2xs space-y-3">
                <div className="flex items-center gap-3">
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-sky-500 to-blue-600 text-white text-base font-bold shadow-sm">
                    {initials(displayFullName)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-[15px] font-bold text-foreground truncate">{displayFullName}</p>
                    <p className="text-xs text-muted-foreground truncate mt-0.5">{displayEmail}</p>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 rounded-xl bg-slate-50 dark:bg-slate-900/80 border border-slate-200/80 dark:border-slate-800 px-3 py-2.5">
                  <div className="flex items-center gap-2 min-w-0">
                    <ShieldCheck className="h-4 w-4 text-sky-600 dark:text-sky-400 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-[10.5px] font-medium text-muted-foreground leading-none">
                        {lang === "bn" ? "পদবি ও স্টাফ আইডি" : "Role & Staff ID"}
                      </p>
                      <p className="text-xs font-bold text-foreground truncate mt-1">
                        {displayRoleLabel}
                      </p>
                    </div>
                  </div>
                  {displayEmployeeCode && (
                    <span className="font-mono text-xs font-bold text-sky-700 dark:text-sky-300 bg-sky-50 dark:bg-sky-950/70 border border-sky-200/80 dark:border-sky-800/70 rounded-lg px-2.5 py-1 shrink-0">
                      {displayEmployeeCode}
                    </span>
                  )}
                </div>
              </div>

              {/* 2. Grouped "General" Settings Card with Pill Toggles */}
              <div data-apk-settings-group="" className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1829] shadow-2xs overflow-hidden">
                <div className="px-4 pt-3 pb-1.5">
                  <p className="text-xs font-bold text-foreground tracking-wide">
                    {lang === "bn" ? "সাধারণ সেটিংস" : "General"}
                  </p>
                </div>
                <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {/* Language Pill Toggle */}
                  <div className="flex items-center justify-between gap-3 px-4 py-3 min-h-[52px]">
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300">
                        <Globe className="h-4 w-4" />
                      </span>
                      <span className="text-[13.5px] font-medium text-foreground truncate">
                        {lang === "bn" ? "ভাষা" : "Language"}
                      </span>
                    </div>
                    <div data-apk-pill-toggle="" className="inline-flex items-center rounded-full border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 p-0.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => setLang("bn")}
                        className={cn(
                          "px-3 py-1 rounded-full text-[11px] font-semibold transition-all",
                          lang === "bn"
                            ? "bg-sky-600 text-white dark:bg-sky-400 dark:text-slate-950 shadow-2xs"
                            : "text-slate-600 dark:text-slate-400",
                        )}
                      >
                        বাংলা
                      </button>
                      <button
                        type="button"
                        onClick={() => setLang("en")}
                        className={cn(
                          "px-3 py-1 rounded-full text-[11px] font-semibold transition-all",
                          lang === "en"
                            ? "bg-sky-600 text-white dark:bg-sky-400 dark:text-slate-950 shadow-2xs"
                            : "text-slate-600 dark:text-slate-400",
                        )}
                      >
                        ENG
                      </button>
                    </div>
                  </div>

                  {/* Theme Pill Toggle */}
                  <div className="flex items-center justify-between gap-3 px-4 py-3 min-h-[52px]">
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-300">
                        {theme === "dark" ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
                      </span>
                      <span className="text-[13.5px] font-medium text-foreground truncate">
                        {lang === "bn" ? "অ্যাপ থিম" : "Appearance"}
                      </span>
                    </div>
                    <div data-apk-pill-toggle="" className="inline-flex items-center rounded-full border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 p-0.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          if (theme === "dark") toggleTheme();
                        }}
                        className={cn(
                          "px-3 py-1 rounded-full text-[11px] font-semibold transition-all",
                          theme !== "dark"
                            ? "bg-sky-600 text-white shadow-2xs"
                            : "text-slate-600 dark:text-slate-400",
                        )}
                      >
                        {lang === "bn" ? "লাইট" : "Light"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (theme !== "dark") toggleTheme();
                        }}
                        className={cn(
                          "px-3 py-1 rounded-full text-[11px] font-semibold transition-all",
                          theme === "dark"
                            ? "bg-sky-400 text-slate-950 shadow-2xs"
                            : "text-slate-600 dark:text-slate-400",
                        )}
                      >
                        {lang === "bn" ? "ডার্ক" : "Dark"}
                      </button>
                    </div>
                  </div>

                  {/* Biometric Login Pill Toggle (Native Android only) */}
                  {biometricStatus.isNative && biometricStatus.available && (
                    <div className="flex items-center justify-between gap-3 px-4 py-3 min-h-[52px]">
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300">
                          <Fingerprint className="h-4 w-4" />
                        </span>
                        <span className="text-[13.5px] font-medium text-foreground truncate">
                          {lang === "bn" ? "ফিঙ্গারপ্রিন্ট লগইন" : "Biometric Login"}
                        </span>
                      </div>
                      <div data-apk-pill-toggle="" className="inline-flex items-center rounded-full border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 p-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={async () => {
                            if (!biometricStatus.enrolled) return;
                            await disableBiometricLogin();
                            toast.info(
                              lang === "bn"
                                ? "ফিঙ্গারপ্রিন্ট লগইন বন্ধ করা হয়েছে।"
                                : "Fingerprint Login disabled.",
                            );
                          }}
                          className={cn(
                            "px-3 py-1 rounded-full text-[11px] font-semibold transition-all",
                            !biometricStatus.enrolled
                              ? "bg-slate-700 text-white dark:bg-slate-300 dark:text-slate-950 shadow-2xs"
                              : "text-slate-600 dark:text-slate-400",
                          )}
                        >
                          OFF
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            if (biometricStatus.enrolled) return;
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
                          className={cn(
                            "px-3 py-1 rounded-full text-[11px] font-semibold transition-all",
                            biometricStatus.enrolled
                              ? "bg-sky-600 text-white dark:bg-sky-400 dark:text-slate-950 shadow-2xs"
                              : "text-slate-600 dark:text-slate-400",
                          )}
                        >
                          ON
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Lock App Chevron Row */}
                  {biometricStatus.isNative && biometricStatus.available && biometricStatus.enrolled && (
                    <button
                      type="button"
                      onClick={() => {
                        setUserMenuOpen(false);
                        lockWithBiometric();
                        navigate("/login");
                      }}
                      className="flex w-full items-center justify-between gap-3 px-4 py-3 min-h-[50px] hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300">
                          <Lock className="h-4 w-4" />
                        </span>
                        <span className="text-[13.5px] font-medium text-foreground truncate">
                          {lang === "bn" ? "অ্যাপ লক করুন" : "Lock App"}
                        </span>
                      </div>
                      <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                    </button>
                  )}
                </div>
              </div>

              {/* 3. Grouped "More Information & Security" Card with Clean Chevron Rows */}
              <div data-apk-settings-group="" className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1829] shadow-2xs overflow-hidden">
                <div className="px-4 pt-3 pb-1.5">
                  <p className="text-xs font-bold text-foreground tracking-wide">
                    {lang === "bn" ? "আরও তথ্য ও নিরাপত্তা" : "More Information"}
                  </p>
                </div>
                <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  <button
                    type="button"
                    onClick={() => {
                      setUserMenuOpen(false);
                      navigate("notifications");
                    }}
                    className="flex w-full items-center justify-between gap-3 px-4 py-3 min-h-[50px] hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                        <Bell className="h-4 w-4" />
                      </span>
                      <span className="text-[13.5px] font-medium text-foreground truncate">
                        {lang === "bn" ? "নোটিফিকেশন ইনবক্স" : "Notifications"}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {unreadCount > 0 && (
                        <span className="rounded-full bg-rose-600 px-2 py-0.5 text-[10px] font-bold text-white tabular-nums">
                          {unreadCount}
                        </span>
                      )}
                      <ChevronRight className="h-4 w-4 text-muted-foreground" />
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setUserMenuOpen(false);
                      window.dispatchEvent(new CustomEvent("hamko_check_app_update", { detail: { manual: true } }));
                    }}
                    className="flex w-full items-center justify-between gap-3 px-4 py-3 min-h-[50px] hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300">
                        <Download className="h-4 w-4" />
                      </span>
                      <span className="text-[13.5px] font-medium text-foreground truncate">
                        {lang === "bn" ? "অ্যাপ আপডেট চেক করুন" : "Check for Updates"}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {availableUpdateVersion && (
                        <Badge className="text-[10px] px-1.5 py-0 bg-emerald-600 text-white">
                          v{availableUpdateVersion}
                        </Badge>
                      )}
                      <ChevronRight className="h-4 w-4 text-muted-foreground" />
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setUserMenuOpen(false);
                      navigate("manual");
                    }}
                    className="flex w-full items-center justify-between gap-3 px-4 py-3 min-h-[50px] hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300">
                        <BookOpen className="h-4 w-4" />
                      </span>
                      <span className="text-[13.5px] font-medium text-foreground truncate">
                        {lang === "bn" ? "Info Desk গাইড ও ম্যানুয়াল" : "Info Desk & User Manual"}
                      </span>
                    </div>
                    <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                  </button>

                  <button
                    type="button"
                    onClick={async () => {
                      setUserMenuOpen(false);
                      await signOut();
                      navigate("/login");
                    }}
                    className="flex w-full items-center justify-between gap-3 px-4 py-3 min-h-[50px] text-rose-600 dark:text-rose-400 hover:bg-rose-50/70 dark:hover:bg-rose-950/30 transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-400">
                        <LogOut className="h-4 w-4" />
                      </span>
                      <span className="text-[13.5px] font-semibold truncate">{t("signOut")}</span>
                    </div>
                    <ChevronRight className="h-4 w-4 opacity-70 shrink-0" />
                  </button>
                </div>
              </div>

              {biometricStatus.isNative && biometricStatus.enrolled && (
                <div className="flex justify-center pt-0.5">
                  <button
                    type="button"
                    onClick={async () => {
                      setUserMenuOpen(false);
                      await signOut({ forgetDevice: true });
                      navigate("/login");
                    }}
                    className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-medium text-muted-foreground hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50/70 dark:hover:bg-rose-950/30 transition-colors"
                  >
                    <UserX className="h-3.5 w-3.5 shrink-0" />
                    <span>{lang === "bn" ? "ডিভাইস থেকে অ্যাকাউন্ট মুছুন" : "Forget this device"}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
