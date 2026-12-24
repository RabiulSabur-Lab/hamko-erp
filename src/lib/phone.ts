/**
 * Canonical Bangladeshi phone & login-identifier utilities.
 * Mirrors `public.normalize_bd_phone(text)` in PostgreSQL and the Supabase Edge Functions
 * so phone-based login and User Management uniqueness checks always agree identically.
 */

export function convertBengaliDigitsToAscii(raw: string): string {
  return String(raw || "").replace(/[০-৯]/g, (ch) => String(ch.charCodeAt(0) - 0x09e6));
}

/**
 * Normalizes Bangladeshi mobile numbers (`017XXXXXXXX`, `88017XXXXXXXX`, `+88017XXXXXXXX`,
 * `0088017XXXXXXXX`, `17XXXXXXXX`, spaces/dashes/parentheses, and Bengali digits `০-৯`)
 * into canonical 11-digit `01XXXXXXXXX`. Non-BD numbers are returned in compact digit/+digit form.
 */
export function normalizePhoneNumber(raw?: string | null): string {
  const cleaned = convertBengaliDigitsToAscii(String(raw ?? ""))
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\uFEFF]/g, "")
    .trim();
  if (!cleaned) return "";

  const digits = cleaned.replace(/\D/g, "");
  if (!digits) return "";

  if (/^008801[3-9]\d{8}$/.test(digits)) return digits.slice(4);
  if (/^8801[3-9]\d{8}$/.test(digits)) return digits.slice(2);
  if (/^01[3-9]\d{8}$/.test(digits)) return digits;
  if (/^1[3-9]\d{8}$/.test(digits)) return `0${digits}`;

  const fallback = cleaned.startsWith("+") ? `+${digits}` : digits;
  return fallback.slice(0, 40);
}

/**
 * Formats a Bangladeshi or international phone number to E.164 (e.g. `+88017XXXXXXXX`)
 * for SMS OTP endpoints.
 */
export function formatPhoneToE164(raw?: string | null): string {
  const norm = normalizePhoneNumber(raw);
  if (!norm) return "";
  if (/^01[3-9]\d{8}$/.test(norm)) {
    return `+88${norm}`;
  }
  if (norm.startsWith("+")) return norm;
  if (norm.startsWith("880")) return `+${norm}`;
  if (norm.startsWith("0")) return `+88${norm}`;
  return `+880${norm}`;
}

/**
 * Returns true if the input looks like a phone number login username rather than an email.
 */
export function isPhoneLoginIdentifier(raw?: string | null): boolean {
  const cleaned = convertBengaliDigitsToAscii(String(raw ?? ""))
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\uFEFF]/g, "")
    .trim();
  if (!cleaned || cleaned.includes("@") || /[A-Za-z]/.test(cleaned)) {
    return false;
  }
  if (!/^[+\d\s().-]+$/.test(cleaned)) {
    return false;
  }
  const digits = cleaned.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15;
}

export interface ParsedLoginIdentifier {
  type: "email" | "phone" | "invalid";
  normalized: string;
}

/**
 * Parses a login identifier as either an email address or a normalized phone number.
 */
export function parseLoginIdentifier(raw?: string | null): ParsedLoginIdentifier {
  const cleaned = String(raw ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\uFEFF]/g, "")
    .trim();
  if (!cleaned) {
    return { type: "invalid", normalized: "" };
  }
  if (cleaned.includes("@")) {
    const email = cleaned.toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { type: "email", normalized: email };
    }
    return { type: "invalid", normalized: "" };
  }
  if (isPhoneLoginIdentifier(cleaned)) {
    const normPhone = normalizePhoneNumber(cleaned);
    if (normPhone.length >= 7) {
      return { type: "phone", normalized: normPhone };
    }
  }
  return { type: "invalid", normalized: "" };
}

/**
 * Checks whether the current login input (email OR any formatted BD phone variant)
 * refers to the same remembered account for seamless Remembered Account & Biometric unlock.
 */
export function doesLoginInputMatchRemembered(
  input: string,
  remembered: {
    identifier: string;
    email?: string | null;
    phone?: string | null;
  } | null | undefined,
): boolean {
  if (!remembered) return false;
  const trimmed = String(input || "").trim();
  if (!trimmed) return false;

  const lowerInput = trimmed.toLowerCase();
  const remId = String(remembered.identifier || "").trim().toLowerCase();
  const remEmail = String(remembered.email || "").trim().toLowerCase();
  if (lowerInput === remId || (remEmail && lowerInput === remEmail)) {
    return true;
  }

  if (isPhoneLoginIdentifier(trimmed)) {
    const normInputPhone = normalizePhoneNumber(trimmed);
    if (!normInputPhone) return false;
    const remPhone = normalizePhoneNumber(remembered.phone);
    if (remPhone && normInputPhone === remPhone) {
      return true;
    }
    if (remId && !remId.includes("@") && normalizePhoneNumber(remId) === normInputPhone) {
      return true;
    }
  }

  return false;
}
