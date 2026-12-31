import { useState, useEffect, useRef, lazy, Suspense, type ReactNode } from "react";
import { toast } from "sonner";
import { useAuth, resolveVerifiedRole, hasActiveSessionToken } from "./lib/auth";
import { useRouter, resolveDeepLinkTarget } from "./router";
import { AppLayout } from "./components/layout/AppLayout";
import { Loader2 } from "lucide-react";
import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { tryHandleTopBackButtonModal } from "./components/ui/dialog";
import { initRealtimeSync, cleanupRealtimeSync, reconnectRealtimeSync } from "./services/realtimeSync";
import { pullFreshCloudStateToLocalStore } from "./utils/cloudSync";
import { AppUpdateModal, AppUpdateBanner } from "./components/AppUpdateModal";
import {
  checkForAppUpdate,
  getUpdateVersionKey,
  isAppUpdateDismissedRecently,
  type AppUpdateCheckResult,
} from "./services/appUpdateService";

// PERF-01: Route-level code splitting with React.lazy so initial entry bundle stays lean
const AuthPage = lazy(() => import("./pages/AuthPage").then((m) => ({ default: m.AuthPage })));
const LandingPage = lazy(() => import("./pages/LandingPage").then((m) => ({ default: m.LandingPage })));
const DashboardPage = lazy(() => import("./pages/DashboardPage").then((m) => ({ default: m.DashboardPage })));
const CustomersPage = lazy(() => import("./pages/CustomersPage").then((m) => ({ default: m.CustomersPage })));
const ProductsPage = lazy(() => import("./pages/ProductsPage").then((m) => ({ default: m.ProductsPage })));
const OrdersPage = lazy(() => import("./pages/OrdersPage").then((m) => ({ default: m.OrdersPage })));
const OrderCreate = lazy(() => import("./pages/OrderCreate").then((m) => ({ default: m.OrderCreate })));
const SupplierLedger = lazy(() => import("./pages/SupplierLedger").then((m) => ({ default: m.SupplierLedger })));
const PurchaseInvoice = lazy(() => import("./pages/PurchaseInvoice").then((m) => ({ default: m.PurchaseInvoice })));
const InventoryPage = lazy(() => import("./pages/InventoryPage").then((m) => ({ default: m.InventoryPage })));
const AccountsPage = lazy(() => import("./pages/AccountsPage").then((m) => ({ default: m.AccountsPage })));
const SfaPage = lazy(() => import("./pages/SfaPage").then((m) => ({ default: m.SfaPage })));
const ReportsPage = lazy(() => import("./pages/ReportsPage").then((m) => ({ default: m.ReportsPage })));
const NotificationsPage = lazy(() => import("./pages/NotificationsPage").then((m) => ({ default: m.NotificationsPage })));
const UserManagement = lazy(() => import("./pages/UserManagement").then((m) => ({ default: m.UserManagement })));
const UserManualPage = lazy(() => import("./pages/UserManualPage").then((m) => ({ default: m.UserManualPage })));
const ResetPassword = lazy(() => import("./pages/ResetPassword").then((m) => ({ default: m.ResetPassword })));
const PrintActionModal = lazy(() => import("./components/PrintActionModal").then((m) => ({ default: m.PrintActionModal })));
const BiometricEnrollModal = lazy(() => import("./components/BiometricEnrollModal").then((m) => ({ default: m.BiometricEnrollModal })));

function RouteLoadingFallback() {
  return (
    <div className="flex h-64 items-center justify-center">
      <Loader2 className="h-8 w-8 animate-spin text-primary" />
    </div>
  );
}

function ProtectedRoute({
  allowed,
  requireAdmin,
  redirectTo = "/dashboard",
  message = "Access Denied: Restricted Page",
  children,
}: {
  allowed?: boolean;
  requireAdmin?: boolean;
  redirectTo?: string;
  message?: string;
  children: ReactNode;
}) {
  const { user, profile, loading: authLoading, sessionVerified } = useAuth();
  const { navigate } = useRouter();

  const { isSuperAdmin: isAdmin } = resolveVerifiedRole(profile, user);
  const stillResolving = authLoading || !sessionVerified || (Boolean(user) && !profile);

  const isAllowed =
    !stillResolving &&
    Boolean(user && profile && profile.is_active !== false) &&
    (requireAdmin !== undefined ? (requireAdmin ? isAdmin : Boolean(allowed ?? true)) : (allowed ?? true));

  useEffect(() => {
    // [AUTH-02] Never grant access before session & authoritative DB profile are verified; redirect unauthorized direct URLs immediately
    if (!stillResolving && !isAllowed) {
      toast.error(message);
      navigate(redirectTo);
    }
  }, [stillResolving, isAllowed, navigate, redirectTo, message]);

  if (stillResolving || !isAllowed) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  return <>{children}</>;
}

export function App() {
  const { session, user, profile, loading: authLoading, sessionVerified, verifySession, biometricStatus } = useAuth();
  const { path, navigate } = useRouter();
  const [initTimeout, setInitTimeout] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<AppUpdateCheckResult | null>(null);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const navigateRef = useRef(navigate);
  const pathRef = useRef(path);
  const sessionRef = useRef(session);
  const biometricLockedRef = useRef(biometricStatus.locked);
  const lastBackPressTsRef = useRef<number>(0);
  const lastDeepLinkRef = useRef<{ url: string; ts: number }>({ url: "", ts: 0 });
  const lastUpdateCheckTsRef = useRef<number>(0);
  const notifiedVersionKeyRef = useRef<string>("");
  navigateRef.current = navigate;
  pathRef.current = path;
  sessionRef.current = session;
  biometricLockedRef.current = biometricStatus.locked;

  // [AND-01] Android Hardware Back Button handler: close open modals first, then pop nested routes,
  // and require a double-tap within 2s on top-level screens before exiting the app.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let isMounted = true;
    let backHandle: { remove: () => Promise<void> } | null = null;

    CapacitorApp.addListener("backButton", (event) => {
      if (!isMounted) return;
      // 1. Close topmost open modal/dialog first
      if (tryHandleTopBackButtonModal()) {
        return;
      }

      const activeCleanPath = (pathRef.current || "/").split("?")[0].split("#")[0];
      const isTopLevelRoute =
        activeCleanPath === "/" ||
        activeCleanPath === "" ||
        activeCleanPath === "/dashboard" ||
        activeCleanPath === "/login" ||
        activeCleanPath === "/landing";

      // 2. Navigate back cleanly on nested/secondary routes
      if (!isTopLevelRoute) {
        if (event?.canGoBack && typeof window !== "undefined" && window.history.length > 1) {
          window.history.back();
        } else {
          navigateRef.current(sessionRef.current ? "/dashboard" : "/login");
        }
        return;
      }

      // 3. Double-tap back to exit on top-level route
      const now = Date.now();
      if (now - lastBackPressTsRef.current < 2000) {
        void CapacitorApp.exitApp().catch(() => null);
      } else {
        lastBackPressTsRef.current = now;
        toast.info("Press back again to exit Hamko ERP", { duration: 1800 });
      }
    })
      .then((handle) => {
        if (!isMounted) {
          void handle.remove();
          return;
        }
        backHandle = handle;
      })
      .catch(() => null);

    return () => {
      isMounted = false;
      if (backHandle) {
        void backHandle.remove();
      }
    };
  }, []);

  // Android App Links & Deep Linking handler (warm-start appUrlOpen + cold-start getLaunchUrl)
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let isMounted = true;
    let urlOpenHandle: { remove: () => Promise<void> } | null = null;

    const handleIncomingUrl = (rawUrl?: string | null) => {
      if (!isMounted || !rawUrl) return;
      const now = Date.now();
      if (lastDeepLinkRef.current.url === rawUrl && now - lastDeepLinkRef.current.ts < 2000) {
        return;
      }
      const target = resolveDeepLinkTarget(rawUrl);
      if (!target) return;
      lastDeepLinkRef.current = { url: rawUrl, ts: now };
      navigateRef.current(target);
    };

    // 1. Cold-start: check if the app was launched directly from an App Link / notification URL
    CapacitorApp.getLaunchUrl()
      .then((launch) => {
        if (launch?.url) {
          handleIncomingUrl(launch.url);
        }
      })
      .catch(() => null);

    // 2. Warm-start: listen for App Links delivered while the app is already active/backgrounded
    CapacitorApp.addListener("appUrlOpen", (event) => {
      handleIncomingUrl(event?.url);
    })
      .then((handle) => {
        if (!isMounted) {
          void handle.remove();
          return;
        }
        urlOpenHandle = handle;
      })
      .catch(() => null);

    return () => {
      isMounted = false;
      if (urlOpenHandle) {
        void urlOpenHandle.remove();
      }
    };
  }, []);

  // In-App Mobile Update Checker (startup, foreground resume, online reconnect, 30m periodic & manual)
  useEffect(() => {
    let isMounted = true;

    const broadcastAvailableUpdate = (info: AppUpdateCheckResult | null) => {
      try {
        (window as any).__HAMKO_AVAILABLE_UPDATE__ = info?.hasUpdate ? info : null;
        window.dispatchEvent(
          new CustomEvent("hamko_app_update_available", {
            detail: info?.hasUpdate ? info : null,
          }),
        );
      } catch {
        // Ignore broadcast error
      }
    };

    const performUpdateCheck = async (isManual = false) => {
      // Background APK update checking is strictly restricted to native mobile apps
      if (!Capacitor.isNativePlatform() && !isManual) return;
      // Defer non-critical background update probes while waiting on biometric unlock so launch feels instant
      if (!isManual && biometricLockedRef.current) return;

      const now = Date.now();
      // Throttle background checks to at most once every 15 seconds (manual checks always bypass)
      if (!isManual && now - lastUpdateCheckTsRef.current < 15_000) {
        return;
      }
      lastUpdateCheckTsRef.current = now;

      try {
        const result = await checkForAppUpdate({ forceFresh: isManual });
        if (!isMounted) return;

        if (result.hasUpdate) {
          const versionKey = getUpdateVersionKey(result.latestVersion, result.latestVersionCode);
          const isNewerDiscovery = notifiedVersionKeyRef.current !== versionKey;

          setUpdateInfo(result);
          broadcastAvailableUpdate(result);
          if (isNewerDiscovery) {
            setUpdateBannerDismissed(false);
          }

          const shouldOpenModal =
            isManual ||
            result.isForced ||
            !isAppUpdateDismissedRecently(result.latestVersion, result.latestVersionCode);

          if (shouldOpenModal) {
            setShowUpdateModal(true);
          }

          // Always notify once per newly detected version with a 1-click Update action toast
          if (!isManual && isNewerDiscovery) {
            notifiedVersionKeyRef.current = versionKey;
            if (!shouldOpenModal) {
              toast.info(`নতুন ভার্সন v${result.latestVersion} পাওয়া গেছে!`, {
                description: "এক ক্লিকেই অ্যাপের ভেতরে নতুন আপডেট ইনস্টল করুন।",
                duration: 9000,
                action: {
                  label: "আপডেট করুন",
                  onClick: () => setShowUpdateModal(true),
                },
              });
            }
          }
        } else {
          setUpdateInfo(null);
          broadcastAvailableUpdate(null);
          if (isManual) {
            toast.success(`You are using the latest version (v${result.currentVersion})`);
          }
        }
      } catch (err) {
        console.warn("[AppUpdate] Version check background notice:", err);
      }
    };

    // 1. Initial startup check
    const timer = setTimeout(() => {
      void performUpdateCheck(false);
    }, 1500);

    // 2. Mobile app resume listener via Capacitor App plugin ([AND-04] offline-safe resume sync & session refresh)
    let listenerHandle: any = null;
    if (Capacitor.isNativePlatform()) {
      CapacitorApp.addListener("appStateChange", (state) => {
        if (!state.isActive) return;
        // While biometric lock screen is active, defer all background network work until unlock succeeds
        if (biometricLockedRef.current) return;
        // Skip network resume operations gracefully when offline so the app never crashes
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
        // Immediately check for native APK update against hosted version.json
        void performUpdateCheck(false);
        // Refresh auth session & pull safe incremental cloud sync if signed in
        void (async () => {
          try {
            const activeSess = await verifySession(false);
            if (activeSess && hasActiveSessionToken(activeSess)) {
              await pullFreshCloudStateToLocalStore({ silent: true });
              await reconnectRealtimeSync("capacitor_native_foreground_resume");
            }
          } catch (resumeErr) {
            console.warn("[App] Safe foreground resume notice:", resumeErr);
          }
        })();
      }).then((handle) => {
        if (!isMounted) {
          handle?.remove?.();
          return;
        }
        listenerHandle = handle;
      }).catch(() => null);
    }

    // 3. Network reconnect listener & periodic 30-minute background check on native mobile
    const handleOnline = () => {
      if (Capacitor.isNativePlatform()) {
        void performUpdateCheck(false);
      }
    };
    window.addEventListener("online", handleOnline);

    const periodicInterval = Capacitor.isNativePlatform()
      ? setInterval(() => {
          void performUpdateCheck(false);
        }, 30 * 60 * 1000)
      : null;

    // 4. Custom event listener for manual check from UI
    const handleManualCheck = (e: Event) => {
      const isManual = (e as CustomEvent)?.detail?.manual ?? true;
      void performUpdateCheck(isManual);
    };
    window.addEventListener("hamko_check_app_update", handleManualCheck);

    return () => {
      isMounted = false;
      clearTimeout(timer);
      if (periodicInterval) {
        clearInterval(periodicInterval);
      }
      if (listenerHandle?.remove) {
        listenerHandle.remove();
      }
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("hamko_check_app_update", handleManualCheck);
    };
  }, []);

  // Trigger deferred native update check smoothly once the user finishes biometric unlock
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    if (!session || biometricStatus.locked) return;
    if (lastUpdateCheckTsRef.current > 0) return;
    const timer = setTimeout(() => {
      window.dispatchEvent(new CustomEvent("hamko_check_app_update", { detail: { manual: false } }));
    }, 2200);
    return () => clearTimeout(timer);
  }, [session, biometricStatus.locked]);

  // Centralized Global Realtime Subscription (SYNC-01: strictly gated on verified auth, cleaned up on sign-out)
  useEffect(() => {
    if (!sessionVerified) return;
    if (session && hasActiveSessionToken(session)) {
      void initRealtimeSync();
    } else {
      cleanupRealtimeSync();
    }
  }, [session, sessionVerified]);

  // Hard 6.5-second fallback timeout: Force UI unlock and render login if initialization stalls on mobile
  useEffect(() => {
    const timer = setTimeout(() => {
      setInitTimeout(true);
    }, 6500);
    return () => clearTimeout(timer);
  }, []);

  const loading = authLoading && !initTimeout;
  const cleanPath = (path || "/").split("?")[0].split("#")[0];
  const isRoot = cleanPath === "/" || cleanPath === "";
  const route = isRoot ? (session ? "dashboard" : "landing") : cleanPath.replace(/^\//, "").split("/")[0];

  // Restrict public sign up route - internal ERP accounts are strictly created by Super Admin
  useEffect(() => {
    if (loading) return;
    if (cleanPath === "/signup" || route === "signup" || cleanPath.startsWith("/signup")) {
      toast.info("Registration is managed by system administrator");
      navigate(session ? "/dashboard" : "/login");
    }
  }, [cleanPath, route, session, navigate, loading]);

  // If already authenticated and visiting landing or auth pages, automatically route to dashboard
  useEffect(() => {
    if (loading) return;
    if (session && (isRoot || route === "login" || route === "signin" || route === "auth" || route === "landing" || cleanPath === "/login" || cleanPath === "/signin" || cleanPath === "/landing")) {
      if (cleanPath !== "/dashboard") {
        navigate("/dashboard");
      }
    }
  }, [session, route, cleanPath, isRoot, navigate, loading]);

  // Protected Route enforcement:
  // When unauthenticated, visiting internal ERP routes (Dashboard, Orders, CRM/Customers, Products, etc.)
  // immediately navigates to /login so protected modules cannot be accessed without logging in.
  useEffect(() => {
    if (loading) return;
    if (!session) {
      const publicRoutes = ["login", "signin", "auth", "signup", "reset-password", "landing", "about", "welcome", "manual", "user-manual", "guide", "help"];
      if (!publicRoutes.includes(route) && !isRoot) {
        navigate("/login");
      }
    }
  }, [session, loading, route, isRoot, navigate]);

  // Strict Role-based access control (RBAC) bound to verified Supabase auth UID & email
  const { normalizedRole: userRole, isSalesOfficer, isSuperAdmin, isFinancialAuditor, isManagerOrAdmin } = resolveVerifiedRole(profile, user);
  const isAccountant = userRole.includes("accountant");
  const canAccessAccounts = isSuperAdmin || isManagerOrAdmin || isAccountant || isSalesOfficer;
  const canAccessSfa = isSuperAdmin || isManagerOrAdmin || isSalesOfficer;

  const page = (() => {
    if (
      cleanPath === "/orders/create" ||
      cleanPath.startsWith("/orders/create") ||
      cleanPath === "/sales/entry" ||
      cleanPath === "/sales-entry" ||
      cleanPath === "/sales/new" ||
      cleanPath === "/sales-order"
    ) {
      return <OrderCreate />;
    }
    if (cleanPath === "/procurement/new" || cleanPath === "/procurement/entry" || cleanPath === "/procurement-entry" || cleanPath === "/purchases/new" || cleanPath === "/purchase-invoice") {
      return (
        <ProtectedRoute allowed={isFinancialAuditor} redirectTo="/dashboard" message="Access Denied: Procurement is restricted to authorized finance/admin roles">
          <PurchaseInvoice />
        </ProtectedRoute>
      );
    }

    switch (route) {
      case "dashboard": return <DashboardPage />;
      case "customers": return <CustomersPage />;
      case "products": return <ProductsPage />;
      case "orders": return <OrdersPage />;
      case "order-create":
      case "create-order": return <OrderCreate />;
      case "procurement":
      case "supplier-ledger":
      case "suppliers":
        return (
          <ProtectedRoute allowed={isFinancialAuditor} redirectTo="/dashboard" message="Access Denied: Procurement is restricted to authorized finance/admin roles">
            <SupplierLedger />
          </ProtectedRoute>
        );
      case "inventory": return <InventoryPage />;
      case "accounts":
      case "collections":
      case "cash-collection":
      case "cash-collections":
      case "cashbook":
        return (
          <ProtectedRoute
            allowed={canAccessAccounts}
            redirectTo="/dashboard"
            message="Access Denied: Accounts & Collections is restricted"
          >
            <AccountsPage />
          </ProtectedRoute>
        );
      case "sfa":
        return (
          <ProtectedRoute
            allowed={canAccessSfa}
            redirectTo="/dashboard"
            message="Access Denied: SFA & Field Operations is restricted to sales staff and managers"
          >
            <SfaPage />
          </ProtectedRoute>
        );
      case "reports":
        return (
          <ProtectedRoute
            requireAdmin
            allowed={isSuperAdmin}
            redirectTo="/dashboard"
            message="Access Denied: Financial reports are restricted to administrators"
          >
            <ReportsPage />
          </ProtectedRoute>
        );
      case "users":
      case "user-management":
        return (
          <ProtectedRoute allowed={isSuperAdmin} requireAdmin redirectTo="/dashboard" message="Access Denied: User Management is restricted to Super Admins">
            <UserManagement />
          </ProtectedRoute>
        );
      case "notifications": return <NotificationsPage />;
      case "manual":
      case "user-manual":
      case "guide":
      case "help":
        return <UserManualPage />;
      case "reset-password": return <ResetPassword />;
      default: return <DashboardPage />;
    }
  })();

  const view = (() => {
    if (loading) {
      return (
        <div className="flex h-screen items-center justify-center">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      );
    }

    if (cleanPath === "/reset-password" || cleanPath.startsWith("/reset-password") || route === "reset-password") {
      return (
        <ErrorBoundary name="ResetPassword">
          <Suspense fallback={<RouteLoadingFallback />}>
            <ResetPassword />
          </Suspense>
        </ErrorBoundary>
      );
    }

    if (!session) {
      if (route === "signup" || cleanPath === "/signup" || cleanPath.startsWith("/signup")) {
        return (
          <ErrorBoundary name="AuthPage:SignUp">
            <Suspense fallback={<RouteLoadingFallback />}>
              <AuthPage />
            </Suspense>
          </ErrorBoundary>
        );
      }
      if (route === "signin" || route === "auth" || route === "login" || cleanPath === "/login" || cleanPath === "/signin") {
        return (
          <ErrorBoundary name="AuthPage:SignIn">
            <Suspense fallback={<RouteLoadingFallback />}>
              <AuthPage />
            </Suspense>
          </ErrorBoundary>
        );
      }
      if (route === "manual" || route === "user-manual" || route === "guide" || route === "help") {
        return (
          <ErrorBoundary name="PublicManual">
            <div className="max-w-6xl mx-auto p-4 sm:p-6">
              <Suspense fallback={<RouteLoadingFallback />}>
                <UserManualPage />
              </Suspense>
            </div>
          </ErrorBoundary>
        );
      }
      const isExplicitLandingRoute =
        !isRoot &&
        (route === "landing" ||
          cleanPath === "/landing" ||
          route === "about" ||
          cleanPath === "/about" ||
          route === "welcome" ||
          cleanPath === "/welcome");

      if (isExplicitLandingRoute) {
        return (
          <ErrorBoundary name="LandingPage">
            <Suspense fallback={<RouteLoadingFallback />}>
              <LandingPage />
            </Suspense>
          </ErrorBoundary>
        );
      }
      if (biometricStatus.locked) {
        return (
          <ErrorBoundary name="AuthPage:BiometricLock">
            <Suspense fallback={<RouteLoadingFallback />}>
              <AuthPage />
            </Suspense>
          </ErrorBoundary>
        );
      }
      if (isRoot) {
        return (
          <ErrorBoundary name="LandingPage">
            <Suspense fallback={<RouteLoadingFallback />}>
              <LandingPage />
            </Suspense>
          </ErrorBoundary>
        );
      }
      // Protected routes fallback: Unauthenticated users visiting any protected route see the Login Page
      return (
        <ErrorBoundary name="AuthPage:ProtectedLogin">
          <Suspense fallback={<RouteLoadingFallback />}>
            <AuthPage />
          </Suspense>
        </ErrorBoundary>
      );
    }

    return (
      <ErrorBoundary name="AppLayout">
        <AppLayout>
          <ErrorBoundary key={route} name={`Page:${route}`}>
            <Suspense fallback={<RouteLoadingFallback />}>
              {page}
            </Suspense>
          </ErrorBoundary>
        </AppLayout>
      </ErrorBoundary>
    );
  })();

  return (
    <>
      {view}
      <AppUpdateBanner
        visible={Boolean(updateInfo?.hasUpdate) && !showUpdateModal && !updateBannerDismissed}
        updateInfo={updateInfo}
        onOpenModal={() => setShowUpdateModal(true)}
        onDismissSession={() => setUpdateBannerDismissed(true)}
      />
      <AppUpdateModal
        open={showUpdateModal}
        updateInfo={updateInfo}
        onClose={() => setShowUpdateModal(false)}
      />
      {Capacitor.isNativePlatform() && (
        <Suspense fallback={null}>
          <PrintActionModal />
          <BiometricEnrollModal />
        </Suspense>
      )}
    </>
  );
}
