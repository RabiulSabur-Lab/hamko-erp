/**
 * Global Supabase Payload Sanitizer Utility
 * Ensures all outbound payloads match exact PostgreSQL column types:
 * - DATE: 'YYYY-MM-DD' or null
 * - TIMESTAMPTZ: Full ISO 8601 string or null
 * - NUMERIC/INTEGER: Strict number (default 0 or null)
 * - UUID: Non-empty valid string or null
 */

import { getDhakaDateKey, parseDhakaDateTimeToIso } from "@/lib/utils";

/**
 * Sanitizes input value to a strict 'YYYY-MM-DD' Asia/Dhaka (+06:00) date string or null if empty/invalid.
 */
export function sanitizeDate(val: string | Date | null | undefined): string | null {
  if (!val) return null;
  if (typeof val === "string" && val.trim() === "") return null;
  const key = getDhakaDateKey(val);
  return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : null;
}

/**
 * Sanitizes input value to a full ISO 8601 timestamp string (respecting Asia/Dhaka +06:00 for local inputs) or null.
 */
export function sanitizeTimestamp(val: string | Date | null | undefined): string | null {
  if (!val) return null;
  if (typeof val === "string" && val.trim() === "") return null;
  if (typeof val === "string") {
    const trimmed = val.trim();
    const testDate = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
      ? new Date(`${trimmed}T12:00:00+06:00`)
      : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?$/.test(trimmed)
      ? new Date(`${trimmed.replace(" ", "T")}${trimmed.length === 16 ? ":00" : ""}+06:00`)
      : new Date(trimmed);
    if (isNaN(testDate.getTime())) return null;
    return parseDhakaDateTimeToIso(trimmed);
  }
  if (isNaN(val.getTime())) return null;
  return val.toISOString();
}

/**
 * Sanitizes input value to a strict number. Returns defaultVal if empty/NaN.
 */
export function sanitizeNumber(val: any, defaultVal: number = 0): number {
  if (val === null || val === undefined || val === "") return defaultVal;
  const n = Number(val);
  return Number.isFinite(n) ? n : defaultVal;
}

/**
 * Sanitizes input value to a valid RFC 4122 UUID string or null if empty/non-UUID.
 */
export function sanitizeUUID(val: string | null | undefined): string | null {
  if (!val || typeof val !== "string") return null;
  const trimmed = val.trim();
  if (trimmed === "" || trimmed === "—") return null;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(trimmed)
    ? trimmed
    : null;
}

/**
 * Sanitizes input text to prevent CSV/Formula Injection attacks.
 * Strips leading characters '=', '+', '-', '@', '\t', '\r'.
 * Preserves inner hyphenation and valid text.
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
 * Checks whether an input begins with formula execution characters (=, +, -, @).
 */
export function isFormulaInjection(val: string | null | undefined): boolean {
  if (!val) return false;
  return /^[=+\-@\t\r]/.test(String(val).trim());
}

