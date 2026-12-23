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
      emergencyStoragePrune(false);

      try {
        window.localStorage.setItem(key, JSON.stringify(envelope));
        return true;
      } catch (retryErr: any) {
        // SYNC-04: Escalate to bounded retention pruning of synced large tables (auth tokens remain 100% protected)
        console.warn(`[storageManager] Retry still hit quota for "${key}". Running bounded cache retention prune...`);
        emergencyStoragePrune(true);
        try {
          window.localStorage.setItem(key, JSON.stringify(envelope));
          return true;
        } catch (finalErr) {
          console.error(`[storageManager] Failed to write "${key}" even after aggressive emergency prune:`, finalErr);
          return false;
        }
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

const LARGE_CACHE_RETENTION_CAPS: Record<string, number> = {
  sales_erp_local_notifications: 100,
  sales_erp_notifications: 100,
  sales_erp_procurement_audit_logs: 100,
  sales_erp_local_transactions: 150,
  sales_erp_local_visits: 300,
  sales_erp_local_purchase_invoices: 300,
  sales_erp_local_orders: 600,
  sales_erp_local_collections: 800,
  sales_erp_local_customers: 1000,
};

const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUnsyncedCacheRecord(item: any): boolean {
  return Boolean(
    item &&
      typeof item === "object" &&
      (item._unsynced === true ||
        item.is_offline === true ||
        item._isPending === true ||
        (item.id && !UUID_RX.test(String(item.id)))),
  );
}

function getCacheRecordSortTs(item: any): number {
  if (!item || typeof item !== "object") return 0;
  const raw =
    item.updated_at ||
    item.order_date ||
    item.collection_date ||
    item.visit_date ||
    item.invoice_date ||
    item.transaction_date ||
    item.created_at ||
    item._modifiedAt ||
    0;
  if (typeof raw === "number") return raw;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function estimateLocalStorageBytes(): number {
  if (typeof window === "undefined" || !window.localStorage) return 0;
  let bytes = 0;
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (!k) continue;
      const v = window.localStorage.getItem(k) || "";
      bytes += (k.length + v.length) * 2;
    }
  } catch {
    // ignore
  }
  return bytes;
}

/**
 * Emergency pruning function called when QuotaExceededError is encountered (SYNC-04).
 * Strictly protects Supabase auth session keys (`isProtectedAuthStorageKey`) and ALL unsynced
 * local edits while freeing space across ephemeral caches, tombstones, and (when aggressive
 * or approaching the 5 MB quota) bounded retention windows for large synced tables.
 */
export function emergencyStoragePrune(aggressive = false): void {
  if (typeof window === "undefined" || !window.localStorage) return;

  try {
    const now = Date.now();
    const allKeys = Object.keys(window.localStorage);
    const nearQuota = aggressive || estimateLocalStorageBytes() > 3.8 * 1024 * 1024;

    // Pass 1: Purge expired non-business caches, ephemeral AI insight caches, and trim tombstones & non-ledger bulky logs
    for (const key of allKeys) {
      try {
        if (isProtectedAuthStorageKey(key)) continue;

        if (key.startsWith("hamko_ai_insights_cache_") || key.startsWith("temp_") || key.startsWith("test_")) {
          window.localStorage.removeItem(key);
          continue;
        }

        const raw = window.localStorage.getItem(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw);

        if (isStorageEnvelope(parsed) && !isProtectedBusinessStorageKey(key)) {
          if (parsed.expiresAt !== null && typeof parsed.expiresAt === "number" && now > parsed.expiresAt) {
            window.localStorage.removeItem(key);
            continue;
          }
        }

        if (key.includes("_deleted_")) {
          const list = isStorageEnvelope(parsed) ? parsed.data : parsed;
          if (Array.isArray(list) && list.length > 500) {
            window.localStorage.setItem(
              key,
              JSON.stringify({ data: list.slice(list.length - 500), timestamp: now, expiresAt: null }),
            );
          }
          continue;
        }

        if (
          key === "sales_erp_local_notifications" ||
          key === "sales_erp_notifications" ||
          key === "sales_erp_procurement_audit_logs" ||
          key === "sales_erp_local_transactions"
        ) {
          const list = isStorageEnvelope(parsed) ? parsed.data : parsed;
          const cap = LARGE_CACHE_RETENTION_CAPS[key] ?? 100;
          if (Array.isArray(list) && list.length > cap) {
            const unsynced = list.filter(isUnsyncedCacheRecord);
            const synced = list
              .filter((item: any) => !isUnsyncedCacheRecord(item))
              .sort((a: any, b: any) => getCacheRecordSortTs(b) - getCacheRecordSortTs(a));
            const trimmed = [...unsynced, ...synced.slice(0, Math.max(20, cap - unsynced.length))];
            window.localStorage.setItem(
              key,
              JSON.stringify({ data: trimmed, timestamp: now, expiresAt: null }),
            );
          }
        }
      } catch {}
    }

    // Pass 2 (SYNC-04): Bounded retention on large synced tables ONLY when aggressive or near the 5 MB browser quota.
    // Preserves 100% of unsynced/offline records and the newest synced records; never touches auth session tokens.
    if (nearQuota) {
      const largeTableOrder = [
        "sales_erp_local_visits",
        "sales_erp_local_purchase_invoices",
        "sales_erp_local_orders",
        "sales_erp_local_collections",
        "sales_erp_local_customers",
      ];
      for (const key of largeTableOrder) {
        try {
          if (isProtectedAuthStorageKey(key)) continue;
          const raw = window.localStorage.getItem(key);
          if (!raw) continue;
          const parsed = JSON.parse(raw);
          const list = isStorageEnvelope(parsed) ? parsed.data : parsed;
          const cap = LARGE_CACHE_RETENTION_CAPS[key];
          if (cap && Array.isArray(list) && list.length > cap) {
            const unsynced = list.filter(isUnsyncedCacheRecord);
            const synced = list
              .filter((item: any) => !isUnsyncedCacheRecord(item))
              .sort((a: any, b: any) => getCacheRecordSortTs(b) - getCacheRecordSortTs(a));
            const trimmed = [...unsynced, ...synced.slice(0, Math.max(50, cap - unsynced.length))];
            window.localStorage.setItem(
              key,
              JSON.stringify({ data: trimmed, timestamp: now, expiresAt: null }),
            );
          }
        } catch {}
      }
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
