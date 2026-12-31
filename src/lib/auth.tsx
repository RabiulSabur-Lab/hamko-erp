import { createContext, useContext, useEffect, useState, useRef, useCallback, useMemo, type ReactNode } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { toast } from "sonner";
import {
  supabase,
  SUPABASE_URL,
  SUPABASE_AUTH_STORAGE_KEY,
  capacitorAuthStorage,
  syncCachedAccessToken,
  type UserProfile,
  type Role,
} from "./supabase";
import { withQueryTimeout, classifySupabaseError, type ClassifiedSupabaseError } from "./supabaseQuery";
import { parseLoginIdentifier, normalizePhoneNumber } from "./phone";
import {
  getStoredUsers,
  saveStoredUsers,
  removeAuthCredential,
  purgeLegacyLocalCredentials,
  normalizeSystemRole,
  DEMO_USER_IDS,
} from "@/services/userService";
import { STORAGE_KEYS, getDeletedIds } from "@/utils/localStore";
import {
  isBiometricNativeSupported,
  checkBiometricCapability,
  enrollBiometricSession,
  rotateBiometricRefreshToken,
  unlockBiometricSession,
  clearBiometricBinding,
  getRememberedAccount,
  saveRememberedAccount,
  markExplicitSignOut,
  clearExplicitSignOut,
  didJustExplicitlySignOut,
  markBiometricRuntimeUnlocked,
  clearBiometricRuntimeUnlocked,
  isBiometricRuntimeUnlocked,
  isBiometricEnrollPromptDismissed,
  dismissBiometricEnrollPrompt,
  clearBiometricEnrollPromptDismissal,
} from "@/services/biometricAuthService";

const DISABLED_DEMO_EMAILS = new Set([
  "admin@saleserppro.com",
  "officer@saleserppro.com",
]);

export function normalizeEmail(email?: string | null): string {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

export function isDisabledDemoEmail(email?: string | null): boolean {
  const normalized = normalizeEmail(email);
  return Boolean(normalized && DISABLED_DEMO_EMAILS.has(normalized));
}

export function normalizeRoleName(rawRole?: string | null, _email?: string | null): Role {
  const compact = String(rawRole || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  if (compact === "superadmin" || compact === "admin") return "Super Admin";
  if (compact === "salesmanager" || compact === "manager") return "Sales Manager";
  if (compact === "accountant") return "Accountant";
  if (compact === "distributor") return "Distributor";
  if (compact === "salesofficer" || compact === "salesrep" || compact === "so" || compact.includes("officer")) {
    return "Sales Officer";
  }
  return "Sales Officer";
}

/**
 * Strictly validates that a UserProfile belongs to the active authenticated Supabase Auth user
 * by verifying both UID equality and (when present) exact lowercase email equality.
 */
export function doesProfileMatchAuthUser(
  profile: UserProfile | null | undefined,
  authUser: User | null | undefined,
): profile is UserProfile {
  if (!profile || !authUser || !profile.id || !authUser.id) return false;
  if (profile.is_active === false) return false;
  const authUid = String(authUser.id).trim();
  const profileId = String(profile.id).trim();
  const profileAuthUid = String(profile.auth_user_id || "").trim();
  if (profileId !== authUid && (!profileAuthUid || profileAuthUid !== authUid)) return false;
  const authEmail = normalizeEmail(authUser.email);
  const profileEmail = normalizeEmail(profile.email);
  if (isDisabledDemoEmail(authEmail) || isDisabledDemoEmail(profileEmail)) return false;
  if (authEmail && profileEmail && authEmail !== profileEmail) {
    return false;
  }
  return true;
}

/**
 * Normalizes a raw `public.users` database row (handling snake_case and camelCase keys)
 * and binds it strictly to the authenticated Supabase user UID & email.
 */
export function normalizeDbUserProfile(rawRow: Record<string, any> | null | undefined, authUser: User): UserProfile | null {
  if (!rawRow || typeof rawRow !== "object") return null;
  const authUid = String(authUser.id || "").trim();
  const authEmail = normalizeEmail(authUser.email);
  const rowId = String(rawRow.id || "").trim();
  const rowAuthUid = String(rawRow.auth_user_id ?? rawRow.authUserId ?? "").trim();
  const rowEmail = normalizeEmail(rawRow.email);

  // Strict cross-validation: reject any record whose email contradicts the authenticated session email
  if (authEmail && rowEmail && rowEmail !== authEmail) {
    console.warn("[Auth] Rejected mismatched user profile row:", { authUid, authEmail, rowId, rowEmail });
    return null;
  }
  // Accept match via `id === authUid`, `auth_user_id === authUid`, OR exact verified email equality
  const idMatches = rowId === authUid || (Boolean(rowAuthUid) && rowAuthUid === authUid);
  const emailMatches = Boolean(authEmail && rowEmail && rowEmail === authEmail);
  if (!idMatches && !emailMatches) {
    return null;
  }

  const resolvedEmail = authEmail || rowEmail;
  const rawName = String(rawRow.full_name ?? rawRow.fullName ?? rawRow.name ?? "").trim();
  const resolvedRole = normalizeRoleName(
    rawRow.role_name ?? rawRow.roleName ?? rawRow.role,
  );
  const resolvedName =
    rawName ||
    (resolvedRole === "Super Admin" ? "Super Admin" : resolvedEmail ? resolvedEmail.split("@")[0] : "User");

  return {
    id: authUid,
    auth_user_id: authUid,
    email: resolvedEmail,
    full_name: resolvedName,
    phone: rawRow.phone ?? authUser.phone ?? null,
    role_name: resolvedRole,
    territory_id: rawRow.territory_id ?? rawRow.territoryId ?? null,
    is_active: (rawRow.is_active ?? rawRow.isActive) !== false,
    created_at: rawRow.created_at ?? rawRow.createdAt ?? authUser.created_at ?? new Date().toISOString(),
    updated_at: rawRow.updated_at ?? rawRow.updatedAt,
    employee_code: rawRow.employee_code ?? rawRow.employeeCode ?? rawRow.employee_id ?? rawRow.employeeId ?? null,
    employee_id: rawRow.employee_id ?? rawRow.employeeId ?? rawRow.employee_code ?? rawRow.employeeCode ?? null,
  };
}

export interface VerifiedRoleInfo {
  roleName: Role;
  normalizedRole: string;
  isSuperAdmin: boolean;
  isManagerOrAdmin: boolean;
  isFinancialAuditor: boolean;
  isSalesOfficer: boolean;
}

/**
 * Centralized, strict RBAC resolver used across App, Sidebar, and all protected pages/modals.
 * Trusts ONLY an active database-verified profile matched to the authenticated Supabase user.
 * Never trusts user-mutable `user_metadata`, stale JWT `app_metadata.role` without an active
 * `public.users` profile, or email substrings (AUTH-01).
 */
export function resolveVerifiedRole(
  profile: UserProfile | null | undefined,
  authUser: User | null | undefined,
): VerifiedRoleInfo {
  const verifiedProfile =
    doesProfileMatchAuthUser(profile, authUser) && profile?.is_active !== false ? profile : null;

  const roleName: Role = verifiedProfile?.role_name
    ? normalizeRoleName(verifiedProfile.role_name)
    : "Sales Officer";

  const normalizedRole = roleName.toLowerCase().replace(/[\s_-]+/g, "");
  const isSuperAdmin = Boolean(verifiedProfile) && normalizedRole === "superadmin";
  const isManagerOrAdmin = Boolean(verifiedProfile) && (isSuperAdmin || normalizedRole === "salesmanager");
  const isFinancialAuditor = Boolean(verifiedProfile) && (isManagerOrAdmin || normalizedRole === "accountant");
  const isSalesOfficer = !isFinancialAuditor && (normalizedRole === "salesofficer" || normalizedRole.includes("officer"));

  return {
    roleName,
    normalizedRole,
    isSuperAdmin,
    isManagerOrAdmin,
    isFinancialAuditor,
    isSalesOfficer,
  };
}

export interface BiometricAuthStatus {
  isNative: boolean;
  available: boolean;
  enrolled: boolean;
  locked: boolean;
}

interface AuthContextValue {
  session: Session | null;
  user: User | null;
  profile: UserProfile | null;
  loading: boolean;
  sessionVerified: boolean;
  authError: string | null;
  isDemo: boolean;
  biometricStatus: BiometricAuthStatus;
  shouldOfferBiometricEnroll: boolean;
  signIn: (identifier: string, password: string) => Promise<{ error: string | null; retryAfterSeconds?: number }>;
  signInWithBiometric: (lang?: string) => Promise<{ error: string | null; cancelled?: boolean }>;
  enableBiometricLogin: (lang?: string) => Promise<{ enrolled: boolean; cancelled?: boolean; message?: string }>;
  disableBiometricLogin: () => Promise<void>;
  dismissBiometricEnroll: () => void;
  lockWithBiometric: () => void;
  forgetDeviceAndClear: () => Promise<void>;
  signUp: (email: string, password: string, fullName: string, role: Role) => Promise<{ error: string | null }>;
  signInAsDemo?: (email: string) => void;
  signOut: (options?: { forgetDevice?: boolean }) => Promise<void>;
  refreshProfile: () => Promise<void>;
  verifySession: (forceRefresh?: boolean) => Promise<Session | null>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

// Valid unique UUIDs synchronized from userService
export { DEMO_USER_IDS };

const TOKEN_EXPIRY_BUFFER_MS = 30_000;
const SERVER_USER_VERIFY_TTL_MS = 5 * 60 * 1000; // Re-verify active JWT via auth.getUser() at least every 5 minutes

let lastServerVerifiedToken: string | null = null;
let lastServerVerifiedUser: User | null = null;
let lastServerVerifiedAtMs = 0;

function clearServerUserVerificationCache(): void {
  lastServerVerifiedToken = null;
  lastServerVerifiedUser = null;
  lastServerVerifiedAtMs = 0;
}

/**
 * Checks whether a Supabase session has a non-empty access token that has not expired
 * and belongs to the currently configured Supabase project URL.
 */
export function hasActiveSessionToken(sess: Session | null | undefined): sess is Session {
  if (!sess || !sess.access_token || !sess.user?.id) return false;
  if (typeof sess.expires_at === "number" && sess.expires_at * 1000 <= Date.now() + TOKEN_EXPIRY_BUFFER_MS) {
    return false;
  }
  try {
    const parts = sess.access_token.split(".");
    if (parts.length === 3) {
      let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4) b64 += "=";
      const payload = JSON.parse(atob(b64));
      if (typeof payload.iss === "string" && SUPABASE_URL) {
        const activeHost = new URL(SUPABASE_URL).hostname;
        if (payload.iss.includes(".supabase.co") && !payload.iss.includes(activeHost)) {
          return false;
        }
      }
      if (typeof payload.sub === "string" && payload.sub && payload.sub !== sess.user.id) {
        return false;
      }
    }
  } catch {
    // Ignore non-JWT or environment without atob
  }
  return true;
}

export interface EnsureSessionResult {
  session: Session | null;
  offline: boolean;
  error: ClassifiedSupabaseError | null;
}

let sharedSessionCheckInFlight: Promise<EnsureSessionResult> | null = null;

/**
 * Verifies the active session against Supabase Auth server (`supabase.auth.getUser()`),
 * returning the live server-validated User or classifying auth/offline failures cleanly.
 */
async function verifyActiveUserWithServer(
  sess: Session,
  forceServerCheck = false,
): Promise<{ user: User | null; authInvalid: boolean; transientError: ClassifiedSupabaseError | null }> {
  const now = Date.now();
  if (
    !forceServerCheck &&
    lastServerVerifiedToken === sess.access_token &&
    lastServerVerifiedUser &&
    lastServerVerifiedUser.id === sess.user?.id &&
    now - lastServerVerifiedAtMs < SERVER_USER_VERIFY_TTL_MS
  ) {
    return { user: lastServerVerifiedUser, authInvalid: false, transientError: null };
  }

  try {
    const { data, error } = await withQueryTimeout(
      supabase.auth.getUser(sess.access_token),
      7000,
      "Auth user verification",
    );

    if (error) {
      const classified = classifySupabaseError(error);
      if (classified.kind === "auth") {
        clearServerUserVerificationCache();
        return { user: null, authInvalid: true, transientError: classified };
      }
      return { user: sess.user ?? null, authInvalid: false, transientError: classified };
    }

    if (!data?.user?.id) {
      clearServerUserVerificationCache();
      return { user: null, authInvalid: true, transientError: null };
    }

    lastServerVerifiedToken = sess.access_token;
    lastServerVerifiedUser = data.user;
    lastServerVerifiedAtMs = Date.now();
    return { user: data.user, authInvalid: false, transientError: null };
  } catch (err) {
    const classified = classifySupabaseError(err);
    return {
      user: sess.user ?? null,
      authInvalid: classified.kind === "auth",
      transientError: classified,
    };
  }
}

/**
 * Standalone, single-flight session verifier & token refresher shared across `cloudSync`,
 * `offlineSync`, `ReportsPage`, `AppLayout`, and `AuthProvider`.
 * - Validates persisted sessions strictly against `supabase.auth.getUser()` when online.
 * - Automatically rotates expired 1-hour JWTs via `supabase.auth.refreshSession()`.
 * - Purges invalid/revoked local auth tokens instead of allowing mismatched cached sessions.
 * - Preserves persisted credentials gracefully while the device is offline.
 */
export async function ensureValidSession(forceRefresh = false): Promise<EnsureSessionResult> {
  if (!forceRefresh && sharedSessionCheckInFlight) {
    return sharedSessionCheckInFlight;
  }

  const run = async (): Promise<EnsureSessionResult> => {
    const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;

    try {
      const { data, error } = await withQueryTimeout(
        supabase.auth.getSession(),
        6000,
        "Auth session check",
      );

      if (error) {
        const classified = classifySupabaseError(error);
        return {
          session: null,
          offline: isOffline || classified.kind === "offline",
          error: classified,
        };
      }

      const currentSess = data?.session ?? null;
      if (!currentSess) {
        syncCachedAccessToken(null);
        clearServerUserVerificationCache();
        return { session: null, offline: isOffline, error: null };
      }

      if (!forceRefresh && hasActiveSessionToken(currentSess)) {
        syncCachedAccessToken(currentSess.access_token, currentSess.expires_at);

        if (isOffline) {
          return { session: currentSess, offline: true, error: null };
        }

        const userCheck = await verifyActiveUserWithServer(currentSess, false);
        if (!userCheck.authInvalid && userCheck.user) {
          const verifiedSess: Session =
            userCheck.user !== currentSess.user
              ? { ...currentSess, user: userCheck.user }
              : currentSess;
          return { session: verifiedSess, offline: false, error: null };
        }

        // If getUser rejected the token as invalid/revoked, fall through to refreshSession() below
        if (!userCheck.authInvalid) {
          return {
            session: currentSess,
            offline: userCheck.transientError?.kind === "offline",
            error: null,
          };
        }
      }

      // If offline, do not attempt network token rotation (preserve refresh_token until online)
      if (isOffline) {
        return {
          session: currentSess,
          offline: true,
          error: null,
        };
      }

      if (!currentSess.refresh_token) {
        syncCachedAccessToken(null);
        clearServerUserVerificationCache();
        void capacitorAuthStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY);
        return { session: null, offline: false, error: null };
      }

      const { data: refreshData, error: refreshErr } = await withQueryTimeout(
        supabase.auth.refreshSession(),
        9000,
        "Auth token refresh",
      );

      if (refreshErr) {
        const classified = classifySupabaseError(refreshErr);
        // Only clear cached token if server explicitly rejected the refresh token (not transient mobile timeout)
        if (classified.kind === "auth") {
          syncCachedAccessToken(null);
          clearServerUserVerificationCache();
          void capacitorAuthStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY);
          return { session: null, offline: false, error: classified };
        }
        return {
          session: hasActiveSessionToken(currentSess) ? currentSess : null,
          offline: classified.kind === "offline",
          error: classified,
        };
      }

      const nextSess = refreshData?.session ?? currentSess;
      if (nextSess?.access_token) {
        syncCachedAccessToken(nextSess.access_token, nextSess.expires_at);
        const postRefreshCheck = await verifyActiveUserWithServer(nextSess, true);
        if (postRefreshCheck.authInvalid) {
          syncCachedAccessToken(null);
          clearServerUserVerificationCache();
          void capacitorAuthStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY);
          return { session: null, offline: false, error: postRefreshCheck.transientError };
        }
        const verifiedNext: Session =
          postRefreshCheck.user && postRefreshCheck.user !== nextSess.user
            ? { ...nextSess, user: postRefreshCheck.user }
            : nextSess;
        if (verifiedNext.refresh_token) {
          void rotateBiometricRefreshToken(verifiedNext).catch(() => false);
        }
        return { session: verifiedNext, offline: false, error: null };
      }

      return { session: null, offline: false, error: null };
    } catch (err) {
      const classified = classifySupabaseError(err);
      return {
        session: null,
        offline: isOffline || classified.kind === "offline",
        error: classified,
      };
    } finally {
      sharedSessionCheckInFlight = null;
    }
  };

  sharedSessionCheckInFlight = run();
  return sharedSessionCheckInFlight;
}

export const SESSION_EXPIRED_NOTICE_KEY = "hamko_session_expired_notice";

const PRESERVE_UNSYNCED_STORAGE_KEYS = new Set<string>([
  STORAGE_KEYS.ORDERS,
  STORAGE_KEYS.COLLECTIONS,
  STORAGE_KEYS.VISITS,
  STORAGE_KEYS.EXPENSES,
  STORAGE_KEYS.TRANSACTIONS,
  STORAGE_KEYS.ROUTE_PLAN,
]);

function shouldStartBiometricLockedSync(): boolean {
  if (!isBiometricNativeSupported()) return false;
  if (isBiometricRuntimeUnlocked()) return false;
  return Boolean(getRememberedAccount()?.biometricEnrolled);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionVerified, setSessionVerified] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [biometricStatus, setBiometricStatus] = useState<BiometricAuthStatus>(() => ({
    isNative: isBiometricNativeSupported(),
    available: false,
    enrolled: Boolean(isBiometricNativeSupported() && getRememberedAccount()?.biometricEnrolled),
    locked: shouldStartBiometricLockedSync(),
  }));
  const [shouldOfferBiometricEnroll, setShouldOfferBiometricEnroll] = useState(false);

  const sessionRef = useRef<Session | null>(null);
  sessionRef.current = session;
  const profileRef = useRef<UserProfile | null>(null);
  profileRef.current = profile;
  const biometricStatusRef = useRef<BiometricAuthStatus>(biometricStatus);
  biometricStatusRef.current = biometricStatus;
  const biometricLockedRef = useRef<boolean>(shouldStartBiometricLockedSync());
  const activeProfileUidRef = useRef<string | null>(null);
  const profileLoadedFromDbUidRef = useRef<string | null>(null);
  const lastProfileRefreshAtRef = useRef<number>(0);
  const profileFetchSeqRef = useRef<number>(0);
  const profileFetchInFlightRef = useRef<{ uid: string; promise: Promise<boolean> } | null>(null);
  const lastRevokeReasonRef = useRef<string | null>(null);
  const verifyInFlightRef = useRef<Promise<Session | null> | null>(null);
  const lastAuthToastAtRef = useRef<number>(0);

  // Bail out of state updates when session token, user ID & email have not meaningfully changed
  const updateSessionStable = useCallback((next: Session | null) => {
    sessionRef.current = next;
    setSession((prev) => {
      if (!prev && !next) return prev;
      if (
        prev &&
        next &&
        prev.access_token === next.access_token &&
        prev.user?.id === next.user?.id &&
        normalizeEmail(prev.user?.email) === normalizeEmail(next.user?.email) &&
        prev.expires_at === next.expires_at
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const updateProfileStable = useCallback((next: UserProfile | null) => {
    profileRef.current = next;
    setProfile((prev) => {
      if (!prev && !next) return prev;
      if (
        prev &&
        next &&
        prev.id === next.id &&
        prev.email === next.email &&
        prev.full_name === next.full_name &&
        prev.role_name === next.role_name &&
        prev.territory_id === next.territory_id &&
        prev.phone === next.phone &&
        prev.employee_code === next.employee_code &&
        prev.is_active === next.is_active
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const notifyConnectionIssue = useCallback((message: string, onRetry?: () => void) => {
    const now = Date.now();
    if (now - lastAuthToastAtRef.current < 12_000) return;
    lastAuthToastAtRef.current = now;
    toast.warning(message, {
      duration: 6000,
      ...(onRetry
        ? {
            action: {
              label: "Retry",
              onClick: onRetry,
            },
          }
        : {}),
    });
  }, []);

  const revokeUnauthorizedSession = useCallback(
    async (reason: string, uid?: string | null, email?: string | null, showToast = true) => {
      lastRevokeReasonRef.current = reason;
      profileFetchSeqRef.current += 1;
      profileFetchInFlightRef.current = null;
      clearServerUserVerificationCache();
      profileLoadedFromDbUidRef.current = null;
      activeProfileUidRef.current = null;
      biometricLockedRef.current = false;
      clearBiometricRuntimeUnlocked();
      syncCachedAccessToken(null);
      purgeLegacyLocalCredentials();
      setShouldOfferBiometricEnroll(false);
      // Clear hardware biometric binding immediately when a session is revoked or unauthorized
      void clearBiometricBinding(true);
      setBiometricStatus((prev) => ({ ...prev, enrolled: false, locked: false }));
      if (uid || email) {
        try {
          removeAuthCredential(uid || "", email || undefined);
          const remaining = getStoredUsers().filter(
            (u) =>
              (!uid || String(u.id).trim() !== String(uid).trim()) &&
              (!email || normalizeEmail(u.email) !== normalizeEmail(email)),
          );
          saveStoredUsers(remaining, true);
        } catch {
          // ignore local cache purge error
        }
      }
      updateProfileStable(null);
      updateSessionStable(null);
      setSessionVerified(true);
      setLoading(false);
      setAuthError(reason);
      // [AUTH-06] Persist session-expired notice so AuthPage displays a clear banner after redirect
      if (typeof window !== "undefined") {
        try {
          sessionStorage.setItem(SESSION_EXPIRED_NOTICE_KEY, reason);
        } catch {
          // ignore sessionStorage errors
        }
      }
      if (showToast) {
        toast.error(reason);
      }
      try {
        await withQueryTimeout(supabase.auth.signOut({ scope: "local" }), 4000, "Revoke session");
      } catch {
        // ignore network sign-out error
      } finally {
        try {
          await Promise.resolve(capacitorAuthStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY));
        } catch {
          // ignore storage cleanup error
        }
        // Re-clear cached access token after signOut completes so capacitorAuthStorage.getItem cannot re-hydrate it
        syncCachedAccessToken(null);
        // SYNC-01: Stop Realtime WebSockets & convergence polling immediately on session revocation
        if (typeof window !== "undefined" && typeof (window as any).__hamkoRealtimeCleanup === "function") {
          (window as any).__hamkoRealtimeCleanup();
        }
      }
    },
    [updateProfileStable, updateSessionStable],
  );

  const loadProfile = useCallback(async (uid: string, authUser?: User | null, force = false): Promise<boolean> => {
    if (!uid) return false;
    const candidateUser = authUser || sessionRef.current?.user || null;

    // Deduplicate concurrent profile loads for the SAME UID (prevents signIn vs onAuthStateChange
    // from aborting each other via requestSeq and falsely returning `false` on login!)
    if (profileFetchInFlightRef.current && profileFetchInFlightRef.current.uid === uid) {
      return profileFetchInFlightRef.current.promise;
    }

    // Short-circuit when an AUTHORITATIVE active public.users DB record is already loaded for this exact UID + email
    if (
      !force &&
      profileLoadedFromDbUidRef.current === uid &&
      doesProfileMatchAuthUser(profileRef.current, candidateUser)
    ) {
      return Boolean(profileRef.current && profileRef.current.is_active !== false);
    }

    const requestSeq = ++profileFetchSeqRef.current;
    activeProfileUidRef.current = uid;
    lastRevokeReasonRef.current = null;

    // Immediately clear any stale profile belonging to a different UID or email before loading
    if (profileRef.current && !doesProfileMatchAuthUser(profileRef.current, candidateUser)) {
      updateProfileStable(null);
      profileLoadedFromDbUidRef.current = null;
    }

    const runProfileFetch = async (): Promise<boolean> => {
      try {
        const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;

        // 1. Obtain live server-verified auth user via supabase.auth.getUser() when online.
        // Skip duplicate getUser() round-trip when signInWithPassword or refreshSession JUST verified
        // this exact user with Supabase Auth within the last 5 seconds (cuts biometric unlock latency in half).
        let verifiedAuthUser: User | null = candidateUser;
        const justVerifiedLive =
          Boolean(verifiedAuthUser?.email) &&
          lastServerVerifiedUser?.id === uid &&
          Date.now() - lastServerVerifiedAtMs < 5000;
        if (!isOffline && !justVerifiedLive && (force || !verifiedAuthUser?.email || lastServerVerifiedUser?.id !== uid)) {
          try {
            const { data: liveUserData, error: liveUserErr } = await withQueryTimeout(
              supabase.auth.getUser(),
              7000,
              "Strict auth user lookup",
            );
            if (liveUserErr) {
              const classified = classifySupabaseError(liveUserErr);
              if (classified.kind === "auth") {
                if (profileFetchSeqRef.current === requestSeq) {
                  await revokeUnauthorizedSession("Session expired or unauthorized. Please sign in again.", uid, candidateUser?.email, false);
                }
                return false;
              }
            } else if (liveUserData?.user?.id) {
              verifiedAuthUser = liveUserData.user;
              lastServerVerifiedUser = liveUserData.user;
              lastServerVerifiedAtMs = Date.now();
              if (verifiedAuthUser.id !== uid) {
                uid = verifiedAuthUser.id;
              }
            }
          } catch (userErr) {
            console.warn("[Auth] Strict getUser notice:", userErr);
          }
        }

        if (profileFetchSeqRef.current !== requestSeq) {
          return Boolean(
            profileRef.current &&
              verifiedAuthUser &&
              doesProfileMatchAuthUser(profileRef.current, verifiedAuthUser),
          );
        }
        if (!verifiedAuthUser) {
          updateProfileStable(null);
          return false;
        }

        const verifiedEmail = normalizeEmail(verifiedAuthUser.email);

        // Block disabled legacy demo accounts unconditionally
        if (isDisabledDemoEmail(verifiedEmail)) {
          await revokeUnauthorizedSession(
            "Legacy demo accounts have been disabled. Please sign in with your authorized ERP account.",
            verifiedAuthUser.id,
            verifiedEmail,
          );
          return false;
        }

        let dbRow: Record<string, any> | null = null;
        let dbLookupSucceeded = false;

        // Helper to pick the best matching row from a candidate list (avoiding .maybeSingle() PGRST116 crashes on duplicate emails)
        const pickMatchingUserRow = (rows: any[]): Record<string, any> | null => {
          const valid = (Array.isArray(rows) ? rows : []).filter((r) => {
            if (!r || typeof r !== "object") return false;
            const rEmail = normalizeEmail(r.email);
            if (verifiedEmail && rEmail && rEmail !== verifiedEmail) return false;
            return (
              String(r.id || "").trim() === uid ||
              String(r.auth_user_id || "").trim() === uid ||
              (Boolean(verifiedEmail) && rEmail === verifiedEmail)
            );
          });
          if (valid.length === 0) return null;
          valid.sort((a, b) => {
            const aActive = a.is_active !== false ? 0 : 1;
            const bActive = b.is_active !== false ? 0 : 1;
            if (aActive !== bActive) return aActive - bActive;
            const aRank = String(a.id || "").trim() === uid ? 0 : String(a.auth_user_id || "").trim() === uid ? 1 : 2;
            const bRank = String(b.id || "").trim() === uid ? 0 : String(b.auth_user_id || "").trim() === uid ? 1 : 2;
            return aRank - bRank;
          });
          return valid[0];
        };

        // 2. Authoritative database lookup in public.users:
        //    First attempt SECURITY DEFINER RPC `resolve_my_erp_profile` (immune to legacy UUID RLS mismatches & auto-links auth_user_id),
        //    then fall back gracefully to direct queries by `id`, `auth_user_id`, and verified `email`.
        if (!isOffline) {
          let rpcHandled = false;
          try {
            const { data: rpcProfile, error: rpcErr } = await withQueryTimeout(
              supabase.rpc("resolve_my_erp_profile"),
              7000,
              "Authoritative ERP profile RPC",
            );
            if (!rpcErr) {
              rpcHandled = true;
              if (rpcProfile && typeof rpcProfile === "object") {
                dbRow = rpcProfile as Record<string, any>;
              }
              dbLookupSucceeded = true;
            } else {
              const code = String(rpcErr.code || "");
              const msg = String(rpcErr.message || "").toLowerCase();
              const isMissingRpc =
                code === "PGRST202" ||
                code === "42883" ||
                msg.includes("could not find the function") ||
                msg.includes("does not exist");
              if (!isMissingRpc) {
                console.warn("[Auth] resolve_my_erp_profile RPC notice:", rpcErr.message || rpcErr);
              }
            }
          } catch (rpcEx: any) {
            console.warn("[Auth] resolve_my_erp_profile RPC fallback notice:", rpcEx?.message || rpcEx);
          }

          if (profileFetchSeqRef.current !== requestSeq) {
            return Boolean(profileRef.current && doesProfileMatchAuthUser(profileRef.current, verifiedAuthUser));
          }

          if (!rpcHandled) {
            let byIdOk = false;
            let byAuthUidOk = true;
            let byEmailOk = !verifiedEmail;

            // 2a. Primary lookup by `id = uid`
            const { data: byIdData, error: byIdError } = await withQueryTimeout(
              supabase.from("users").select("*").eq("id", uid).maybeSingle(),
              8000,
              "User profile fetch by UID",
            ).catch((err) => {
              console.warn("Profile fetch by UID timed out or network error:", err?.message || err);
              return { data: null, error: err };
            });

            if (profileFetchSeqRef.current !== requestSeq) {
              return Boolean(profileRef.current && doesProfileMatchAuthUser(profileRef.current, verifiedAuthUser));
            }

            if (!byIdError) {
              byIdOk = true;
            } else {
              console.warn("Profile fetch by UID note:", byIdError.message || byIdError);
            }

            if (byIdData) {
              dbRow = pickMatchingUserRow([byIdData]);
            }

            // 2b. Secondary lookup by `auth_user_id = uid` (when column exists in post-migration DB)
            if (!dbRow) {
              const { data: byAuthUidRows, error: byAuthUidErr } = await withQueryTimeout(
                supabase.from("users").select("*").eq("auth_user_id", uid).limit(2),
                7000,
                "User profile fetch by auth_user_id",
              ).catch((err) => ({ data: null, error: err }));

              if (profileFetchSeqRef.current !== requestSeq) {
                return Boolean(profileRef.current && doesProfileMatchAuthUser(profileRef.current, verifiedAuthUser));
              }

              if (!byAuthUidErr && Array.isArray(byAuthUidRows)) {
                dbRow = pickMatchingUserRow(byAuthUidRows);
              } else if (byAuthUidErr) {
                const msg = String(byAuthUidErr.message || "").toLowerCase();
                const isMissingCol =
                  byAuthUidErr.code === "42703" ||
                  byAuthUidErr.code === "PGRST204" ||
                  msg.includes("auth_user_id");
                if (!isMissingCol) {
                  byAuthUidOk = false;
                  console.warn("Profile fetch by auth_user_id note:", byAuthUidErr.message || byAuthUidErr);
                }
              }
            }

            // 2c. Tertiary lookup by verified email (using .limit(5) so duplicate legacy rows never throw PGRST116)
            if (!dbRow && verifiedEmail) {
              const { data: byEmailRows, error: byEmailError } = await withQueryTimeout(
                supabase.from("users").select("*").ilike("email", verifiedEmail).limit(5),
                8000,
                "User profile fetch by verified email",
              ).catch((err) => {
                console.warn("Profile fetch by email timed out or network error:", err?.message || err);
                return { data: null, error: err };
              });

              if (profileFetchSeqRef.current !== requestSeq) {
                return Boolean(profileRef.current && doesProfileMatchAuthUser(profileRef.current, verifiedAuthUser));
              }

              if (!byEmailError) {
                byEmailOk = true;
                if (Array.isArray(byEmailRows) && byEmailRows.length > 0) {
                  dbRow = pickMatchingUserRow(byEmailRows);
                }
              } else {
                console.warn("Profile fetch by email note:", byEmailError.message || byEmailError);
              }
            }

            dbLookupSucceeded = byIdOk && byAuthUidOk && byEmailOk;

            // Best-effort auto-link `auth_user_id` if matched by email on a legacy UUID row
            if (dbRow && dbRow.is_active !== false && String(dbRow.id || "").trim() !== uid && String(dbRow.auth_user_id || "").trim() !== uid) {
              void supabase
                .from("users")
                .update({ auth_user_id: uid, updated_at: new Date().toISOString() })
                .eq("id", dbRow.id)
                .then(undefined, () => {});
            }
          }
        }

        if (profileFetchSeqRef.current !== requestSeq) {
          return Boolean(profileRef.current && doesProfileMatchAuthUser(profileRef.current, verifiedAuthUser));
        }

        if (dbRow) {
          const verifiedProfile = normalizeDbUserProfile(dbRow, verifiedAuthUser);
          if (verifiedProfile) {
            // Enforce active status from database — immediately revoke deactivated accounts
            if (verifiedProfile.is_active === false) {
              await revokeUnauthorizedSession(
                "Your account has been deactivated. Please contact Super Admin.",
                verifiedProfile.id,
                verifiedProfile.email,
              );
              return false;
            }

            profileLoadedFromDbUidRef.current = verifiedAuthUser.id;
            updateProfileStable(verifiedProfile);

            // Keep Remembered Account & Android Biometric matching synced if Admin updated/cleared this user's phone or email
            if (verifiedProfile.email) {
              saveRememberedAccount({
                identifier: verifiedProfile.email,
                email: verifiedProfile.email,
                phone: verifiedProfile.phone ?? null,
                displayName: verifiedProfile.full_name,
                roleName: verifiedProfile.role_name,
                preserveExistingIdentifier: true,
              });
            }

            // Reconcile local users cache cleanly: preserve full role & replace any stale entry matching UID or email
            try {
              const currentStored = getStoredUsers();
              const { role: canonicalRole, role_name: canonicalRoleName } = normalizeSystemRole(verifiedProfile.role_name);
              const authoritativeRecord = {
                id: verifiedProfile.id,
                email: verifiedProfile.email,
                full_name: verifiedProfile.full_name,
                phone: verifiedProfile.phone || null,
                role: canonicalRole,
                role_name: canonicalRoleName,
                territory_id: verifiedProfile.territory_id || null,
                is_active: verifiedProfile.is_active,
                created_at: verifiedProfile.created_at,
                updated_at: verifiedProfile.updated_at || new Date().toISOString(),
                _unsynced: false,
                is_offline: false,
              };

              const filteredOthers = currentStored.filter(
                (u) =>
                  String(u.id).trim() !== verifiedProfile.id &&
                  (!verifiedProfile.email || normalizeEmail(u.email) !== verifiedProfile.email),
              );
              saveStoredUsers([authoritativeRecord, ...filteredOthers], true);
            } catch (e) {
              console.warn("Notice syncing authoritative profile into stored users:", e);
            }
            return true;
          }
        }

        // 3. Hard-Deleted / Unauthorized User Block (AUTH-01 / DEL-04):
        //    If online lookup against `public.users` succeeded cleanly and returned NO row,
        //    this account was hard-deleted or never authorized in the ERP.
        //    NEVER auto-reprovision or resurrect deleted users from stale JWT `app_metadata.role`.
        const deletedUsersSet = getDeletedIds(STORAGE_KEYS.DELETED_USERS);
        const isLocallyTombstoned =
          deletedUsersSet.has(verifiedAuthUser.id) || (Boolean(verifiedEmail) && deletedUsersSet.has(verifiedEmail));

        if (dbLookupSucceeded && !dbRow) {
          await revokeUnauthorizedSession(
            "Your account has been removed or is not authorized in this ERP. Please contact Super Admin.",
            verifiedAuthUser.id,
            verifiedEmail,
          );
          return false;
        }

        // 4. Strict Offline / Transient Network Fallback:
        //    Block any tombstoned (deleted) or deactivated user from bypassing checks offline.
        //    Never escalate privileges via localStorage OR stale JWT `app_metadata.role`.
        profileLoadedFromDbUidRef.current = null;

        try {
          if (isLocallyTombstoned) {
            await revokeUnauthorizedSession(
              "This account has been deleted. Access denied.",
              verifiedAuthUser.id,
              verifiedEmail,
            );
            return false;
          }

          const storedUsers = getStoredUsers();
          const strictLocalMatch = storedUsers.find(
            (u) =>
              (String(u.id).trim() === verifiedAuthUser!.id ||
                (Boolean(verifiedEmail) && normalizeEmail(u.email) === verifiedEmail)) &&
              (!verifiedEmail || normalizeEmail(u.email) === verifiedEmail),
          );

          if (strictLocalMatch) {
            if (strictLocalMatch.is_active === false) {
              await revokeUnauthorizedSession(
                "Your account has been deactivated. Please contact Super Admin.",
                verifiedAuthUser.id,
                verifiedEmail,
              );
              return false;
            }
            const cachedProfile = normalizeDbUserProfile(strictLocalMatch, verifiedAuthUser);
            if (cachedProfile && cachedProfile.is_active !== false) {
              // Security hardening (AUTH-01):
              // Take the LOWER privilege between the last verified DB profile and signed JWT `app_metadata.role`
              // so neither localStorage tampering nor a stale pre-demotion JWT can elevate offline privileges.
              const roleRank = (r: Role): number => {
                if (r === "Super Admin") return 4;
                if (r === "Sales Manager") return 3;
                if (r === "Accountant") return 2;
                return 1;
              };
              const serverAppMetaRole = String((verifiedAuthUser as any)?.app_metadata?.role || "").trim();
              const jwtRole =
                serverAppMetaRole && serverAppMetaRole.toLowerCase() !== "revoked"
                  ? normalizeRoleName(serverAppMetaRole)
                  : null;
              if (serverAppMetaRole.toLowerCase() === "revoked") {
                await revokeUnauthorizedSession(
                  "Your account access has been revoked. Please contact Super Admin.",
                  verifiedAuthUser.id,
                  verifiedEmail,
                );
                return false;
              }
              const cachedRole = normalizeRoleName(cachedProfile.role_name);
              const safeOfflineRole: Role = !jwtRole
                ? "Sales Officer"
                : roleRank(cachedRole) <= roleRank(jwtRole)
                  ? cachedRole
                  : jwtRole;
              updateProfileStable({
                ...cachedProfile,
                role_name: safeOfflineRole,
              });
              return true;
            }
          }
        } catch (localErr) {
          console.warn("Notice checking strict local user match:", localErr);
        }

        // No verified active profile exists in DB or local cache — deny access instead of synthesizing a bypass profile
        await revokeUnauthorizedSession(
          isOffline
            ? "Unable to verify your account status while offline. Please reconnect to sign in."
            : "Unable to verify an active ERP profile for this account. Please contact Super Admin.",
          verifiedAuthUser.id,
          verifiedEmail,
        );
        return false;
      } catch (err) {
        console.error("loadProfile exception:", err);
        if (profileFetchSeqRef.current === requestSeq) {
          profileLoadedFromDbUidRef.current = null;
          updateProfileStable(null);
        }
        return false;
      } finally {
        if (profileFetchSeqRef.current === requestSeq) {
          profileFetchInFlightRef.current = null;
          activeProfileUidRef.current = null;
        }
      }
    };

    const promise = runProfileFetch();
    profileFetchInFlightRef.current = { uid, promise };
    return promise;
  }, [revokeUnauthorizedSession, updateProfileStable]);

  /**
   * Verifies that an active, non-expired Supabase session token exists before heavy background queries run.
   * Automatically refreshes near-expiry tokens and surfaces clear diagnostics on network/CORS failures.
   */
  const verifySession = useCallback(
    async (forceRefresh = false): Promise<Session | null> => {
      // Never auto-hydrate a stored WebView session while Nagad-style cold-start Biometric Lock is active
      if (biometricLockedRef.current) {
        setSessionVerified(true);
        return null;
      }
      if (
        !forceRefresh &&
        hasActiveSessionToken(sessionRef.current) &&
        lastServerVerifiedToken === sessionRef.current.access_token &&
        Date.now() - lastServerVerifiedAtMs < SERVER_USER_VERIFY_TTL_MS
      ) {
        setSessionVerified(true);
        setAuthError(null);
        return sessionRef.current;
      }

      if (verifyInFlightRef.current) {
        return verifyInFlightRef.current;
      }

      const task = (async (): Promise<Session | null> => {
        try {
          const result = await ensureValidSession(forceRefresh);

          if (result.offline) {
            const fallbackSess = result.session ?? sessionRef.current;
            if (fallbackSess) {
              updateSessionStable(fallbackSess);
            }
            setAuthError(null);
            return fallbackSess;
          }

          if (result.error) {
            if (result.error.kind === "auth") {
              if (typeof window !== "undefined" && typeof (window as any).__hamkoRealtimeCleanup === "function") {
                (window as any).__hamkoRealtimeCleanup();
              }
              biometricLockedRef.current = false;
              clearBiometricRuntimeUnlocked();
              void clearBiometricBinding(true);
              setBiometricStatus((prev) => ({ ...prev, enrolled: false, locked: false }));
              setShouldOfferBiometricEnroll(false);
              profileLoadedFromDbUidRef.current = null;
              updateSessionStable(null);
              updateProfileStable(null);
              setAuthError(result.error.userMessage);
              if (typeof window !== "undefined") {
                try {
                  sessionStorage.setItem(SESSION_EXPIRED_NOTICE_KEY, result.error.userMessage);
                } catch {
                  // ignore
                }
              }
              toast.error("Your session expired. Please sign in again.");
              return null;
            }
            setAuthError(result.error.userMessage);
            notifyConnectionIssue(result.error.userMessage, () => {
              void verifySession(true);
            });
            return hasActiveSessionToken(sessionRef.current) ? sessionRef.current : null;
          }

          if (!result.session) {
            profileLoadedFromDbUidRef.current = null;
            updateSessionStable(null);
            updateProfileStable(null);
            setAuthError(null);
            return null;
          }

          updateSessionStable(result.session);
          setAuthError(null);
          return result.session;
        } catch (err) {
          const classified = classifySupabaseError(err);
          setAuthError(classified.userMessage);
          notifyConnectionIssue(classified.userMessage, () => {
            void verifySession(true);
          });
          return hasActiveSessionToken(sessionRef.current) ? sessionRef.current : null;
        } finally {
          setSessionVerified(true);
          verifyInFlightRef.current = null;
        }
      })();

      verifyInFlightRef.current = task;
      return task;
    },
    [notifyConnectionIssue, updateSessionStable, updateProfileStable],
  );

  useEffect(() => {
    let mounted = true;

    // Hard 6-second fallback timeout: Guaranteed UI unlock even if mobile network or locks stall
    const safetyTimeout = setTimeout(() => {
      if (mounted) {
        console.warn("[Auth] Hard fallback timeout reached (6s). Forcing loading to false.");
        setSessionVerified(true);
        setLoading(false);
      }
    }, 6000);

    async function initAuth() {
      try {
        // 1. Inspect native Android hardware biometric availability & vault state
        const bioCap = await checkBiometricCapability();
        if (!mounted) return;
        const remembered = getRememberedAccount();
        const isVaultReady = Boolean(bioCap.isNative && bioCap.available && bioCap.hasSecret && remembered?.biometricEnrolled);

        // Cold-start Nagad/bKash-style Biometric Lock: when enrolled on Android and not yet unlocked in this runtime,
        // hold cleanly at Login so BiometricPrompt auto-triggers with zero blocking network startup work.
        if (isVaultReady && !isBiometricRuntimeUnlocked()) {
          biometricLockedRef.current = true;
          setBiometricStatus({
            isNative: bioCap.isNative,
            available: bioCap.available,
            enrolled: true,
            locked: true,
          });
          updateSessionStable(null);
          updateProfileStable(null);
          return;
        }

        biometricLockedRef.current = false;
        setBiometricStatus({
          isNative: bioCap.isNative,
          available: bioCap.available,
          enrolled: isVaultReady,
          locked: false,
        });

        const verified = await verifySession(false);
        if (!mounted) return;
        if (verified?.user) {
          markBiometricRuntimeUnlocked();
          // Await authoritative DB profile resolution before unlocking routes so Admins are never bounced on refresh
          await loadProfile(verified.user.id, verified.user, true).catch((err) => {
            console.warn("Initial profile load notice:", err);
          });
          if (mounted && verified.user.email) {
            const loadedProf = profileRef.current;
            saveRememberedAccount({
              identifier: verified.user.email,
              email: loadedProf?.email || verified.user.email,
              phone: loadedProf?.phone,
              displayName: loadedProf?.full_name || verified.user.email.split("@")[0],
              roleName: loadedProf?.role_name,
              preserveExistingIdentifier: true,
            });
          }
        } else {
          updateProfileStable(null);
        }
      } catch (err) {
        console.warn("Supabase initAuth notice:", err);
      } finally {
        if (mounted) {
          setSessionVerified(true);
          setLoading(false);
        }
        clearTimeout(safetyTimeout);
      }
    }

    initAuth();

    const { data: sub } = supabase.auth.onAuthStateChange((event, sess) => {
      if (!mounted) return;
      // Hold back auto-hydrating cached WebView sessions while cold-start Biometric Lock is active
      if (biometricLockedRef.current && event !== "SIGNED_OUT") {
        return;
      }
      updateSessionStable(sess);
      setSessionVerified(true);
      if (!sess) {
        if (typeof window !== "undefined" && typeof (window as any).__hamkoRealtimeCleanup === "function") {
          (window as any).__hamkoRealtimeCleanup();
        }
        clearServerUserVerificationCache();
        profileLoadedFromDbUidRef.current = null;
        activeProfileUidRef.current = null;
        profileFetchInFlightRef.current = null;
        updateProfileStable(null);
        setLoading(false);
        return;
      }

      // Silently re-encrypt rotated Supabase refresh tokens inside AndroidKeyStore when biometric is enrolled
      if ((event === "TOKEN_REFRESHED" || event === "SIGNED_IN") && sess.refresh_token) {
        void rotateBiometricRefreshToken(sess);
      }

      // Immediately purge any stale profile from a previously signed-in account
      if (profileRef.current && !doesProfileMatchAuthUser(profileRef.current, sess.user)) {
        profileLoadedFromDbUidRef.current = null;
        updateProfileStable(null);
      }

      if (sess.access_token && supabase?.realtime?.setAuth) {
        try {
          supabase.realtime.setAuth(sess.access_token);
        } catch {
          // ignore
        }
      }

      const shouldForceProfileFetch =
        event === "SIGNED_IN" ||
        event === "USER_UPDATED" ||
        profileLoadedFromDbUidRef.current !== sess.user.id;

      // Defer Supabase table queries outside the synchronous GoTrue lock callback
      setTimeout(() => {
        if (!mounted) return;
        loadProfile(sess.user.id, sess.user, shouldForceProfileFetch)
          .catch((authChangeErr) => {
            console.warn("[Auth] onAuthStateChange loadProfile notice:", authChangeErr);
          })
          .finally(() => {
            if (mounted) setLoading(false);
          });
      }, 0);
    });

    const handleAppResumeOrOnline = () => {
      if (!mounted) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      const currentSess = sessionRef.current;
      if (!currentSess) return;
      const now = Date.now();
      // Re-verify & auto-refresh expired mobile tokens when returning from background or reconnecting
      if (!hasActiveSessionToken(currentSess)) {
        void verifySession(true);
      } else if (currentSess.user?.id) {
        // [AUTH-05] Refresh authoritative profile on focus/reconnect (throttled to 30s) so role/territory
        // updates made by Super Admin take effect immediately without clearing browser cache.
        const needsInitialDbLoad = profileLoadedFromDbUidRef.current !== currentSess.user.id;
        if (needsInitialDbLoad || now - lastProfileRefreshAtRef.current >= 30_000) {
          lastProfileRefreshAtRef.current = now;
          void loadProfile(currentSess.user.id, currentSess.user, true);
        }
      }
    };

    // [AUTH-05] Immediately re-fetch authoritative profile when Realtime CDC / sync detects a `users` table mutation
    const handleUsersTableSync = (e: Event) => {
      if (!mounted) return;
      const detail = (e as CustomEvent)?.detail;
      const changedTables: string[] = [];
      if (typeof detail?.table === "string") changedTables.push(detail.table);
      if (Array.isArray(detail?.tables)) changedTables.push(...detail.tables);
      if (Array.isArray(detail?.updatedTables)) changedTables.push(...detail.updatedTables);
      if (!changedTables.includes("users")) return;
      const currentSess = sessionRef.current;
      if (!currentSess?.user?.id || !hasActiveSessionToken(currentSess)) return;
      const now = Date.now();
      if (now - lastProfileRefreshAtRef.current < 3000) return;
      lastProfileRefreshAtRef.current = now;
      void loadProfile(currentSess.user.id, currentSess.user, true);
    };

    document.addEventListener("visibilitychange", handleAppResumeOrOnline);
    window.addEventListener("focus", handleAppResumeOrOnline);
    window.addEventListener("online", handleAppResumeOrOnline);
    window.addEventListener("sales_erp_storage_update", handleUsersTableSync);

    return () => {
      mounted = false;
      clearTimeout(safetyTimeout);
      document.removeEventListener("visibilitychange", handleAppResumeOrOnline);
      window.removeEventListener("focus", handleAppResumeOrOnline);
      window.removeEventListener("online", handleAppResumeOrOnline);
      window.removeEventListener("sales_erp_storage_update", handleUsersTableSync);
      sub.subscription.unsubscribe();
    };
  }, [verifySession, loadProfile, updateSessionStable, updateProfileStable]);

  const signIn = useCallback(async (identifier: string, password: string): Promise<{ error: string | null; retryAfterSeconds?: number }> => {
    const parsedId = parseLoginIdentifier(identifier);
    const cleanPassword = password.trim();

    if (parsedId.type === "invalid" || !cleanPassword) {
      return { error: "Invalid login credentials" };
    }

    if (parsedId.type === "email" && isDisabledDemoEmail(parsedId.normalized)) {
      return { error: "Legacy demo accounts have been disabled. Please sign in with your authorized ERP account." };
    }

    // Clear any stale profile or verification state before initiating a fresh login
    biometricLockedRef.current = false;
    clearServerUserVerificationCache();
    profileLoadedFromDbUidRef.current = null;
    activeProfileUidRef.current = null;
    profileFetchInFlightRef.current = null;
    lastRevokeReasonRef.current = null;
    updateProfileStable(null);
    purgeLegacyLocalCredentials();

    try {
      let authSession: Session | null = null;

      if (parsedId.type === "email") {
        const { data, error } = await withQueryTimeout(
          supabase.auth.signInWithPassword({
            email: parsedId.normalized,
            password: cleanPassword,
          }),
          10000,
          "Sign in",
        );

        if (error) {
          const classified = classifySupabaseError(error);
          if (classified.kind === "cors_or_network" || classified.kind === "offline" || classified.kind === "timeout") {
            return { error: classified.userMessage };
          }
          return { error: error.message };
        }
        authSession = data.session ?? null;
      } else {
        // Phone login: clear any stale cached user JWT first so Edge Function call uses clean anon key,
        // then resolve phone -> email & authenticate server-side with persistent rate limiting
        // (zero unauthenticated SELECT on public.users and zero email/phone enumeration).
        syncCachedAccessToken(null);

        const { data: edgeData, error: edgeError } = await withQueryTimeout(
          supabase.functions.invoke("auth-phone-login", {
            body: {
              phone: parsedId.normalized,
              password: cleanPassword,
            },
          }),
          12000,
          "Phone sign in",
        );

        if (edgeError) {
          const ctx = (edgeError as any)?.context;
          const status = Number(ctx?.status || (edgeError as any)?.status || 0);
          let serverMsg = "";
          let retryAfterSeconds: number | undefined;
          if (ctx && typeof ctx.json === "function") {
            try {
              const parsedBody = await ctx.clone().json();
              if (parsedBody?.error) serverMsg = String(parsedBody.error);
              const retryVal = Number(parsedBody?.retryAfterSeconds);
              if (Number.isFinite(retryVal) && retryVal > 0) {
                retryAfterSeconds = Math.ceil(retryVal);
              }
            } catch {
              // ignore non-JSON body
            }
          }

          if (status === 429) {
            return {
              error:
                serverMsg ||
                "Too many failed sign-in attempts. Please wait before trying again.",
              retryAfterSeconds: retryAfterSeconds ?? 60,
            };
          }
          if (status === 401 || status === 400) {
            return { error: "Invalid login credentials" };
          }

          const classified = classifySupabaseError(edgeError);
          if (classified.kind === "cors_or_network" || classified.kind === "offline" || classified.kind === "timeout") {
            return { error: classified.userMessage };
          }
          return { error: serverMsg || "Invalid login credentials" };
        }

        const accessToken = String(edgeData?.session?.access_token || "").trim();
        const refreshToken = String(edgeData?.session?.refresh_token || "").trim();
        if (!edgeData?.success || !accessToken || !refreshToken) {
          return { error: "Invalid login credentials" };
        }

        const { data: sessData, error: sessError } = await withQueryTimeout(
          supabase.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken,
          }),
          10000,
          "Phone session activation",
        );

        if (sessError || !sessData?.session) {
          const classified = classifySupabaseError(sessError || new Error("Session activation failed"));
          if (classified.kind === "cors_or_network" || classified.kind === "offline" || classified.kind === "timeout") {
            return { error: classified.userMessage };
          }
          return { error: sessError?.message || "Invalid login credentials" };
        }
        authSession = sessData.session;
      }

      if (authSession) {
        const prevRemembered = getRememberedAccount();
        const switchedAccount =
          Boolean(prevRemembered?.biometricUserId) &&
          prevRemembered?.biometricUserId !== authSession.user.id;
        if (switchedAccount) {
          // Different user logged in on this device -> wipe prior user's biometric keystore binding
          await clearBiometricBinding(true);
        }

        syncCachedAccessToken(authSession.access_token, authSession.expires_at);
        void supabase.auth.startAutoRefresh?.().catch(() => {});
        lastServerVerifiedToken = authSession.access_token;
        lastServerVerifiedUser = authSession.user;
        lastServerVerifiedAtMs = Date.now();
        clearExplicitSignOut();
        markBiometricRuntimeUnlocked();
        updateSessionStable(authSession);
        setSessionVerified(true);
        setAuthError(null);
        const profileOk = await loadProfile(authSession.user.id, authSession.user, true).catch((err) => {
          console.warn("Post-login profile load notice:", err);
          return false;
        });
        if (!profileOk && !doesProfileMatchAuthUser(profileRef.current, authSession.user)) {
          return {
            error:
              lastRevokeReasonRef.current ||
              "Your account is inactive, deleted, or not authorized in this ERP. Please contact Super Admin.",
          };
        }

        // Save ONLY non-sensitive identifier (preserving email or phone used to log in) + display hints (NEVER raw passwords)
        const activeProf = profileRef.current;
        const resolvedEmail = normalizeEmail(activeProf?.email || authSession.user.email || (parsedId.type === "email" ? parsedId.normalized : ""));
        const resolvedPhone = normalizePhoneNumber(activeProf?.phone || (parsedId.type === "phone" ? parsedId.normalized : ""));
        saveRememberedAccount({
          identifier: parsedId.normalized,
          email: resolvedEmail || null,
          phone: resolvedPhone || null,
          displayName: activeProf?.full_name || (resolvedEmail ? resolvedEmail.split("@")[0] : parsedId.normalized) || "User",
          roleName: activeProf?.role_name,
        });

        // On native Android: either silently rotate existing vault for same user or offer one-tap "Enable Once" prompt
        const bioCap = await checkBiometricCapability();
        const enrolledForThisUser = Boolean(
          bioCap.isNative &&
            bioCap.available &&
            bioCap.hasSecret &&
            !switchedAccount &&
            getRememberedAccount()?.biometricUserId === authSession.user.id,
        );
        if (enrolledForThisUser && authSession.refresh_token) {
          await rotateBiometricRefreshToken(authSession);
        }
        setBiometricStatus({
          isNative: bioCap.isNative,
          available: bioCap.available,
          enrolled: enrolledForThisUser,
          locked: false,
        });
        if (
          bioCap.isNative &&
          bioCap.available &&
          !enrolledForThisUser &&
          !isBiometricEnrollPromptDismissed(authSession.user.id)
        ) {
          setShouldOfferBiometricEnroll(true);
        } else {
          setShouldOfferBiometricEnroll(false);
        }

        return { error: null };
      }

      return { error: "Authentication failed. No session created." };
    } catch (err: any) {
      const classified = classifySupabaseError(err);
      return { error: classified.userMessage || err?.message || "Sign in failed. Please check your connection." };
    }
  }, [loadProfile, updateSessionStable, updateProfileStable]);

  const signInWithBiometric = useCallback(
    async (lang?: string): Promise<{ error: string | null; cancelled?: boolean }> => {
      const unlockRes = await unlockBiometricSession(lang);
      if (!unlockRes.unlocked || !unlockRes.payload) {
        if (unlockRes.cancelled) {
          return { error: null, cancelled: true };
        }
        if (unlockRes.invalidated) {
          biometricLockedRef.current = false;
          setBiometricStatus((prev) => ({ ...prev, enrolled: false, locked: false }));
        }
        return {
          error:
            unlockRes.message ||
            "Biometric verification could not be completed. Please sign in with your password.",
        };
      }

      const { refreshToken, userId, email } = unlockRes.payload;
      if (isDisabledDemoEmail(email)) {
        await clearBiometricBinding(true);
        setBiometricStatus((prev) => ({ ...prev, enrolled: false, locked: false }));
        return { error: "This account is disabled. Please sign in with an authorized account." };
      }

      const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;

      // Unlocking the runtime allows GoTrue + Realtime + AppLayout sync to initialize once verified
      biometricLockedRef.current = false;
      clearServerUserVerificationCache();
      profileLoadedFromDbUidRef.current = null;
      activeProfileUidRef.current = null;
      profileFetchInFlightRef.current = null;
      lastRevokeReasonRef.current = null;

      try {
        let restoredSession: Session | null = null;

        if (!isOffline) {
          const { data, error } = await withQueryTimeout(
            supabase.auth.refreshSession({ refresh_token: refreshToken }),
            10000,
            "Biometric session restore",
          );

          if (error || !data?.session) {
            const classified = classifySupabaseError(error || new Error("Session refresh failed"));
            if (classified.kind === "offline" || classified.kind === "cors_or_network" || classified.kind === "timeout") {
              // Network dropped mid-refresh: check if local stored session belongs to the exact same verified user
              const { data: localData } = await supabase.auth.getSession();
              if (localData?.session?.user?.id === userId) {
                restoredSession = localData.session;
              } else {
                biometricLockedRef.current = true;
                return { error: classified.userMessage };
              }
            } else {
              // Refresh token invalid, rotated/expired, or server-revoked (`admin_revoke_user_sessions`) -> wipe stale binding
              // and allow clean fallback to password login (preserving non-sensitive remembered account hint).
              await clearBiometricBinding(true);
              clearBiometricEnrollPromptDismissal(userId);
              await Promise.resolve(capacitorAuthStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY)).catch(() => {});
              syncCachedAccessToken(null);
              clearBiometricRuntimeUnlocked();
              biometricLockedRef.current = false;
              setBiometricStatus((prev) => ({ ...prev, enrolled: false, locked: false }));
              return {
                error:
                  lang === "bn"
                    ? "আপনার সংরক্ষিত ফিঙ্গারপ্রিন্ট সেশনটির মেয়াদ শেষ বা বাতিল হয়েছে। অনুগ্রহ করে পাসওয়ার্ড দিয়ে লগইন করুন।"
                    : "Your saved biometric session expired or was revoked. Please sign in with your password.",
              };
            }
          } else {
            restoredSession = data.session;
          }
        } else {
          // Offline unlock: allow ONLY if local persisted session strictly matches the hardware-decrypted userId
          const { data: localData } = await supabase.auth.getSession();
          if (localData?.session?.user?.id === userId) {
            restoredSession = localData.session;
          } else {
            biometricLockedRef.current = true;
            return {
              error:
                lang === "bn"
                  ? "ইন্টারনেট সংযোগ ছাড়া সেশন যাচাই করা যায়নি। সংযোগ চালু করে আবার চেষ্টা করুন।"
                  : "You appear to be offline. Connect to the internet to verify your biometric session.",
            };
          }
        }

        if (!restoredSession || restoredSession.user?.id !== userId) {
          await clearBiometricBinding(true);
          clearBiometricEnrollPromptDismissal(userId);
          clearBiometricRuntimeUnlocked();
          biometricLockedRef.current = false;
          setBiometricStatus((prev) => ({ ...prev, enrolled: false, locked: false }));
          return { error: "Session identity mismatch. Please sign in with your password." };
        }

        syncCachedAccessToken(restoredSession.access_token, restoredSession.expires_at);
        void supabase.auth.startAutoRefresh?.().catch(() => {});
        lastServerVerifiedToken = restoredSession.access_token;
        lastServerVerifiedUser = restoredSession.user;
        lastServerVerifiedAtMs = Date.now();
        clearExplicitSignOut();
        markBiometricRuntimeUnlocked();
        updateSessionStable(restoredSession);
        setSessionVerified(true);
        setAuthError(null);

        // Run refresh-token vault rotation and authoritative public.users profile check in parallel for instant dashboard entry
        const [, profileOk] = await Promise.all([
          restoredSession.refresh_token
            ? rotateBiometricRefreshToken(restoredSession).catch(() => false)
            : Promise.resolve(false),
          loadProfile(restoredSession.user.id, restoredSession.user, true).catch((err) => {
            console.warn("[Auth] Post-biometric profile load notice:", err);
            return false;
          }),
        ]);

        if (!profileOk && !doesProfileMatchAuthUser(profileRef.current, restoredSession.user)) {
          await clearBiometricBinding(true);
          setBiometricStatus((prev) => ({ ...prev, enrolled: false, locked: false }));
          return {
            error:
              lastRevokeReasonRef.current ||
              "Your account is inactive, deleted, or not authorized in this ERP. Please contact Super Admin.",
          };
        }

        const activeProf = profileRef.current;
        saveRememberedAccount({
          identifier: restoredSession.user.email || email,
          email: activeProf?.email || restoredSession.user.email || email,
          phone: activeProf?.phone,
          displayName: activeProf?.full_name || email.split("@")[0] || "User",
          roleName: activeProf?.role_name,
          biometricEnrolled: true,
          biometricUserId: restoredSession.user.id,
          preserveExistingIdentifier: true,
        });
        setBiometricStatus((prev) => ({ ...prev, enrolled: true, locked: false }));
        setShouldOfferBiometricEnroll(false);
        return { error: null };
      } catch (err: any) {
        const classified = classifySupabaseError(err);
        if (classified.kind === "auth") {
          await clearBiometricBinding(true);
          clearBiometricRuntimeUnlocked();
          setBiometricStatus((prev) => ({ ...prev, enrolled: false, locked: false }));
        }
        return { error: classified.userMessage || err?.message || "Biometric sign-in failed." };
      }
    },
    [loadProfile, updateSessionStable],
  );

  const enableBiometricLogin = useCallback(
    async (lang?: string) => {
      const activeSess = sessionRef.current;
      const activeProf = profileRef.current;
      if (!activeSess?.refresh_token || !activeSess.user?.id || !activeSess.user.email) {
        return { enrolled: false, message: "An active signed-in session is required." };
      }
      const res = await enrollBiometricSession({
        refreshToken: activeSess.refresh_token,
        userId: activeSess.user.id,
        email: activeSess.user.email,
        phone: activeProf?.phone,
        displayName: activeProf?.full_name,
        roleName: activeProf?.role_name,
        lang,
      });
      if (res.enrolled) {
        setBiometricStatus((prev) => ({ ...prev, available: true, enrolled: true, locked: false }));
        setShouldOfferBiometricEnroll(false);
      }
      return res;
    },
    [],
  );

  const disableBiometricLogin = useCallback(async () => {
    await clearBiometricBinding(true);
    setBiometricStatus((prev) => ({ ...prev, enrolled: false, locked: false }));
    setShouldOfferBiometricEnroll(false);
  }, []);

  const dismissBiometricEnroll = useCallback(() => {
    const uid = sessionRef.current?.user?.id;
    if (uid) {
      dismissBiometricEnrollPrompt(uid);
    }
    setShouldOfferBiometricEnroll(false);
  }, []);

  const lockWithBiometric = useCallback(() => {
    if (!biometricStatusRef.current.enrolled || !isBiometricNativeSupported()) return;
    if (typeof window !== "undefined" && typeof (window as any).__hamkoRealtimeCleanup === "function") {
      (window as any).__hamkoRealtimeCleanup();
    }
    biometricLockedRef.current = true;
    clearBiometricRuntimeUnlocked();
    clearExplicitSignOut();
    setBiometricStatus((prev) => ({ ...prev, locked: true }));
    updateProfileStable(null);
    updateSessionStable(null);
    setSessionVerified(true);
  }, [updateProfileStable, updateSessionStable]);

  const forgetDeviceAndClear = useCallback(async () => {
    biometricLockedRef.current = false;
    clearBiometricRuntimeUnlocked();
    markExplicitSignOut();
    await clearBiometricBinding(false);
    setBiometricStatus((prev) => ({ ...prev, enrolled: false, locked: false }));
    setShouldOfferBiometricEnroll(false);
    try {
      await withQueryTimeout(supabase.auth.signOut({ scope: "global" }), 4000, "Forget device sign out");
    } catch {
      // ignore if already signed out or offline
    }
    try {
      await Promise.resolve(capacitorAuthStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY));
    } catch {
      // ignore
    }
    syncCachedAccessToken(null);
  }, []);

  const signUp = useCallback(async (email: string, password: string, fullName: string, _role: Role) => {
    const cleanEmail = email.trim().toLowerCase();
    if (isDisabledDemoEmail(cleanEmail)) {
      return { error: "Reserved demo email addresses are disabled." };
    }
    const { data, error } = await supabase.auth.signUp({ email: cleanEmail, password });
    if (error) return { error: error.message };
    if (data.user) {
      // Never permit self-assignment of privileged roles on client sign-up; enforce least-privilege default
      const { error: profileError } = await supabase.from("users").insert({
        id: data.user.id,
        email: cleanEmail,
        full_name: fullName.trim(),
        role_name: "Sales Officer",
      });
      if (profileError) return { error: profileError.message };
    }
    return { error: null };
  }, []);

  const signInAsDemo = useCallback((_email: string) => {
    // Deprecated: Demo login disabled for production readiness
  }, []);

  const signOut = useCallback(async (options?: { forgetDevice?: boolean }) => {
    // SYNC-01: Tear down Realtime channels & convergence polling immediately on sign-out
    if (typeof window !== "undefined" && typeof (window as any).__hamkoRealtimeCleanup === "function") {
      (window as any).__hamkoRealtimeCleanup();
    }
    // Increment fetch sequence to discard any in-flight profile loads
    profileFetchSeqRef.current += 1;
    profileFetchInFlightRef.current = null;
    lastRevokeReasonRef.current = null;
    markExplicitSignOut();
    setShouldOfferBiometricEnroll(false);

    // Nagad/bKash-style persistent biometric binding:
    // On normal user sign-out when hardware biometric login is enrolled on this Android device,
    // sync the latest refresh token into the AndroidKeyStore vault and clear active WebView tokens/caches
    // strictly client-side (WITHOUT calling `supabase.auth.signOut({ scope: "local" })`, which sends
    // `POST /auth/v1/logout?scope=local` and revokes the vault's refresh token on Supabase Auth).
    // Only revoke server sessions and wipe the biometric vault on explicit `Forget Device` or admin revocation.
    const preserveBiometricOnSignOut = Boolean(
      !options?.forgetDevice &&
        isBiometricNativeSupported() &&
        biometricStatusRef.current.enrolled &&
        getRememberedAccount()?.biometricEnrolled,
    );

    if (preserveBiometricOnSignOut) {
      // Pause GoTrue background auto-refresh before reading & clearing local WebView storage
      try {
        await supabase.auth.stopAutoRefresh?.();
      } catch {
        // ignore
      }
      // Persist the freshest active refresh token into AndroidKeyStore before removing WebView storage
      let latestSession: Session | null = sessionRef.current;
      try {
        const { data: liveSessData } = await withQueryTimeout(
          supabase.auth.getSession(),
          3000,
          "Sync biometric token before sign-out",
        );
        if (liveSessData?.session?.refresh_token) {
          latestSession = liveSessData.session;
        }
      } catch {
        // Fall back to in-memory sessionRef if storage read times out
      }
      if (latestSession?.refresh_token) {
        await rotateBiometricRefreshToken(latestSession).catch(() => false);
      }
      biometricLockedRef.current = true;
      setBiometricStatus((prev) => ({ ...prev, enrolled: true, locked: true }));
    } else {
      biometricLockedRef.current = false;
      await clearBiometricBinding(!options?.forgetDevice);
      setBiometricStatus((prev) => ({ ...prev, enrolled: false, locked: false }));
    }

    clearServerUserVerificationCache();
    profileLoadedFromDbUidRef.current = null;
    activeProfileUidRef.current = null;
    syncCachedAccessToken(null);
    purgeLegacyLocalCredentials();

    let preservedUnsyncedCount = 0;
    try {
      if (typeof window !== "undefined") {
        sessionStorage.removeItem("sales_erp_demo_session");
        sessionStorage.removeItem(SESSION_EXPIRED_NOTICE_KEY);
        localStorage.removeItem("sales_erp_demo_session");
        // [AUTH-11] Purge sensitive user/session/PII caches cleanly on sign-out while preserving
        // any genuinely unsynced offline field transactions so field work is never lost.
        Object.values(STORAGE_KEYS).forEach((storageKey) => {
          try {
            if (PRESERVE_UNSYNCED_STORAGE_KEYS.has(storageKey)) {
              const raw = localStorage.getItem(storageKey);
              if (raw) {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                  const unsyncedOnly = parsed.filter(
                    (row: any) =>
                      row &&
                      typeof row === "object" &&
                      (row._unsynced === true || row.is_offline === true || row._localOnly === true),
                  );
                  if (unsyncedOnly.length > 0) {
                    preservedUnsyncedCount += unsyncedOnly.length;
                    localStorage.setItem(storageKey, JSON.stringify(unsyncedOnly));
                    return;
                  }
                }
              }
            }
            localStorage.removeItem(storageKey);
          } catch {
            try {
              localStorage.removeItem(storageKey);
            } catch {
              // ignore storage errors
            }
          }
        });
      }
      if (!preserveBiometricOnSignOut) {
        // Explicit Forget Device or non-biometric sign-out: revoke session server-side via Supabase GoTrue
        await withQueryTimeout(
          options?.forgetDevice
            ? supabase.auth.signOut({ scope: "global" })
            : supabase.auth.signOut(),
          5000,
          "Sign out",
        );
      }
    } catch (err) {
      console.warn("Sign out notice:", err);
    } finally {
      try {
        await Promise.resolve(capacitorAuthStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY));
        await Promise.resolve(capacitorAuthStorage.removeItem(`${SUPABASE_AUTH_STORAGE_KEY}-code-verifier`));
      } catch {
        // ignore storage cleanup errors
      }
      // Re-clear cached token after signOut completes so capacitorAuthStorage.getItem cannot re-hydrate it
      syncCachedAccessToken(null);
      updateProfileStable(null);
      updateSessionStable(null);
      setAuthError(null);
      setSessionVerified(true);
      if (preservedUnsyncedCount > 0) {
        toast.info(
          `${preservedUnsyncedCount} unsynced offline transaction${preservedUnsyncedCount === 1 ? "" : "s"} safely preserved for your next sync.`,
        );
      }
    }
  }, [updateProfileStable, updateSessionStable]);

  const refreshProfile = useCallback(async () => {
    const currentSess = sessionRef.current;
    if (currentSess?.user) {
      profileLoadedFromDbUidRef.current = null;
      await loadProfile(currentSess.user.id, currentSess.user, true);
    }
  }, [loadProfile]);

  // Strictly gate exposed profile so UI/permissions NEVER receive a profile mismatched with the active session user
  const verifiedProfile = useMemo<UserProfile | null>(() => {
    const activeUser = session?.user ?? null;
    if (!activeUser || !profile) return null;
    return doesProfileMatchAuthUser(profile, activeUser) ? profile : null;
  }, [session?.user, profile]);

  const contextValue = useMemo<AuthContextValue>(
    () => ({
      session,
      user: session?.user ?? null,
      profile: verifiedProfile,
      loading,
      sessionVerified,
      authError,
      isDemo: false,
      biometricStatus,
      shouldOfferBiometricEnroll,
      signIn,
      signInWithBiometric,
      enableBiometricLogin,
      disableBiometricLogin,
      dismissBiometricEnroll,
      lockWithBiometric,
      forgetDeviceAndClear,
      signUp,
      signInAsDemo,
      signOut,
      refreshProfile,
      verifySession,
    }),
    [
      session,
      verifiedProfile,
      loading,
      sessionVerified,
      authError,
      biometricStatus,
      shouldOfferBiometricEnroll,
      signIn,
      signInWithBiometric,
      enableBiometricLogin,
      disableBiometricLogin,
      dismissBiometricEnroll,
      lockWithBiometric,
      forgetDeviceAndClear,
      signUp,
      signInAsDemo,
      signOut,
      refreshProfile,
      verifySession,
    ],
  );

  return (
    <AuthContext.Provider value={contextValue}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
