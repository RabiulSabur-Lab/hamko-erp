import { Capacitor, registerPlugin } from "@capacitor/core";
import { initials } from "@/lib/utils";
import { sanitizeTextInput } from "@/lib/payloadSanitizer";
import { isPhoneLoginIdentifier, normalizePhoneNumber } from "@/lib/phone";

interface BiometricAuthNativePlugin {
  isAvailable(): Promise<{
    available: boolean;
    status: string;
    hasSecret: boolean;
    biometryType?: string;
    error?: string;
  }>;
  enrollSecret(options: {
    secret: string;
    title?: string;
    subtitle?: string;
    negativeButtonText?: string;
  }): Promise<{
    enrolled: boolean;
    cancelled?: boolean;
    code?: string;
    message?: string;
  }>;
  updateSecret(options: {
    secret: string;
  }): Promise<{
    updated: boolean;
    code?: string;
    message?: string;
  }>;
  unlockSecret(options: {
    title?: string;
    subtitle?: string;
    negativeButtonText?: string;
  }): Promise<{
    unlocked: boolean;
    secret?: string;
    cancelled?: boolean;
    code?: string;
    message?: string;
  }>;
  clearSecret(): Promise<{ cleared: boolean }>;
}

const BiometricAuth = registerPlugin<BiometricAuthNativePlugin>("BiometricAuth");

/**
 * Non-sensitive remembered account display hint (NEVER stores passwords or tokens).
 */
export interface RememberedAccountHint {
  identifier: string;
  email?: string | null;
  phone?: string | null;
  displayName: string;
  roleName?: string;
  avatarInitials: string;
  biometricEnrolled: boolean;
  biometricUserId?: string | null;
  updatedAt: number;
}

export interface BiometricVaultPayload {
  refreshToken: string;
  userId: string;
  email: string;
  enrolledAt: number;
}

export interface BiometricCapability {
  isNative: boolean;
  available: boolean;
  status: string;
  hasSecret: boolean;
}

const REMEMBERED_ACCOUNT_KEY = "hamko_remembered_account_v1";
const EXPLICIT_SIGNOUT_SESSION_KEY = "hamko_explicit_signout_v1";
const RUNTIME_UNLOCKED_SESSION_KEY = "hamko_biometric_unlocked_runtime_v1";
const ENROLL_DISMISSED_PREFIX = "hamko_biometric_enroll_dismissed_v1_";

export function isBiometricNativeSupported(): boolean {
  try {
    return (
      Capacitor.isNativePlatform() &&
      Capacitor.isPluginAvailable("BiometricAuth")
    );
  } catch {
    return false;
  }
}

export function getRememberedAccount(): RememberedAccountHint | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage?.getItem(REMEMBERED_ACCOUNT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const rawIdentifier = sanitizeTextInput(parsed.identifier, { maxLength: 254 });
    const identifier = isPhoneLoginIdentifier(rawIdentifier)
      ? normalizePhoneNumber(rawIdentifier)
      : rawIdentifier.toLowerCase();
    if (!identifier) return null;
    const rawEmail = sanitizeTextInput(parsed.email, { maxLength: 254 }).toLowerCase();
    const email = rawEmail && rawEmail.includes("@") ? rawEmail : identifier.includes("@") ? identifier : null;
    const rawPhone = normalizePhoneNumber(parsed.phone);
    const phone = rawPhone || (!identifier.includes("@") ? identifier : null);
    const displayName =
      sanitizeTextInput(parsed.displayName, { maxLength: 120 }) ||
      (email ? email.split("@")[0] : identifier) ||
      "User";
    const roleName = sanitizeTextInput(parsed.roleName, { maxLength: 60 }) || undefined;
    return {
      identifier,
      email,
      phone,
      displayName,
      roleName,
      avatarInitials: initials(displayName) || "U",
      biometricEnrolled: Boolean(parsed.biometricEnrolled),
      biometricUserId: typeof parsed.biometricUserId === "string" && parsed.biometricUserId.trim()
        ? parsed.biometricUserId.trim()
        : null,
      updatedAt: Number(parsed.updatedAt) || Date.now(),
    };
  } catch {
    return null;
  }
}

/**
 * Persists ONLY non-sensitive remembered identifier (email/phone) + display name/avatar hint.
 * Never persists raw passwords, access tokens, or refresh tokens.
 */
export function saveRememberedAccount(input: {
  identifier: string;
  email?: string | null;
  phone?: string | null;
  displayName?: string | null;
  roleName?: string | null;
  biometricEnrolled?: boolean;
  biometricUserId?: string | null;
  preserveExistingIdentifier?: boolean;
}): RememberedAccountHint | null {
  if (typeof window === "undefined") return null;
  const rawInputIdentifier = sanitizeTextInput(input.identifier, { maxLength: 254 });
  const normalizedInputIdentifier = isPhoneLoginIdentifier(rawInputIdentifier)
    ? normalizePhoneNumber(rawInputIdentifier)
    : rawInputIdentifier.toLowerCase();
  if (!normalizedInputIdentifier) return null;

  const inputEmailClean = sanitizeTextInput(input.email, { maxLength: 254 }).toLowerCase();
  const resolvedInputEmail =
    inputEmailClean && inputEmailClean.includes("@")
      ? inputEmailClean
      : normalizedInputIdentifier.includes("@")
        ? normalizedInputIdentifier
        : null;
  const hasExplicitPhone = input.phone !== undefined;
  const explicitPhone = hasExplicitPhone ? (normalizePhoneNumber(input.phone) || null) : null;
  const resolvedInputPhone = hasExplicitPhone
    ? explicitPhone
    : !normalizedInputIdentifier.includes("@")
      ? normalizedInputIdentifier
      : null;

  const existing = getRememberedAccount();
  const sameIdentifier = Boolean(
    existing &&
      (existing.identifier === normalizedInputIdentifier ||
        (resolvedInputEmail && existing.email && existing.email === resolvedInputEmail) ||
        (resolvedInputPhone && existing.phone && existing.phone === resolvedInputPhone) ||
        (input.biometricUserId && existing.biometricUserId && existing.biometricUserId === input.biometricUserId)),
  );

  const finalEmail = resolvedInputEmail || (sameIdentifier ? existing?.email ?? null : null);
  // Honor explicit `phone: null` when an admin removes a user's phone instead of keeping stale phone forever
  const finalPhone = hasExplicitPhone
    ? explicitPhone
    : resolvedInputPhone || (sameIdentifier ? existing?.phone ?? null : null);

  // Preserve the user's preferred login type (email vs phone) on session/profile refreshes,
  // while automatically updating stale phone identifiers when the user's DB phone changes or is cleared.
  let finalIdentifier = normalizedInputIdentifier;
  if (input.preserveExistingIdentifier && sameIdentifier && existing?.identifier) {
    if (existing.identifier.includes("@")) {
      finalIdentifier = finalEmail || existing.identifier;
    } else {
      finalIdentifier = finalPhone || finalEmail || existing.identifier;
    }
  }

  const displayName =
    sanitizeTextInput(input.displayName, { maxLength: 120 }) ||
    (sameIdentifier ? existing?.displayName : "") ||
    (finalEmail ? finalEmail.split("@")[0] : finalIdentifier) ||
    "User";
  const roleName =
    sanitizeTextInput(input.roleName, { maxLength: 60 }) ||
    (sameIdentifier ? existing?.roleName : undefined);

  const hint: RememberedAccountHint = {
    identifier: finalIdentifier,
    email: finalEmail,
    phone: finalPhone,
    displayName,
    roleName,
    avatarInitials: initials(displayName) || "U",
    biometricEnrolled:
      input.biometricEnrolled !== undefined
        ? Boolean(input.biometricEnrolled)
        : Boolean(sameIdentifier && existing?.biometricEnrolled),
    biometricUserId:
      input.biometricUserId !== undefined
        ? input.biometricUserId
        : sameIdentifier
          ? existing?.biometricUserId ?? null
          : null,
    updatedAt: Date.now(),
  };

  try {
    window.localStorage?.setItem(REMEMBERED_ACCOUNT_KEY, JSON.stringify(hint));
  } catch {
    // ignore quota errors
  }
  return hint;
}

export function setRememberedBiometricStatus(enrolled: boolean, userId?: string | null): void {
  const existing = getRememberedAccount();
  if (!existing) return;
  saveRememberedAccount({
    identifier: existing.identifier,
    email: existing.email,
    phone: existing.phone,
    displayName: existing.displayName,
    roleName: existing.roleName,
    biometricEnrolled: enrolled,
    biometricUserId: enrolled ? (userId ?? existing.biometricUserId ?? null) : null,
    preserveExistingIdentifier: true,
  });
}

export function markExplicitSignOut(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.setItem(EXPLICIT_SIGNOUT_SESSION_KEY, String(Date.now()));
    window.sessionStorage?.removeItem(RUNTIME_UNLOCKED_SESSION_KEY);
  } catch {
    // ignore
  }
}

export function clearExplicitSignOut(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.removeItem(EXPLICIT_SIGNOUT_SESSION_KEY);
  } catch {
    // ignore
  }
}

export function didJustExplicitlySignOut(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return Boolean(window.sessionStorage?.getItem(EXPLICIT_SIGNOUT_SESSION_KEY));
  } catch {
    return false;
  }
}

export function markBiometricRuntimeUnlocked(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.setItem(RUNTIME_UNLOCKED_SESSION_KEY, "1");
    window.sessionStorage?.removeItem(EXPLICIT_SIGNOUT_SESSION_KEY);
  } catch {
    // ignore
  }
}

export function clearBiometricRuntimeUnlocked(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.removeItem(RUNTIME_UNLOCKED_SESSION_KEY);
  } catch {
    // ignore
  }
}

export function isBiometricRuntimeUnlocked(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.sessionStorage?.getItem(RUNTIME_UNLOCKED_SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

export function isBiometricEnrollPromptDismissed(userId: string): boolean {
  if (typeof window === "undefined" || !userId) return true;
  try {
    return window.localStorage?.getItem(`${ENROLL_DISMISSED_PREFIX}${userId}`) === "1";
  } catch {
    return false;
  }
}

export function dismissBiometricEnrollPrompt(userId: string): void {
  if (typeof window === "undefined" || !userId) return;
  try {
    window.localStorage?.setItem(`${ENROLL_DISMISSED_PREFIX}${userId}`, "1");
  } catch {
    // ignore
  }
}

export function clearBiometricEnrollPromptDismissal(userId?: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (userId) {
      window.localStorage?.removeItem(`${ENROLL_DISMISSED_PREFIX}${userId}`);
    }
  } catch {
    // ignore
  }
}

export async function checkBiometricCapability(): Promise<BiometricCapability> {
  if (!isBiometricNativeSupported()) {
    return {
      isNative: false,
      available: false,
      status: "WEB",
      hasSecret: false,
    };
  }
  try {
    const res = await BiometricAuth.isAvailable();
    const available = Boolean(res?.available);
    const hasSecret = Boolean(available && res?.hasSecret);
    if (!hasSecret) {
      const remembered = getRememberedAccount();
      if (remembered?.biometricEnrolled) {
        setRememberedBiometricStatus(false, null);
      }
    }
    return {
      isNative: true,
      available,
      status: String(res?.status || "UNAVAILABLE"),
      hasSecret,
    };
  } catch {
    return {
      isNative: true,
      available: false,
      status: "ERROR",
      hasSecret: false,
    };
  }
}

/**
 * Enrolls hardware-backed biometric unlock for the active authenticated Supabase session.
 * Verifies the user's live fingerprint via Android BiometricPrompt before encrypting
 * `{ refreshToken, userId, email }` into AndroidKeyStore.
 */
export async function enrollBiometricSession(params: {
  refreshToken: string;
  userId: string;
  email: string;
  phone?: string | null;
  displayName?: string | null;
  roleName?: string | null;
  lang?: string;
}): Promise<{ enrolled: boolean; cancelled?: boolean; message?: string }> {
  if (!isBiometricNativeSupported()) {
    return { enrolled: false, message: "Biometric login is only available in the Android app." };
  }
  const cleanRefresh = String(params.refreshToken || "").trim();
  const cleanUid = String(params.userId || "").trim();
  const cleanEmail = sanitizeTextInput(params.email, { maxLength: 254 }).toLowerCase();
  if (!cleanRefresh || !cleanUid || !cleanEmail) {
    return { enrolled: false, message: "Active session required to enable fingerprint login." };
  }

  const payload: BiometricVaultPayload = {
    refreshToken: cleanRefresh,
    userId: cleanUid,
    email: cleanEmail,
    enrolledAt: Date.now(),
  };

  const isBn = params.lang === "bn";
  try {
    const res = await BiometricAuth.enrollSecret({
      secret: JSON.stringify(payload),
      title: isBn ? "ফিঙ্গারপ্রিন্ট লগইন চালু করুন" : "Enable Fingerprint Login",
      subtitle: isBn
        ? "দ্রুত ও নিরাপদ লগইনের জন্য ফিঙ্গারপ্রিন্ট সেন্সরে স্পর্শ করুন"
        : "Touch the fingerprint sensor to secure your account",
      negativeButtonText: isBn ? "বাতিল" : "Cancel",
    });

    if (res?.enrolled) {
      saveRememberedAccount({
        identifier: cleanEmail,
        email: cleanEmail,
        phone: params.phone,
        displayName: params.displayName,
        roleName: params.roleName,
        biometricEnrolled: true,
        biometricUserId: cleanUid,
        preserveExistingIdentifier: true,
      });
      clearBiometricEnrollPromptDismissal(cleanUid);
      markBiometricRuntimeUnlocked();
      return { enrolled: true };
    }

    return {
      enrolled: false,
      cancelled: Boolean(res?.cancelled),
      message: res?.message || "Biometric enrollment did not complete.",
    };
  } catch (err: any) {
    return {
      enrolled: false,
      message: err?.message || "Unable to enable fingerprint login on this device.",
    };
  }
}

/**
 * Silently updates the hardware-encrypted AndroidKeyStore vault when Supabase rotates
 * a refresh token during an active session (uses RSA PublicKey — requires zero user prompt).
 */
export async function rotateBiometricRefreshToken(session: {
  refresh_token?: string | null;
  user?: { id?: string | null; email?: string | null } | null;
} | null): Promise<boolean> {
  if (!isBiometricNativeSupported() || !session?.refresh_token || !session.user?.id) {
    return false;
  }
  const remembered = getRememberedAccount();
  if (!remembered?.biometricEnrolled) return false;
  if (remembered.biometricUserId && remembered.biometricUserId !== session.user.id) {
    return false;
  }

  const payload: BiometricVaultPayload = {
    refreshToken: session.refresh_token,
    userId: session.user.id,
    email: sanitizeTextInput(session.user.email || remembered.email || remembered.identifier, { maxLength: 254 }).toLowerCase(),
    enrolledAt: Date.now(),
  };

  try {
    const res = await BiometricAuth.updateSecret({ secret: JSON.stringify(payload) });
    return Boolean(res?.updated);
  } catch {
    return false;
  }
}

/**
 * Triggers Android BiometricPrompt with CryptoObject to verify the user's fingerprint
 * and decrypt the hardware-protected Supabase refresh session payload.
 */
export async function unlockBiometricSession(lang?: string): Promise<{
  unlocked: boolean;
  cancelled?: boolean;
  invalidated?: boolean;
  code?: string;
  message?: string;
  payload?: BiometricVaultPayload;
}> {
  if (!isBiometricNativeSupported()) {
    return { unlocked: false, code: "UNSUPPORTED", message: "Biometric login is only available in the Android app." };
  }

  const isBn = lang === "bn";
  try {
    const res = await BiometricAuth.unlockSecret({
      title: isBn ? "হামকো ইআরপি লগইন" : "Sign in to Hamko ERP",
      subtitle: isBn
        ? "অ্যাকাউন্ট আনলক করতে ফিঙ্গারপ্রিন্ট দিন"
        : "Touch the fingerprint sensor to sign in",
      negativeButtonText: isBn ? "পাসওয়ার্ড ব্যবহার করুন" : "Use Password",
    });

    if (!res?.unlocked || !res.secret) {
      const code = String(res?.code || "");
      const invalidated = code === "KEY_INVALIDATED" || code === "DECRYPT_FAILED" || code === "NOT_ENROLLED";
      if (invalidated) {
        setRememberedBiometricStatus(false, null);
      }
      return {
        unlocked: false,
        cancelled: Boolean(res?.cancelled),
        invalidated,
        code,
        message: res?.message,
      };
    }

    const parsed = JSON.parse(res.secret) as Partial<BiometricVaultPayload>;
    if (!parsed?.refreshToken || !parsed?.userId || !parsed?.email) {
      await clearBiometricBinding(true);
      return {
        unlocked: false,
        invalidated: true,
        code: "CORRUPT_PAYLOAD",
        message: "Saved biometric session was invalid. Please sign in with your password.",
      };
    }

    return {
      unlocked: true,
      payload: {
        refreshToken: String(parsed.refreshToken).trim(),
        userId: String(parsed.userId).trim(),
        email: String(parsed.email).trim().toLowerCase(),
        enrolledAt: Number(parsed.enrolledAt) || Date.now(),
      },
    };
  } catch (err: any) {
    return {
      unlocked: false,
      code: "UNLOCK_ERROR",
      message: err?.message || "Biometric verification failed. Please sign in with your password.",
    };
  }
}

/**
 * Deletes the hardware-backed AndroidKeyStore keypair & encrypted vault.
 * When `keepAccountHint` is true, keeps ONLY the non-sensitive email/name auto-fill hint
 * with `biometricEnrolled: false`. When false, clears the remembered account hint too.
 */
export async function clearBiometricBinding(keepAccountHint = true): Promise<void> {
  if (isBiometricNativeSupported()) {
    try {
      await BiometricAuth.clearSecret();
    } catch {
      // ignore native clear errors
    }
  }
  if (keepAccountHint) {
    setRememberedBiometricStatus(false, null);
  } else if (typeof window !== "undefined") {
    try {
      const prev = getRememberedAccount();
      if (prev?.biometricUserId) {
        clearBiometricEnrollPromptDismissal(prev.biometricUserId);
      }
      window.localStorage?.removeItem(REMEMBERED_ACCOUNT_KEY);
    } catch {
      // ignore
    }
  }
}

export async function clearRememberedAccount(): Promise<void> {
  await clearBiometricBinding(false);
}
