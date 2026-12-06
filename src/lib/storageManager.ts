/**
 * Lightweight LocalStorage & SessionStorage Manager with TTL (Time To Live)
 *
 * Features:
 * 1. Envelope format for stored values: { data, timestamp, expiresAt }
 * 2. Automatic TTL expiry checking on read (lazy expiration)
 * 3. Graceful fallback for legacy un-enveloped entries (100% backward compatible)
 * 4. QuotaExceededError protection with emergency storage pruning
 * 5. Auto-cleanup function to purge expired items and trim tombstones on app boot
 * 6. SessionStorage helpers for non-essential ephemeral states
 */

export interface StorageEnvelope<T = any> {
  data: T;
  timestamp: number;
  expiresAt: number | null; // null means never expires
}

export const TTL = {
  SHORT: 1000 * 60 * 60 * 24, // 1 day (temporary caches, notifications)
  DEFAULT: 1000 * 60 * 60 * 24 * 7, // 7 days (standard local business cache)
  LONG: 1000 * 60 * 60 * 24 * 30, // 30 days (tombstones, deleted IDs)
  PERMANENT: null, // theme, lang, critical config
} as const;

export function isStorageEnvelope<T = any>(val: any): val is StorageEnvelope<T> {
  return (
    val !== null &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    "data" in val &&
    "timestamp" in val &&
    typeof val.timestamp === "number" &&
    "expiresAt" in val
  );
}

/**
 * Protects Supabase GoTrue session tokens and auth verifiers from ever being purged
 * or modified during TTL cleanup or emergency quota pruning.
 */
export function isProtectedAuthStorageKey(key: string): boolean {
  if (!key) return false;
  return (
    key.startsWith("sb-") ||
    key.includes("-auth-token") ||
    key.startsWith("supabase.auth.") ||
    key.startsWith("hamko_auth_")
  );
}

/**
 * Protects core ERP business data mirrors and offline queues from ever being
 * auto-expired by TTL cleanup or deleted during emergency quota pruning.
 */
export function isProtectedBusinessStorageKey(key: string): boolean {
  if (!key) return false;
  return (
    (key.startsWith("sales_erp_local_") && !key.includes("_notifications") && !key.includes("dismissed_")) ||
    key.includes("_deleted_") ||
    key === "sales_erp_procurement_audit_logs"
  );
}

/**
 * Reads an item from localStorage with automatic TTL verification.
 * Core ERP business keys and auth keys NEVER self-expire to prevent spontaneous data loss.
 * Transparently parses legacy un-enveloped data for backward compatibility.
 */
export function getItemWithTTL<T = any>(key: string, fallback?: T): T {
  if (typeof window === "undefined" || !window.localStorage) {
    return fallback as T;
  }

  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null || raw === undefined) {
      return fallback as T;
    }

    const parsed = JSON.parse(raw);

    if (isStorageEnvelope<T>(parsed)) {
      if (
        !isProtectedAuthStorageKey(key) &&
        !isProtectedBusinessStorageKey(key) &&
        parsed.expiresAt !== null &&
        typeof parsed.expiresAt === "number" &&
        Date.now() > parsed.expiresAt
      ) {
        // Expired non-business cache entry - purge safely
        window.localStorage.removeItem(key);
        return fallback as T;
      }
      return parsed.data;
    }

    // Legacy un-enveloped value
    return parsed as T;
  } catch {
    return fallback as T;
  }
}

/**
 * Stores an item wrapped in a TTL envelope: { data, timestamp, expiresAt }.
 * Includes QuotaExceededError defense with automatic emergency storage pruning.
 */
export function setItemWithTTL<T = any>(
  key: string,
  data: T,
  ttlMs: number | null = TTL.DEFAULT
): boolean {
  if (typeof window === "undefined" || !window.localStorage) {
    return false;
  }

  const now = Date.now();
  const expiresAt = ttlMs === null ? null : (typeof ttlMs === "number" && ttlMs > 0 ? now + ttlMs : now + TTL.DEFAULT);

  const envelope: StorageEnvelope<T> = {
    data,
    timestamp: now,
    expiresAt,
  };

  try {
    window.localStorage.setItem(key, JSON.stringify(envelope));
    return true;
  } catch (err: any) {
    // Check if error is QuotaExceededError
    const isQuota =
      err?.name === "QuotaExceededError" ||
      err?.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      err?.code === 22 ||
      err?.code === 1014;

    if (isQuota) {
      console.warn(`[storageManager] Storage quota exceeded. Running emergency prune for key "${key}"...`);
      emergencyStoragePrune();

      try {
        window.localStorage.setItem(key, JSON.stringify(envelope));
        return true;
      } catch (retryErr) {
        console.error(`[storageManager] Failed to write "${key}" even after emergency prune:`, retryErr);
        return false;
      }
    }

    console.warn(`[storageManager] Error writing key "${key}":`, err);
    return false;
  }
}

/**
 * Safe remove item helper
 */
export function removeItem(key: string): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.removeItem(key);
  } catch {}
}

export interface StorageCleanupReport {
  purgedKeys: string[];
  trimmedKeys: string[];
  totalKeys: number;
  estimatedBytes: number;
}

/**
 * Runs cleanup across all localStorage entries:
 * 1. Purges expired keys where expiresAt <= Date.now()
 * 2. Purges legacy temporary/test keys
 * 3. Trims tombstone deleted ID sets to max 200 items
 * 4. Calculates current storage footprint
 */
export function cleanupLocalStorage(): StorageCleanupReport {
  const report: StorageCleanupReport = {
    purgedKeys: [],
    trimmedKeys: [],
    totalKeys: 0,
    estimatedBytes: 0,
  };

  if (typeof window === "undefined" || !window.localStorage) {
    return report;
  }

  try {
    const now = Date.now();
    const allKeys = Object.keys(window.localStorage);
    report.totalKeys = allKeys.length;

    for (const key of allKeys) {
      try {
        if (isProtectedAuthStorageKey(key)) continue;

        const raw = window.localStorage.getItem(key);
        if (!raw) continue;
        report.estimatedBytes += (key.length + raw.length) * 2; // rough UTF-16 byte estimate

        // Clean legacy or obsolete keys
        if (key === "app_orders" || key.startsWith("temp_") || key.startsWith("test_")) {
          window.localStorage.removeItem(key);
          report.purgedKeys.push(key);
          continue;
        }

        const parsed = JSON.parse(raw);

        // Check TTL expiration (strictly skip protected ERP business tables so offline data never self-deletes)
        if (isStorageEnvelope(parsed) && !isProtectedBusinessStorageKey(key)) {
          if (parsed.expiresAt !== null && typeof parsed.expiresAt === "number" && now > parsed.expiresAt) {
            window.localStorage.removeItem(key);
            report.purgedKeys.push(key);
            continue;
          }
        }

        // Bound tombstone sets generously to 1,000 items max with PERMANENT TTL so deleted rows never resurrect
        if (key.includes("_deleted_") || key.includes("dismissed_notifications")) {
          const list = isStorageEnvelope(parsed) ? parsed.data : parsed;
          if (Array.isArray(list) && list.length > 1000) {
            const trimmed = list.slice(list.length - 1000);
            setItemWithTTL(key, trimmed, TTL.PERMANENT);
            report.trimmedKeys.push(key);
          }
        }
      } catch {
        // Non-JSON entry (e.g. raw strings like "light", "dark", "en") - keep intact
      }
    }
  } catch (err) {
    console.warn("[storageManager] Error during cleanupLocalStorage:", err);
  }

  return report;
}

/**
 * Emergency pruning function called when QuotaExceededError is encountered.
 * Frees up critical space by purging expired entries, trimming tombstones,
 * and clearing old read notifications or audit logs.
 */
export function emergencyStoragePrune(): void {
  if (typeof window === "undefined" || !window.localStorage) return;

  try {
    const now = Date.now();
    const allKeys = Object.keys(window.localStorage);

    for (const key of allKeys) {
      try {
        if (isProtectedAuthStorageKey(key)) continue;

        const raw = window.localStorage.getItem(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw);

        // Purge expired non-business caches only
        if (isStorageEnvelope(parsed) && !isProtectedBusinessStorageKey(key)) {
          if (parsed.expiresAt !== null && typeof parsed.expiresAt === "number" && now > parsed.expiresAt) {
            window.localStorage.removeItem(key);
            continue;
          }
        }

        // Never slash tombstones down to 50/1-day TTL (causes deleted-record resurrection); cap safely at 500 PERMANENT
        if (key.includes("_deleted_")) {
          const list = isStorageEnvelope(parsed) ? parsed.data : parsed;
          if (Array.isArray(list) && list.length > 500) {
            setItemWithTTL(key, list.slice(list.length - 500), TTL.PERMANENT);
          }
          continue;
        }

        // Trim ONLY non-ledger bulky caches (notifications, audit logs, stock tx history) — NEVER truncate orders/collections
        // which are required for lifetime customer balance computation, and always preserve all pending/offline records.
        if (
          key === "sales_erp_local_notifications" ||
          key === "sales_erp_notifications" ||
          key === "sales_erp_procurement_audit_logs" ||
          key === "sales_erp_local_transactions"
        ) {
          const list = isStorageEnvelope(parsed) ? parsed.data : parsed;
          const cap = key.includes("transactions") ? 200 : 100;
          if (Array.isArray(list) && list.length > cap) {
            const uuidRx = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
            const isUnsyncedItem = (item: any) =>
              Boolean(
                item &&
                  (item._unsynced === true ||
                    item.is_offline === true ||
                    item._isPending === true ||
                    (item.id && !uuidRx.test(String(item.id)))),
              );
            const unsynced = list.filter(isUnsyncedItem);
            const synced = list.filter((item: any) => !isUnsyncedItem(item));
            const trimmed = [...unsynced, ...synced.slice(0, Math.max(20, cap - unsynced.length))];
            window.localStorage.setItem(
              key,
              JSON.stringify({ data: trimmed, timestamp: now, expiresAt: null }),
            );
          }
        }
      } catch {}
    }
  } catch (err) {
    console.warn("[storageManager] Emergency storage prune encountered error:", err);
  }
}

/**
 * SessionStorage Helpers for Non-Essential / Ephemeral Session States
 */
export function getSessionItem<T = any>(key: string, fallback?: T): T {
  if (typeof window === "undefined" || !window.sessionStorage) {
    return fallback as T;
  }
  try {
    const raw = window.sessionStorage.getItem(key);
    if (raw === null || raw === undefined) return fallback as T;
    return JSON.parse(raw) as T;
  } catch {
    return fallback as T;
  }
}

export function setSessionItem<T = any>(key: string, data: T): boolean {
  if (typeof window === "undefined" || !window.sessionStorage) {
    return false;
  }
  try {
    window.sessionStorage.setItem(key, JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

export function removeSessionItem(key: string): void {
  if (typeof window === "undefined" || !window.sessionStorage) return;
  try {
    window.sessionStorage.removeItem(key);
  } catch {}
}
