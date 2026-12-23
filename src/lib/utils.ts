import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Robust Bengali digit converter helper function (BUG-016).
 * Converts Western Arabic numerals (0-9) to Bengali digits (০-৯).
 */
export const toBnDigit = (num: number | string | null | undefined): string => {
  if (num === null || num === undefined) return '';
  const bnDigits = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];
  return String(num).replace(/[0-9]/g, (digit) => bnDigits[parseInt(digit, 10)]);
};

/**
 * Returns the active language code from localStorage or document element.
 */
export function getActiveLanguage(): string {
  if (typeof window !== "undefined") {
    try {
      const saved = localStorage.getItem("lang");
      if (saved) return saved;
    } catch {
      // ignore
    }
    if (typeof document !== "undefined" && document.documentElement?.lang) {
      return document.documentElement.lang;
    }
  }
  return "en";
}

/**
 * Determines if the application is currently running in Bengali mode.
 */
export function isBengaliMode(langOverride?: string | null): boolean {
  if (langOverride) {
    return langOverride === "bn";
  }
  return getActiveLanguage() === "bn";
}

export function formatCurrency(amount: number | undefined | null, langOverride?: string): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) {
    console.warn("[formatCurrency] received non-finite value:", amount);
    return isBengaliMode(langOverride) ? toBnDigit("0") : "0";
  }
  const formatted = new Intl.NumberFormat("en-BD", {
    style: "decimal",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(n);

  return isBengaliMode(langOverride) ? toBnDigit(formatted) : formatted;
}

export function formatBDT(amount: number | undefined | null, langOverride?: string): string {
  return "৳ " + formatCurrency(amount, langOverride);
}

export function safeNumber(amount: number | undefined | null): number {
  const n = Number(amount);
  return Number.isFinite(n) ? n : 0;
}

export function formatNumber(val: number | string | null | undefined, langOverride?: string): string {
  if (val === null || val === undefined) return "";
  const n = Number(val);
  const formatted = Number.isFinite(n) ? n.toLocaleString("en-BD") : String(val);
  return isBengaliMode(langOverride) ? toBnDigit(formatted) : formatted;
}

export const DHAKA_TIMEZONE = "Asia/Dhaka";
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

/**
 * Converts a Date or ISO/date string to its canonical YYYY-MM-DD calendar date in Asia/Dhaka (+06:00).
 * Ensures 00:00-05:59 AM Dhaka transactions never shift backward to the previous UTC day.
 */
export function getDhakaDateKey(input?: string | Date | number | null): string {
  if (input === null || input === undefined || input === "") return "";
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return "";
    // Plain YYYY-MM-DD date strings already represent a calendar day
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    // Local datetime-local string without timezone offset (YYYY-MM-DDTHH:mm[:ss]) is already Dhaka local time
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
    const parsed = new Date(trimmed);
    if (isNaN(parsed.getTime())) return trimmed.slice(0, 10);
    const shifted = new Date(parsed.getTime() + DHAKA_OFFSET_MS);
    const y = shifted.getUTCFullYear();
    const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
    const d = String(shifted.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const d = input instanceof Date ? input : new Date(input);
  if (isNaN(d.getTime())) return "";
  const shifted = new Date(d.getTime() + DHAKA_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Returns today's canonical YYYY-MM-DD string in Asia/Dhaka (+06:00).
 */
export function getDhakaTodayDateKey(now: Date = new Date()): string {
  return getDhakaDateKey(now);
}

/**
 * Returns the canonical YYYY-MM month key in Asia/Dhaka (+06:00).
 */
export function getDhakaMonthKey(input?: string | Date | number | null): string {
  const key = getDhakaDateKey(input ?? new Date());
  return key ? key.slice(0, 7) : "";
}

/**
 * Formats a Date/ISO string as YYYY-MM-DDTHH:mm in Asia/Dhaka (+06:00) for `<input type="datetime-local">`.
 */
export function toDhakaDateTimeLocal(input: string | Date | number = new Date()): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
      return trimmed.slice(0, 16);
    }
  }
  const d = input instanceof Date ? input : new Date(input);
  const valid = isNaN(d.getTime()) ? new Date() : d;
  const shifted = new Date(valid.getTime() + DHAKA_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${day}T${hh}:${mm}`;
}

/**
 * Returns the current date & time formatted as YYYY-MM-DDTHH:mm in Asia/Dhaka (+06:00).
 */
export function getDhakaNowDateTimeLocal(): string {
  return toDhakaDateTimeLocal(new Date());
}

/**
 * Converts a Dhaka date (`YYYY-MM-DD`) or datetime-local (`YYYY-MM-DDTHH:mm`) string into
 * an unambiguous ISO-8601 timestamp with explicit `+06:00` offset (stored safely in Postgres timestamptz).
 */
export function parseDhakaDateTimeToIso(input?: string | Date | null): string {
  if (!input) return new Date().toISOString();
  if (input instanceof Date) {
    return isNaN(input.getTime()) ? new Date().toISOString() : input.toISOString();
  }
  const trimmed = String(input).trim();
  if (!trimmed) return new Date().toISOString();
  // Plain date YYYY-MM-DD -> noon Dhaka (+06:00) so any UTC/local projection stays on the exact calendar day
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const d = new Date(`${trimmed}T12:00:00+06:00`);
    return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }
  // Datetime-local without timezone offset -> attach +06:00
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(trimmed)) {
    const normalized = trimmed.replace(" ", "T");
    const withSeconds = normalized.length === 16 ? `${normalized}:00` : normalized;
    const d = new Date(`${withSeconds}+06:00`);
    return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }
  const d = new Date(trimmed);
  return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

/**
 * Returns the canonical English weekday name ("Monday".."Sunday") in Asia/Dhaka (+06:00).
 * Uses pure UTC calendar arithmetic on the +06:00 shifted timestamp so route plans
 * match Bangladesh's calendar day cleanly across all device timezones and early-morning hours.
 */
const DHAKA_WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export type DhakaWeekday = (typeof DHAKA_WEEKDAYS)[number];

export function getDhakaDayOfWeek(input: string | Date | number | null = new Date()): DhakaWeekday {
  const dateKey = getDhakaDateKey(input ?? new Date()) || getDhakaTodayDateKey();
  const match = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    const shifted = new Date(Date.now() + DHAKA_OFFSET_MS);
    return DHAKA_WEEKDAYS[shifted.getUTCDay()];
  }
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return DHAKA_WEEKDAYS[dt.getUTCDay()];
}

export interface PasswordStrengthResult {
  valid: boolean;
  error: string | null;
  checks: {
    minLength: boolean;
    hasLetter: boolean;
    hasNumber: boolean;
  };
}

/**
 * [AUTH-03] Validates minimum password strength: 8+ chars, at least 1 letter and 1 number.
 */
export function validatePasswordStrength(password: string): PasswordStrengthResult {
  const pw = String(password || "");
  const minLength = pw.length >= 8 && pw.length <= 256;
  const hasLetter = /[A-Za-z]/.test(pw);
  const hasNumber = /[0-9]/.test(pw);
  if (!minLength) {
    return {
      valid: false,
      error: "Password must be at least 8 characters long.",
      checks: { minLength, hasLetter, hasNumber },
    };
  }
  if (!hasLetter || !hasNumber) {
    return {
      valid: false,
      error: "Password must include at least one letter and one number.",
      checks: { minLength, hasLetter, hasNumber },
    };
  }
  return {
    valid: true,
    error: null,
    checks: { minLength, hasLetter, hasNumber },
  };
}

/**
 * Shifts a YYYY-MM-DD date key by `deltaDays` (pure calendar arithmetic, timezone-independent).
 */
export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const m = String(dateKey || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateKey;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${d}`;
}

export function formatDate(date: string | Date | null, langOverride?: string): string {
  if (!date) return "—";
  const d = typeof date === "string"
    ? (/^\d{4}-\d{2}-\d{2}$/.test(date.trim()) ? new Date(`${date.trim()}T12:00:00+06:00`) : new Date(date))
    : date;
  if (isNaN(d.getTime())) return "—";

  if (isBengaliMode(langOverride)) {
    try {
      const bnDate = d.toLocaleDateString("bn-BD", {
        timeZone: DHAKA_TIMEZONE,
        day: "2-digit",
        month: "short",
        year: "numeric",
      });
      return toBnDigit(bnDate);
    } catch {
      const enDate = d.toLocaleDateString("en-GB", {
        timeZone: DHAKA_TIMEZONE,
        day: "2-digit",
        month: "short",
        year: "numeric",
      });
      return toBnDigit(enDate);
    }
  }

  return d.toLocaleDateString("en-GB", {
    timeZone: DHAKA_TIMEZONE,
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export function formatDateTime(date: string | Date | null, langOverride?: string): string {
  if (!date) return "—";
  const d = typeof date === "string"
    ? (/^\d{4}-\d{2}-\d{2}$/.test(date.trim()) ? new Date(`${date.trim()}T12:00:00+06:00`) : new Date(date))
    : date;
  if (isNaN(d.getTime())) return "—";

  if (isBengaliMode(langOverride)) {
    try {
      const bnDateTime = d.toLocaleString("bn-BD", {
        timeZone: DHAKA_TIMEZONE,
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      return toBnDigit(bnDateTime);
    } catch {
      const enDateTime = d.toLocaleString("en-GB", {
        timeZone: DHAKA_TIMEZONE,
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      return toBnDigit(enDateTime);
    }
  }

  return d.toLocaleString("en-GB", {
    timeZone: DHAKA_TIMEZONE,
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function timeAgo(date: string | Date, langOverride?: string): string {
  const d = typeof date === "string" ? new Date(date) : date;
  if (isNaN(d.getTime())) return "—";
  const seconds = Math.floor((Date.now() - d.getTime()) / 1000);
  const isBn = isBengaliMode(langOverride);

  if (seconds < 60) return isBn ? "এইমাত্র" : "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return isBn ? `${toBnDigit(minutes)} মিনিট আগে` : `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return isBn ? `${toBnDigit(hours)} ঘণ্টা আগে` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return isBn ? `${toBnDigit(days)} দিন আগে` : `${days}d ago`;
  return formatDate(d, langOverride);
}

export function initials(name: string): string {
  return name
    .split(" ")
    .map((n) => n[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

/**
 * Sanitizes input text to prevent CSV / Formula Injection attacks (strings starting with =, +, -, @).
 */
export function sanitizeFormulaInput(val: string | null | undefined): string {
  if (val === null || val === undefined) return "";
  let str = String(val).trim();
  while (str.length > 0 && /^[=+\-@\t\r]/.test(str)) {
    str = str.replace(/^[=+\-@\t\r]+/, "").trim();
  }
  return str;
}

/**
 * Strips price amounts inside parentheses (e.g. `(৳ 5,350)`) and suffix words like "Rate" or "Price".
 * E.g.: "DP Price (৳ 5,350)" -> "DP", "D10 Rate (৳ 5,296.5)" -> "D10", "Custom Price" -> "Custom".
 */
export const formatTierLabel = (tierName?: string | null): string => {
  if (!tierName || typeof tierName !== "string") return "";
  const cleaned = tierName
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/\s*(Rate|Price)\s*/gi, "")
    .trim();
  return cleaned || tierName.trim();
};


