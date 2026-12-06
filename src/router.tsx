import { createContext, useContext, useEffect, useState, useCallback, useMemo, type ReactNode } from "react";

export interface RouterContextValue {
  path: string;
  fullPath: string;
  search: string;
  query: Record<string, string>;
  navigate: (to: string) => void;
}

const RouterContext = createContext<RouterContextValue | undefined>(undefined);

const ALLOWED_APP_LINK_HOSTS = new Set(["hamko-erp.vercel.app"]);
const ALLOWED_CUSTOM_SCHEMES = new Set(["hamkoerp:", "com.hamko.erp:"]);

/**
 * Resolves an incoming Android App Link (`https://hamko-erp.vercel.app/...`)
 * or custom URI scheme (`hamkoerp://...`, `com.hamko.erp://...`) into an
 * internal ERP route path (including preserved query/auth-recovery parameters).
 * Returns `null` for untrusted/unrecognized URLs.
 */
export function resolveDeepLinkTarget(rawUrl: string): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  const isVerifiedWebHost =
    (protocol === "https:" || protocol === "http:") && ALLOWED_APP_LINK_HOSTS.has(hostname);
  const isAllowedCustomScheme = ALLOWED_CUSTOM_SCHEMES.has(protocol);

  if (!isVerifiedWebHost && !isAllowedCustomScheme) {
    return null;
  }

  // Extract raw hash without leading '#'
  const rawHash = parsed.hash ? parsed.hash.replace(/^#+/, "") : "";
  const mergedParams = new URLSearchParams(parsed.search || "");

  let targetPath = "/";

  if (isAllowedCustomScheme) {
    // e.g. hamkoerp://orders/create or com.hamko.erp://reset-password?code=...
    const hostPart = parsed.hostname && parsed.hostname !== "localhost" ? `/${parsed.hostname}` : "";
    const pathPart = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
    targetPath = `${hostPart}${pathPart}` || "/";
  } else {
    targetPath = parsed.pathname && parsed.pathname !== "/index.html" ? parsed.pathname : "/";
  }

  // Handle hash-routed web URLs (e.g. https://hamko-erp.vercel.app/#/orders?id=123)
  // as well as Supabase auth recovery fragments (#access_token=...&type=recovery)
  if (rawHash) {
    const looksLikeAuthFragment =
      rawHash.includes("access_token=") ||
      rawHash.includes("refresh_token=") ||
      rawHash.includes("type=recovery") ||
      rawHash.includes("error_description=");

    if (looksLikeAuthFragment && !rawHash.startsWith("/")) {
      new URLSearchParams(rawHash).forEach((v, k) => {
        if (!mergedParams.has(k)) mergedParams.set(k, v);
      });
      if (rawHash.includes("type=recovery") || targetPath.includes("reset-password")) {
        targetPath = "/reset-password";
      }
    } else if (rawHash.startsWith("/") || targetPath === "/") {
      const [hashPathPart, hashQueryPart = ""] = rawHash.split("?");
      const normalizedHashPath = hashPathPart.startsWith("/") ? hashPathPart : `/${hashPathPart}`;
      if (normalizedHashPath && normalizedHashPath !== "/") {
        targetPath = normalizedHashPath;
      }
      if (hashQueryPart) {
        new URLSearchParams(hashQueryPart).forEach((v, k) => {
          if (!mergedParams.has(k)) mergedParams.set(k, v);
        });
      }
    }
  }

  // Support query-driven module deep links (e.g. https://hamko-erp.vercel.app/?page=orders)
  if (targetPath === "/" && mergedParams.has("page")) {
    const pageParam = (mergedParams.get("page") || "").trim().replace(/^\/+/, "");
    if (pageParam) {
      targetPath = `/${pageParam}`;
      mergedParams.delete("page");
    }
  }

  const normalizedPath = targetPath.startsWith("/") ? targetPath : `/${targetPath}`;
  const cleanSearch = mergedParams.toString();
  return cleanSearch ? `${normalizedPath}?${cleanSearch}` : normalizedPath;
}

function parseHashLocation() {
  const rawHashToken = window.location.hash.replace(/^#+/, "");
  const pathNameFromWindow = window.location.pathname || "";
  const hasExplicitNonRootPathname =
    pathNameFromWindow.length > 1 &&
    pathNameFromWindow !== "/" &&
    pathNameFromWindow !== "/index.html";

  let pathname = rawHashToken || (hasExplicitNonRootPathname ? pathNameFromWindow : "/");
  let queryString = "";
  let fragmentString = "";

  if (pathNameFromWindow.includes("reset-password") || pathNameFromWindow === "/reset-password") {
    pathname = "/reset-password";
    fragmentString = rawHashToken.startsWith("/") ? rawHashToken.slice(1) : rawHashToken;
  } else if (
    rawHashToken &&
    !rawHashToken.startsWith("/") &&
    (rawHashToken.includes("access_token=") || rawHashToken.includes("type=recovery"))
  ) {
    pathname = rawHashToken.includes("type=recovery") ? "/reset-password" : (hasExplicitNonRootPathname ? pathNameFromWindow : "/");
    fragmentString = rawHashToken;
  } else if (pathname.includes("?")) {
    const parts = pathname.split("?");
    pathname = parts[0];
    queryString = parts[1] || "";
  } else if (pathname.includes("#")) {
    const parts = pathname.split("#");
    pathname = parts[0];
    fragmentString = parts[1] || "";
  }

  const base = pathname || "/";
  const cleanPath = base.startsWith("/") ? base : `/${base}`;
  const search = queryString ? `?${queryString}` : "";

  // Combine query and fragment parameters for easy token access
  const searchParams = new URLSearchParams(queryString);
  if (window.location.search) {
    new URLSearchParams(window.location.search).forEach((v, k) => {
      if (!searchParams.has(k)) searchParams.set(k, v);
    });
  }
  if (fragmentString) {
    new URLSearchParams(fragmentString).forEach((v, k) => {
      if (!searchParams.has(k)) searchParams.set(k, v);
    });
  }
  const query = Object.fromEntries(searchParams.entries());

  return {
    path: cleanPath,
    fullPath: `${cleanPath}${search}`,
    search,
    query,
  };
}

export function RouterProvider({ children }: { children: ReactNode }) {
  const [routeState, setRouteState] = useState(parseHashLocation);

  useEffect(() => {
    const handler = () => {
      const raw = window.location.hash.replace("#", "");
      if (raw === "features" || raw === "stats" || raw === "roles") {
        return; // Ignore landing page in-page anchor jumps
      }
      setRouteState(parseHashLocation());
    };
    window.addEventListener("hashchange", handler);
    if (!window.location.hash) {
      const initial = parseHashLocation();
      window.location.hash = initial.fullPath || "/";
    }
    return () => window.removeEventListener("hashchange", handler);
  }, []);

  const navigate = useCallback((to: string) => {
    const clean = to.startsWith("/") ? to : `/${to}`;
    if (window.location.hash !== `#${clean}`) {
      window.location.hash = clean;
    }
  }, []);

  const contextValue = useMemo<RouterContextValue>(
    () => ({
      path: routeState.path,
      fullPath: routeState.fullPath,
      search: routeState.search,
      query: routeState.query,
      navigate,
    }),
    [routeState, navigate]
  );

  return (
    <RouterContext.Provider value={contextValue}>
      {children}
    </RouterContext.Provider>
  );
}

export function useRouter() {
  const ctx = useContext(RouterContext);
  if (!ctx) throw new Error("useRouter must be used within RouterProvider");
  return ctx;
}
