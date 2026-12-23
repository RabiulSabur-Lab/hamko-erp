import type { PostgrestSingleResponse, PostgrestResponse } from "@supabase/supabase-js";

/**
 * Throws if the Supabase response contains an error; otherwise returns the data.
 *
 * Usage:
 *   const data = throwOnError(await supabase.from("products").select("*"));
 *   // data is now guaranteed non-null
 *
 * This eliminates the widespread pattern of silently swallowing errors:
 *   const { data } = await supabase.from(...).select(...);
 *   // if error occurred, data is null and code proceeds with empty arrays/zero values
 */
export function throwOnError<T>(
  result: PostgrestSingleResponse<T> | PostgrestResponse<T>,
): T {
  if (result.error) {
    throw result.error;
  }
  return result.data as T;
}

/**
 * Normalise a local datetime-local input value (e.g. "2026-08-22T11:44") into a
 * proper ISO-8601 string that preserves the user's local timezone offset.
 *
 * The browser's `datetime-local` input yields a timezone-naive string like
 * "2026-08-22T11:44". If sent directly to Supabase's `timestamptz` column,
 * the server interprets it as UTC, creating a silent offset bug.
 *
 * This helper constructs a `Date` from the local value and returns the full
 * ISO string (with Z suffix), which is correct because `new Date(localString)`
 * interprets a "YYYY-MM-DDTHH:MM" string as local time and converts to UTC internally.
 */
export function normaliseDatetime(localValue: string | null | undefined): string | null {
  if (!localValue) return null;
  const d = new Date(localValue);
  if (isNaN(d.getTime())) return null;
  return d.toISOString();
}

/**
 * Return a non-empty string or null. Useful for RPC parameters that should be
 * NULL in the database rather than an empty string.
 */
export function nullIfEmpty(value: string | null | undefined): string | null {
  if (!value || value.trim() === "") return null;
  return value;
}

/**
 * Detects whether an error thrown or returned by Supabase PostgREST was caused by
 * Row-Level Security (RLS), permission restrictions, expired JWT, or authorization policies.
 */
export function isRlsOrPermissionError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as Record<string, any>;
  const code = String(anyErr.code || "");
  const status = Number(anyErr.status || 0);
  const msg = String(anyErr.message || "").toLowerCase();
  const details = String(anyErr.details || "").toLowerCase();
  const hint = String(anyErr.hint || "").toLowerCase();
  const combined = `${msg} ${details} ${hint}`;
  return (
    code === "42501" ||
    code === "PGRST301" ||
    code === "PGRST302" ||
    status === 401 ||
    status === 403 ||
    combined.includes("permission denied") ||
    combined.includes("row-level security") ||
    combined.includes("violates row level security") ||
    combined.includes("row level security") ||
    combined.includes("policy") ||
    combined.includes("insufficient_privilege") ||
    combined.includes("not authorized") ||
    combined.includes("jwt expired") ||
    combined.includes("invalid jwt")
  );
}

/**
 * Default timeout limit (in ms) for Dashboard and mobile-sensitive Supabase queries (8–10s window).
 */
export const DASHBOARD_QUERY_TIMEOUT_MS = 9000;

// [API-06] Lightweight failed-fetch tracker supplementing navigator.onLine on mobile/captive portals
let lastNetworkProbeFailureMs = 0;
const NETWORK_FAILURE_WINDOW_MS = 12_000;

if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    lastNetworkProbeFailureMs = 0;
  });
}

export function markNetworkFailureDetected(): void {
  lastNetworkProbeFailureMs = Date.now();
}

export function markNetworkReachable(): void {
  lastNetworkProbeFailureMs = 0;
}

export function isEffectivelyOffline(): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return true;
  }
  return lastNetworkProbeFailureMs > 0 && Date.now() - lastNetworkProbeFailureMs < NETWORK_FAILURE_WINDOW_MS;
}

export type SupabaseFailureKind = "timeout" | "offline" | "cors_or_network" | "auth" | "server";

export interface ClassifiedSupabaseError {
  kind: SupabaseFailureKind;
  userMessage: string;
  userMessageBn: string;
  canRetry: boolean;
  rawMessage: string;
}

/**
 * [API-03] Standardizes Postgres, PostgREST, Edge Function, and network errors into clean,
 * user-friendly messages (stripping raw JSON blobs, stack traces, and internal Postgres noise).
 */
export function formatUserFriendlyError(
  err: unknown,
  fallback = "Operation failed. Please try again.",
): string {
  if (!err) return fallback;
  const anyErr = err as Record<string, any>;
  const code = String(anyErr?.code || "").trim().toUpperCase();
  const status = Number(anyErr?.status || 0);
  let raw = String(
    anyErr?.message || anyErr?.error_description || anyErr?.error || anyErr?.details || (typeof err === "string" ? err : ""),
  ).trim();

  // Unwrap accidental stringified JSON error bodies
  if (raw.startsWith("{") && raw.endsWith("}")) {
    try {
      const parsed = JSON.parse(raw);
      raw = String(parsed?.error || parsed?.message || parsed?.msg || raw).trim();
    } catch {
      // keep raw
    }
  }
  // Strip stack traces if accidentally embedded
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || "";
  const lower = firstLine.toLowerCase();

  if (code === "23505" || lower.includes("duplicate key value")) {
    return "A record with this unique identifier already exists.";
  }
  if (code === "23503" || lower.includes("violates foreign key constraint")) {
    return "This record is linked to existing transactions and cannot be modified or deleted.";
  }
  if (code === "22P02" || lower.includes("invalid input syntax")) {
    return "One or more input fields contain an invalid format. Please check your entries.";
  }
  if (code === "23514" || lower.includes("violates check constraint")) {
    return "One or more entered values are outside the allowed range.";
  }
  if (code === "42501" || status === 403 || lower.includes("row-level security") || lower.includes("permission denied")) {
    return "Permission denied: you do not have access to perform this action.";
  }
  if (status === 429 || lower.includes("rate limit") || lower.includes("too many requests")) {
    return "Too many requests. Please wait a moment and try again.";
  }
  if (code === "P0001" && firstLine) {
    // Business rule exception raised intentionally by Postgres RPC/trigger
    return firstLine.replace(/^error:\s*/i, "");
  }

  const classified = classifySupabaseError(err);
  if (classified.kind === "offline" || classified.kind === "timeout" || classified.kind === "cors_or_network" || classified.kind === "auth") {
    return classified.userMessage;
  }

  if (firstLine && firstLine.length <= 240 && !firstLine.includes("at Object.") && !firstLine.includes("webpack")) {
    return firstLine.replace(/^error:\s*/i, "");
  }
  return fallback;
}

function isTransientRetryableError(err: unknown): boolean {
  if (!err) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  const anyErr = err as Record<string, any>;
  if (anyErr?.name === "AbortError" && !String(anyErr?.message || "").toLowerCase().includes("timed out")) {
    return false;
  }
  const status = Number(anyErr?.status || 0);
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) return false;
  if (status === 502 || status === 503 || status === 504 || status === 408) return true;
  if (isRlsOrPermissionError(err)) return false;
  const code = String(anyErr?.code || "");
  if (/^(22|23|42|P0)/.test(code)) return false;
  const classified = classifySupabaseError(err);
  return classified.kind === "timeout" || classified.kind === "cors_or_network";
}

/**
 * [API-02] Executes an async operation with per-attempt timeout and exponential backoff retry
 * on transient network/5xx errors. Never retries 4xx, RLS, auth, or business-rule errors.
 */
export async function withRetryAndTimeout<T>(
  operationFactory: (attempt: number) => PromiseLike<T>,
  options?: {
    retries?: number;
    timeoutMs?: number;
    baseDelayMs?: number;
    label?: string;
    signal?: AbortSignal;
    shouldRetryResult?: (result: T) => boolean;
  },
): Promise<T> {
  const maxRetries = Math.max(0, Math.min(4, options?.retries ?? 2));
  const timeoutMs = options?.timeoutMs ?? DASHBOARD_QUERY_TIMEOUT_MS;
  const baseDelayMs = options?.baseDelayMs ?? 450;
  const label = options?.label ?? "Supabase request";

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options?.signal?.aborted) {
      const abortErr = new Error(`${label} aborted`);
      abortErr.name = "AbortError";
      throw abortErr;
    }

    try {
      const result = await withQueryTimeout(operationFactory(attempt), timeoutMs, label);
      if (attempt < maxRetries && options?.shouldRetryResult?.(result)) {
        const delay = baseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 150);
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      markNetworkReachable();
      return result;
    } catch (err) {
      lastError = err;
      const classified = classifySupabaseError(err);
      if (classified.kind === "offline" || classified.kind === "cors_or_network") {
        markNetworkFailureDetected();
      }
      if (attempt >= maxRetries || !isTransientRetryableError(err) || options?.signal?.aborted) {
        throw err;
      }
      const delay = baseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 180);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

/**
 * [API-02 & API-03] Safe Supabase Edge Function invoker with timeout, optional transient retry,
 * and standardized JSON error body extraction.
 */
export async function invokeEdgeFunctionSafe<T = any>(
  client: { functions: { invoke: (fn: string, opts?: any) => Promise<{ data: any; error: any }> } },
  functionName: string,
  body: Record<string, any>,
  options?: {
    timeoutMs?: number;
    retries?: number;
    label?: string;
    headers?: Record<string, string>;
  },
): Promise<{ data: T | null; error: { message: string; code?: string; status?: number } | null }> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    markNetworkFailureDetected();
    return {
      data: null,
      error: { message: "You appear to be offline. Please check your internet connection.", code: "OFFLINE" },
    };
  }

  try {
    const res = await withRetryAndTimeout(
      () =>
        client.functions.invoke(functionName, {
          body,
          ...(options?.headers ? { headers: options.headers } : {}),
        }),
      {
        retries: options?.retries ?? 0,
        timeoutMs: options?.timeoutMs ?? 14_000,
        label: options?.label || `Edge Function ${functionName}`,
        shouldRetryResult: (r) => Boolean(r?.error && isTransientRetryableError(r.error)),
      },
    );

    if (res.error) {
      let msg = String((res.error as any)?.message || "Edge Function request failed.");
      let code: string | undefined = (res.error as any)?.code;
      let status: number | undefined = Number((res.error as any)?.context?.status || (res.error as any)?.status || 0) || undefined;
      const ctx = (res.error as any)?.context;
      if (ctx && typeof ctx.json === "function") {
        try {
          const parsed = await ctx.clone().json();
          if (parsed?.error) msg = String(parsed.error);
          if (parsed?.code) code = String(parsed.code);
        } catch {
          // ignore unparseable context
        }
      }
      return {
        data: null,
        error: {
          message: formatUserFriendlyError({ message: msg, code, status }, msg),
          code,
          status,
        },
      };
    }

    return { data: res.data as T, error: null };
  } catch (err: any) {
    return {
      data: null,
      error: {
        message: formatUserFriendlyError(err, `Failed to call ${functionName}.`),
        code: err?.code,
      },
    };
  }
}

/**
 * Wraps any Supabase PostgREST builder or async promise with an explicit timeout limit.
 * Guarantees the promise rejects promptly instead of hanging skeleton loaders on mobile networks.
 */
export async function withQueryTimeout<T>(
  operation: PromiseLike<T>,
  timeoutMs: number = DASHBOARD_QUERY_TIMEOUT_MS,
  label = "Supabase query",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`);
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
  });

  try {
    return await Promise.race([Promise.resolve(operation), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Inspects an error thrown or returned by Supabase / `fetch` and classifies whether it was caused
 * by offline state, request timeout, cross-origin (CORS) / mobile network constraints, or session expiry.
 */
export function classifySupabaseError(err: unknown): ClassifiedSupabaseError {
  const anyErr = err as Record<string, any> | null | undefined;
  const rawMessage = String(
    anyErr?.message || anyErr?.error_description || anyErr?.details || err || "Unknown network error",
  );
  const rawHint = String(anyErr?.hint || "");
  const lower = `${rawMessage} ${rawHint}`.toLowerCase();
  const errName = String(anyErr?.name || "").toLowerCase();
  const errCode = String(anyErr?.code || "");
  const status = Number(anyErr?.status || anyErr?.code || 0);

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return {
      kind: "offline",
      userMessage: "You appear to be offline. Showing cached data until connection is restored.",
      userMessageBn: "ইন্টারনেট সংযোগ বিচ্ছিন্ন। সংরক্ষিত ডেটা দেখানো হচ্ছে।",
      canRetry: true,
      rawMessage,
    };
  }

  if (
    errName.includes("timeout") ||
    errName.includes("abort") ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("aborterror") ||
    lower.includes("request was aborted")
  ) {
    return {
      kind: "timeout",
      userMessage: "Connection timed out on slow network. Showing cached fallback data.",
      userMessageBn: "ধীরগতির নেটওয়ার্কের কারণে সংযোগের সময়সীমা শেষ হয়েছে। ক্যাশড ডেটা দেখানো হচ্ছে।",
      canRetry: true,
      rawMessage,
    };
  }

  if (
    status === 401 ||
    lower.includes("jwt expired") ||
    lower.includes("invalid jwt") ||
    lower.includes("invalid api key") ||
    lower.includes("no api key found") ||
    lower.includes("jwserror") ||
    lower.includes("jws") ||
    lower.includes("invalid refresh token") ||
    lower.includes("refresh_token_not_found") ||
    lower.includes("auth session missing") ||
    errCode === "PGRST301" ||
    errCode === "PGRST302"
  ) {
    return {
      kind: "auth",
      userMessage: "Your session token expired or could not be verified. Please refresh or sign in again.",
      userMessageBn: "আপনার সেশনের মেয়াদ শেষ হয়েছে। অনুগ্রহ করে রিফ্রেশ করুন বা পুনরায় লগইন করুন।",
      canRetry: true,
      rawMessage,
    };
  }

  // Browser `fetch` & @supabase/postgrest-js wrapped network errors ("Failed to fetch", "TypeError: fetch failed",
  // "Load failed" on iOS Safari, "NetworkError" on Firefox, "FetchError")
  if (
    anyErr instanceof TypeError ||
    lower.includes("failed to fetch") ||
    lower.includes("fetch failed") ||
    lower.includes("fetcherror") ||
    lower.includes("load failed") ||
    lower.includes("networkerror") ||
    lower.includes("network request failed") ||
    lower.includes("cors") ||
    lower.includes("cross-origin")
  ) {
    return {
      kind: "cors_or_network",
      userMessage:
        "Unable to reach cloud database due to network or connection constraints.",
      userMessageBn:
        "নেটওয়ার্ক সমস্যার কারণে ক্লাউড ডাটাবেজে সংযোগ করা যায়নি।",
      canRetry: true,
      rawMessage,
    };
  }

  return {
    kind: "server",
    userMessage: "Cloud database operation encountered an issue.",
    userMessageBn: "ক্লাউড ডাটাবেজ অপারেশনে সমস্যা হয়েছে।",
    canRetry: true,
    rawMessage,
  };
}

/**
 * Paginated Supabase PostgREST fetcher (CALC-14):
 * Transparently fetches ALL rows beyond PostgREST's 1,000-row default response cap
 * using `.range(from, to)` chunks. Tables with < 1,000 rows complete in a single request.
 */
export async function fetchAllPaginated<T>(
  queryFactory: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>,
  options?: {
    pageSize?: number;
    maxRows?: number;
    timeoutMs?: number;
    label?: string;
    signal?: AbortSignal;
    retries?: number;
  },
): Promise<{ data: T[] | null; error: any }> {
  const pageSize = Math.max(100, Math.min(1000, options?.pageSize ?? 1000));
  const maxRows = Math.max(pageSize, options?.maxRows ?? 25000);
  const timeoutMs = options?.timeoutMs ?? 12000;
  const label = options?.label ?? "Paginated Supabase query";
  const retries = options?.retries ?? 1;

  const accumulated: T[] = [];
  let offset = 0;

  while (offset < maxRows) {
    if (options?.signal?.aborted) {
      const abortErr = new Error(`${label} cancelled`);
      abortErr.name = "AbortError";
      return { data: null, error: abortErr };
    }
    const to = Math.min(offset + pageSize - 1, maxRows - 1);
    try {
      const res = await withRetryAndTimeout(
        () => queryFactory(offset, to),
        {
          retries,
          timeoutMs,
          label: `${label} [${offset}-${to}]`,
          signal: options?.signal,
          shouldRetryResult: (r) => Boolean(r?.error && isTransientRetryableError(r.error)),
        },
      );
      if (res.error) {
        console.warn(`[fetchAllPaginated] ${label} failed at offset ${offset}:`, res.error.message || res.error);
        // Never return partial truncated pages with error: null — callers must NOT treat incomplete pages as full authoritative state
        return { data: null, error: res.error };
      }
      const chunk = Array.isArray(res.data) ? res.data : [];
      accumulated.push(...chunk);
      if (chunk.length < pageSize) {
        break;
      }
      offset += pageSize;
    } catch (err) {
      console.warn(`[fetchAllPaginated] ${label} interrupted at offset ${offset}:`, err);
      return { data: null, error: err };
    }
  }

  return { data: accumulated, error: null };
}
