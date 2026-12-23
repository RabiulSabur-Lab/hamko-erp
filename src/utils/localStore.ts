import type {
  Order,
  Notification,
  Collection,
  Expense,
  Product,
  Area,
  Supplier,
  PurchaseInvoice,
  PurchaseInvoiceItem,
  SupplierPayment,
  SupplierLedgerEntry,
  ProcurementAuditLog,
} from '../types';
import { supabase, SUPABASE_URL, getFreshCachedAccessToken } from "@/lib/supabase";
import { formatCurrency, getDhakaDateKey, getDhakaTodayDateKey, parseDhakaDateTimeToIso } from "@/lib/utils";
import {
  generateUuid,
  isValidUuid,
  sanitizeCustomerPayload,
  sanitizeCollectionPayload,
  sanitizeVisitPayload,
  sanitizeRoutePlanPayload,
  sanitizeSupplierPayload,
  sanitizePurchaseInvoicePayload,
  sanitizeSupplierPaymentPayload,
  sanitizeStockTxPayload,
  sanitizeExpensePayload,
  sanitizeTerritoryPayload,
  executeWithSchemaResilience,
} from "@/lib/payloadSanitizer";

export type {
  Product,
  Order,
  Notification,
  Collection,
  Expense,
  Area,
  Supplier,
  PurchaseInvoice,
  PurchaseInvoiceItem,
  SupplierPayment,
  SupplierLedgerEntry,
  ProcurementAuditLog,
};

import type { HandoverRecord, Visit, Category } from '@/lib/supabase';
export type { HandoverRecord, Visit, Category };

export type InvoiceStatus = 'Partial' | 'Paid' | 'Pending' | 'Received' | 'Partially Paid';

import {
  getItemWithTTL,
  setItemWithTTL,
  removeItem,
  TTL,
  isStorageEnvelope,
  cleanupLocalStorage,
  getSessionItem,
  setSessionItem,
  removeSessionItem,
} from "@/lib/storageManager";

export {
  getItemWithTTL,
  setItemWithTTL,
  removeItem,
  TTL,
  isStorageEnvelope,
  cleanupLocalStorage,
  getSessionItem,
  setSessionItem,
  removeSessionItem,
};

/**
 * 100% precision 2-decimal financial rounding helper (symmetric for positive & negative values)
 */
export function r2(val: number | string | null | undefined): number {
  if (val === null || val === undefined || val === "") return 0;
  const n = Number(val);
  if (!Number.isFinite(n) || isNaN(n)) return 0;
  const rounded = Math.round((n + Math.sign(n) * Number.EPSILON) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Extracts effective settlement discount from a collection row, supporting both the dedicated
 * `settlement_discount` column and a pre-migration `[SETTLEMENT_DISCOUNT:amount]` notes tag.
 */
export function getEffectiveSettlementDiscount(c: any): number {
  if (!c) return 0;
  const direct = Number(c.settlement_discount || 0);
  if (Number.isFinite(direct) && direct > 0) return r2(direct);
  const notesStr = String(c.notes || "");
  const m = notesStr.match(/\[SETTLEMENT_DISCOUNT:([0-9]+(?:\.[0-9]+)?)(?:\|[^\]]*)?\]/i);
  if (m && m[1]) {
    const parsed = Number(m[1]);
    if (Number.isFinite(parsed) && parsed > 0) return r2(parsed);
  }
  return 0;
}

/**
 * Identifies non-cash Settlement Discount expense records so they NEVER distort Cash & Bank balances.
 */
export function isSettlementDiscountExpense(e: any): boolean {
  if (!e) return false;
  const cat = String(e.category || "").trim().toLowerCase();
  if (cat === "settlement discount" || cat === "settlement_discount" || cat === "discount waiver") {
    return true;
  }
  const desc = String(e.description || "").trim().toLowerCase();
  return desc.startsWith("settlement discount / waiver");
}

/**
 * Non-destructive order line-item deduplicator (CALC-16):
 * Removes ONLY true duplicate rows sharing the same non-empty `id` (e.g., from redundant joins/merges).
 * NEVER drops distinct legitimate line items that happen to share `product_id`, `unit_price`, or `price_tier`.
 */
export function deduplicateOrderItems<T extends { id?: string | null; _rowId?: string | null }>(items: T[]): T[] {
  if (!items || !Array.isArray(items)) return [];
  const seenIds = new Set<string>();
  return items.filter((it) => {
    if (!it) return false;
    const rawId = it.id ? String(it.id).trim() : "";
    if (!rawId) return true;
    if (seenIds.has(rawId)) return false;
    seenIds.add(rawId);
    return true;
  });
}

/**
 * Computes aggregated per-product reserved stock across existing active unfulfilled orders
 * (`Pending` and `Approved`), excluding `Draft`, `Cancelled`, `Delivered`, deleted orders,
 * and an optional `excludeOrderId` (when editing an existing order).
 */
export function getProductReservedStockMap(
  ordersList?: any[],
  excludeOrderId?: string | null
): Map<string, number> {
  const allOrders = ordersList !== undefined ? ordersList : getOrders();
  const deletedOrderIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
  const exId = excludeOrderId ? String(excludeOrderId).trim() : "";
  const reserved = new Map<string, number>();

  for (const o of Array.isArray(allOrders) ? allOrders : []) {
    if (!o) continue;
    const oId = String(o.id || "").trim();
    if (oId && deletedOrderIds.has(oId)) continue;
    if (exId && oId === exId) continue;
    const status = String(o.status || "").trim();
    if (status !== "Pending" && status !== "Approved") continue;

    const rawItems: any[] = Array.isArray(o.order_items)
      ? o.order_items
      : Array.isArray(o.items)
      ? o.items
      : [];
    const items = deduplicateOrderItems(rawItems);
    for (const it of items) {
      const pid = String(it?.product_id || "").trim();
      const qty = Math.max(0, Number(it?.quantity || 0));
      if (!pid || qty <= 0) continue;
      reserved.set(pid, (reserved.get(pid) || 0) + qty);
    }
  }
  return reserved;
}

export interface Customer {
  id: string;
  name: string;
  outlet_name?: string | null;
  party_code?: string | null;
  area?: string | null;
  alt_phone?: string | null;
  contact_person?: string | null;
  phone: string | null;
  address?: string | null;
  customer_type: "Dealer" | "Retailer" | "Wholesale" | string;
  email?: string | null;
  city?: string | null;
  territory_id?: string | null;
  trade_license_number?: string | null;
  postal_code?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  opening_balance?: number;
  current_due?: number;
  due_status?: "Clear" | "Overdue" | "Partial" | string;
  notes?: string | null;
  assigned_to?: string | null;
  status?: "Active" | "Inactive" | string;
  is_active?: boolean;
  created_at?: string;
  updated_at?: string;
  territory?: any | null;
  // Security Deposit / Guarantee Cheque Details
  securityChequeNo?: string | null;
  securityBankName?: string | null;
  securityBranchName?: string | null;
  securityChequeDate?: string | null;
  securityNotes?: string | null;
  security_cheque_no?: string | null;
  security_bank_name?: string | null;
  security_branch_name?: string | null;
  security_cheque_date?: string | null;
  security_notes?: string | null;
  hasSecurityCheque?: boolean | null;
  security_cheque_status?: string | null;
  is_offline?: boolean;
  _unsynced?: boolean;
  _localPendingUntil?: number;
  _syncAttempts?: number;
  _lastSyncError?: string;
  _lastSyncAttemptAt?: string;
  _syncStripped?: boolean;
  _syncStrippedReason?: string;
  _syncStrippedAt?: string;
  _modifiedAt?: number;
  [key: string]: any;
}

export const STORAGE_KEYS = {
  ORDERS: 'sales_erp_local_orders',
  NOTIFICATIONS: 'sales_erp_local_notifications',
  COLLECTIONS: 'sales_erp_local_collections',
  EXPENSES: 'sales_erp_local_expenses',
  CUSTOMERS: 'sales_erp_local_customers',
  PRODUCTS: 'sales_erp_local_products',
  CATEGORIES: 'sales_erp_local_categories',
  INVENTORY: 'sales_erp_local_inventory',
  TRANSACTIONS: 'sales_erp_local_transactions',
  VISITS: 'sales_erp_local_visits',
  TARGETS: 'sales_erp_local_targets',
  ROUTE_PLAN: 'sales_erp_local_route_plan',
  ROUTE_VISITS: 'sales_erp_local_route_plan',
  DISMISSED_NOTIFICATIONS: 'sales_erp_local_dismissed_notifications',
  DELETED_ORDERS: 'sales_erp_local_deleted_orders',
  DELETED_PRODUCTS: 'sales_erp_local_deleted_products',
  DELETED_CATEGORIES: 'sales_erp_local_deleted_categories',
  DELETED_NOTIFICATIONS: 'sales_erp_local_deleted_notifications',
  DELETED_COLLECTIONS: 'sales_erp_local_deleted_collections',
  DELETED_EXPENSES: 'sales_erp_local_deleted_expenses',
  DELETED_TARGETS: 'sales_erp_local_deleted_targets',
  DELETED_CUSTOMERS: 'sales_erp_local_deleted_customers',
  DELETED_VISITS: 'sales_erp_local_deleted_visits',
  AREAS: 'sales_erp_local_areas',
  DELETED_AREAS: 'sales_erp_local_deleted_areas',
  SUPPLIERS: 'sales_erp_local_suppliers',
  DELETED_SUPPLIERS: 'sales_erp_local_deleted_suppliers',
  PURCHASE_INVOICES: 'sales_erp_local_purchase_invoices',
  DELETED_PURCHASE_INVOICES: 'sales_erp_local_deleted_purchase_invoices',
  SUPPLIER_PAYMENTS: 'sales_erp_local_supplier_payments',
  DELETED_SUPPLIER_PAYMENTS: 'sales_erp_local_deleted_supplier_payments',
  DELETED_STOCK_TRANSACTIONS: 'sales_erp_local_deleted_stock_transactions',
  DELETED_ROUTE_PLAN: 'sales_erp_local_deleted_route_plan',
  DELETED_HANDOVERS: 'sales_erp_local_deleted_handovers',
  DELETED_INVENTORY: 'sales_erp_local_deleted_inventory',
  PROCUREMENT_AUDIT_LOGS: 'sales_erp_procurement_audit_logs',
  HANDOVERS: 'sales_erp_local_handovers',
  USERS: 'sales_erp_local_users',
  DELETED_USERS: 'sales_erp_local_deleted_users',
  AUTH_CREDENTIALS: 'sales_erp_auth_credentials',
} as const;

// In-flight deletion registry: blocks concurrent Realtime / cloud pulls from re-injecting a row
// during the async window between user clicking Delete and Supabase confirming the DELETE.
const inFlightDeletes = new Set<string>();

export function markDeleteInFlight(table: string, id: string): void {
  const cleanId = String(id || "").trim();
  if (!table || !cleanId) return;
  inFlightDeletes.add(`${table}:${cleanId}`);
}

export function clearDeleteInFlight(table: string, id: string): void {
  const cleanId = String(id || "").trim();
  if (!table || !cleanId) return;
  inFlightDeletes.delete(`${table}:${cleanId}`);
}

export function isDeleteInFlight(table: string, id?: string | null): boolean {
  const cleanId = String(id || "").trim();
  if (!table || !cleanId) return false;
  return inFlightDeletes.has(`${table}:${cleanId}`);
}

export function isRpcMissingError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "PGRST202" ||
    code === "42883" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist")
  );
}

export const CACHE_SYNC_VERSION = "hamko-cloud-sync-v8";
const CACHE_SYNC_META_KEY = "sales_erp_cloud_cache_meta_v8";
const CROSS_TAB_CHANNEL_NAME = "hamko_erp_cross_tab_sync";

export function isValidUUID(str?: string | null): boolean {
  if (!str || typeof str !== "string") return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str.trim());
}

export function generateUUID(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Optimistic Locking Grace Period (25 seconds).
 * Protects recently modified local records from being prematurely overwritten
 * by stale incoming cloud polling loops or asynchronous replication delays.
 */
export const OPTIMISTIC_LOCK_GRACE_PERIOD_MS = 25000;

/**
 * Strictly checks whether a record exists ONLY offline/unsynced locally
 * (never treating a freshly-synced cloud record < 25s old as offline-only).
 */
export function isOfflineOnlyRecord(record?: any): boolean {
  if (!record || typeof record !== "object") return false;
  if (record._unsynced === true || record.is_offline === true || record._isPending === true) return true;
  const id = record.id !== undefined && record.id !== null ? String(record.id).trim() : "";
  if (id && !isValidUUID(id)) return true;
  return false;
}

/**
 * Checks whether a record has an active unsynced/offline mutation that must be preserved locally
 * and pushed to Supabase. Records explicitly confirmed synced (`_unsynced === false && is_offline === false`)
 * are NEVER misclassified as pending offline solely due to a recent timestamp.
 */
export function isPendingOfflineRecord(record?: any): boolean {
  if (!record || typeof record !== "object") return false;
  if (record._unsynced === true || record.is_offline === true || record._isPending === true) return true;
  if (record._unsynced === false && record.is_offline === false) return false;
  const id = record.id !== undefined && record.id !== null ? String(record.id).trim() : "";
  if (id && !isValidUUID(id)) return true;
  return false;
}

/**
 * Extracts a numeric epoch millisecond timestamp from any record's timestamp candidates.
 */
export function parseRecordTimestamp(record: any): number {
  if (!record || typeof record !== "object") return 0;
  const candidates = [
    record._modifiedAt,
    record._queuedAt,
    record.updated_at,
    record.updatedAt,
    record.created_at,
    record.createdAt,
    record.order_date,
    record.collection_date,
    record.expense_date,
    record.visit_date,
  ];
  for (const c of candidates) {
    if (typeof c === "number" && !isNaN(c) && c > 0) return c;
    if (typeof c === "string" && c.trim()) {
      const parsed = Date.parse(c);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

/**
 * Server-Authoritative / Last-Modified-Wins conflict resolver with Optimistic Locking protection.
 * 1. If localRecord is absent or has no timestamp, remote is authoritative.
 * 2. If localRecord was modified within the grace period (or has a pending flag):
 *    - Remote is ONLY authoritative if remoteTs is strictly newer than localTs (allowing 1000ms clock skew).
 *    - Otherwise, local optimistic state is protected from being clobbered by stale background poll reads.
 * 3. Outside the grace period, remote with a newer or equal timestamp wins.
 */
export function isRemoteAuthoritative(remoteRecord: any, localRecord: any): boolean {
  if (!localRecord) return true;
  if (!remoteRecord) return false;

  const remoteTs = parseRecordTimestamp(remoteRecord);
  const localTs = parseRecordTimestamp(localRecord);

  // If local record has no detectable timestamp, defer to remote
  if (localTs <= 0) return true;

  const now = Date.now();
  const withinGraceWindow = now - localTs < OPTIMISTIC_LOCK_GRACE_PERIOD_MS;
  const isPending = isPendingOfflineRecord(localRecord);

  if (withinGraceWindow) {
    // Protect active local mutation briefly unless server already reflects this write or a newer edit
    if (remoteTs > 0 && remoteTs >= localTs - 2000 && !isPending) {
      return true;
    }
    if (remoteTs > 0 && remoteTs > localTs + 1000) {
      return true;
    }
    return false;
  }

  // Outside the 25s grace window: if the record ALREADY exists on Supabase with a valid timestamp,
  // server state wins when remoteTs >= localTs - 5000 (prevents permanent _unsynced zombie flags!).
  if (remoteTs > 0) {
    return remoteTs >= localTs - 5000;
  }

  return !isPending;
}

/**
 * Purges stale cloud-mirror arrays and outdated tombstones when upgrading cache schema
 * or switching Supabase project URLs, while strictly preserving unsynced offline field entries.
 */
export function ensureCrossPlatformCacheConsistency(): boolean {
  if (typeof window === "undefined" || !window.localStorage) return false;
  try {
    const rawMeta =
      window.localStorage.getItem(CACHE_SYNC_META_KEY) ||
      window.localStorage.getItem("sales_erp_cloud_cache_meta_v7") ||
      window.localStorage.getItem("sales_erp_cloud_cache_meta_v6");

    let prevProjectUrl: string | null = null;
    if (rawMeta) {
      try {
        const parsedMeta = JSON.parse(rawMeta);
        prevProjectUrl = typeof parsedMeta?.projectUrl === "string" ? parsedMeta.projectUrl : null;
        if (parsedMeta?.version === CACHE_SYNC_VERSION && parsedMeta?.projectUrl === SUPABASE_URL) {
          return false;
        }
      } catch {
        // Malformed metadata — proceed with safe cache normalization
      }
    }

    const projectChanged = Boolean(prevProjectUrl && prevProjectUrl !== SUPABASE_URL);
    const isOnline = typeof navigator === "undefined" || navigator.onLine !== false;

    const mirroredCollectionKeys = [
      STORAGE_KEYS.ORDERS,
      STORAGE_KEYS.COLLECTIONS,
      STORAGE_KEYS.CUSTOMERS,
      STORAGE_KEYS.PRODUCTS,
      STORAGE_KEYS.CATEGORIES,
      STORAGE_KEYS.INVENTORY,
      STORAGE_KEYS.EXPENSES,
      STORAGE_KEYS.VISITS,
    ];

    const catalogPurgeKeys = new Set<string>([
      STORAGE_KEYS.PRODUCTS,
      STORAGE_KEYS.CATEGORIES,
    ]);

    for (const key of mirroredCollectionKeys) {
      const existing = getItemWithTTL<any[]>(key, []);
      if (Array.isArray(existing) && existing.length > 0) {
        // Persistence guardrail: ONLY evict cloud-mirrored catalog arrays when the
        // Supabase project URL actually changed AND we are online. Normal web/APK
        // updates on the same database NEVER wipe cached products/categories offline.
        if (projectChanged && isOnline && catalogPurgeKeys.has(key)) {
          const unsyncedOnly = existing.filter(
            (item) => item && typeof item === "object" && (item.is_offline === true || item._unsynced === true),
          );
          if (unsyncedOnly.length > 0) {
            setItemWithTTL(key, unsyncedOnly, null);
          } else {
            removeItem(key);
          }
          continue;
        }

        const sanitized = existing.map((item) => {
          if (!item || typeof item !== "object") return item;
          // Strictly PRESERVE is_offline, _unsynced, and _modifiedAt flags.
          // Only remove transient failure/attempt metadata to allow fresh sync retries without losing offline protection.
          if (
            item._syncStripped ||
            item._localPendingUntil ||
            item._syncAttempts ||
            item._lastSyncError
          ) {
            const cleaned = { ...item };
            delete cleaned._syncStripped;
            delete cleaned._syncStrippedReason;
            delete cleaned._syncStrippedAt;
            delete cleaned._localPendingUntil;
            delete cleaned._syncAttempts;
            delete cleaned._lastSyncError;
            return cleaned;
          }
          return item;
        });
        setItemWithTTL(key, sanitized, null);
      }
    }

    // Only clear deletion tombstones if switching to a completely different Supabase project
    if (projectChanged) {
      const staleTombstoneKeys = [
        STORAGE_KEYS.DELETED_ORDERS,
        STORAGE_KEYS.DELETED_PRODUCTS,
        STORAGE_KEYS.DELETED_COLLECTIONS,
        STORAGE_KEYS.DELETED_EXPENSES,
        STORAGE_KEYS.DELETED_CUSTOMERS,
        STORAGE_KEYS.DELETED_VISITS,
        STORAGE_KEYS.DELETED_TARGETS,
        STORAGE_KEYS.DELETED_CATEGORIES,
        STORAGE_KEYS.DELETED_SUPPLIERS,
        STORAGE_KEYS.DELETED_PURCHASE_INVOICES,
        STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS,
        STORAGE_KEYS.DELETED_STOCK_TRANSACTIONS,
        STORAGE_KEYS.DELETED_ROUTE_PLAN,
      ];
      for (const delKey of staleTombstoneKeys) {
        removeItem(delKey);
      }
    }

    window.localStorage.setItem(
      CACHE_SYNC_META_KEY,
      JSON.stringify({
        version: CACHE_SYNC_VERSION,
        projectUrl: SUPABASE_URL,
        invalidatedAt: new Date().toISOString(),
      }),
    );
    return true;
  } catch (err) {
    console.warn("[LocalStore] Cross-platform cache consistency check warning:", err);
    return false;
  }
}

let crossTabChannel: BroadcastChannel | null = null;
let isDispatchingStorageEvent = false;

function initCrossTabChannel(): BroadcastChannel | null {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
  if (crossTabChannel) return crossTabChannel;
  try {
    crossTabChannel = new BroadcastChannel(CROSS_TAB_CHANNEL_NAME);
    crossTabChannel.onmessage = (event) => {
      if (isDispatchingStorageEvent) return;
      const payload = event?.data;
      if (!payload || typeof payload !== "object") return;
      isDispatchingStorageEvent = true;
      try {
        window.dispatchEvent(
          new CustomEvent("sales_erp_storage_update", {
            detail: payload.detail || { key: payload.key, fromBroadcast: true },
          }),
        );
      } catch {
        // ignore
      } finally {
        isDispatchingStorageEvent = false;
      }
    };
  } catch {
    crossTabChannel = null;
  }
  return crossTabChannel;
}

// Run cache consistency check and attach cross-tab channel once on client startup
if (typeof window !== "undefined") {
  ensureCrossPlatformCacheConsistency();
  initCrossTabChannel();
}

export function broadcastCrossTabSync(payload: { key?: string; detail?: any }): void {
  const ch = initCrossTabChannel();
  if (!ch) return;
  try {
    ch.postMessage({ ...payload, ts: Date.now() });
  } catch {
    // ignore closed/unsupported channel errors
  }
}

export function getLocalData<T = any>(key: string, defaultValue?: T): T {
  const fallback = (defaultValue !== undefined ? defaultValue : ([] as unknown)) as T;
  if (typeof window === "undefined" || !window.localStorage) return fallback;
  try {
    const parsed = getItemWithTTL<T>(key, fallback);
    if (key === STORAGE_KEYS.COLLECTIONS && Array.isArray(parsed)) {
      return deduplicateCollections(parsed as any) as unknown as T;
    }
    // CRIT-001: Sanitize users data so no passwords ever leak through local storage retrieval
    if (key === STORAGE_KEYS.USERS && Array.isArray(parsed)) {
      return parsed.map((u: any) => {
        if (u && typeof u === "object" && "password" in u) {
          const { password, ...rest } = u;
          return rest;
        }
        return u;
      }) as unknown as T;
    }
    // SFA-01: Never expose or retain plaintext/hashed handover verification PINs in localStorage
    if (key === STORAGE_KEYS.HANDOVERS && Array.isArray(parsed)) {
      return parsed.map((h: any) => {
        if (h && typeof h === "object" && ("verification_pin" in h || "verification_pin_hash" in h)) {
          const { verification_pin, verification_pin_hash, ...rest } = h;
          return rest;
        }
        return h;
      }) as unknown as T;
    }
    return parsed;
  } catch (e) {
    console.warn(`Error reading localStorage key ${key}:`, e);
    return fallback;
  }
}

export function setLocalData<T = any>(
  key: string,
  value: T,
  ttlMs?: number | null,
  silent = false,
  broadcastToCloudDevices = true,
): boolean {
  if (typeof window === "undefined" || !window.localStorage) return false;
  try {
    let sanitizedValue = value;
    // CRIT-001: Strip sensitive password properties from users array before storage
    if (key === STORAGE_KEYS.USERS && Array.isArray(value)) {
      sanitizedValue = value.map((u: any) => {
        if (u && typeof u === "object" && "password" in u) {
          const { password, ...rest } = u;
          return rest;
        }
        return u;
      }) as unknown as T;
    }
    // SFA-01: Never persist handover verification PINs or hashes in localStorage
    if (key === STORAGE_KEYS.HANDOVERS && Array.isArray(value)) {
      sanitizedValue = value.map((h: any) => {
        if (h && typeof h === "object" && ("verification_pin" in h || "verification_pin_hash" in h)) {
          const { verification_pin, verification_pin_hash, ...rest } = h;
          return rest;
        }
        return h;
      }) as unknown as T;
    }
    // Operational business records default to permanent storage (never auto-purge after 7 days)
    const effectiveTtl = ttlMs !== undefined ? ttlMs : null;
    const saved = setItemWithTTL(key, sanitizedValue, effectiveTtl);
    if (!saved) {
      console.warn(`[LocalStore] QuotaExceededError: failed to persist localStorage key "${key}" even after emergency prune.`);
      return false;
    }
    if (!silent && !isDispatchingStorageEvent) {
      isDispatchingStorageEvent = true;
      try {
        window.dispatchEvent(new CustomEvent('sales_erp_storage_update', { detail: { key } }));
        broadcastCrossTabSync({ key, detail: { key } });
        if (broadcastToCloudDevices) {
          broadcastCrossDeviceRealtimeMutation({ type: key });
        }
      } catch {
        // ignore
      } finally {
        isDispatchingStorageEvent = false;
      }
    }
    return true;
  } catch (e) {
    console.warn(`Error saving to localStorage key ${key}:`, e);
    return false;
  }
}

export const getDeletedIds = (key: string): Set<string> => {
  try {
    if (typeof window === "undefined") return new Set<string>();
    const parsed = getItemWithTTL<string[]>(key, []);
    return Array.isArray(parsed) ? new Set<string>(parsed) : new Set<string>();
  } catch {
    return new Set<string>();
  }
};

export const saveDeletedId = (key: string, id: string): void => {
  try {
    if (typeof window === "undefined" || !id) return;
    const set = getDeletedIds(key);
    set.add(String(id));
    const arr = Array.from(set);
    // Bound tombstones generously at 1,000 items with PERMANENT TTL so deleted records never resurrect after 30 days
    const bounded = arr.length > 1000 ? arr.slice(arr.length - 1000) : arr;
    setItemWithTTL(key, bounded, TTL.PERMANENT);
  } catch (err) {
    console.warn(`[LocalStore] Failed saving deletion tombstone for ${key}:`, err);
  }
};

export const removeDeletedId = (key: string, id: string): void => {
  try {
    if (typeof window === "undefined" || !id) return;
    const set = getDeletedIds(key);
    set.delete(String(id));
    const arr = Array.from(set);
    setItemWithTTL(key, arr, TTL.PERMANENT);
  } catch (err) {
    console.warn(`[LocalStore] Failed removing deletion tombstone for ${key}:`, err);
  }
};

/**
 * Deduplicates collection records strictly by:
 * 1. Filtering out deleted IDs from STORAGE_KEYS.DELETED_COLLECTIONS
 * 2. Deduplicating by ID and Collection Number (e.g., COL-29412173)
 * If both a temporary client ID and a Supabase UUID exist with the same collection_number,
 * the record is merged preserving the permanent Supabase ID and richer fields.
 */
export function deduplicateCollections<T extends { id?: string; collection_number?: string; amount?: number; customer?: any }>(
  collections: T[]
): T[] {
  if (!Array.isArray(collections)) return [];
  const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_COLLECTIONS);
  const idMap = new Map<string, T>();
  const colNumMap = new Map<string, T>();

  for (const col of collections) {
    if (!col) continue;
    const colId = col.id ? String(col.id).trim() : "";
    if (colId && deletedIds.has(colId)) continue;

    const colNum = col.collection_number ? String(col.collection_number).trim().toUpperCase() : "";

    const existingByNum = colNum ? colNumMap.get(colNum) : undefined;
    const existingById = colId ? idMap.get(colId) : undefined;
    const existing = existingByNum || existingById;

    if (existing) {
      const isNewRealUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(colId);
      const isExistingTemp = existing.id && (String(existing.id).startsWith("col-") || String(existing.id).startsWith("temp-"));
      if ((isNewRealUuid && isExistingTemp) || (!existing.customer && col.customer)) {
        Object.assign(existing, col);
      }
      continue;
    }

    if (colId) idMap.set(colId, col);
    if (colNum) colNumMap.set(colNum, col);
  }

  const seen = new Set<T>();
  const result: T[] = [];
  for (const col of collections) {
    if (!col) continue;
    const colNum = col.collection_number ? String(col.collection_number).trim().toUpperCase() : "";
    const colId = col.id ? String(col.id).trim() : "";
    const item = (colNum && colNumMap.get(colNum)) || (colId && idMap.get(colId));
    if (item && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

/**
 * Optimistically appends a new item to state and persists to localStorage.
 */
export function optimisticAdd<T extends { id?: string }>(
  prevList: T[],
  newItem: T,
  storageKey: string
): T[] {
  let updated = [newItem, ...prevList];
  if (storageKey === STORAGE_KEYS.COLLECTIONS) {
    updated = deduplicateCollections(updated as any) as unknown as T[];
  }
  setLocalData(storageKey, updated);
  return updated;
}

/**
 * Optimistically updates an existing item in state and persists to localStorage.
 */
export function optimisticUpdate<T extends { id: string }>(
  prevList: T[],
  id: string,
  changes: Partial<T>,
  storageKey: string
): T[] {
  const updated = prevList.map((item) =>
    item.id === id ? { ...item, ...changes, updated_at: new Date().toISOString() } : item
  );
  setLocalData(storageKey, updated);
  return updated;
}

/**
 * Optimistically removes an item by ID from state and persists to localStorage.
 */
export function optimisticDelete<T extends { id: string }>(
  prevList: T[],
  id: string,
  storageKey: string
): T[] {
  const updated = prevList.filter((item) => item.id !== id);
  setLocalData(storageKey, updated);
  return updated;
}

/**
 * Adjusts product's stock_quantity and stock by delta (positive increases stock, negative decreases stock)
 */
export function adjustProductStock(
  productId: string,
  deltaQty: number,
  warehouseName?: string,
  options?: { skipRemoteProductUpdate?: boolean }
): void {
  const products = getLocalData<any>(STORAGE_KEYS.PRODUCTS, []);
  let updatedStock = 0;
  const now = new Date().toISOString();

  const updated = products.map((p: any) => {
    if (String(p.id) !== String(productId)) return p;
    const currentStock = Math.max(0, Math.round(Number(p.stock_quantity ?? p.stock ?? 0)));
    const newStock = Math.max(0, Math.round(currentStock + deltaQty));
    updatedStock = newStock;
    return {
      ...p,
      stock_quantity: newStock,
      stock: newStock,
      updated_at: now,
      _modifiedAt: Date.now(),
    };
  });
  setLocalData(STORAGE_KEYS.PRODUCTS, updated);

  // Sync warehouse inventory tracking if present (CALC-02: update ONLY target warehouse delta, never overwrite single warehouse with total cross-warehouse stock)
  try {
    const whRaw = warehouseName || "Main Warehouse";
    const whDb = whRaw === "Main Warehouse" ? "Main" : whRaw;
    const inventoryList = getLocalData<any>(STORAGE_KEYS.INVENTORY, []);
    const invIdx = inventoryList.findIndex(
      (inv: any) =>
        String(inv.product_id) === String(productId) &&
        (inv.warehouse === whDb || inv.warehouse === whRaw || (whDb === "Main" && !inv.warehouse))
    );
    const hasOtherWarehouseRows = inventoryList.some(
      (inv: any) => String(inv.product_id) === String(productId)
    );
    let nextWhQty = hasOtherWarehouseRows ? Math.max(0, Math.round(deltaQty)) : updatedStock;
    if (invIdx >= 0) {
      const curInvQty = Math.max(0, Math.round(Number(inventoryList[invIdx].quantity) || 0));
      nextWhQty = Math.max(0, Math.round(curInvQty + deltaQty));
      inventoryList[invIdx] = {
        ...inventoryList[invIdx],
        warehouse: whDb,
        quantity: nextWhQty,
        updated_at: now,
        _modifiedAt: Date.now(),
      };
    } else {
      inventoryList.push({
        id: `inv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        product_id: productId,
        warehouse: whDb,
        quantity: nextWhQty,
        updated_at: now,
        _modifiedAt: Date.now(),
      });
    }
    setLocalData(STORAGE_KEYS.INVENTORY, inventoryList);

    // Sync remote Supabase products table & target warehouse row in inventory table
    if (!options?.skipRemoteProductUpdate) {
      supabase
        .from("products")
        .update({ stock_quantity: updatedStock, updated_at: now })
        .eq("id", productId)
        .then(undefined, (err) => console.warn("Supabase product stock sync notice:", err));

      supabase
        .from("inventory")
        .upsert(
          {
            product_id: productId,
            warehouse: whDb,
            quantity: nextWhQty,
            updated_at: now,
          },
          { onConflict: "product_id,warehouse" }
        )
        .then(undefined, (err) => console.warn("Supabase inventory sync notice:", err));
    }
  } catch (e) {
    console.warn("Stock sync notice:", e);
  }
}

/**
 * Permanently deletes a Customer from localStorage and Supabase.
 * Checks for linked records and handles FK constraints gracefully.
 */
export async function deleteCustomer(id: string): Promise<{ success: boolean; error?: string }> {
  const orders = getLocalData<any>(STORAGE_KEYS.ORDERS, []);
  const collections = getLocalData<any>(STORAGE_KEYS.COLLECTIONS, []);
  const hasOrders = orders.some((o: any) => String(o?.customer_id) === String(id) || String(o?.customer?.id) === String(id));
  const hasCollections = collections.some((c: any) => String(c?.customer_id) === String(id) || String(c?.customer?.id) === String(id));

  if (hasOrders || hasCollections) {
    return {
      success: false,
      error: "Cannot delete customer with existing orders or financial history. Mark as Inactive instead.",
    };
  }

  const prevCustomers = getLocalData<any>(STORAGE_KEYS.CUSTOMERS, []);
  const targetCustomer = prevCustomers.find((c: any) => String(c?.id) === String(id));
  const isOfflineOnly = !isValidUUID(id) || (targetCustomer ? isOfflineOnlyRecord(targetCustomer) : false);

  // 1. Confirm deletion in Supabase FIRST via atomic RPC (with hardened fallback & in-flight lock)
  markDeleteInFlight("customers", id);
  try {
    if (!isOfflineOnly) {
      try {
        const { error: rpcErr } = await supabase.rpc("delete_customer_atomic", {
          p_customer_id: id,
        });
        if (rpcErr && !isRpcMissingError(rpcErr)) {
          throw rpcErr;
        }
        if (rpcErr && isRpcMissingError(rpcErr)) {
          const { data: deletedRows, error } = await supabase
            .from("customers")
            .delete()
            .eq("id", id)
            .select("id");

          if (error) throw error;

          if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
            const { data: stillExists, error: chkErr } = await supabase
              .from("customers")
              .select("id")
              .eq("id", id)
              .maybeSingle();
            if (chkErr) throw chkErr;
            if (stillExists) {
              return {
                success: false,
                error: "Permission denied: Database blocked deletion of this customer (0 rows deleted). Check RLS DELETE policy on customers.",
              };
            }
          }
        }
      } catch (err: any) {
        console.error("deleteCustomer failed:", err);
        const isFkError =
          err?.code === "23503" ||
          (err?.message &&
            (err.message.includes("foreign key") ||
              err.message.includes("violates") ||
              err.message.includes("23503") ||
              err.message.includes("orders") ||
              err.message.includes("collections") ||
              err.message.includes("visits")));

        const message = isFkError
          ? "Cannot delete customer with existing orders, visits, or financial history. Mark as Inactive instead."
          : (err?.message || "Failed to delete customer");

        return { success: false, error: message };
      }
    }

    // 2. Database confirmed (or offline-only): persist tombstone and update local cache
    const latestCustomers = getLocalData<any>(STORAGE_KEYS.CUSTOMERS, []);
    const updated = latestCustomers.filter((c: any) => String(c?.id) !== String(id));
    saveDeletedId(STORAGE_KEYS.DELETED_CUSTOMERS, id);
    setLocalData(STORAGE_KEYS.CUSTOMERS, updated);
    return { success: true };
  } finally {
    clearDeleteInFlight("customers", id);
  }
}

/**
 * Exact token matcher for order/voucher references in notes or descriptions.
 * Prevents loose substring matches such as "ORD-10" matching "ORD-100" or "CH-1" matching "CH-10".
 */
function matchesExactReferenceToken(text?: string | null, ref?: string | null): boolean {
  const cleanRef = String(ref || "").trim();
  const cleanText = String(text || "");
  if (!cleanRef || !cleanText) return false;
  const escaped = cleanRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9-])${escaped}($|[^A-Za-z0-9-])`, "i").test(cleanText);
}

/**
 * Awaited, Supabase-verified Order deletion (DEL-02).
 * Checks live paid/collection status BEFORE deleting, lets PostgreSQL ON DELETE CASCADE
 * remove order_items atomically only after orders.delete() confirms, reverses stock with
 * deterministic transaction IDs, and recalculates customer balance ONCE (no double-subtraction race).
 */
export async function deleteOrderVerified(
  id: string,
  currentItems?: any[],
): Promise<{ success: boolean; orders: any[]; error?: string }> {
  const prevOrders = getLocalData<any[]>(STORAGE_KEYS.ORDERS, []);
  const source = currentItems && currentItems.length > 0 ? currentItems : prevOrders;
  const targetOrder =
    prevOrders.find((o: any) => String(o.id) === String(id)) ||
    source.find((o: any) => String(o.id) === String(id));

  const isCancelled = targetOrder?.status === "Cancelled";
  const orderNumber = targetOrder?.order_number || id;
  const localPaidAmount = Number(targetOrder?.paid_amount ?? targetOrder?.paidAmount ?? 0);
  const localCollections = getLocalData<any[]>(STORAGE_KEYS.COLLECTIONS, []);
  const hasLocalLinkedCollection = localCollections.some(
    (c: any) =>
      String(c.order_id || "") === String(id) ||
      (targetOrder?.order_number &&
        String(c.reference || "").trim().toUpperCase() === String(targetOrder.order_number).trim().toUpperCase()),
  );

  if (!isCancelled && (localPaidAmount > 0 || hasLocalLinkedCollection)) {
    return {
      success: false,
      orders: [...source],
      error: `Cannot delete order ${orderNumber} because it has recorded payments. Please void/refund the linked payment first or change status to Cancelled.`,
    };
  }

  // 1. Atomic Postgres RPC deletion (with hardened fallback & in-flight delete guard)
  let rpcHandledOrderDelete = false;
  let rpcDeleteData: any = null;
  markDeleteInFlight("orders", id);
  try {
    if (isValidUuid(id)) {
      const { data: rpcRes, error: rpcErr } = await supabase.rpc("delete_order_atomic", { p_order_id: id });
      if (!rpcErr) {
        rpcHandledOrderDelete = true;
        rpcDeleteData = rpcRes;
      } else if (!isRpcMissingError(rpcErr)) {
        return {
          success: false,
          orders: [...source],
          error: rpcErr.message || `Database order delete failed for ${orderNumber}`,
        };
      }

      if (!rpcHandledOrderDelete) {
        if (!isCancelled) {
          const [{ data: liveOrd }, { count: liveColCount }] = await Promise.all([
            supabase.from("orders").select("id, status, paid_amount").eq("id", id).maybeSingle(),
            supabase.from("collections").select("id", { count: "exact", head: true }).eq("order_id", id),
          ]);
          if (
            liveOrd &&
            liveOrd.status !== "Cancelled" &&
            (Number(liveOrd.paid_amount || 0) > 0 || (liveColCount ?? 0) > 0)
          ) {
            return {
              success: false,
              orders: [...source],
              error: `Cannot delete order ${orderNumber}: live database shows recorded payment(s). Void payment or cancel the order first.`,
            };
          }
        } else {
          // Cancelled order: cleanly unlink collections into Customer Advance Credit BEFORE deleting order
          const { error: unlinkErr } = await supabase
            .from("collections")
            .update({ order_id: null })
            .eq("order_id", id);
          if (unlinkErr) {
            return {
              success: false,
              orders: [...source],
              error: `Failed to unlink payments for cancelled order ${orderNumber}: ${unlinkErr.message}`,
            };
          }
        }

        // Delete parent order directly — PostgreSQL ON DELETE CASCADE removes order_items atomically
        const { data: deletedRows, error: delErr } = await supabase
          .from("orders")
          .delete()
          .eq("id", id)
          .select("id");

        if (delErr) {
          return {
            success: false,
            orders: [...source],
            error: `Database order delete failed: ${delErr.message}`,
          };
        }

        if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
          const { data: stillExists, error: chkErr } = await supabase
            .from("orders")
            .select("id")
            .eq("id", id)
            .maybeSingle();
          if (chkErr) {
            return {
              success: false,
              orders: [...source],
              error: `Could not confirm order deletion: ${chkErr.message}`,
            };
          }
          if (stillExists) {
            return {
              success: false,
              orders: [...source],
              error: `Delete blocked by database permissions (0 rows deleted for order ${orderNumber}). Check RLS DELETE policy on orders.`,
            };
          }
        }
      }
    }

    // 2. Remote deletion confirmed — persist tombstone FIRST, then cleanly update local state
    saveDeletedId(STORAGE_KEYS.DELETED_ORDERS, id);

    if (isCancelled && hasLocalLinkedCollection) {
      const latestCols = getLocalData<any[]>(STORAGE_KEYS.COLLECTIONS, []);
      const updatedCollections = latestCols.map((c: any) => {
        const isMatch =
          String(c.order_id || "") === String(id) ||
          (targetOrder?.order_number &&
            String(c.reference || "").trim().toUpperCase() === String(targetOrder.order_number).trim().toUpperCase());
        if (isMatch) {
          const existingNote = c.notes && String(c.notes).trim() ? String(c.notes).trim() : "";
          const advanceNote = `Advance Credit from cancelled order ${orderNumber}`;
          const newNote = existingNote
            ? existingNote.includes("Advance Credit")
              ? existingNote
              : `${existingNote} · ${advanceNote}`
            : advanceNote;
          return {
            ...c,
            order_id: null,
            orderId: null,
            reference: c.reference === targetOrder?.order_number ? null : c.reference,
            notes: newNote,
            updated_at: new Date().toISOString(),
          };
        }
        return c;
      });
      setLocalData(STORAGE_KEYS.COLLECTIONS, updatedCollections, null, true, false);
    }

    const updatedOrders = source.filter((o: any) => String(o.id) !== String(id));
    setLocalData(STORAGE_KEYS.ORDERS, updatedOrders);

    // 3. Reverse stock locally (and remotely ONLY when atomic RPC did not already restore stock in Postgres)
    if (targetOrder && targetOrder.status === "Delivered") {
      const orderItems: any[] =
        Array.isArray(targetOrder.order_items) && targetOrder.order_items.length > 0
          ? targetOrder.order_items
          : Array.isArray(targetOrder.items)
          ? targetOrder.items
          : [];

      if (orderItems.length > 0) {
        const qtyByProduct = new Map<string, number>();
        orderItems.forEach((it: any) => {
          const q = Math.max(0, Math.round(Number(it?.quantity) || 0));
          if (it?.product_id && q > 0) {
            qtyByProduct.set(String(it.product_id), (qtyByProduct.get(String(it.product_id)) || 0) + q);
          }
        });

        qtyByProduct.forEach((qty, prodId) => {
          adjustProductStock(prodId, qty, "Main Warehouse", { skipRemoteProductUpdate: rpcHandledOrderDelete });
        });

        if (!rpcHandledOrderDelete) {
          const nowIso = new Date().toISOString();
          const reverseTx = Array.from(qtyByProduct.entries()).map(([prodId, qty]) => ({
            id: generateUuid(),
            product_id: prodId,
            transaction_type: "Stock In",
            quantity: qty,
            from_warehouse: "Main Warehouse",
            to_warehouse: "Main Warehouse",
            reference: targetOrder.order_number || `Order-${id}`,
            notes: `Order ${targetOrder.order_number || id} deleted (stock restored)`,
            transaction_date: nowIso,
          }));

          const existingTx = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
          setLocalData(STORAGE_KEYS.TRANSACTIONS, [...reverseTx, ...existingTx], null, true, false);

          const dbTxPayload = reverseTx.map((tx) => sanitizeStockTxPayload(tx, true));
          const { error: txErr } = await supabase.from("stock_transactions").insert(dbTxPayload);
          if (txErr) {
            console.warn("Reverse stock tx insert error:", txErr.message);
          }
        }
      }
    }

    // 4. Single authoritative customer due recalculation (apply RPC balance directly when RPC succeeded; never overwrite DB from localStorage)
    const affectedCustomerId = rpcDeleteData?.customer_id || targetOrder?.customer_id;
    if (affectedCustomerId) {
      if (rpcHandledOrderDelete && rpcDeleteData?.customer_signed_due != null) {
        applyAuthoritativeCustomerBalance(affectedCustomerId, rpcDeleteData.customer_signed_due, { dispatch: false });
      } else if (!rpcHandledOrderDelete) {
        recalculateCustomerLedger(affectedCustomerId, updatedOrders, undefined, { persist: true });
      }
    }
    dispatchGlobalStateUpdate({ customerId: affectedCustomerId, type: "order_deleted" });

    return { success: true, orders: updatedOrders };
  } finally {
    clearDeleteInFlight("orders", id);
  }
}

/**
 * Internal order deletion helper handling cascades, unlinking, and stock adjustments.
 */
function internalDeleteOrder(id: string, currentItems?: any[]): any[] & { success: boolean; error?: string } {
  const prevOrders = getLocalData<any>(STORAGE_KEYS.ORDERS, []);
  const source = currentItems && currentItems.length > 0 ? currentItems : (prevOrders.length > 0 ? prevOrders : []);
  const targetOrder = prevOrders.find((o: any) => String(o.id) === String(id)) || source.find((o: any) => String(o.id) === String(id));

  const isCancelled = targetOrder?.status === "Cancelled";
  const orderNumber = targetOrder?.order_number || id;
  const paidAmount = Number(targetOrder?.paid_amount ?? targetOrder?.paidAmount ?? 0);
  const collections = getLocalData<any>(STORAGE_KEYS.COLLECTIONS, []);
  const hasLinkedCollection = collections.some(
    (c: any) =>
      String(c.order_id) === String(id) ||
      (targetOrder?.order_number && String(c.reference) === String(targetOrder.order_number))
  );

  if (!isCancelled && (paidAmount > 0 || hasLinkedCollection)) {
    const errorMsg = `Cannot delete order ${orderNumber} because it has recorded payments. Please void/refund the linked payment first or change status to Cancelled.`;
    const res: any = [...source];
    res.success = false;
    res.error = errorMsg;
    return res;
  }

  if (isCancelled && hasLinkedCollection) {
    const updatedCollections = collections.map((c: any) => {
      const isMatch =
        String(c.order_id) === String(id) ||
        (targetOrder?.order_number && String(c.reference) === String(targetOrder.order_number));
      if (isMatch) {
        const existingNote = c.notes && String(c.notes).trim() ? String(c.notes).trim() : "";
        const advanceNote = `Advance Credit from cancelled order ${orderNumber}`;
        const newNote = existingNote
          ? (existingNote.includes("Advance Credit") ? existingNote : `${existingNote} · ${advanceNote}`)
          : advanceNote;
        return {
          ...c,
          order_id: null,
          orderId: null,
          reference: c.reference === targetOrder?.order_number ? null : c.reference,
          notes: newNote,
          updated_at: new Date().toISOString(),
        };
      }
      return c;
    });
    setLocalData(STORAGE_KEYS.COLLECTIONS, updatedCollections);

    supabase
      .from("collections")
      .update({ order_id: null })
      .eq("order_id", id)
      .then(undefined, (err) => console.warn("Unlink collections notice:", err));
  }

  const updatedOrders = source.filter((o: any) => String(o.id) !== String(id));
  setLocalData(STORAGE_KEYS.ORDERS, updatedOrders);
  saveDeletedId(STORAGE_KEYS.DELETED_ORDERS, id);

  if (targetOrder && targetOrder.status === "Delivered") {
    if (targetOrder.customer_id && Number(targetOrder.due_amount || 0) > 0) {
      const dueToRevert = Number(targetOrder.due_amount || 0);
      adjustCustomerDue(targetOrder.customer_id, -dueToRevert);
      supabase
        .from("customers")
        .select("current_due")
        .eq("id", targetOrder.customer_id)
        .single()
        .then(({ data }) => {
          if (data) {
            const newDue = Math.max(0, r2(Number(data.current_due || 0) - dueToRevert));
            const newStatus = newDue <= 0 ? "Clear" : "Partial";
            supabase
              .from("customers")
              .update({ current_due: newDue, due_status: newStatus })
              .eq("id", targetOrder.customer_id)
              .then(undefined, (err) => console.warn("Customer due revert notice:", err));
          }
        });
    }

    const orderItems = targetOrder.order_items || [];
    if (targetOrder.status === "Delivered" && orderItems.length > 0) {
      orderItems.forEach((it: any) => {
        if (it.product_id && Number(it.quantity || 0) > 0) {
          const qty = Number(it.quantity);
          adjustProductStock(it.product_id, qty);
        }
      });

      const reverseTx = orderItems.map((it: any, idx: number) => ({
        id: crypto.randomUUID ? crypto.randomUUID() : `tx-del-${Date.now()}-${idx}`,
        product_id: it.product_id,
        transaction_type: "Stock In",
        quantity: Number(it.quantity) || 1,
        from_warehouse: "Main",
        to_warehouse: "Main",
        reference: targetOrder.order_number || `Order-${id}`,
        notes: `Order ${targetOrder.order_number || id} deleted (stock restored)`,
        transaction_date: new Date().toISOString(),
      }));

      const existingTx = getLocalData<any>(STORAGE_KEYS.TRANSACTIONS, []);
      setLocalData(STORAGE_KEYS.TRANSACTIONS, [...reverseTx, ...existingTx]);

      const dbTxPayload = reverseTx.map((tx: any) => ({
        id: tx.id,
        product_id: tx.product_id,
        transaction_type: tx.transaction_type,
        quantity: tx.quantity,
        from_warehouse: tx.from_warehouse,
        to_warehouse: tx.to_warehouse,
        reference: tx.reference,
        notes: tx.notes,
        transaction_date: tx.transaction_date,
      }));
      supabase
        .from("stock_transactions")
        .insert(dbTxPayload)
        .then(undefined, (err) => console.warn("Reverse stock tx insert notice:", err));
    }
  }

  // Delete parent order directly; PostgreSQL ON DELETE CASCADE removes order_items atomically
  // ONLY if trg_prevent_paid_order_deletion permits deletion (prevents 0-item paid orders).
  Promise.resolve()
    .then(async () => {
      if (isCancelled) {
        await supabase.from("collections").update({ order_id: null }).eq("order_id", id);
      }
      const { error } = await supabase.from("orders").delete().eq("id", id);
      if (error) console.warn("Delete order notice:", error.message);
    })
    .catch((err) => console.warn("Delete order notice:", err));

  (updatedOrders as any).success = true;
  return updatedOrders as any;
}

export const DEFAULT_AREA_NAMES: string[] = [
  "Mathbaria",
  "Bhandaria",
  "Pirojpur Sadar",
  "Kawkhali",
  "Nazirpur",
  "Nesarabad (Swarupkathi)",
  "Zianagar (Indurkani)",
  "Barishal Sadar",
  "Bakerganj",
  "Babuganj",
  "Wazirpur",
  "Banaripara",
  "Gournadi",
  "Agailjhara",
  "Mehendiganj",
  "Muladi",
  "Hizla",
  "Jhalokathi Sadar",
  "Nalchity",
  "Rajapur",
  "Kathalia",
  "Patuakhali Sadar",
  "Galachipa",
  "Bauphal",
  "Dumki",
  "Mirzaganj",
  "Kalapara",
  "Barguna Sadar",
  "Amtali",
  "Patharghata",
  "Betagi",
  "Bamna",
  "Taltali",
  "Dhaka Central",
  "Chattogram",
];

export function deriveCodePrefix(name: string): string {
  if (!name || !name.trim()) return "GEN";
  const clean = name.trim().replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  return (clean.length >= 3 ? clean.slice(0, 3) : clean.padEnd(3, "X")).toUpperCase().slice(0, 3);
}

/**
 * Retrieves the live dynamic list of areas from local storage.
 * If unseeded, populates defaults and harvests any existing custom customer areas.
 */
export function getAreas(): Area[] {
  try {
    const rawList = getLocalData<Area[]>(STORAGE_KEYS.AREAS, []);
    let list: Area[] = Array.isArray(rawList) ? rawList : [];
    let needsPersist = false;

    // Seed defaults if empty
    if (list.length === 0) {
      const initial: Area[] = DEFAULT_AREA_NAMES.map((name) => ({
        id: generateUuid(),
        name,
        code_prefix: deriveCodePrefix(name),
        created_at: new Date().toISOString(),
      }));

      // Harvest any unique areas already present in existing customers
      const existingCustomers = getCustomers();
      existingCustomers.forEach((c) => {
        const cArea = (c.area || c.city || "").trim();
        if (cArea && !initial.some((a) => a.name.toLowerCase() === cArea.toLowerCase())) {
          initial.push({
            id: generateUuid(),
            name: cArea,
            code_prefix: deriveCodePrefix(cArea),
            created_at: new Date().toISOString(),
          });
        }
      });

      list = initial;
      needsPersist = true;
    } else {
      // Upgrade any legacy non-UUID area IDs ("area-init-...", "area-...") and deduplicate by name
      const byName = new Map<string, Area>();
      for (const item of list) {
        if (!item || !item.name) continue;
        const cleanNameKey = item.name.trim().toLowerCase();
        const validId = isValidUuid(item.id) ? item.id : generateUuid();
        if (validId !== item.id) {
          needsPersist = true;
        }
        const existing = byName.get(cleanNameKey);
        if (!existing) {
          byName.set(cleanNameKey, { ...item, id: validId });
        } else {
          needsPersist = true;
          if (isValidUuid(item.id) && !isValidUuid(existing.id)) {
            byName.set(cleanNameKey, { ...existing, ...item, id: item.id });
          }
        }
      }
      if (needsPersist) {
        list = Array.from(byName.values());
      }
    }

    if (needsPersist && typeof window !== "undefined") {
      setLocalData(STORAGE_KEYS.AREAS, list, null, true);
    }

    const deletedAreaIds = getDeletedIds(STORAGE_KEYS.DELETED_AREAS);
    return list
      .filter(
        (a) =>
          Boolean(a && a.id && a.name) &&
          !deletedAreaIds.has(String(a.id)) &&
          !deletedAreaIds.has(a.name.trim().toLowerCase()),
      )
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) {
    console.warn("Error getting areas:", e);
    return [];
  }
}

/**
 * Adds a new area to the centralized store with a unique name and auto-derived code prefix.
 */
export function addArea(
  name: string,
  codePrefix?: string,
  options?: { id?: string; skipCloudSync?: boolean }
): { success: boolean; error?: string; area?: Area; areas: Area[] } {
  const trimmedName = (name || "").trim();
  if (!trimmedName) {
    return { success: false, error: "Area name cannot be empty", areas: getAreas() };
  }

  const currentAreas = getAreas();
  const duplicate = currentAreas.find(
    (a) => a.name.toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    return { success: false, error: `Area "${trimmedName}" already exists`, areas: currentAreas };
  }

  const prefix = (codePrefix?.replace(/[^a-zA-Z0-9]/g, "").trim().toUpperCase() || deriveCodePrefix(trimmedName)).slice(0, 3);
  const areaId = options?.id && isValidUuid(options.id) ? options.id : generateUuid();
  const nowIso = new Date().toISOString();
  const newArea: Area = {
    id: areaId,
    name: trimmedName,
    code_prefix: prefix,
    created_at: nowIso,
  };

  // Un-tombstone if previously deleted
  removeDeletedId(STORAGE_KEYS.DELETED_AREAS, trimmedName.toLowerCase());
  removeDeletedId(STORAGE_KEYS.DELETED_AREAS, areaId);

  const updated = [...currentAreas, newArea].sort((a, b) => a.name.localeCompare(b.name));
  setLocalData(STORAGE_KEYS.AREAS, updated);

  if (!options?.skipCloudSync) {
    // Persist to Supabase with valid UUID primary key
    const cleanTerritory = sanitizeTerritoryPayload(
      {
        id: areaId,
        name: newArea.name,
        code: newArea.code_prefix,
        created_at: nowIso,
      },
      true,
    );
    supabase
      .from("territories")
      .upsert(cleanTerritory, { onConflict: "name" })
      .then(
        ({ error }) => {
          if (error) {
            console.warn("Supabase territories upsert notice:", error.message);
          }
        },
        (err) => {
          console.warn("Supabase territories insert notice:", err);
        },
      );
  }

  return { success: true, area: newArea, areas: updated };
}

/**
 * Updates an existing Area name and code prefix.
 * Cascades the new name across all linked customer, order, and route records.
 */
export function updateArea(
  id: string,
  newName: string,
  newCodePrefix?: string,
  options?: { skipTerritorySync?: boolean }
): { success: boolean; error?: string; area?: Area; areas: Area[] } {
  const trimmedName = (newName || "").trim();
  if (!trimmedName) {
    return { success: false, error: "Area name cannot be empty", areas: getAreas() };
  }

  const currentAreas = getAreas();
  const existing = currentAreas.find((a) => a.id === id);
  if (!existing) {
    return { success: false, error: "Area not found", areas: currentAreas };
  }

  const duplicate = currentAreas.find(
    (a) => a.id !== id && a.name.toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    return {
      success: false,
      error: `Another area with the name "${trimmedName}" already exists`,
      areas: currentAreas,
    };
  }

  const oldName = existing.name;
  const resolvedId = isValidUuid(existing.id) ? existing.id : generateUuid();
  const nowIso = new Date().toISOString();
  const prefix = (newCodePrefix?.replace(/[^a-zA-Z0-9]/g, "").trim().toUpperCase() || existing.code_prefix || deriveCodePrefix(trimmedName)).slice(0, 3);
  const updatedArea: Area = {
    ...existing,
    id: resolvedId,
    name: trimmedName,
    code_prefix: prefix,
    updated_at: nowIso,
  };

  const updatedList = currentAreas
    .map((a) => (a.id === id ? updatedArea : a))
    .sort((a, b) => a.name.localeCompare(b.name));

  setLocalData(STORAGE_KEYS.AREAS, updatedList);

  // Cascade update to linked customers, orders, and routes if name changed
  if (oldName.toLowerCase() !== trimmedName.toLowerCase()) {
    try {
      const customers = getCustomers();
      const cascadedCustomers: Customer[] = [];
      const updatedCustomers = customers.map((c) => {
        const isMatch =
          (c.area && c.area.trim().toLowerCase() === oldName.trim().toLowerCase()) ||
          (c.city && c.city.trim().toLowerCase() === oldName.trim().toLowerCase());
        if (isMatch) {
          const updatedNotes = encodeCustomerNotesFromRecord({
            ...c,
            area: trimmedName,
            city: trimmedName,
          });
          const nextCust: Customer = {
            ...c,
            area: trimmedName,
            city: trimmedName,
            notes: updatedNotes,
            updated_at: nowIso,
          };
          cascadedCustomers.push(nextCust);
          return nextCust;
        }
        return c;
      });

      if (cascadedCustomers.length > 0) {
        setLocalData(STORAGE_KEYS.CUSTOMERS, updatedCustomers);
        // Sync cascaded customer area updates to Supabase
        supabase
          .from("customers")
          .update({ city: trimmedName, updated_at: nowIso })
          .eq("city", oldName)
          .then(undefined, () => {});

        cascadedCustomers.forEach((cc) => {
          if (isValidUuid(cc.id)) {
            supabase
              .from("customers")
              .update({
                city: trimmedName,
                notes: cc.notes || null,
                updated_at: nowIso,
              })
              .eq("id", cc.id)
              .then(undefined, (err) => console.warn("Cascade customer area sync notice:", err));
          }
        });
      }

      // Cascade update to orders in local storage
      const orders = getOrders();
      let orderChanged = false;
      const updatedOrders = orders.map((o: any) => {
        if (
          o.customer &&
          ((o.customer.area && o.customer.area.trim().toLowerCase() === oldName.trim().toLowerCase()) ||
            (o.customer.city && o.customer.city.trim().toLowerCase() === oldName.trim().toLowerCase()))
        ) {
          orderChanged = true;
          return {
            ...o,
            customer: {
              ...o.customer,
              area: trimmedName,
              city: trimmedName,
            },
          };
        }
        return o;
      });

      if (orderChanged) {
        setLocalData(STORAGE_KEYS.ORDERS, updatedOrders);
      }

      // Cascade update to routes
      const routes = getLocalData<any>(STORAGE_KEYS.ROUTE_PLAN, []);
      let routeChanged = false;
      const updatedRoutes = (Array.isArray(routes) ? routes : []).map((r: any) => {
        if (
          (r.territory && r.territory.trim().toLowerCase() === oldName.trim().toLowerCase()) ||
          (r.city && r.city.trim().toLowerCase() === oldName.trim().toLowerCase())
        ) {
          routeChanged = true;
          return { ...r, territory: trimmedName, city: trimmedName };
        }
        return r;
      });
      if (routeChanged) {
        setLocalData(STORAGE_KEYS.ROUTE_PLAN, updatedRoutes);
      }
    } catch (err) {
      console.warn("Cascade area update notice:", err);
    }
  }

  // Supabase territory update with valid UUID guard (prevents 22P02 errors)
  if (!options?.skipTerritorySync) {
    if (isValidUuid(id)) {
      supabase
        .from("territories")
        .update({ name: trimmedName, code: prefix })
        .eq("id", id)
        .select()
        .then(
          ({ data, error }) => {
            if (error || !data || data.length === 0) {
              supabase
                .from("territories")
                .update({ name: trimmedName, code: prefix })
                .eq("name", oldName)
                .then(undefined, () => {});
            }
          },
          () => {},
        );
    } else {
      supabase
        .from("territories")
        .update({ name: trimmedName, code: prefix })
        .eq("name", oldName)
        .then(undefined, () => {});
    }
  }

  if (typeof window !== "undefined") {
    setTimeout(() => {
      window.dispatchEvent(new Event("sales_erp_storage_update"));
    }, 0);
  }

  return { success: true, area: updatedArea, areas: updatedList };
}

/**
 * Deletes an area from the store.
 * Prevents deletion if any active customer is currently assigned to this area.
 */
export function deleteArea(
  id: string,
  options?: { skipCloudSync?: boolean }
): { success: boolean; error?: string; areas: Area[] } {
  const currentAreas = getAreas();
  const existing = currentAreas.find((a) => a.id === id);
  if (!existing) {
    return { success: false, error: "Area not found", areas: currentAreas };
  }

  // Validate dependencies: active customers assigned
  const customers = getCustomers();
  const linkedCustomers = customers.filter(
    (c) =>
      (c.area && c.area.trim().toLowerCase() === existing.name.trim().toLowerCase()) ||
      (c.city && c.city.trim().toLowerCase() === existing.name.trim().toLowerCase())
  );

  if (linkedCustomers.length > 0) {
    return {
      success: false,
      error: `Cannot delete area "${existing.name}": Assigned to ${linkedCustomers.length} active customer(s). Please reassign them to another area first.`,
      areas: currentAreas,
    };
  }

  const remaining = currentAreas.filter((a) => a.id !== id);
  setLocalData(STORAGE_KEYS.AREAS, remaining);
  saveDeletedId(STORAGE_KEYS.DELETED_AREAS, id);
  saveDeletedId(STORAGE_KEYS.DELETED_AREAS, existing.name.trim().toLowerCase());

  if (!options?.skipCloudSync) {
    if (isValidUuid(id)) {
      supabase
        .from("territories")
        .delete()
        .eq("id", id)
        .then(
          ({ error }) => {
            if (error) {
              supabase
                .from("territories")
                .delete()
                .eq("name", existing.name)
                .then(undefined, () => {});
            }
          },
          () => {},
        );
    } else {
      supabase
        .from("territories")
        .delete()
        .eq("name", existing.name)
        .then(undefined, () => {});
    }
  }

  return { success: true, areas: remaining };
}

/**
 * Returns the count of customers currently linked to an area.
 */
export function getAreaCustomerCount(areaName: string): number {
  if (!areaName) return 0;
  const target = areaName.trim().toLowerCase();
  const customers = getCustomers();
  return customers.filter(
    (c) =>
      (c.area && c.area.trim().toLowerCase() === target) ||
      (c.city && c.city.trim().toLowerCase() === target)
  ).length;
}

/**
 * Generates the next sequential Party Code for a given Area or Prefix.
 * Format: strictly `${prefix}-${String(nextNumber).padStart(4, '0')}` (e.g., SDR-0001, SDR-0123).
 * Counts existing customers/outlets in that area and examines existing party codes to find the next sequential number.
 */
export function generatePartyCode(
  areaNameOrPrefix: string,
  existingCustomers?: Customer[],
  excludeCustomerId?: string
): string {
  if (!areaNameOrPrefix || !areaNameOrPrefix.trim()) return "";
  const cleanInput = areaNameOrPrefix.trim();
  const areas = getAreas();

  // Determine prefix: match Area name or code_prefix directly
  const matched = areas.find(
    (a) =>
      a.name.toLowerCase() === cleanInput.toLowerCase() ||
      (a.code_prefix && a.code_prefix.toLowerCase() === cleanInput.toLowerCase())
  );

  const prefix = (
    matched?.code_prefix?.replace(/[^a-zA-Z0-9]/g, "").trim().toUpperCase() ||
    cleanInput.replace(/[^a-zA-Z0-9]/g, "").slice(0, 3) ||
    "GEN"
  ).toUpperCase().slice(0, 3);

  const customersList =
    existingCustomers && existingCustomers.length > 0 ? existingCustomers : getCustomers();

  // Pattern to match existing code formats for this prefix: SDR-0001, SDR-0123, or SDR0001
  const regex = new RegExp(`^${prefix}-?(\\d+)$`, "i");
  let maxNum = 0;
  let matchingCount = 0;

  for (const c of customersList) {
    if (excludeCustomerId && c.id === excludeCustomerId) continue;

    const code = (c.party_code || "").trim().toUpperCase();
    const isSameArea =
      (matched && c.area && c.area.trim().toLowerCase() === matched.name.toLowerCase()) ||
      (matched && c.city && c.city.trim().toLowerCase() === matched.name.toLowerCase()) ||
      (c.area && c.area.trim().toLowerCase() === cleanInput.toLowerCase());

    if (isSameArea) {
      matchingCount++;
    }

    const match = code.match(regex);
    if (match && match[1]) {
      const n = parseInt(match[1], 10);
      if (!isNaN(n) && n > maxNum) {
        maxNum = n;
      }
    }
  }

  // Next sequential number: at least maxNum + 1, or matchingCount + 1 if un-coded records exist, min 1
  const nextNum = Math.max(maxNum + 1, matchingCount + 1, 1);
  return `${prefix}-${String(nextNum).padStart(4, "0")}`;
}

// ==========================================
// GUARANTEED UNIQUE REFERENCE ID GENERATION
// ==========================================

export type ReferenceEntityType = "order" | "collection" | "voucher" | "invoice" | "debit_note";

export interface ReferenceIdOptions {
  prefix?: string;
  padLength?: number;
  useDatePrefix?: boolean; // e.g. YYYYMMDD -> ORD-20261002-0001
  useYearPrefix?: boolean; // e.g. YYYY -> CH-2026-0001
  existingList?: any[];
}

/**
 * In-memory set of reserved reference IDs to prevent collisions in high-frequency
 * consecutive synchronous generations before state or localStorage persistence flushes.
 */
const reservedReferenceIds = new Set<string>();

/**
 * Helper to clear session-reserved reference IDs (useful in testing/resets)
 */
export function clearReservedReferenceIds(): void {
  reservedReferenceIds.clear();
}

/**
 * Guaranteed unique, collision-free Reference ID generator for Orders, Collections,
 * Supplier Payment Vouchers, Purchase Invoices, and Debit Notes.
 * 
 * Algorithm:
 * 1. Checks existing records across active memory state, local storage, and deleted item sets.
 * 2. Scans for existing sequence numbers matching the prefix format and extracts maxSeq.
 * 3. Builds next candidate reference ID (e.g. ORD-0001, COL-0001, PAY-0001, CH-YYYY-0001).
 * 4. Guards with a collision detection loop checking all existing and session-reserved IDs.
 * 5. Immediately reserves candidate in memory to guarantee zero collisions even across rapid consecutive calls.
 */
export function generateReferenceId(
  type: ReferenceEntityType | string,
  options?: ReferenceIdOptions
): string {
  const existingSet = new Set<string>();
  const normalizedType = String(type).toLowerCase();

  // Determine entity-specific defaults
  let defaultPrefix = "REF";
  let defaultPadLength = 4;
  let defaultUseDatePrefix = false;
  let defaultUseYearPrefix = false;

  if (normalizedType === "order") {
    defaultPrefix = "ORD";
    defaultPadLength = 4;
  } else if (normalizedType === "collection") {
    defaultPrefix = "COL";
    defaultPadLength = 4;
  } else if (normalizedType === "voucher") {
    defaultPrefix = "PAY";
    defaultPadLength = 4;
  } else if (normalizedType === "invoice") {
    defaultPrefix = "CH";
    defaultPadLength = 4;
    defaultUseYearPrefix = true;
  } else if (normalizedType === "debit_note") {
    defaultPrefix = "DN";
    defaultPadLength = 3;
    defaultUseYearPrefix = true;
  }

  const prefix = (options?.prefix || defaultPrefix).trim().toUpperCase();
  const padLength = Math.max(1, options?.padLength ?? defaultPadLength);
  const useDatePrefix = options?.useDatePrefix ?? defaultUseDatePrefix;
  const useYearPrefix = options?.useYearPrefix ?? defaultUseYearPrefix;

  // 1. Gather all existing IDs into existingSet
  if (normalizedType === "order") {
    const list = Array.isArray(options?.existingList) && options.existingList.length > 0
      ? options.existingList
      : getOrders();
    list.forEach((o: any) => {
      if (!o) return;
      if (o.order_number) existingSet.add(String(o.order_number).trim().toUpperCase());
      if (o.id) existingSet.add(String(o.id).trim().toUpperCase());
    });
    const rawOrders = getLocalData<any>(STORAGE_KEYS.ORDERS, []);
    rawOrders.forEach((o: any) => {
      if (o?.order_number) existingSet.add(String(o.order_number).trim().toUpperCase());
      if (o?.id) existingSet.add(String(o.id).trim().toUpperCase());
    });
    const deletedOrderIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
    deletedOrderIds.forEach((id) => existingSet.add(String(id).trim().toUpperCase()));
  } else if (normalizedType === "collection") {
    const list = Array.isArray(options?.existingList) && options.existingList.length > 0
      ? options.existingList
      : getCollections();
    list.forEach((c: any) => {
      if (!c) return;
      if (c.collection_number) existingSet.add(String(c.collection_number).trim().toUpperCase());
      if (c.id) existingSet.add(String(c.id).trim().toUpperCase());
    });
    const rawCols = getLocalData<any>(STORAGE_KEYS.COLLECTIONS, []);
    rawCols.forEach((c: any) => {
      if (c?.collection_number) existingSet.add(String(c.collection_number).trim().toUpperCase());
      if (c?.id) existingSet.add(String(c.id).trim().toUpperCase());
    });
    const deletedColIds = getDeletedIds(STORAGE_KEYS.DELETED_COLLECTIONS);
    deletedColIds.forEach((id) => existingSet.add(String(id).trim().toUpperCase()));
  } else if (normalizedType === "voucher" || normalizedType === "debit_note") {
    const list = Array.isArray(options?.existingList) && options.existingList.length > 0
      ? options.existingList
      : getSupplierPayments();
    list.forEach((p: any) => {
      if (!p) return;
      if (p.payment_number) existingSet.add(String(p.payment_number).trim().toUpperCase());
      if (p.reference_no) existingSet.add(String(p.reference_no).trim().toUpperCase());
      if (p.id) existingSet.add(String(p.id).trim().toUpperCase());
    });
    const rawPayments = getLocalData<any>(STORAGE_KEYS.SUPPLIER_PAYMENTS, []);
    rawPayments.forEach((p: any) => {
      if (p?.payment_number) existingSet.add(String(p.payment_number).trim().toUpperCase());
      if (p?.reference_no) existingSet.add(String(p.reference_no).trim().toUpperCase());
      if (p?.id) existingSet.add(String(p.id).trim().toUpperCase());
    });
  } else if (normalizedType === "invoice") {
    const list = Array.isArray(options?.existingList) && options.existingList.length > 0
      ? options.existingList
      : getPurchaseInvoices();
    list.forEach((i: any) => {
      if (!i) return;
      if (i.invoice_number) existingSet.add(String(i.invoice_number).trim().toUpperCase());
      if (i.id) existingSet.add(String(i.id).trim().toUpperCase());
    });
    const rawInvoices = getLocalData<any>(STORAGE_KEYS.PURCHASE_INVOICES, []);
    rawInvoices.forEach((i: any) => {
      if (i?.invoice_number) existingSet.add(String(i.invoice_number).trim().toUpperCase());
      if (i?.id) existingSet.add(String(i.id).trim().toUpperCase());
    });
  } else if (Array.isArray(options?.existingList)) {
    options.existingList.forEach((item: any) => {
      if (typeof item === "string") {
        existingSet.add(item.trim().toUpperCase());
      } else if (item && typeof item === "object") {
        Object.values(item).forEach((val) => {
          if (typeof val === "string") existingSet.add(val.trim().toUpperCase());
        });
      }
    });
  }

  // 2. Build prefix segment using Asia/Dhaka calendar date (prevents midnight date-shift collisions)
  const dhakaToday = getDhakaTodayDateKey();
  const [yearStr = "2026", monthStr = "01", dayStr = "01"] = dhakaToday.split("-");
  const dateStr = `${yearStr}${monthStr}${dayStr}`;

  let prefixSegment = prefix;
  if (useDatePrefix) {
    prefixSegment = `${prefix}-${dateStr}`;
  } else if (useYearPrefix) {
    prefixSegment = `${prefix}-${yearStr}`;
  }

  // 3. Scan existing records for maximum sequence number under this prefix segment
  const regex = new RegExp(`^${prefixSegment}-?0*([1-9]\\d*)$`, "i");
  let maxSeq = 0;

  existingSet.forEach((val) => {
    const match = val.match(regex);
    if (match && match[1]) {
      const num = parseInt(match[1], 10);
      // Ignore legacy timestamp-like numbers (>= 1,000,000) when running pure sequential mode
      // to prevent random legacy Date.now() fragments from inflating the sequence index
      if (!isNaN(num) && (useDatePrefix || useYearPrefix || num < 1000000)) {
        if (num > maxSeq) {
          maxSeq = num;
        }
      }
    }
  });

  // Also check session reserved IDs
  reservedReferenceIds.forEach((val) => {
    const match = val.match(regex);
    if (match && match[1]) {
      const num = parseInt(match[1], 10);
      if (!isNaN(num) && (useDatePrefix || useYearPrefix || num < 1000000)) {
        if (num > maxSeq) {
          maxSeq = num;
        }
      }
    }
  });

  // 4. Guaranteed Collision-Free Assignment Loop
  let nextSeq = maxSeq + 1;
  let candidate = "";

  while (true) {
    const formattedSeq = String(nextSeq).padStart(padLength, "0");
    candidate = `${prefixSegment}-${formattedSeq}`;
    const upperCandidate = candidate.toUpperCase();

    if (!existingSet.has(upperCandidate) && !reservedReferenceIds.has(upperCandidate)) {
      reservedReferenceIds.add(upperCandidate);
      break;
    }
    nextSeq++;
  }

  return candidate;
}

export function generateOrderNumber(
  existingOrders?: Order[],
  options?: ReferenceIdOptions
): string {
  return generateReferenceId("order", {
    existingList: existingOrders,
    ...options,
  });
}

/**
 * Alias for collision-safe sales invoice / order number generation (ORD-06).
 */
export const generateInvoiceNumber = generateOrderNumber;

export function generateCollectionNumber(
  existingCollections?: Collection[],
  options?: ReferenceIdOptions
): string {
  return generateReferenceId("collection", {
    existingList: existingCollections,
    ...options,
  });
}

export function generateSupplierVoucherNumber(
  existingPayments?: SupplierPayment[],
  options?: ReferenceIdOptions
): string {
  return generateReferenceId("voucher", {
    existingList: existingPayments,
    ...options,
  });
}

export function generatePurchaseInvoiceNumber(
  existingInvoices?: PurchaseInvoice[],
  options?: ReferenceIdOptions
): string {
  return generateReferenceId("invoice", {
    existingList: existingInvoices,
    ...options,
  });
}

export function generateDebitNoteNumber(
  existingPayments?: SupplierPayment[],
  options?: ReferenceIdOptions
): string {
  return generateReferenceId("debit_note", {
    existingList: existingPayments,
    ...options,
  });
}


/**
 * Parses party_code, area, alt_phone metadata tags from customer notes string.
 */
export function parseCustomerNotes(rawNotes?: string | null): {
  party_code?: string;
  area?: string;
  alt_phone?: string;
  securityChequeNo?: string;
  securityBankName?: string;
  securityBranchName?: string;
  securityChequeDate?: string;
  securityNotes?: string;
  status?: "Active" | "Inactive";
  cleanNotes?: string;
} {
  if (!rawNotes || typeof rawNotes !== "string") {
    return { cleanNotes: rawNotes || "" };
  }
  let party_code: string | undefined;
  let area: string | undefined;
  let alt_phone: string | undefined;
  let securityChequeNo: string | undefined;
  let securityBankName: string | undefined;
  let securityBranchName: string | undefined;
  let securityChequeDate: string | undefined;
  let securityNotes: string | undefined;
  let status: "Active" | "Inactive" | undefined;

  const statusMatch = rawNotes.match(/\[STATUS:([^\]]+)\]/i);
  if (statusMatch) {
    const rawSt = statusMatch[1].trim().toLowerCase();
    if (rawSt === "inactive") status = "Inactive";
    else if (rawSt === "active") status = "Active";
  }

  const partyMatch = rawNotes.match(/\[(?:PARTY|party_code):([^\]]+)\]/i);
  if (partyMatch) party_code = partyMatch[1].trim();

  const areaMatch = rawNotes.match(/\[(?:AREA|area):([^\]]+)\]/i);
  if (areaMatch) area = areaMatch[1].trim();

  const altMatch = rawNotes.match(/\[(?:ALT|alt_phone):([^\]]+)\]/i);
  if (altMatch) alt_phone = altMatch[1].trim();

  const secChequeMatch = rawNotes.match(/\[SEC_CHEQUE:([^\]]+)\]/i);
  if (secChequeMatch) securityChequeNo = secChequeMatch[1].trim();

  const secBankMatch = rawNotes.match(/\[SEC_BANK:([^\]]+)\]/i);
  if (secBankMatch) securityBankName = secBankMatch[1].trim();

  const legacySecCombined = rawNotes.match(/\[security_cheque:([^\]]+)\]/i);
  if (legacySecCombined) {
    const [chkPart, bnkPart] = legacySecCombined[1].split("|");
    if (!securityChequeNo && chkPart?.trim()) securityChequeNo = chkPart.trim();
    if (!securityBankName && bnkPart?.trim()) securityBankName = bnkPart.trim();
  }

  const secBranchMatch = rawNotes.match(/\[SEC_BRANCH:([^\]]+)\]/i);
  if (secBranchMatch) securityBranchName = secBranchMatch[1].trim();

  const secDateMatch = rawNotes.match(/\[SEC_DATE:([^\]]+)\]/i);
  if (secDateMatch) securityChequeDate = secDateMatch[1].trim();

  const secNotesMatch = rawNotes.match(/\[SEC_NOTES:([^\]]+)\]/i);
  if (secNotesMatch) securityNotes = secNotesMatch[1].trim();

  const cleanNotes = rawNotes
    .replace(/\[STATUS:[^\]]+\]/gi, "")
    .replace(/\[(?:PARTY|party_code):[^\]]+\]/gi, "")
    .replace(/\[(?:AREA|area):[^\]]+\]/gi, "")
    .replace(/\[(?:ALT|alt_phone):[^\]]+\]/gi, "")
    .replace(/\[SEC_CHEQUE:[^\]]+\]/gi, "")
    .replace(/\[SEC_BANK:[^\]]+\]/gi, "")
    .replace(/\[SEC_BRANCH:[^\]]+\]/gi, "")
    .replace(/\[SEC_DATE:[^\]]+\]/gi, "")
    .replace(/\[SEC_NOTES:[^\]]+\]/gi, "")
    .replace(/\[security_cheque:[^\]]*\]/gi, "")
    .trim();

  return {
    party_code,
    area,
    alt_phone,
    securityChequeNo,
    securityBankName,
    securityBranchName,
    securityChequeDate,
    securityNotes,
    status,
    cleanNotes: cleanNotes || undefined,
  };
}

/**
 * Encodes customer metadata (including Security Cheque fields, party_code, area, alt_phone, status)
 * into the Supabase `notes` text column so background upserts NEVER strip security cheque data.
 */
export function encodeCustomerNotesFromRecord(cust: any): string | null {
  if (!cust) return null;
  const sanitizeTagVal = (val: unknown): string =>
    String(val ?? "")
      .trim()
      .replace(/\[/g, "(")
      .replace(/\]/g, ")");

  const parts: string[] = [];
  const rawStatus =
    cust.status === "Inactive" || cust.is_active === false ? "Inactive" : "Active";
  parts.push(`[STATUS:${rawStatus}]`);

  const partyCode = sanitizeTagVal(cust.party_code);
  const area = sanitizeTagVal(cust.area || cust.city);
  const altPhone = sanitizeTagVal(cust.alt_phone);
  const chk = sanitizeTagVal(cust.securityChequeNo ?? cust.security_cheque_no);
  const bnk = sanitizeTagVal(cust.securityBankName ?? cust.security_bank_name);
  const brn = sanitizeTagVal(cust.securityBranchName ?? cust.security_branch_name);
  const dt = sanitizeTagVal(cust.securityChequeDate ?? cust.security_cheque_date);
  const sNotes = sanitizeTagVal(cust.securityNotes ?? cust.security_notes);

  if (partyCode) parts.push(`[PARTY:${partyCode}]`);
  if (area) parts.push(`[AREA:${area}]`);
  if (altPhone) parts.push(`[ALT:${altPhone}]`);
  if (chk) parts.push(`[SEC_CHEQUE:${chk}]`);
  if (bnk) parts.push(`[SEC_BANK:${bnk}]`);
  if (brn) parts.push(`[SEC_BRANCH:${brn}]`);
  if (dt) parts.push(`[SEC_DATE:${dt}]`);
  if (sNotes) parts.push(`[SEC_NOTES:${sNotes}]`);

  if (cust.notes && typeof cust.notes === "string") {
    const clean = cust.notes
      .replace(
        /\[(?:STATUS|PARTY|party_code|AREA|area|ALT|alt_phone|SEC_CHEQUE|SEC_BANK|SEC_BRANCH|SEC_DATE|SEC_NOTES|security_cheque):[^\]]*\]/gi,
        "",
      )
      .trim();
    if (clean) parts.push(clean);
  }

  return parts.join(" ").trim() || null;
}

/**
 * Merges remote customers from Supabase (Cloud-Authoritative) with genuinely unsynced
 * offline local customers. Ensures web and mobile always converge to the exact same state,
 * evicting cloud-deleted records while preserving offline field entries.
 */
export function mergeAndEnrichCustomers(
  remoteCustomers: Customer[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): Customer[] {
  const deletedCustomerIds = getDeletedIds(STORAGE_KEYS.DELETED_CUSTOMERS);
  const validRemote: Customer[] = (Array.isArray(remoteCustomers) ? remoteCustomers : []).filter(
    (c: Customer) => Boolean(c && c.id) && !deletedCustomerIds.has(c.id) && !isDeleteInFlight("customers", c.id)
  );
  const remoteIdSet = new Set<string>(validRemote.map((c: Customer) => String(c.id)));
  const currentLocal: Customer[] = getCustomers().filter(
    (c) => !deletedCustomerIds.has(c.id) && !isDeleteInFlight("customers", c.id)
  );
  // SYNC-01: Retain ONLY genuinely unsynced offline local customers; evict cloud-deleted records
  const localNotOnRemote = currentLocal.filter(
    (lc: Customer) => !remoteIdSet.has(String(lc.id)) && isPendingOfflineRecord(lc),
  );

  const localMap = new Map<string, Customer>(currentLocal.map((c: Customer) => [String(c.id), c]));
  const enrichedRemote: Customer[] = validRemote.map((rc: Customer) => {
    const loc = localMap.get(String(rc.id));
    const locIsPending = Boolean(loc && isPendingOfflineRecord(loc));
    const remoteWins = !locIsPending || isRemoteAuthoritative(rc, loc);
    const parsed = parseCustomerNotes(rc.notes);

    // Status resolution: Local modification is protected if within optimistic grace period;
    // Database column `rc.is_active === false` takes strict precedence over legacy notes tags.
    let resolvedStatus: string = "Active";
    if (!remoteWins && loc?.status !== undefined && loc.status !== null) {
      resolvedStatus = loc.status;
    } else if (!remoteWins && loc?.is_active !== undefined && loc.is_active !== null) {
      resolvedStatus = loc.is_active ? "Active" : "Inactive";
    } else if (rc.is_active === false || (rc as any).status === "Inactive") {
      resolvedStatus = "Inactive";
    } else if (parsed.status) {
      resolvedStatus = parsed.status;
    } else if ((rc as any).status) {
      resolvedStatus = (rc as any).status;
    } else {
      resolvedStatus = "Active";
    }
    const resolvedIsActive = resolvedStatus === "Active";

    const resolvedAddress = (!remoteWins ? loc?.address : undefined) ?? rc.address ?? null;
    const resolvedPostalCode = rc.postal_code || loc?.postal_code || null;
    const resolvedLatitude =
      !remoteWins && loc?.latitude !== undefined && loc?.latitude !== null && !isNaN(Number(loc.latitude))
        ? Number(loc.latitude)
        : rc.latitude !== undefined && rc.latitude !== null && !isNaN(Number(rc.latitude))
        ? Number(rc.latitude)
        : null;
    const resolvedLongitude =
      !remoteWins && loc?.longitude !== undefined && loc?.longitude !== null && !isNaN(Number(loc.longitude))
        ? Number(loc.longitude)
        : rc.longitude !== undefined && rc.longitude !== null && !isNaN(Number(rc.longitude))
        ? Number(rc.longitude)
        : null;

    const remoteOpening = Number(rc.opening_balance ?? 0);
    const remoteDue = Number(rc.current_due ?? 0);
    const resolvedOpening =
      !remoteWins && loc?.opening_balance !== undefined ? Number(loc.opening_balance) : remoteOpening;
    const resolvedDue =
      !remoteWins && loc?.current_due !== undefined ? Number(loc.current_due) : remoteDue;
    const resolvedDueStatus =
      (!remoteWins ? loc?.due_status : undefined) ||
      rc.due_status ||
      (resolvedDue > 0 ? "Partial" : "Clear");

    const hasRemoteMetaTags = Boolean(
      rc.notes &&
        /\[(?:STATUS|PARTY|party_code|AREA|area|ALT|alt_phone|SEC_CHEQUE|SEC_BANK|SEC_BRANCH|SEC_DATE|SEC_NOTES|security_cheque):/i.test(
          rc.notes,
        ),
    );
    const localSecCheque = loc?.securityChequeNo ?? (loc as any)?.security_cheque_no ?? null;
    const localSecBank = loc?.securityBankName ?? (loc as any)?.security_bank_name ?? null;
    const localSecBranch = loc?.securityBranchName ?? (loc as any)?.security_branch_name ?? null;
    const localSecDate = loc?.securityChequeDate ?? (loc as any)?.security_cheque_date ?? null;
    const localSecNotes = loc?.securityNotes ?? (loc as any)?.security_notes ?? null;

    const remoteSecCheque = rc.securityChequeNo || (rc as any).security_cheque_no || parsed.securityChequeNo || null;
    const remoteSecBank = rc.securityBankName || (rc as any).security_bank_name || parsed.securityBankName || null;
    const remoteSecBranch = rc.securityBranchName || (rc as any).security_branch_name || parsed.securityBranchName || null;
    const remoteSecDate = rc.securityChequeDate || (rc as any).security_cheque_date || parsed.securityChequeDate || null;
    const remoteSecNotes = rc.securityNotes || (rc as any).security_notes || parsed.securityNotes || null;

    const resolvedSecCheque = !remoteWins ? localSecCheque : (remoteSecCheque || (!hasRemoteMetaTags ? localSecCheque : null));
    const resolvedSecBank = !remoteWins ? localSecBank : (remoteSecBank || (!hasRemoteMetaTags ? localSecBank : null));
    const resolvedSecBranch = !remoteWins ? localSecBranch : (remoteSecBranch || (!hasRemoteMetaTags ? localSecBranch : null));
    const resolvedSecDate = !remoteWins ? localSecDate : (remoteSecDate || (!hasRemoteMetaTags ? localSecDate : null));
    const resolvedSecNotes = !remoteWins ? localSecNotes : (remoteSecNotes || (!hasRemoteMetaTags ? localSecNotes : null));

    return {
      ...rc,
      outlet_name: (!remoteWins && (loc?.outlet_name || loc?.name)) || rc.outlet_name || rc.name || loc?.outlet_name || "",
      name: (!remoteWins && loc?.name ? loc.name : rc.name) || "",
      party_code: (!remoteWins ? loc?.party_code : undefined) || rc.party_code || parsed.party_code || loc?.party_code || null,
      area: (!remoteWins ? loc?.area : undefined) || rc.area || parsed.area || rc.city || loc?.area || null,
      city: (!remoteWins ? loc?.city : undefined) ?? rc.city ?? parsed.area ?? null,
      alt_phone: (!remoteWins ? loc?.alt_phone : undefined) ?? (rc.alt_phone || parsed.alt_phone || (!hasRemoteMetaTags ? loc?.alt_phone : null) || null),
      phone: (!remoteWins ? loc?.phone : undefined) ?? rc.phone ?? null,
      contact_person: (!remoteWins ? loc?.contact_person : undefined) ?? rc.contact_person ?? null,
      customer_type: (!remoteWins ? loc?.customer_type : undefined) || rc.customer_type || "Retailer",
      trade_license_number:
        (!remoteWins ? loc?.trade_license_number : undefined) ?? rc.trade_license_number ?? null,
      address: resolvedAddress,
      postal_code: resolvedPostalCode,
      latitude: resolvedLatitude,
      longitude: resolvedLongitude,
      status: resolvedStatus,
      is_active: resolvedIsActive,
      securityChequeNo: resolvedSecCheque,
      securityBankName: resolvedSecBank,
      securityBranchName: resolvedSecBranch,
      securityChequeDate: resolvedSecDate,
      securityNotes: resolvedSecNotes,
      security_cheque_no: resolvedSecCheque,
      security_bank_name: resolvedSecBank,
      security_branch_name: resolvedSecBranch,
      security_cheque_date: resolvedSecDate,
      security_notes: resolvedSecNotes,
      notes: !remoteWins && loc?.notes !== undefined
        ? (parseCustomerNotes(loc.notes).cleanNotes ?? "")
        : (parsed.cleanNotes !== undefined ? parsed.cleanNotes : rc.notes),
      opening_balance: resolvedOpening,
      opening_due: resolvedOpening,
      current_due: resolvedDue,
      currentDue: resolvedDue,
      due_status: resolvedDueStatus,
      updated_at: (!remoteWins ? loc?.updated_at : undefined) || rc.updated_at || new Date().toISOString(),
      is_offline: !remoteWins ? (loc?.is_offline ?? true) : false,
      _unsynced: !remoteWins ? (loc?._unsynced ?? true) : false,
      _modifiedAt: !remoteWins ? (loc?._modifiedAt ?? Date.now()) : parseRecordTimestamp(rc),
    } as Customer;
  });

  if (options?.incremental) {
    const map = new Map<string, Customer>();
    currentLocal.forEach((c) => {
      if (c && c.id) map.set(String(c.id), c);
    });
    enrichedRemote.forEach((c) => {
      if (c && c.id) map.set(String(c.id), c);
    });
    const result = Array.from(map.values()).sort((a: Customer, b: Customer) =>
      (a.outlet_name || a.name || "").localeCompare(b.outlet_name || b.name || "")
    );
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.CUSTOMERS, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const merged: Customer[] = [...localNotOnRemote, ...enrichedRemote].sort((a: Customer, b: Customer) =>
    (a.outlet_name || a.name || "").localeCompare(b.outlet_name || b.name || "")
  );

  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.CUSTOMERS, merged, null, Boolean(options?.silent), false);
  }
  return merged;
}

/**
 * Cloud-Authoritative reconciler for Orders.
 * Remote Supabase state wins for synced records; deleted cloud records are evicted;
 * only genuinely unsynced offline orders (`isPendingOfflineRecord`) are retained locally.
 */
export function reconcileOrdersWithRemote(
  remoteOrders: Order[],
  options?: { persist?: boolean; maxCache?: number; incremental?: boolean; silent?: boolean },
): Order[] {
  const deletedOrderIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
  const currentLocal = getOrders().filter(
    (o) => Boolean(o && o.id) && !deletedOrderIds.has(o.id) && !isDeleteInFlight("orders", o.id)
  );
  const localById = new Map<string, Order>();
  const localByNum = new Map<string, Order>();
  for (let i = 0; i < currentLocal.length; i++) {
    const lo = currentLocal[i];
    if (lo.id) localById.set(String(lo.id), lo);
    if (lo.order_number) localByNum.set(String(lo.order_number).trim().toUpperCase(), lo);
  }

  const validRemote = (Array.isArray(remoteOrders) ? remoteOrders : [])
    .filter((ro) => Boolean(ro && ro.id) && !deletedOrderIds.has(ro.id) && !isDeleteInFlight("orders", ro.id))
    .map((ro) => {
      const matchLocal =
        localById.get(String(ro.id)) ||
        (ro.order_number ? localByNum.get(String(ro.order_number).trim().toUpperCase()) : undefined);
      const locIsPending = Boolean(matchLocal && isPendingOfflineRecord(matchLocal));
      const remoteWins = !locIsPending || isRemoteAuthoritative(ro, matchLocal);

      const remoteItems = Array.isArray((ro as any).order_items) ? (ro as any).order_items : undefined;
      const hasRemoteItems = Boolean(remoteItems && remoteItems.length > 0);
      const fallbackItems = !hasRemoteItems && matchLocal ? (matchLocal as any).order_items : undefined;
      const resolvedItems = !remoteWins && matchLocal && Array.isArray((matchLocal as any).order_items)
        ? (matchLocal as any).order_items
        : hasRemoteItems
        ? remoteItems
        : fallbackItems !== undefined
        ? fallbackItems
        : remoteItems;
      const resolvedTotal = Number((remoteWins ? ro.total_amount : (matchLocal as any)?.total_amount) ?? ro.total_amount ?? 0);
      const resolvedPaid = Number((remoteWins ? ro.paid_amount : (matchLocal as any)?.paid_amount) ?? ro.paid_amount ?? 0);
      const resolvedDue = Number((remoteWins ? ro.due_amount : (matchLocal as any)?.due_amount) ?? Math.max(0, r2(resolvedTotal - resolvedPaid)));
      return {
        ...(matchLocal || {}),
        ...ro,
        ...(remoteWins ? {} : (matchLocal || {})),
        subtotal: Number((remoteWins ? ro.subtotal : (matchLocal as any)?.subtotal) ?? ro.subtotal ?? resolvedTotal),
        total_amount: resolvedTotal,
        paid_amount: resolvedPaid,
        paidAmount: resolvedPaid,
        due_amount: resolvedDue,
        dueAmount: resolvedDue,
        ...(resolvedItems !== undefined ? { order_items: resolvedItems, items: resolvedItems } : {}),
        customer: (ro as any).customer || (matchLocal as any)?.customer || undefined,
        // Clear _unsynced/is_offline whenever server state wins (prevents permanent zombie resurrection!)
        is_offline: !remoteWins ? (matchLocal?.is_offline ?? true) : false,
        _unsynced: !remoteWins ? (matchLocal?._unsynced ?? true) : false,
        _modifiedAt: !remoteWins ? (matchLocal?._modifiedAt ?? Date.now()) : parseRecordTimestamp(ro),
      } as Order;
    });

  if (options?.incremental) {
    const map = new Map<string, Order>();
    currentLocal.forEach((o) => {
      if (o && o.id) map.set(String(o.id), o);
    });
    validRemote.forEach((o) => {
      if (o && o.id) {
        const existing = map.get(String(o.id));
        if (!existing || isRemoteAuthoritative(o, existing)) {
          map.set(String(o.id), o);
        }
      }
    });
    const result = deduplicateOrders(Array.from(map.values()), {
      excludeDrafts: false,
      excludeCancelled: false,
    }) as Order[];
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.ORDERS, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((o) => String(o.id)));
  const remoteNumSet = new Set(
    validRemote.map((o) => String(o.order_number || "").trim().toUpperCase()).filter(Boolean),
  );

  const localNotOnRemote = currentLocal.filter(
    (lo) =>
      isPendingOfflineRecord(lo) &&
      !remoteIdSet.has(String(lo.id)) &&
      (!lo.order_number || !remoteNumSet.has(String(lo.order_number).trim().toUpperCase()))
  );

  const reconciled = deduplicateOrders([...localNotOnRemote, ...validRemote], {
    excludeDrafts: false,
    excludeCancelled: false,
  }).sort(
    (a: Order, b: Order) => new Date(b.order_date || b.created_at || 0).getTime() - new Date(a.order_date || a.created_at || 0).getTime()
  ) as Order[];

  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.ORDERS, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Collections.
 * Remote Supabase state wins for synced records; deleted cloud collections are evicted;
 * only genuinely unsynced offline collections (`isPendingOfflineRecord`) are retained locally.
 */
export function reconcileCollectionsWithRemote(
  remoteCols: Collection[],
  options?: { persist?: boolean; maxCache?: number; incremental?: boolean; silent?: boolean },
): Collection[] {
  const deletedColIds = getDeletedIds(STORAGE_KEYS.DELETED_COLLECTIONS);
  const currentLocal = getCollections().filter(
    (c) => Boolean(c && c.id) && !deletedColIds.has(c.id) && !isDeleteInFlight("collections", c.id)
  );
  const localById = new Map<string, Collection>();
  const localByNum = new Map<string, Collection>();
  for (let i = 0; i < currentLocal.length; i++) {
    const lc = currentLocal[i];
    if (lc.id) localById.set(String(lc.id), lc);
    if (lc.collection_number) localByNum.set(String(lc.collection_number).trim().toUpperCase(), lc);
  }

  const validRemote = (Array.isArray(remoteCols) ? remoteCols : [])
    .filter((rc) => Boolean(rc && rc.id) && !deletedColIds.has(rc.id) && !isDeleteInFlight("collections", rc.id))
    .map((rc) => {
      const matchLocal =
        localById.get(String(rc.id)) ||
        (rc.collection_number ? localByNum.get(String(rc.collection_number).trim().toUpperCase()) : undefined);
      if (!matchLocal) {
        return { ...rc, is_offline: false, _unsynced: false, _modifiedAt: parseRecordTimestamp(rc) } as Collection;
      }
      const locIsPending = isPendingOfflineRecord(matchLocal);
      const remoteWins = !locIsPending || isRemoteAuthoritative(rc, matchLocal);
      return {
        ...matchLocal,
        ...rc,
        ...(remoteWins ? {} : matchLocal),
        settlement_discount: remoteWins
          ? ((rc as any).settlement_discount ?? matchLocal.settlement_discount ?? null)
          : (matchLocal.settlement_discount ?? (rc as any).settlement_discount ?? null),
        previous_due: remoteWins
          ? ((rc as any).previous_due ?? matchLocal.previous_due ?? null)
          : (matchLocal.previous_due ?? (rc as any).previous_due ?? null),
        remaining_due: remoteWins
          ? ((rc as any).remaining_due ?? matchLocal.remaining_due ?? null)
          : (matchLocal.remaining_due ?? (rc as any).remaining_due ?? null),
        // Clear _unsynced/is_offline whenever server state wins (prevents permanent zombie resurrection!)
        is_offline: !remoteWins ? (matchLocal.is_offline ?? true) : false,
        _unsynced: !remoteWins ? (matchLocal._unsynced ?? true) : false,
        _modifiedAt: !remoteWins ? (matchLocal._modifiedAt ?? Date.now()) : parseRecordTimestamp(rc),
      } as Collection;
    });

  if (options?.incremental) {
    const map = new Map<string, Collection>();
    currentLocal.forEach((c) => {
      if (c && c.id) map.set(String(c.id), c);
    });
    validRemote.forEach((c) => {
      if (c && c.id) {
        const existing = map.get(String(c.id));
        if (!existing || isRemoteAuthoritative(c, existing)) {
          map.set(String(c.id), c);
        }
      }
    });
    const result = deduplicateCollections(Array.from(map.values()));
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.COLLECTIONS, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((c) => String(c.id)));
  const remoteColNumSet = new Set(
    validRemote.map((c) => String(c.collection_number || "").trim().toUpperCase()).filter(Boolean),
  );

  const localNotOnRemote = currentLocal.filter(
    (lc) =>
      isPendingOfflineRecord(lc) &&
      !remoteIdSet.has(String(lc.id)) &&
      (!lc.collection_number || !remoteColNumSet.has(String(lc.collection_number).trim().toUpperCase()))
  );

  const reconciled = deduplicateCollections([...localNotOnRemote, ...validRemote]).sort(
    (a: Collection, b: Collection) => new Date(b.collection_date || b.created_at || 0).getTime() - new Date(a.collection_date || a.created_at || 0).getTime()
  );

  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.COLLECTIONS, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Products.
 * Remote Supabase stock_quantity, pricing, and active status strictly override stale local caches.
 */
export function reconcileProductsWithRemote(
  remoteProducts: Product[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): Product[] {
  const deletedProdIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
  const localProds = getProducts().filter(
    (p) =>
      Boolean(p && p.id) &&
      !deletedProdIds.has(String(p.id)) &&
      p.is_active !== false &&
      String(p.name || "").trim() !== "[Deleted Product]",
  );

  // Self-deletion guardrail: never wipe a populated local catalog if remote returns an unexpected empty array
  if (!options?.incremental && (!Array.isArray(remoteProducts) || remoteProducts.length === 0) && localProds.length >= 3) {
    console.warn("[LocalStore] Guardrail blocked empty remote product array from wiping populated local catalog.");
    return localProds;
  }

  const localProdMap = new Map<string, Product>();
  const localSkuMap = new Map<string, Product>();
  for (let i = 0; i < localProds.length; i++) {
    const lp = localProds[i];
    if (lp.id) localProdMap.set(String(lp.id), lp);
    if (lp.sku_code) localSkuMap.set(String(lp.sku_code).trim().toUpperCase(), lp);
  }

  // Track ALL remote IDs (including soft-archived is_active=false products) BEFORE filtering inactive
  // so soft-deleted cloud products are NEVER preserved in localNotOnRemote and re-activated on push!
  const allRemoteIdSet = new Set<string>();
  const allRemoteSkuSet = new Set<string>();
  (Array.isArray(remoteProducts) ? remoteProducts : []).forEach((rp) => {
    if (rp?.id) allRemoteIdSet.add(String(rp.id));
    if (rp?.sku_code) allRemoteSkuSet.add(String(rp.sku_code).trim().toUpperCase());
  });

  const validRemote = (Array.isArray(remoteProducts) ? remoteProducts : [])
    .filter(
      (rp) =>
        Boolean(rp && rp.id) &&
        !deletedProdIds.has(String(rp.id)) &&
        !isDeleteInFlight("products", rp.id) &&
        rp.is_active !== false &&
        String(rp.name || "").trim() !== "[Deleted Product]",
    )
    .map((rp) => {
      const lp =
        localProdMap.get(String(rp.id)) ||
        (rp.sku_code ? localSkuMap.get(String(rp.sku_code).trim().toUpperCase()) : undefined);
      const remoteStock = Math.max(0, Math.round(Number(rp.stock_quantity ?? (rp as any).stock ?? 0)));
      const remoteCost = getProductPurchasePrice(rp);
      if (!lp) {
        return {
          ...rp,
          stock_quantity: remoteStock,
          stock: remoteStock,
          distributor_price: remoteCost > 0 ? remoteCost : (rp.distributor_price ?? 0),
          purchase_cost: remoteCost > 0 ? remoteCost : (rp.purchase_cost ?? null),
          is_offline: false,
        } as Product;
      }
      const lpPending = isPendingOfflineRecord(lp);
      const remoteWins = !lpPending || isRemoteAuthoritative(rp, lp);
      const resolvedStock = remoteWins
        ? remoteStock
        : Math.max(0, Math.round(Number(lp.stock_quantity ?? (lp as any).stock ?? remoteStock)));
      const preservedCost = remoteCost > 0 ? remoteCost : getProductPurchasePrice(lp);
      const resolvedTiers =
        (rp as any).price_tiers !== undefined ? (rp as any).price_tiers : (lp as any).price_tiers;
      const resolvedMrp =
        (rp as any).mrp !== undefined ? (rp as any).mrp : (lp as any).mrp;
      return {
        ...lp,
        ...rp,
        ...(remoteWins ? {} : lp),
        stock_quantity: resolvedStock,
        stock: resolvedStock,
        distributor_price: preservedCost > 0 ? preservedCost : (rp.distributor_price ?? lp.distributor_price ?? 0),
        purchase_price: preservedCost > 0 ? preservedCost : (rp.purchase_price ?? lp.purchase_price ?? null),
        purchase_cost: preservedCost > 0 ? preservedCost : (rp.purchase_cost ?? lp.purchase_cost ?? null),
        cost_price: preservedCost > 0 ? preservedCost : (rp.cost_price ?? lp.cost_price ?? null),
        price_tiers: resolvedTiers,
        mrp: resolvedMrp,
        is_offline: !remoteWins ? (lp.is_offline ?? true) : false,
        _unsynced: !remoteWins ? (lp._unsynced ?? true) : false,
        _modifiedAt: !remoteWins ? (lp._modifiedAt ?? Date.now()) : parseRecordTimestamp(rp),
      } as Product;
    });

  if (options?.incremental) {
    const map = new Map<string, Product>();
    localProds.forEach((p) => {
      if (p && p.id) map.set(String(p.id), p);
    });
    // SYNC-05: Explicitly evict incoming soft-deleted (`is_active === false`) or `[Deleted Product]` records
    // from local storage during incremental CDC patches so archived products disappear immediately.
    (Array.isArray(remoteProducts) ? remoteProducts : []).forEach((rp) => {
      if (
        rp &&
        rp.id &&
        (rp.is_active === false || String(rp.name || "").trim() === "[Deleted Product]")
      ) {
        map.delete(String(rp.id));
      }
    });
    validRemote.forEach((p) => {
      if (p && p.id) {
        const existing = map.get(String(p.id));
        if (!existing || isRemoteAuthoritative(p, existing)) {
          map.set(String(p.id), p);
        }
      }
    });
    const result = Array.from(map.values()).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.PRODUCTS, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const localNotOnRemote = localProds.filter(
    (lp) =>
      isPendingOfflineRecord(lp) &&
      !isDeleteInFlight("products", lp.id) &&
      !allRemoteIdSet.has(String(lp.id)) &&
      (!lp.sku_code || !allRemoteSkuSet.has(String(lp.sku_code).trim().toUpperCase()))
  );

  const reconciled = [...localNotOnRemote, ...validRemote].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.PRODUCTS, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Categories.
 */
export function reconcileCategoriesWithRemote(
  remoteCats: Category[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): Category[] {
  const deletedCategoryIds = getDeletedIds(STORAGE_KEYS.DELETED_CATEGORIES);
  const currentLocal = getLocalData<Category[]>(STORAGE_KEYS.CATEGORIES, []).filter(
    (c) => Boolean(c && c.id) && !deletedCategoryIds.has(String(c.id)) && !isDeleteInFlight("categories", c.id),
  );
  const validRemote = (Array.isArray(remoteCats) ? remoteCats : []).filter(
    (c) => Boolean(c && c.id) && !deletedCategoryIds.has(String(c.id)) && !isDeleteInFlight("categories", c.id),
  );

  // Self-deletion guardrail: never wipe a populated local categories list with an unexpected empty array
  if (!options?.incremental && validRemote.length === 0 && currentLocal.length >= 2) {
    console.warn("[LocalStore] Guardrail blocked empty remote categories array from wiping local cache.");
    return currentLocal;
  }

  if (options?.incremental) {
    const map = new Map<string, Category>();
    currentLocal.forEach((c) => {
      if (c && c.id) map.set(String(c.id), c);
    });
    for (const rc of validRemote) {
      const existing = map.get(String(rc.id));
      if (!existing || isRemoteAuthoritative(rc, existing)) {
        map.set(String(rc.id), { ...(existing || {}), ...rc, is_offline: false, _unsynced: false } as any);
      }
    }
    const result = Array.from(map.values()).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.CATEGORIES, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((c) => String(c.id)));
  const localNotOnRemote = currentLocal.filter(
    (lc) =>
      lc &&
      isPendingOfflineRecord(lc) &&
      !remoteIdSet.has(String(lc.id)) &&
      !deletedCategoryIds.has(String(lc.id)),
  );
  const reconciled = [...localNotOnRemote, ...validRemote].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.CATEGORIES, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Expenses.
 */
export function reconcileExpensesWithRemote(
  remoteExp: Expense[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): Expense[] {
  const deletedExpIds = getDeletedIds(STORAGE_KEYS.DELETED_EXPENSES);
  const currentLocal = getLocalData<Expense[]>(STORAGE_KEYS.EXPENSES, []).filter(
    (e) => Boolean(e && e.id) && !deletedExpIds.has(String(e.id)),
  );
  const validRemote = (Array.isArray(remoteExp) ? remoteExp : []).filter(
    (e) => Boolean(e && e.id) && !deletedExpIds.has(String(e.id)),
  );

  if (options?.incremental) {
    const map = new Map<string, Expense>();
    currentLocal.forEach((e) => {
      if (e && e.id) map.set(String(e.id), e);
    });
    for (const re of validRemote) {
      const existing = map.get(String(re.id));
      if (!existing || isRemoteAuthoritative(re, existing)) {
        map.set(String(re.id), { ...(existing || {}), ...re });
      }
    }
    const result = Array.from(map.values()).sort(
      (a, b) => new Date(b.expense_date || b.created_at || 0).getTime() - new Date(a.expense_date || a.created_at || 0).getTime(),
    );
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.EXPENSES, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((e) => String(e.id)));
  const localNotOnRemote = currentLocal.filter(
    (le) => le && !remoteIdSet.has(String(le.id)) && isPendingOfflineRecord(le),
  );
  const reconciled = [...localNotOnRemote, ...validRemote].sort(
    (a, b) => new Date(b.expense_date || b.created_at || 0).getTime() - new Date(a.expense_date || a.created_at || 0).getTime(),
  );
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.EXPENSES, reconciled, null, Boolean(options?.silent), false);
    reconstructProcurementFromCloudData(undefined, reconciled);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Visits.
 */
export function reconcileVisitsWithRemote(
  remoteVisits: Visit[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): Visit[] {
  const deletedVisitIds = getDeletedIds(STORAGE_KEYS.DELETED_VISITS);
  const currentLocal = getLocalData<Visit[]>(STORAGE_KEYS.VISITS, []).filter(
    (v) => Boolean(v && v.id) && !deletedVisitIds.has(String(v.id)),
  );
  const validRemote = (Array.isArray(remoteVisits) ? remoteVisits : []).filter(
    (v) => Boolean(v && v.id) && !deletedVisitIds.has(String(v.id)),
  );

  if (options?.incremental) {
    const map = new Map<string, Visit>();
    currentLocal.forEach((v) => {
      if (v && v.id) map.set(String(v.id), v);
    });
    for (const rv of validRemote) {
      const existing = map.get(String(rv.id));
      if (!existing || isRemoteAuthoritative(rv, existing)) {
        map.set(String(rv.id), { ...(existing || {}), ...rv });
      }
    }
    const result = Array.from(map.values()).sort(
      (a, b) => new Date(b.visit_date || b.created_at || 0).getTime() - new Date(a.visit_date || a.created_at || 0).getTime(),
    );
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.VISITS, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((v) => String(v.id)));
  const localNotOnRemote = currentLocal.filter(
    (lv) => lv && !remoteIdSet.has(String(lv.id)) && isPendingOfflineRecord(lv),
  );
  const reconciled = [...localNotOnRemote, ...validRemote].sort(
    (a, b) => new Date(b.visit_date || b.created_at || 0).getTime() - new Date(a.visit_date || a.created_at || 0).getTime(),
  );
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.VISITS, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Areas / Territories.
 */
export function reconcileAreasWithRemote(
  remoteTerritories: any[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): Area[] {
  const deletedAreaIds = getDeletedIds(STORAGE_KEYS.DELETED_AREAS);
  const currentLocal = getLocalData<Area[]>(STORAGE_KEYS.AREAS, []).filter(
    (a) =>
      Boolean(a && a.id && a.name) &&
      !deletedAreaIds.has(String(a.id)) &&
      !deletedAreaIds.has(a.name.trim().toLowerCase()),
  );
  const validRemote: Area[] = (Array.isArray(remoteTerritories) ? remoteTerritories : [])
    .filter(
      (t) =>
        Boolean(t && t.id && t.name) &&
        !deletedAreaIds.has(String(t.id)) &&
        !deletedAreaIds.has(String(t.name).trim().toLowerCase()),
    )
    .map((t) => ({
      id: String(t.id),
      name: t.name,
      code_prefix: t.code || t.code_prefix || deriveCodePrefix(t.name),
      created_at: t.created_at,
      updated_at: t.updated_at,
    }));

  if (options?.incremental) {
    const map = new Map<string, Area>();
    currentLocal.forEach((a) => {
      if (a && a.id) map.set(String(a.id), a);
    });
    for (const ra of validRemote) {
      const existingByName = Array.from(map.values()).find(
        (la) => la.name.trim().toLowerCase() === ra.name.trim().toLowerCase(),
      );
      if (existingByName && existingByName.id !== String(ra.id)) {
        map.delete(String(existingByName.id));
      }
      const existing = map.get(String(ra.id)) || existingByName;
      if (!existing || isRemoteAuthoritative(ra, existing)) {
        map.set(String(ra.id), { ...(existing || {}), ...ra });
      }
    }
    const result = Array.from(map.values()).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.AREAS, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((a) => String(a.id)));
  const remoteNameSet = new Set(validRemote.map((a) => a.name.trim().toLowerCase()));
  const localNotOnRemote = currentLocal
    .filter(
      (la) =>
        la &&
        isPendingOfflineRecord(la) &&
        !remoteIdSet.has(String(la.id)) &&
        !remoteNameSet.has(la.name.trim().toLowerCase()),
    )
    .map((la) => ({
      ...la,
      id: isValidUuid(la.id) ? la.id : generateUuid(),
    }));
  const reconciled = [...localNotOnRemote, ...validRemote].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.AREAS, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Inventory.
 */
export function reconcileInventoryWithRemote(
  remoteInv: any[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): any[] {
  const deletedInvIds = getDeletedIds(STORAGE_KEYS.DELETED_INVENTORY);
  const currentLocal = getLocalData<any[]>(STORAGE_KEYS.INVENTORY, []).filter(
    (item) => Boolean(item && (item.id || item.product_id)) && !deletedInvIds.has(String(item.id || "")) && !isDeleteInFlight("inventory", item.id),
  );
  const validRemote = (Array.isArray(remoteInv) ? remoteInv : []).filter(
    (i) => Boolean(i && (i.id || i.product_id)) && !deletedInvIds.has(String(i.id || "")) && !isDeleteInFlight("inventory", i.id),
  );

  // CALC-02: Preserve multi-warehouse rows by keying on (product_id + warehouse) instead of product_id alone
  const makeInvKey = (item: any): string => {
    const pid = item?.product_id ? String(item.product_id).trim() : "";
    const wh = String(item?.warehouse || "Main").trim().toLowerCase().replace(/^main warehouse$/, "main");
    return pid ? `${pid}::${wh}` : String(item?.id || "");
  };

  const map = new Map<string, any>();
  // Respect incremental vs full pull: on full pull, evict cloud-deleted inventory rows (keep ONLY genuinely unsynced offline rows)
  currentLocal.forEach((item) => {
    if (options?.incremental || isPendingOfflineRecord(item)) {
      const key = makeInvKey(item);
      if (key) map.set(key, item);
    }
  });
  for (const ri of validRemote) {
    const key = makeInvKey(ri);
    if (!key) continue;
    const existing = map.get(key);
    if (!existing || isRemoteAuthoritative(ri, existing)) {
      map.set(key, {
        ...(existing || {}),
        ...ri,
        is_offline: false,
        _unsynced: false,
        _modifiedAt: parseRecordTimestamp(ri),
      });
    }
  }
  const result = Array.from(map.values());
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.INVENTORY, result, null, Boolean(options?.silent), false);
  }
  return result;
}

/**
 * Cloud-Authoritative reconciler for Suppliers.
 */
export function reconcileSuppliersWithRemote(
  remoteSuppliers: Supplier[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): Supplier[] {
  const deletedSupplierIds = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIERS);
  const currentLocal = getSuppliers().filter(
    (s) => Boolean(s && s.id) && !deletedSupplierIds.has(String(s.id)) && !isDeleteInFlight("suppliers", s.id),
  );
  const localByName = new Map<string, Supplier>();
  const localById = new Map<string, Supplier>();
  currentLocal.forEach((ls) => {
    if (ls && ls.id) localById.set(String(ls.id), ls);
    if (ls && ls.name) localByName.set(ls.name.trim().toLowerCase(), ls);
  });

  const validRemote = (Array.isArray(remoteSuppliers) ? remoteSuppliers : [])
    .filter(
      (s) =>
        Boolean(s && s.id && s.name && s.name.trim().length > 0) &&
        !deletedSupplierIds.has(String(s.id)) &&
        !isDeleteInFlight("suppliers", s.id),
    )
    .map((rs) => {
      const matchedLocal = localById.get(String(rs.id)) || localByName.get(rs.name.trim().toLowerCase());
      const remoteWins = !matchedLocal || !isPendingOfflineRecord(matchedLocal) || isRemoteAuthoritative(rs, matchedLocal);
      return {
        ...(matchedLocal || {}),
        ...rs,
        ...(remoteWins ? {} : (matchedLocal || {})),
        company_name: (remoteWins ? rs.company_name : matchedLocal?.company_name) ?? rs.company_name ?? matchedLocal?.company_name ?? null,
        current_payable: (remoteWins ? rs.current_payable : matchedLocal?.current_payable) ?? rs.current_payable ?? matchedLocal?.current_payable ?? Number(rs.opening_balance || 0),
        is_offline: !remoteWins ? (matchedLocal?.is_offline ?? true) : false,
        _unsynced: !remoteWins ? (matchedLocal?._unsynced ?? true) : false,
        _modifiedAt: !remoteWins ? (matchedLocal?._modifiedAt ?? Date.now()) : parseRecordTimestamp(rs),
      };
    });

  if (validRemote.length === 0 && currentLocal.length > 0) {
    return currentLocal;
  }

  if (options?.incremental) {
    const map = new Map<string, Supplier>();
    currentLocal.forEach((s) => {
      if (s && s.id) map.set(String(s.id), s);
    });
    for (const rs of validRemote) {
      const existingByName = Array.from(map.values()).find(
        (ls) => ls.name.trim().toLowerCase() === rs.name.trim().toLowerCase(),
      );
      if (existingByName && existingByName.id !== String(rs.id)) {
        map.delete(String(existingByName.id));
      }
      const existing = map.get(String(rs.id)) || existingByName;
      if (!existing || isRemoteAuthoritative(rs, existing)) {
        map.set(String(rs.id), {
          ...(existing || {}),
          ...rs,
          company_name: rs.company_name ?? existing?.company_name ?? null,
          is_offline: false,
          _unsynced: false,
          _modifiedAt: parseRecordTimestamp(rs),
        });
      }
    }
    const result = Array.from(map.values());
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.SUPPLIERS, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((s) => String(s.id)));
  const remoteNameSet = new Set(validRemote.map((s) => s.name.trim().toLowerCase()));
  const localNotOnRemote = currentLocal.filter(
    (ls) =>
      ls &&
      isPendingOfflineRecord(ls) &&
      !deletedSupplierIds.has(String(ls.id)) &&
      !remoteIdSet.has(String(ls.id)) &&
      !remoteNameSet.has(ls.name.trim().toLowerCase()),
  );
  const reconciled = [...localNotOnRemote, ...validRemote];
  const fallbackDefaults = DEFAULT_SUPPLIERS.filter((ds) => !deletedSupplierIds.has(String(ds.id)));
  const finalResult = reconciled.length > 0 ? reconciled : fallbackDefaults;
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.SUPPLIERS, finalResult, null, Boolean(options?.silent), false);
  }
  return finalResult;
}

/**
 * Cloud-Authoritative reconciler for Purchase Invoices.
 */
export function reconcilePurchaseInvoicesWithRemote(
  remoteInvoices: PurchaseInvoice[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): PurchaseInvoice[] {
  const deletedInvKeys = getDeletedIds(STORAGE_KEYS.DELETED_PURCHASE_INVOICES);
  const isDeletedInvoice = (inv: any): boolean => {
    if (!inv) return true;
    const idStr = inv.id ? String(inv.id).trim() : "";
    const numStr = inv.invoice_number ? String(inv.invoice_number).trim().toUpperCase() : "";
    return Boolean(
      (idStr && (deletedInvKeys.has(idStr) || isDeleteInFlight("purchase_invoices", idStr))) ||
        (numStr && deletedInvKeys.has(numStr)),
    );
  };
  const currentLocal = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []).filter(
    (inv) => Boolean(inv && inv.id) && !isDeletedInvoice(inv),
  );
  const localById = new Map<string, PurchaseInvoice>();
  currentLocal.forEach((inv) => {
    if (inv && inv.id) localById.set(String(inv.id), inv);
  });

  const validRemote: PurchaseInvoice[] = (Array.isArray(remoteInvoices) ? remoteInvoices : [])
    .filter((i) => Boolean(i && i.id) && !isDeletedInvoice(i))
    .map((ri: any) => {
      const existing = localById.get(String(ri.id));
      const remoteWins = !existing || !isPendingOfflineRecord(existing) || isRemoteAuthoritative(ri, existing);
      const rawStatus = String(ri.status || ri.payment_status || existing?.status || "Received").toLowerCase();
      const normalizedStatus: InvoiceStatus =
        rawStatus === "paid"
          ? "Paid"
          : rawStatus === "partial" || rawStatus === "partially paid"
          ? "Partially Paid"
          : "Received";
      return {
        ...(existing || {}),
        ...ri,
        ...(remoteWins ? {} : (existing || {})),
        status: remoteWins ? normalizedStatus : (existing?.status || normalizedStatus),
        is_offline: !remoteWins ? (existing?.is_offline ?? true) : false,
        _unsynced: !remoteWins ? (existing?._unsynced ?? true) : false,
        _modifiedAt: !remoteWins ? (existing?._modifiedAt ?? Date.now()) : parseRecordTimestamp(ri),
      };
    });

  if (options?.incremental) {
    const map = new Map<string, PurchaseInvoice>(localById);
    for (const ri of validRemote) {
      const existing = map.get(String(ri.id));
      if (!existing || isRemoteAuthoritative(ri, existing)) {
        map.set(String(ri.id), { ...(existing || {}), ...ri, is_offline: false, _unsynced: false });
      }
    }
    const result = Array.from(map.values()).sort(
      (a, b) => new Date(b.invoice_date || b.created_at || 0).getTime() - new Date(a.invoice_date || a.created_at || 0).getTime(),
    );
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.PURCHASE_INVOICES, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((i) => String(i.id)));
  const localNotOnRemote = currentLocal.filter(
    (li) => li && !remoteIdSet.has(String(li.id)) && isPendingOfflineRecord(li),
  );
  const reconciled = [...localNotOnRemote, ...validRemote].sort(
    (a, b) => new Date(b.invoice_date || b.created_at || 0).getTime() - new Date(a.invoice_date || a.created_at || 0).getTime(),
  );
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.PURCHASE_INVOICES, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Supplier Payments.
 */
export function reconcileSupplierPaymentsWithRemote(
  remotePayments: SupplierPayment[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): SupplierPayment[] {
  const deletedPayKeys = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS);
  const isDeletedPayment = (pay: any): boolean => {
    if (!pay) return true;
    const idStr = pay.id ? String(pay.id).trim() : "";
    const payNum = pay.payment_number ? String(pay.payment_number).trim().toUpperCase() : "";
    const refNo = pay.reference_no ? String(pay.reference_no).trim().toUpperCase() : "";
    return Boolean(
      (idStr && (deletedPayKeys.has(idStr) || isDeleteInFlight("supplier_payments", idStr))) ||
        (payNum && deletedPayKeys.has(payNum)) ||
        (refNo && deletedPayKeys.has(refNo)),
    );
  };
  const currentLocal = getLocalData<SupplierPayment[]>(STORAGE_KEYS.SUPPLIER_PAYMENTS, []).filter(
    (p) => Boolean(p && p.id) && !isDeletedPayment(p),
  );
  const localById = new Map<string, SupplierPayment>();
  currentLocal.forEach((p) => {
    if (p && p.id) localById.set(String(p.id), p);
  });

  const validRemote: SupplierPayment[] = (Array.isArray(remotePayments) ? remotePayments : [])
    .filter((p) => Boolean(p && p.id) && !isDeletedPayment(p))
    .map((rp: any) => {
      const existing = localById.get(String(rp.id));
      const remoteWins = !existing || !isPendingOfflineRecord(existing) || isRemoteAuthoritative(rp, existing);
      const refStr = String(rp.reference_no || rp.payment_number || existing?.reference_no || "");
      const isDn =
        rp.payment_type === "Debit Note" ||
        String(rp.payment_method || "").toLowerCase() === "debit_note" ||
        existing?.payment_type === "Debit Note" ||
        refStr.startsWith("DN-");
      const rawMethod = String(rp.payment_mode || rp.payment_method || existing?.payment_mode || "Cash").toLowerCase();
      const paymentMode =
        rawMethod.includes("cheque") || rawMethod.includes("check")
          ? "Cheque"
          : rawMethod.includes("bank")
          ? "Bank Transfer"
          : rawMethod.includes("mfs") ||
            rawMethod.includes("mobile") ||
            rawMethod.includes("bkash") ||
            rawMethod.includes("b-kash") ||
            rawMethod.includes("nagad") ||
            rawMethod.includes("rocket") ||
            rawMethod.includes("upay") ||
            rawMethod.includes("mcash") ||
            rawMethod.includes("surecash")
          ? "MFS"
          : "Cash";

      return {
        ...(existing || {}),
        ...rp,
        ...(remoteWins ? {} : (existing || {})),
        payment_mode: (remoteWins ? (rp.payment_mode || paymentMode) : (existing?.payment_mode || paymentMode)),
        payment_type: isDn ? "Debit Note" : (rp.payment_type || existing?.payment_type || "Payment"),
        reference_no: rp.reference_no || rp.payment_number || existing?.reference_no,
        is_offline: !remoteWins ? (existing?.is_offline ?? true) : false,
        _unsynced: !remoteWins ? (existing?._unsynced ?? true) : false,
        _modifiedAt: !remoteWins ? (existing?._modifiedAt ?? Date.now()) : parseRecordTimestamp(rp),
      };
    });

  if (options?.incremental) {
    const map = new Map<string, SupplierPayment>(localById);
    for (const rp of validRemote) {
      const existing = map.get(String(rp.id));
      if (!existing || isRemoteAuthoritative(rp, existing)) {
        map.set(String(rp.id), { ...(existing || {}), ...rp, is_offline: false, _unsynced: false });
      }
    }
    const result = Array.from(map.values()).sort(
      (a, b) => new Date(b.payment_date || b.created_at || 0).getTime() - new Date(a.payment_date || a.created_at || 0).getTime(),
    );
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((p) => String(p.id)));
  const localNotOnRemote = currentLocal.filter(
    (lp) => lp && !remoteIdSet.has(String(lp.id)) && isPendingOfflineRecord(lp),
  );
  const reconciled = [...localNotOnRemote, ...validRemote].sort(
    (a, b) => new Date(b.payment_date || b.created_at || 0).getTime() - new Date(a.payment_date || a.created_at || 0).getTime(),
  );
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Sales Targets.
 */
export function reconcileSalesTargetsWithRemote(
  remoteTargets: any[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): any[] {
  const deletedTargetIds = getDeletedIds(STORAGE_KEYS.DELETED_TARGETS);
  const currentLocal = getLocalData<any[]>(STORAGE_KEYS.TARGETS, []).filter(
    (t) => Boolean(t && t.id) && !deletedTargetIds.has(String(t.id)),
  );
  const validRemote = (Array.isArray(remoteTargets) ? remoteTargets : []).filter(
    (t) => Boolean(t && t.id) && !deletedTargetIds.has(String(t.id)),
  );

  if (options?.incremental) {
    const map = new Map<string, any>();
    currentLocal.forEach((t) => {
      if (t && t.id) map.set(String(t.id), t);
    });
    for (const rt of validRemote) {
      const existing = map.get(String(rt.id));
      if (!existing || isRemoteAuthoritative(rt, existing)) {
        map.set(String(rt.id), { ...(existing || {}), ...rt });
      }
    }
    const result = Array.from(map.values());
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.TARGETS, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((t) => String(t.id)));
  const localNotOnRemote = currentLocal.filter(
    (lt) => lt && !remoteIdSet.has(String(lt.id)) && isPendingOfflineRecord(lt),
  );
  const reconciled = [...localNotOnRemote, ...validRemote];
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.TARGETS, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Notifications.
 */
export function reconcileNotificationsWithRemote(
  remoteNotifs: any[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): any[] {
  const deletedNotifIds = getDeletedIds(STORAGE_KEYS.DELETED_NOTIFICATIONS);
  const currentLocal = getLocalData<any[]>(STORAGE_KEYS.NOTIFICATIONS, []).filter(
    (n) => Boolean(n && n.id) && !deletedNotifIds.has(String(n.id)),
  );
  const validRemote = (Array.isArray(remoteNotifs) ? remoteNotifs : []).filter(
    (n) => Boolean(n && n.id) && !deletedNotifIds.has(String(n.id)),
  );

  if (options?.incremental) {
    const map = new Map<string, any>();
    currentLocal.forEach((n) => {
      if (n && n.id) map.set(String(n.id), n);
    });
    for (const rn of validRemote) {
      const existing = map.get(String(rn.id));
      if (!existing || isRemoteAuthoritative(rn, existing)) {
        map.set(String(rn.id), { ...(existing || {}), ...rn });
      }
    }
    const result = Array.from(map.values()).sort(
      (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime(),
    );
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.NOTIFICATIONS, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((n) => String(n.id)));
  const localNotOnRemote = currentLocal.filter(
    (ln) => ln && !remoteIdSet.has(String(ln.id)) && isPendingOfflineRecord(ln),
  );
  const reconciled = [...localNotOnRemote, ...validRemote].sort(
    (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime(),
  );
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.NOTIFICATIONS, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Normalizes a raw user record into a consistent ManagedUser object while preserving
 * all valid ERP roles (Super Admin, Admin, Sales Manager, Accountant, Distributor, Sales Officer) (CRUD-06).
 */
function normalizeUserEntry(raw: any): any | null {
  if (!raw || typeof raw !== "object") return null;
  const rawId = raw.id ? String(raw.id).trim() : "";
  const rawEmail = raw.email ? String(raw.email).trim().toLowerCase() : "";
  if (!rawId && !rawEmail) return null;

  const isNilOrPlaceholder =
    !rawId ||
    rawId === "00000000-0000-0000-0000-000000000000" ||
    /^0+$/.test(rawId.replace(/-/g, "")) ||
    rawId.startsWith("dummy-") ||
    rawId.startsWith("temp-") ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawId);

  const resolvedId = isNilOrPlaceholder ? generateUUID() : rawId;
  const rawRoleStr = String(raw.role_name || raw.roleName || raw.role || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");

  let normalizedRole: string;
  let normalizedRoleName: string;
  if (rawRoleStr === "superadmin" || rawRoleStr.includes("superadmin")) {
    normalizedRole = "super_admin";
    normalizedRoleName = "Super Admin";
  } else if (rawRoleStr === "admin") {
    normalizedRole = "admin";
    normalizedRoleName = "Admin";
  } else if (rawRoleStr === "salesmanager" || rawRoleStr.includes("manager")) {
    normalizedRole = "sales_manager";
    normalizedRoleName = "Sales Manager";
  } else if (rawRoleStr === "accountant" || rawRoleStr.includes("account")) {
    normalizedRole = "accountant";
    normalizedRoleName = "Accountant";
  } else if (rawRoleStr === "distributor" || rawRoleStr.includes("distribut")) {
    normalizedRole = "distributor";
    normalizedRoleName = "Distributor";
  } else if (rawRoleStr.includes("admin")) {
    normalizedRole = "super_admin";
    normalizedRoleName = "Super Admin";
  } else {
    normalizedRole = "sales_officer";
    normalizedRoleName = "Sales Officer";
  }

  const fullName =
    String(raw.full_name || raw.fullName || raw.name || "").trim() ||
    (rawEmail ? rawEmail.split("@")[0] : "User");

  const clone = {
    ...raw,
    id: resolvedId,
    email: rawEmail,
    full_name: fullName,
    phone: raw.phone !== undefined ? raw.phone : null,
    role: normalizedRole,
    role_name: normalizedRoleName,
    is_active: raw.is_active !== false,
    created_at: raw.created_at || new Date().toISOString(),
    updated_at: raw.updated_at || raw.created_at || new Date().toISOString(),
  };
  delete clone.password;
  return clone;
}

/**
 * Cloud-Authoritative reconciler for Users directory with strict Local-First & Cold-Start protection.
 * Matches records by both `id` and `email`, preserves local unsynced/newly-created users,
 * respects DELETED_USERS tombstones (by ID and email), and guarantees normalized role/role_name fields.
 */
export function reconcileUsersWithRemote(
  remoteUsers: any[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): any[] {
  const deletedUserIds = getDeletedIds(STORAGE_KEYS.DELETED_USERS);
  const isDeletedUser = (u: any): boolean => {
    if (!u || typeof u !== "object") return true;
    const uid = u.id ? String(u.id).trim() : "";
    const uemail = u.email ? String(u.email).trim().toLowerCase() : "";
    if (uid && (deletedUserIds.has(uid) || deletedUserIds.has(uid.toLowerCase()))) return true;
    if (uemail && deletedUserIds.has(uemail)) return true;
    return false;
  };

  const currentLocal = getLocalData<any[]>(STORAGE_KEYS.USERS, [])
    .map((u) => normalizeUserEntry(u))
    .filter((u) => Boolean(u) && !isDeletedUser(u));

  const validRemote = (Array.isArray(remoteUsers) ? remoteUsers : [])
    .map((u) => normalizeUserEntry(u))
    .filter((u) => Boolean(u) && !isDeletedUser(u));

  const localById = new Map<string, any>();
  const localByEmail = new Map<string, any>();
  currentLocal.forEach((lu) => {
    if (lu.id) localById.set(String(lu.id), lu);
    if (lu.email) localByEmail.set(String(lu.email).toLowerCase(), lu);
  });

  const mergedById = new Map<string, any>();
  const seenEmails = new Map<string, string>(); // email -> id in mergedById

  const upsertIntoMerged = (userObj: any) => {
    if (!userObj || !userObj.id) return;
    const uid = String(userObj.id);
    const uemail = userObj.email ? String(userObj.email).toLowerCase() : "";
    if (uemail && seenEmails.has(uemail)) {
      const existingId = seenEmails.get(uemail)!;
      const existingObj = mergedById.get(existingId);
      if (existingObj) {
        const remoteWins = isRemoteAuthoritative(userObj, existingObj);
        const authoritativeId = remoteWins ? uid : existingObj.id;
        const merged = remoteWins
          ? { ...existingObj, ...userObj, id: authoritativeId }
          : { ...userObj, ...existingObj, id: authoritativeId };
        if (authoritativeId !== existingObj.id) {
          mergedById.delete(existingObj.id);
        }
        mergedById.set(authoritativeId, merged);
        seenEmails.set(uemail, authoritativeId);
        return;
      }
    }
    mergedById.set(uid, userObj);
    if (uemail) seenEmails.set(uemail, uid);
  };

  if (options?.incremental) {
    currentLocal.forEach((lu) => upsertIntoMerged(lu));
    for (const ru of validRemote) {
      const uemail = ru.email ? String(ru.email).toLowerCase() : "";
      const existing =
        localById.get(String(ru.id)) ||
        (uemail ? localByEmail.get(uemail) : undefined);
      if (!existing) {
        upsertIntoMerged(ru);
      } else if (isRemoteAuthoritative(ru, existing)) {
        upsertIntoMerged({
          ...existing,
          ...ru,
          id: ru.id || existing.id,
          role: ru.role || existing.role,
          role_name: ru.role_name || existing.role_name,
          _unsynced: false,
          is_offline: false,
        });
      } else {
        upsertIntoMerged({
          ...ru,
          ...existing,
          id: ru.id || existing.id,
        });
      }
    }
  } else {
    // Process remote users while respecting local pending/newer modifications
    for (const ru of validRemote) {
      const uemail = ru.email ? String(ru.email).toLowerCase() : "";
      const localMatch =
        localById.get(String(ru.id)) ||
        (uemail ? localByEmail.get(uemail) : undefined);

      if (localMatch) {
        if (!isRemoteAuthoritative(ru, localMatch)) {
          // Local record is unsynced/offline or newer — preserve local modifications
          upsertIntoMerged({
            ...ru,
            ...localMatch,
            id: localMatch.id || ru.id,
            email: localMatch.email || ru.email,
            full_name: localMatch.full_name || ru.full_name,
            phone: localMatch.phone !== undefined ? localMatch.phone : ru.phone,
            role: localMatch.role || ru.role,
            role_name: localMatch.role_name || ru.role_name,
            is_active: localMatch.is_active !== undefined ? localMatch.is_active : ru.is_active,
          });
        } else {
          upsertIntoMerged({
            ...localMatch,
            ...ru,
            id: ru.id || localMatch.id,
            phone: ru.phone !== null && ru.phone !== undefined ? ru.phone : localMatch.phone,
            role: ru.role || localMatch.role,
            role_name: ru.role_name || localMatch.role_name,
            _unsynced: false,
            is_offline: false,
          });
        }
      } else {
        upsertIntoMerged(ru);
      }
    }

    // SYNC-01: When remote returned an authoritative list, preserve ONLY pending offline local users
    // so cloud-deleted users are cleanly evicted instead of resurrecting from stale browser cache.
    for (const lu of currentLocal) {
      const uid = String(lu.id);
      const uemail = lu.email ? String(lu.email).toLowerCase() : "";
      if (
        (validRemote.length === 0 || isPendingOfflineRecord(lu)) &&
        !mergedById.has(uid) &&
        (!uemail || !seenEmails.has(uemail))
      ) {
        upsertIntoMerged(lu);
      }
    }
  }

  const reconciled = Array.from(mergedById.values()).sort(
    (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime(),
  );

  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.USERS, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Route Plan stops.
 */
export function reconcileRoutePlanWithRemote(
  remoteRoutes: any[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): any[] {
  const deletedRouteKeys = getDeletedIds(STORAGE_KEYS.DELETED_ROUTE_PLAN);
  const isDeletedRoute = (r: any) =>
    Boolean(
      (r?.id && (deletedRouteKeys.has(String(r.id)) || isDeleteInFlight("route_plan", r.id))) ||
        (r?.customer_id && (deletedRouteKeys.has(String(r.customer_id)) || isDeleteInFlight("route_plan", r.customer_id))),
    );
  const currentLocal = getLocalData<any[]>(STORAGE_KEYS.ROUTE_PLAN, []).filter((r) => !isDeletedRoute(r));
  const validRemote = (Array.isArray(remoteRoutes) ? remoteRoutes : []).filter(
    (r) => Boolean(r && (r.id || r.customer_id)) && !isDeletedRoute(r),
  );

  if (options?.incremental) {
    const map = new Map<string, any>();
    currentLocal.forEach((r) => {
      const key = String(r.customer_id || r.id);
      if (key) map.set(key, r);
    });
    for (const rr of validRemote) {
      const key = String(rr.customer_id || rr.id);
      const existing = map.get(key);
      if (!existing || isRemoteAuthoritative(rr, existing)) {
        map.set(key, { ...(existing || {}), ...rr, is_offline: false, _unsynced: false });
      }
    }
    const result = Array.from(map.values());
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.ROUTE_PLAN, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteCustSet = new Set(validRemote.map((r) => String(r.customer_id || r.id)));
  const localNotOnRemote = currentLocal.filter(
    (lr) =>
      lr &&
      !isDeletedRoute(lr) &&
      !remoteCustSet.has(String(lr.customer_id || lr.id)) &&
      isPendingOfflineRecord(lr),
  );
  const reconciled = [
    ...validRemote.map((rr) => ({ ...rr, is_offline: false, _unsynced: false })),
    ...localNotOnRemote,
  ];
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.ROUTE_PLAN, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Evening Handovers.
 */
export function reconcileHandoversWithRemote(
  remoteHandovers: any[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): any[] {
  const stripHandoverPin = (h: any): any => {
    if (!h || typeof h !== "object") return h;
    const { verification_pin: _p, verification_pin_hash: _ph, ...rest } = h;
    return rest;
  };
  const deletedHandoverIds = getDeletedIds(STORAGE_KEYS.DELETED_HANDOVERS);
  const currentLocal = getLocalData<any[]>(STORAGE_KEYS.HANDOVERS, [])
    .filter((h) => Boolean(h && h.id) && !deletedHandoverIds.has(String(h.id)) && !isDeleteInFlight("handovers", h.id))
    .map(stripHandoverPin);
  const validRemote = (Array.isArray(remoteHandovers) ? remoteHandovers : [])
    .filter((h) => Boolean(h && h.id) && !deletedHandoverIds.has(String(h.id)) && !isDeleteInFlight("handovers", h.id))
    .map(stripHandoverPin);

  if (options?.incremental) {
    const map = new Map<string, any>();
    currentLocal.forEach((h) => {
      if (h && h.id) map.set(String(h.id), h);
    });
    for (const rh of validRemote) {
      const existing = map.get(String(rh.id));
      if (!existing || isRemoteAuthoritative(rh, existing)) {
        map.set(String(rh.id), { ...(existing || {}), ...rh, is_offline: false, _unsynced: false });
      }
    }
    const result = Array.from(map.values()).sort(
      (a, b) => new Date(b.handover_date || b.created_at || 0).getTime() - new Date(a.handover_date || a.created_at || 0).getTime(),
    );
    if (options?.persist !== false) {
      setLocalData(STORAGE_KEYS.HANDOVERS, result, null, Boolean(options?.silent), false);
    }
    return result;
  }

  const remoteIdSet = new Set(validRemote.map((h) => String(h.id)));
  const localNotOnRemote = currentLocal.filter(
    (lh) => lh && !remoteIdSet.has(String(lh.id)) && isPendingOfflineRecord(lh),
  );
  const reconciled = [
    ...localNotOnRemote,
    ...validRemote.map((rh) => ({ ...rh, is_offline: false, _unsynced: false })),
  ].sort(
    (a, b) => new Date(b.handover_date || b.created_at || 0).getTime() - new Date(a.handover_date || a.created_at || 0).getTime(),
  );
  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.HANDOVERS, reconciled, null, Boolean(options?.silent), false);
  }
  return reconciled;
}

/**
 * Cloud-Authoritative reconciler for Stock Transactions with tombstone filtering (DEL-03).
 */
export function reconcileStockTransactionsWithRemote(
  remoteTransactions: any[],
  options?: { persist?: boolean; incremental?: boolean; silent?: boolean },
): any[] {
  const deletedTxKeys = getDeletedIds(STORAGE_KEYS.DELETED_STOCK_TRANSACTIONS);
  const isDeletedTx = (tx: any): boolean => {
    if (!tx || !tx.id) return true;
    const idStr = String(tx.id).trim();
    const refStr = tx.reference ? `ref:${String(tx.reference).trim().toUpperCase()}` : "";
    return Boolean(deletedTxKeys.has(idStr) || isDeleteInFlight("stock_transactions", idStr) || (refStr && deletedTxKeys.has(refStr)));
  };

  const currentLocal = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []).filter((tx) => !isDeletedTx(tx));
  const localById = new Map<string, any>();
  for (const tx of currentLocal) {
    localById.set(String(tx.id), tx);
  }

  const validRemote = (Array.isArray(remoteTransactions) ? remoteTransactions : []).filter((tx) => !isDeletedTx(tx));

  const txMap = new Map<string, any>();
  if (options?.incremental) {
    for (const tx of currentLocal) {
      txMap.set(String(tx.id), tx);
    }
  } else {
    // Full cloud pull: keep only genuinely unsynced offline local transactions; evict cloud-deleted ones
    for (const tx of currentLocal) {
      if (isPendingOfflineRecord(tx)) {
        txMap.set(String(tx.id), tx);
      }
    }
  }

  for (const rt of validRemote) {
    const rtId = String(rt.id);
    const existing = localById.get(rtId);
    const remoteWins = !existing || !isPendingOfflineRecord(existing) || isRemoteAuthoritative(rt, existing);
    txMap.set(rtId, {
      ...(existing || {}),
      ...rt,
      ...(remoteWins ? {} : (existing || {})),
      is_offline: !remoteWins ? (existing?.is_offline ?? true) : false,
      _unsynced: !remoteWins ? (existing?._unsynced ?? true) : false,
      _modifiedAt: !remoteWins ? (existing?._modifiedAt ?? Date.now()) : parseRecordTimestamp(rt),
    });
  }

  const result = Array.from(txMap.values()).sort(
    (a, b) => new Date(b.transaction_date || b.created_at || 0).getTime() - new Date(a.transaction_date || a.created_at || 0).getTime(),
  );

  if (options?.persist !== false) {
    setLocalData(STORAGE_KEYS.TRANSACTIONS, result, null, Boolean(options?.silent), false);
    reconstructProcurementFromCloudData(result, undefined);
  }
  return result;
}

/**
 * Applies a granular zero-lag Realtime table patch directly into localStorage SILENTLY
 * (realtimeSync.ts handles coalesced 450ms UI notification so multi-row RPCs never trigger reload storms).
 */
export function applyRealtimeTablePatch(
  table: string,
  eventType: "INSERT" | "UPDATE" | "DELETE",
  payloadRecord: any,
): boolean {
  if (!table || !payloadRecord) return false;
  const id = String(payloadRecord.id || "").trim();

  if (eventType === "DELETE") {
    switch (table) {
      case "stock_transactions": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_STOCK_TRANSACTIONS, id);
        const current = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []).filter((tx) => String(tx.id) !== id);
        setLocalData(STORAGE_KEYS.TRANSACTIONS, current, null, true, false);
        break;
      }
      case "orders": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_ORDERS, id);
        const current = getOrders().filter((o) => String(o.id) !== id);
        setLocalData(STORAGE_KEYS.ORDERS, current, null, true, false);
        break;
      }
      case "customers": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_CUSTOMERS, id);
        const current = getCustomers().filter((c) => String(c.id) !== id);
        setLocalData(STORAGE_KEYS.CUSTOMERS, current, null, true, false);
        break;
      }
      case "products": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_PRODUCTS, id);
        const current = getProducts().filter((p) => String(p.id) !== id);
        setLocalData(STORAGE_KEYS.PRODUCTS, current, null, true, false);
        break;
      }
      case "collections": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_COLLECTIONS, id);
        const current = getCollections().filter((c) => String(c.id) !== id);
        setLocalData(STORAGE_KEYS.COLLECTIONS, current, null, true, false);
        break;
      }
      case "expenses": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, id);
        const current = getExpenses().filter((e) => String(e.id) !== id);
        setLocalData(STORAGE_KEYS.EXPENSES, current, null, true, false);
        break;
      }
      case "categories": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_CATEGORIES, id);
        const current = getLocalData<Category[]>(STORAGE_KEYS.CATEGORIES, []).filter((c) => String(c.id) !== id);
        setLocalData(STORAGE_KEYS.CATEGORIES, current, null, true, false);
        break;
      }
      case "visits": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_VISITS, id);
        const current = getVisits().filter((v) => String(v.id) !== id);
        setLocalData(STORAGE_KEYS.VISITS, current, null, true, false);
        break;
      }
      case "territories": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_AREAS, id);
        const current = getAreas().filter((a) => String(a.id) !== id);
        setLocalData(STORAGE_KEYS.AREAS, current, null, true, false);
        break;
      }
      case "inventory": {
        // Delete ONLY the exact warehouse row matching id (never wipe other warehouses sharing product_id!)
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_INVENTORY, id);
        const current = getLocalData<any[]>(STORAGE_KEYS.INVENTORY, []).filter(
          (inv) => !id || String(inv.id) !== id,
        );
        setLocalData(STORAGE_KEYS.INVENTORY, current, null, true, false);
        break;
      }
      case "sales_targets": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_TARGETS, id);
        const current = getLocalData<any[]>(STORAGE_KEYS.TARGETS, []).filter((t) => String(t.id) !== id);
        setLocalData(STORAGE_KEYS.TARGETS, current, null, true, false);
        break;
      }
      case "suppliers": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_SUPPLIERS, id);
        const current = getSuppliers().filter((s) => String(s.id) !== id);
        setLocalData(STORAGE_KEYS.SUPPLIERS, current, null, true, false);
        break;
      }
      case "purchase_invoices": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_PURCHASE_INVOICES, id);
        const current = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []).filter((i) => String(i.id) !== id);
        setLocalData(STORAGE_KEYS.PURCHASE_INVOICES, current, null, true, false);
        break;
      }
      case "supplier_payments": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS, id);
        const current = getLocalData<SupplierPayment[]>(STORAGE_KEYS.SUPPLIER_PAYMENTS, []).filter((p) => String(p.id) !== id);
        setLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, current, null, true, false);
        break;
      }
      case "notifications": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_NOTIFICATIONS, id);
        const current = getLocalData<any[]>(STORAGE_KEYS.NOTIFICATIONS, []).filter((n) => String(n.id) !== id);
        setLocalData(STORAGE_KEYS.NOTIFICATIONS, current, null, true, false);
        break;
      }
      case "users": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_USERS, id);
        const current = getLocalData<any[]>(STORAGE_KEYS.USERS, []).filter((u) => String(u.id) !== id);
        setLocalData(STORAGE_KEYS.USERS, current, null, true, false);
        break;
      }
      case "order_items": {
        const orders = getOrders();
        let changed = false;
        orders.forEach((ord) => {
          if (Array.isArray(ord.order_items)) {
            const filtered = ord.order_items.filter((it) => String(it.id) !== id);
            if (filtered.length !== ord.order_items.length) {
              ord.order_items = filtered;
              (ord as any).items = filtered;
              changed = true;
            }
          }
        });
        if (changed) {
          setLocalData(STORAGE_KEYS.ORDERS, orders, null, true, false);
        }
        break;
      }
      case "route_plan": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_ROUTE_PLAN, id);
        if (payloadRecord.customer_id) saveDeletedId(STORAGE_KEYS.DELETED_ROUTE_PLAN, String(payloadRecord.customer_id));
        const current = getLocalData<any[]>(STORAGE_KEYS.ROUTE_PLAN, []).filter(
          (r) => String(r.id) !== id && String(r.customer_id) !== id,
        );
        setLocalData(STORAGE_KEYS.ROUTE_PLAN, current, null, true, false);
        break;
      }
      case "handovers": {
        if (id) saveDeletedId(STORAGE_KEYS.DELETED_HANDOVERS, id);
        const current = getLocalData<any[]>(STORAGE_KEYS.HANDOVERS, []).filter((h) => String(h.id) !== id);
        setLocalData(STORAGE_KEYS.HANDOVERS, current, null, true, false);
        break;
      }
      default:
        return false;
    }
    return true;
  }

  // Skip applying stale INSERT/UPDATE events for rows currently being deleted on this device
  if (id && isDeleteInFlight(table, id)) {
    return false;
  }

  // INSERT or UPDATE (always silent: true so realtimeSync's single debounced batch notifies UI cleanly)
  switch (table) {
    case "orders": {
      reconcileOrdersWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "order_items": {
      const orderId = payloadRecord.order_id;
      if (orderId) {
        const orders = getOrders();
        const oIdx = orders.findIndex((o) => String(o.id) === String(orderId));
        if (oIdx >= 0) {
          const ord = orders[oIdx];
          const rawItems = Array.isArray(ord.order_items) ? [...ord.order_items] : [];
          const itIdx = rawItems.findIndex((it) => String(it.id) === String(payloadRecord.id));
          if (itIdx >= 0) {
            rawItems[itIdx] = { ...rawItems[itIdx], ...payloadRecord };
          } else {
            rawItems.push(payloadRecord);
          }
          orders[oIdx] = { ...ord, order_items: rawItems, items: rawItems };
          setLocalData(STORAGE_KEYS.ORDERS, orders, null, true, false);
        }
      }
      break;
    }
    case "customers": {
      mergeAndEnrichCustomers([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "products": {
      reconcileProductsWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "collections": {
      reconcileCollectionsWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "expenses": {
      reconcileExpensesWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "categories": {
      reconcileCategoriesWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "visits": {
      reconcileVisitsWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "territories": {
      reconcileAreasWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "inventory": {
      reconcileInventoryWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "stock_transactions": {
      reconcileStockTransactionsWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "sales_targets": {
      reconcileSalesTargetsWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "suppliers": {
      reconcileSuppliersWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "purchase_invoices": {
      reconcilePurchaseInvoicesWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "supplier_payments": {
      reconcileSupplierPaymentsWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "notifications": {
      reconcileNotificationsWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "users": {
      reconcileUsersWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "route_plan": {
      reconcileRoutePlanWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    case "handovers": {
      reconcileHandoversWithRemote([payloadRecord], { incremental: true, persist: true, silent: true });
      break;
    }
    default:
      return false;
  }
  return true;
}

export const getCustomers = (): Customer[] => {
  try {
    const list = getLocalData<Customer[]>(STORAGE_KEYS.CUSTOMERS, []);
    const deletedCustomerIds = getDeletedIds(STORAGE_KEYS.DELETED_CUSTOMERS);
    return (Array.isArray(list) ? list : [])
      .filter((c: Customer) => Boolean(c && c.id) && !deletedCustomerIds.has(c.id))
      .sort((a: Customer, b: Customer) => (a.outlet_name || a.name || "").localeCompare(b.outlet_name || b.name || ""));
  } catch {
    return [];
  }
};

/**
 * Saves or updates an outlet / customer in the persistent local storage array (STORAGE_KEYS.CUSTOMERS).
 * Immediately updates localStorage and dispatches storage update event so all components stay in sync.
 */
export function saveCustomer(
  customer: Customer | (Partial<Customer> & { id: string }),
  options?: { skipCloudSync?: boolean },
): Customer[] {
  const current: Customer[] = getCustomers();
  const index = current.findIndex((c: Customer) => String(c.id) === String(customer.id));
  const existing = index >= 0 ? current[index] : null;

  // Derive status and is_active with full support for Active / Inactive / Pending / custom statuses
  const rawStatus = customer.status !== undefined ? customer.status : existing?.status;
  const rawIsActive = customer.is_active !== undefined ? customer.is_active : existing?.is_active;

  let status: string = "Active";
  if (rawStatus === "Inactive" || rawIsActive === false) {
    status = "Inactive";
  } else if (rawStatus) {
    status = rawStatus;
  } else if (rawIsActive === true) {
    status = "Active";
  }
  const is_active = status === "Active";

  // Keep camelCase and snake_case Security Cheque fields strictly synchronized (respecting explicit clears)
  const resolvedSecCheque =
    customer.securityChequeNo !== undefined
      ? customer.securityChequeNo
      : (customer as any).security_cheque_no !== undefined
      ? (customer as any).security_cheque_no
      : (existing?.securityChequeNo ?? (existing as any)?.security_cheque_no ?? null);
  const resolvedSecBank =
    customer.securityBankName !== undefined
      ? customer.securityBankName
      : (customer as any).security_bank_name !== undefined
      ? (customer as any).security_bank_name
      : (existing?.securityBankName ?? (existing as any)?.security_bank_name ?? null);
  const resolvedSecBranch =
    customer.securityBranchName !== undefined
      ? customer.securityBranchName
      : (customer as any).security_branch_name !== undefined
      ? (customer as any).security_branch_name
      : (existing?.securityBranchName ?? (existing as any)?.security_branch_name ?? null);
  const resolvedSecDate =
    customer.securityChequeDate !== undefined
      ? customer.securityChequeDate
      : (customer as any).security_cheque_date !== undefined
      ? (customer as any).security_cheque_date
      : (existing?.securityChequeDate ?? (existing as any)?.security_cheque_date ?? null);
  const resolvedSecNotes =
    customer.securityNotes !== undefined
      ? customer.securityNotes
      : (customer as any).security_notes !== undefined
      ? (customer as any).security_notes
      : (existing?.securityNotes ?? (existing as any)?.security_notes ?? null);

  const resolvedCustomerId = isValidUuid(customer.id) ? customer.id : generateUuid();
  const customerToSave: Customer = {
    ...(existing || {}),
    ...customer,
    id: resolvedCustomerId,
    status,
    is_active,
    securityChequeNo: resolvedSecCheque,
    securityBankName: resolvedSecBank,
    securityBranchName: resolvedSecBranch,
    securityChequeDate: resolvedSecDate,
    securityNotes: resolvedSecNotes,
    security_cheque_no: resolvedSecCheque,
    security_bank_name: resolvedSecBank,
    security_branch_name: resolvedSecBranch,
    security_cheque_date: resolvedSecDate,
    security_notes: resolvedSecNotes,
    updated_at: new Date().toISOString(),
    _modifiedAt: Date.now(),
    _unsynced: customer._unsynced !== undefined ? customer._unsynced : (existing?._unsynced ?? true),
  } as Customer;

  let updated: Customer[];
  if (index >= 0) {
    updated = [...current];
    updated[index] = customerToSave;
  } else {
    updated = [customerToSave, ...current];
  }
  setLocalData(STORAGE_KEYS.CUSTOMERS, updated);

  // Ensure cloud persistence to Supabase customers table WITH encoded metadata tags intact
  if (!options?.skipCloudSync) {
    try {
      const encodedNotes = encodeCustomerNotesFromRecord(customerToSave);
      const cleanCust = sanitizeCustomerPayload(
        {
          ...customerToSave,
          name: (customerToSave.outlet_name || customerToSave.name || "").trim(),
          city: customerToSave.area || customerToSave.city || null,
          notes: encodedNotes,
        },
        index < 0
      );
      if (cleanCust.name) {
        const writeModifiedAt = Number(customerToSave._modifiedAt || 0);
        void executeWithSchemaResilience("customers", cleanCust, (p) =>
          supabase.from("customers").upsert(p)
        ).then((res) => {
          if (!res?.error && customerToSave.id) {
            markRecordSyncState(STORAGE_KEYS.CUSTOMERS, String(customerToSave.id), false, writeModifiedAt);
          } else if (res?.error && customerToSave.id) {
            recordBackgroundSyncFailure(STORAGE_KEYS.CUSTOMERS, String(customerToSave.id), res.error, writeModifiedAt);
          }
        }).catch((err) => {
          if (customerToSave.id) {
            recordBackgroundSyncFailure(STORAGE_KEYS.CUSTOMERS, String(customerToSave.id), err, writeModifiedAt);
          }
        });
      }
    } catch {
      // Non-critical background sync
    }
  }

  return updated;
}

export const updateCustomer = (
  customerOrPartial: Customer | (Partial<Customer> & { id: string }),
  options?: { skipCloudSync?: boolean },
): Customer[] => {
  return saveCustomer(customerOrPartial, options);
};

/**
 * Updates the complete list of customers in persistent storage.
 */
export function updateCustomersList(customers: Customer[]): void {
  setLocalData(STORAGE_KEYS.CUSTOMERS, Array.isArray(customers) ? customers : []);
}

export const saveCustomers = updateCustomersList;

export const getProducts = (): Product[] => {
  try {
    const list = getLocalData<Product[]>(STORAGE_KEYS.PRODUCTS, []);
    return Array.isArray(list) ? (list as Product[]) : [];
  } catch {
    return [];
  }
};

/**
 * Saves or updates a product in persistent local storage and dispatches sync events.
 */
export function saveProduct(product: Product | (Partial<Product> & { id: string })): Product[] {
  const current = getProducts();
  const index = current.findIndex((p: Product) => String(p.id) === String(product.id));
  const existing = index >= 0 ? current[index] : null;
  const productToSave: Product = {
    ...(existing || {}),
    ...product,
    updated_at: new Date().toISOString(),
    _modifiedAt: Date.now(),
    _unsynced: product._unsynced !== undefined ? product._unsynced : (existing?._unsynced ?? true),
  } as Product;

  let updated: Product[];
  if (index >= 0) {
    updated = [...current];
    updated[index] = productToSave;
  } else {
    updated = [productToSave, ...current];
  }
  setLocalData(STORAGE_KEYS.PRODUCTS, updated);
  return updated;
}

export const updateProduct = saveProduct;

export const getOrders = (): Order[] => {
  try {
    const list = getLocalData<Order[]>(STORAGE_KEYS.ORDERS, []);
    return Array.isArray(list) ? (list as Order[]) : [];
  } catch {
    return [];
  }
};

/**
 * Returns true if an order status represents a non-revenue / excluded state
 * (Draft, Cancelled, Canceled, Rejected, Void, Voided).
 */
export function isExcludedOrderStatus(status?: unknown): boolean {
  const s = String(status || "").trim().toLowerCase();
  return (
    s === "draft" ||
    s === "cancelled" ||
    s === "canceled" ||
    s === "rejected" ||
    s === "void" ||
    s === "voided"
  );
}

/**
 * Enforces ORD-09 invariant on every order record:
 * due_amount = Math.max(0, total_amount - paid_amount) (or 0 when Cancelled/Rejected),
 * keeping paid_amount, due_amount, and payment_status mathematically synchronized.
 */
export function normalizeOrderPaymentFields<T extends Partial<Order>>(order: T): T {
  if (!order || typeof order !== "object") return order;
  const st = String((order as any).status || "").trim().toLowerCase();
  if (st === "cancelled" || st === "canceled" || st === "rejected" || st === "void" || st === "voided") {
    return {
      ...order,
      paid_amount: 0,
      due_amount: 0,
      payment_status: "Unpaid",
    };
  }
  const total = Math.max(0, r2(Number((order as any).total_amount || 0)));
  const rawPaid = Math.max(0, r2(Number((order as any).paid_amount || 0)));
  const paid = total > 0 ? Math.min(total, rawPaid) : rawPaid;
  const due = Math.max(0, r2(total - paid));
  const paymentStatus: "Paid" | "Partial" | "Unpaid" =
    due <= 0.01 && total > 0 ? "Paid" : paid > 0 ? "Partial" : "Unpaid";
  return {
    ...order,
    total_amount: total,
    paid_amount: paid,
    due_amount: due,
    payment_status: paymentStatus,
  };
}

/**
 * Saves orders array to persistent localStore and triggers global storage synchronization.
 */
export const saveOrders = (orders: Order[]): void => {
  const normalized = Array.isArray(orders) ? orders.map((o) => normalizeOrderPaymentFields(o)) : [];
  setLocalData(STORAGE_KEYS.ORDERS, normalized);
};

/**
 * Saves or updates a single order in localStore, stamping _modifiedAt and _unsynced protection.
 */
export function saveOrder(order: Order | (Partial<Order> & { id: string })): Order[] {
  const current = getOrders();
  const index = current.findIndex((o: Order) => String(o.id) === String(order.id));
  const existing = index >= 0 ? current[index] : null;
  const now = new Date().toISOString();
  const orderToSave: Order = normalizeOrderPaymentFields({
    ...(existing || {}),
    ...order,
    updated_at: now,
    _modifiedAt: Date.now(),
    _unsynced: order._unsynced !== undefined ? order._unsynced : (existing?._unsynced ?? true),
  } as Order);

  let updated: Order[];
  if (index >= 0) {
    updated = [...current];
    updated[index] = orderToSave;
  } else {
    updated = [orderToSave, ...current];
  }
  setLocalData(STORAGE_KEYS.ORDERS, updated);
  return updated;
}

/**
 * Marks a record's sync state in a specific storage key with a monotonic `_modifiedAt`
 * revision guard (SYNC-03) so an older completed background write can NEVER clear `_unsynced`
 * for a newer local edit.
 */
export function markRecordSyncState(
  storageKey: string,
  id: string,
  unsynced: boolean = false,
  expectedModifiedAt?: number,
): boolean {
  const list = getLocalData<any[]>(storageKey, []);
  if (!Array.isArray(list)) return false;
  let updatedAny = false;
  const next = list.map((item) => {
    if (!item || String(item.id) !== String(id)) return item;
    const currentMod = Number(item._modifiedAt || 0);
    // SYNC-03: Never let an older in-flight write clear `_unsynced` if a newer local edit superseded it
    if (
      unsynced === false &&
      typeof expectedModifiedAt === "number" &&
      expectedModifiedAt > 0 &&
      currentMod > expectedModifiedAt
    ) {
      return item;
    }
    updatedAny = true;
    if (unsynced) {
      return { ...item, _unsynced: true, is_offline: true, _modifiedAt: Math.max(currentMod, Date.now()) };
    }
    const { _lastSyncError: _e, _syncAttempts: _a, ...rest } = item;
    return {
      ...rest,
      _unsynced: false,
      is_offline: false,
      _modifiedAt: currentMod || expectedModifiedAt || Date.now(),
    };
  });
  if (!updatedAny) return false;
  return setLocalData(storageKey, next, null, true, false);
}

/**
 * Records a background Supabase write failure on a pending record without wiping newer edits (SYNC-03).
 */
export function recordBackgroundSyncFailure(
  storageKey: string,
  id: string,
  error: unknown,
  expectedModifiedAt?: number,
): void {
  const errMsg = String((error as any)?.message || error || "Background cloud write failed");
  console.warn(`[LocalStore] Background sync failed for ${storageKey}:${id}:`, errMsg);
  const list = getLocalData<any[]>(storageKey, []);
  if (!Array.isArray(list)) return;
  const nowIso = new Date().toISOString();
  let changed = false;
  const next = list.map((item) => {
    if (!item || String(item.id) !== String(id)) return item;
    const currentMod = Number(item._modifiedAt || 0);
    if (typeof expectedModifiedAt === "number" && expectedModifiedAt > 0 && currentMod > expectedModifiedAt) {
      return item;
    }
    changed = true;
    return {
      ...item,
      _unsynced: true,
      is_offline: true,
      _syncAttempts: (Number(item._syncAttempts) || 0) + 1,
      _lastSyncError: errMsg,
      _lastSyncAttemptAt: nowIso,
    };
  });
  if (changed) {
    setLocalData(storageKey, next, null, true, false);
  }
}

export const getNotifications = (): Notification[] => {
  try {
    const list = getLocalData<Notification[]>(STORAGE_KEYS.NOTIFICATIONS, []);
    return Array.isArray(list) ? (list as Notification[]) : [];
  } catch {
    return [];
  }
};

export const deleteNotification = (id: string, currentItems?: Notification[]): Notification[] => {
  const current = getNotifications();
  const source = (currentItems && currentItems.length > 0) ? currentItems : (current.length > 0 ? current : []);
  const items = source.filter((n: Notification) => String(n.id) !== String(id));
  setLocalData(STORAGE_KEYS.NOTIFICATIONS, items);
  saveDeletedId(STORAGE_KEYS.DELETED_NOTIFICATIONS, id);
  if (isValidUuid(id)) {
    supabase.from("notifications").delete().eq("id", id).then(undefined, (err) => {
      console.warn("Failed to delete notification remotely:", err);
    });
  }
  (items as any).success = true;
  return [...items];
};

export const getCollections = (): Collection[] => {
  try {
    const list = getLocalData<Collection[]>(STORAGE_KEYS.COLLECTIONS, []);
    return deduplicateCollections(Array.isArray(list) ? list : []);
  } catch {
    return [];
  }
};

/**
 * Saves collections array to persistent localStore and triggers global storage synchronization.
 */
export const saveCollections = (collections: Collection[]): void => {
  const deduped = deduplicateCollections(collections);
  setLocalData(STORAGE_KEYS.COLLECTIONS, deduped);
};

export const getVisits = (): Visit[] => {
  try {
    const list = getLocalData<Visit[]>(STORAGE_KEYS.VISITS, []);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

export const saveVisits = (visits: Visit[]): void => {
  setLocalData(STORAGE_KEYS.VISITS, visits);
};

/**
 * Saves or updates a single visit in localStore with unsynced protection.
 */
export function saveVisit(visit: Visit | (Partial<Visit> & { id: string })): Visit[] {
  const current = getVisits();
  const index = current.findIndex((v: Visit) => String(v.id) === String(visit.id));
  const existing = index >= 0 ? current[index] : null;
  const now = new Date().toISOString();
  const resolvedVisitId = isValidUuid(visit.id) ? visit.id : generateUuid();
  const visitToSave: Visit = {
    ...(existing || {}),
    ...visit,
    id: resolvedVisitId,
    created_at: existing?.created_at || visit.created_at || now,
    _modifiedAt: Date.now(),
    _unsynced: visit._unsynced !== undefined ? visit._unsynced : (existing?._unsynced ?? true),
  } as Visit;

  let updated: Visit[];
  if (index >= 0) {
    updated = [...current];
    updated[index] = visitToSave;
  } else {
    updated = [visitToSave, ...current];
  }
  setLocalData(STORAGE_KEYS.VISITS, updated);

  // Background cloud sync to Supabase visits table
  try {
    const cleanVisit = sanitizeVisitPayload(visitToSave, index < 0);
    if (cleanVisit.customer_id) {
      const writeModifiedAt = Number(visitToSave._modifiedAt || 0);
      void executeWithSchemaResilience("visits", cleanVisit, (p) =>
        supabase.from("visits").upsert(p)
      ).then((res) => {
        if (!res?.error && visitToSave.id) {
          markRecordSyncState(STORAGE_KEYS.VISITS, String(visitToSave.id), false, writeModifiedAt);
        } else if (res?.error && visitToSave.id) {
          recordBackgroundSyncFailure(STORAGE_KEYS.VISITS, String(visitToSave.id), res.error, writeModifiedAt);
        }
      }).catch((err) => {
        if (visitToSave.id) {
          recordBackgroundSyncFailure(STORAGE_KEYS.VISITS, String(visitToSave.id), err, writeModifiedAt);
        }
      });
    }
  } catch {
    // Non-critical
  }

  return updated;
}

export const getRoutePlan = (): any[] => {
  try {
    const list = getLocalData<any[]>(STORAGE_KEYS.ROUTE_PLAN, []) || getLocalData<any[]>(STORAGE_KEYS.ROUTE_VISITS, []);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

export const saveRoutePlan = (routes: any[]): void => {
  setLocalData(STORAGE_KEYS.ROUTE_PLAN, routes);
  if (Array.isArray(routes) && routes.length > 0) {
    try {
      const cleanRoutes = routes
        .filter((r) => r && isValidUuid(r.customer_id))
        .map((r) => sanitizeRoutePlanPayload(r));
      if (cleanRoutes.length > 0) {
        void Promise.resolve(
          supabase
            .from("route_plan")
            .upsert(cleanRoutes, { onConflict: "customer_id" }),
        ).then((res: any) => {
          if (res?.error) {
            console.warn("Route plan background sync error:", res.error.message);
          }
        }).catch(() => {});
      }
    } catch {
      // Non-critical
    }
  }
};

export const saveRouteVisits = saveRoutePlan;

/**
 * Saves a new or updated Collection record, automatically snapshotting
 * previous_due and remaining_due at the moment of payment (BUG-019).
 */
export const saveCollection = (
  collectionData: Partial<Collection> & { customer_id: string; amount: number }
): Collection => {
  const collections = getCollections();
  const customerId = collectionData.customer_id;
  const amt = r2(Number(collectionData.amount) || 0);

  let prevDueCalc = 0;
  if (collectionData.previous_due !== undefined && collectionData.previous_due !== null) {
    prevDueCalc = Number(collectionData.previous_due);
  } else if (collectionData.previousDue !== undefined && collectionData.previousDue !== null) {
    prevDueCalc = Number(collectionData.previousDue);
  } else if (customerId) {
    const details = getCustomerLedgerDetails(customerId);
    prevDueCalc = details.currentDue;
  }

  let remDueCalc = 0;
  if (collectionData.remaining_due !== undefined && collectionData.remaining_due !== null) {
    remDueCalc = Number(collectionData.remaining_due);
  } else if (collectionData.remainingDue !== undefined && collectionData.remainingDue !== null) {
    remDueCalc = Number(collectionData.remainingDue);
  } else {
    remDueCalc = Math.max(0, r2(prevDueCalc - amt));
  }

  const colId = isValidUuid(collectionData.id) ? collectionData.id! : generateUuid();
  const colNumber = collectionData.collection_number || generateCollectionNumber(collections);
  const now = new Date().toISOString();

  const isExisting = collections.some((c) => c.id === colId);
  const existingCol = collections.find((c) => c.id === colId);

  const record: Collection = {
    ...collectionData,
    id: colId,
    collection_number: colNumber,
    customer_id: customerId,
    order_id: collectionData.order_id ?? null,
    amount: amt,
    payment_method: collectionData.payment_method || "Cash",
    collection_date: collectionData.collection_date || now,
    collected_by: collectionData.collected_by ?? null,
    notes: collectionData.notes ?? null,
    previous_due: prevDueCalc,
    remaining_due: remDueCalc,
    previousDue: prevDueCalc,
    remainingDue: remDueCalc,
    created_at: collectionData.created_at || now,
    updated_at: now,
    _modifiedAt: Date.now(),
    _unsynced: collectionData._unsynced !== undefined ? collectionData._unsynced : (existingCol?._unsynced ?? true),
  };

  const updatedList = isExisting
    ? collections.map((c) => (c.id === colId ? record : c))
    : deduplicateCollections([record, ...collections]);

  setLocalData(STORAGE_KEYS.COLLECTIONS, updatedList);
  if (customerId) {
    recalculateCustomerLedger(customerId, undefined, updatedList, { persist: true });
  }

  // Background cloud sync to Supabase collections table
  // Uses primary key `id` conflict resolution with fallback lookup by `collection_number`
  // so PostgreSQL never throws 42P10 ("no unique or exclusion constraint matching the ON CONFLICT specification").
  try {
    const cleanCol = sanitizeCollectionPayload(record, !isExisting);
    if (cleanCol.customer_id && Number(cleanCol.amount) > 0) {
      const writeModifiedAt = Number(record._modifiedAt || 0);
      executeWithSchemaResilience("collections", cleanCol, async (p) => {
        const res = await supabase.from("collections").upsert(p, { onConflict: "id" });
        if (
          res.error &&
          (res.error.code === "23505" ||
            res.error.code === "42P10" ||
            String(res.error.message || "").toLowerCase().includes("duplicate") ||
            String(res.error.message || "").toLowerCase().includes("no unique or exclusion constraint"))
        ) {
          const { data: existingRow } = await supabase
            .from("collections")
            .select("id")
            .eq("collection_number", p.collection_number)
            .maybeSingle();
          if (existingRow?.id) {
            return supabase.from("collections").update({ ...p, id: existingRow.id }).eq("id", existingRow.id);
          }
          return supabase.from("collections").insert(p);
        }
        return res;
      }).then((res) => {
        if (!res?.error && record.id) {
          markRecordSyncState(STORAGE_KEYS.COLLECTIONS, String(record.id), false, writeModifiedAt);
        } else if (res?.error && record.id) {
          recordBackgroundSyncFailure(STORAGE_KEYS.COLLECTIONS, String(record.id), res.error, writeModifiedAt);
        }
      }).catch((err) => {
        if (record.id) {
          recordBackgroundSyncFailure(STORAGE_KEYS.COLLECTIONS, String(record.id), err, writeModifiedAt);
        }
      });
    }
  } catch {
    // Non-critical
  }

  return record;
};

export const deleteCollection = (id: string, currentItems?: Collection[]): Collection[] => {
  const current = getCollections();
  const source = (currentItems && currentItems.length > 0) ? currentItems : (current.length > 0 ? current : []);
  const targetCol = current.find((c: Collection) => String(c.id) === String(id)) || source.find((c: Collection) => String(c.id) === String(id));
  const items = source.filter((c: Collection) => String(c.id) !== String(id));
  setLocalData(STORAGE_KEYS.COLLECTIONS, items);
  saveDeletedId(STORAGE_KEYS.DELETED_COLLECTIONS, id);
  if (isValidUuid(id)) {
    supabase.from("collections").delete().eq("id", id).then(undefined, (err) => {
      console.warn("Failed to delete collection remotely:", err);
    });
  } else if (targetCol?.collection_number) {
    supabase.from("collections").delete().eq("collection_number", targetCol.collection_number).then(undefined, () => {});
  }
  if (targetCol?.customer_id) {
    recalculateCustomerLedger(targetCol.customer_id, undefined, items, { persist: true });
  }
  (items as any).success = true;
  return [...items];
};

/**
 * Awaited, Supabase-verified Collection deletion (DEL-01).
 * Confirms remote DB deletion via `.select("id")` BEFORE mutating local state or parent order totals.
 */
export async function deleteCollectionVerified(
  id: string,
  currentItems?: Collection[],
): Promise<{
  success: boolean;
  collections: Collection[];
  target?: Collection;
  rpcHandledBalances?: boolean;
  rpcResult?: any;
  error?: string;
}> {
  const current = getCollections();
  const source = currentItems && currentItems.length > 0 ? currentItems : current;
  const targetCol =
    source.find((c: Collection) => String(c.id) === String(id)) ||
    current.find((c: Collection) => String(c.id) === String(id));

  let rpcHandledBalances = false;
  let rpcResult: any = null;
  markDeleteInFlight("collections", id);
  try {
    if (isValidUuid(id)) {
      const { data: rpcData, error: rpcErr } = await supabase.rpc("delete_collection_atomic", {
        p_collection_id: id,
      });
      if (!rpcErr) {
        rpcHandledBalances = true;
        rpcResult = rpcData;
      } else if (!isRpcMissingError(rpcErr)) {
        return { success: false, collections: [...source], error: rpcErr.message || "Database delete failed" };
      }

      if (!rpcHandledBalances) {
        const { data: deletedRows, error } = await supabase
          .from("collections")
          .delete()
          .eq("id", id)
          .select("id");

        if (error) {
          return { success: false, collections: [...source], error: `Database delete failed: ${error.message}` };
        }
        if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
          const { data: stillExists, error: chkErr } = await supabase
            .from("collections")
            .select("id")
            .eq("id", id)
            .maybeSingle();
          if (chkErr) {
            return { success: false, collections: [...source], error: `Could not verify collection deletion: ${chkErr.message}` };
          }
          if (stillExists) {
            return {
              success: false,
              collections: [...source],
              error: "Delete blocked by database permissions (0 rows deleted on collections). Check RLS DELETE policy.",
            };
          }
        }
      }
    } else if (targetCol?.collection_number) {
      const { error } = await supabase
        .from("collections")
        .delete()
        .eq("collection_number", targetCol.collection_number);
      if (error) {
        return { success: false, collections: [...source], error: `Database delete failed: ${error.message}` };
      }
    }

    saveDeletedId(STORAGE_KEYS.DELETED_COLLECTIONS, id);
    const remaining = source.filter((c: Collection) => String(c.id) !== String(id));
    setLocalData(STORAGE_KEYS.COLLECTIONS, remaining);

    // PAY-08: Restore linked order paid_amount, due_amount, and payment_status immediately
    const linkedOrderId = String(rpcResult?.order_id || targetCol?.order_id || "").trim();
    if (linkedOrderId) {
      const localOrders = getOrders();
      const targetOrdIdx = localOrders.findIndex((o: any) => String(o.id) === linkedOrderId);
      if (targetOrdIdx >= 0) {
        const ord = localOrders[targetOrdIdx];
        const ordTotal = Math.max(0, r2(Number(ord.total_amount || 0)));
        let nextPaid: number;
        let nextDue: number;
        let nextPayStatus: "Paid" | "Partial" | "Unpaid";

        if (rpcHandledBalances && rpcResult?.order_paid_amount != null && rpcResult?.order_due_amount != null) {
          nextPaid = Math.max(0, r2(Number(rpcResult.order_paid_amount)));
          nextDue = Math.max(0, r2(Number(rpcResult.order_due_amount)));
          nextPayStatus =
            rpcResult.order_payment_status === "Paid" || rpcResult.order_payment_status === "Partial" || rpcResult.order_payment_status === "Unpaid"
              ? rpcResult.order_payment_status
              : nextDue <= 0.01 && ordTotal > 0
              ? "Paid"
              : nextPaid > 0
              ? "Partial"
              : "Unpaid";
        } else {
          const remainingLinkedSum = r2(
            remaining
              .filter((c: any) => String(c.order_id || "").trim() === linkedOrderId)
              .reduce((s: number, c: any) => s + Number(c.amount || 0) + getEffectiveSettlementDiscount(c), 0)
          );
          const colReversal = Number(targetCol?.amount || 0) + getEffectiveSettlementDiscount(targetCol);
          nextPaid = Math.max(0, Math.min(ordTotal, r2(Math.min(remainingLinkedSum, Math.max(0, Number(ord.paid_amount || 0) - colReversal)))));
          if (remainingLinkedSum > nextPaid) {
            nextPaid = Math.min(ordTotal, remainingLinkedSum);
          }
          nextDue = Math.max(0, r2(ordTotal - nextPaid));
          nextPayStatus = nextDue <= 0.01 && ordTotal > 0 ? "Paid" : nextPaid > 0 ? "Partial" : "Unpaid";
        }

        const updatedOrders = [...localOrders];
        updatedOrders[targetOrdIdx] = normalizeOrderPaymentFields({
          ...ord,
          paid_amount: nextPaid,
          due_amount: nextDue,
          payment_status: nextPayStatus,
          updated_at: new Date().toISOString(),
        });
        setLocalData(STORAGE_KEYS.ORDERS, updatedOrders);
      }
    }

    const affectedCustomerId = rpcResult?.customer_id || targetCol?.customer_id;
    if (affectedCustomerId) {
      if (rpcHandledBalances && rpcResult?.customer_signed_due != null) {
        applyAuthoritativeCustomerBalance(affectedCustomerId, rpcResult.customer_signed_due, { dispatch: false });
      } else if (!rpcHandledBalances) {
        recalculateCustomerLedger(affectedCustomerId, undefined, remaining, { persist: true });
      }
    }
    dispatchGlobalStateUpdate({ customerId: affectedCustomerId, type: "collection_deleted" });

    return { success: true, collections: [...remaining], target: targetCol, rpcHandledBalances, rpcResult };
  } finally {
    clearDeleteInFlight("collections", id);
  }
}

/**
 * CRIT-002 / DEL-08: Voids and removes upfront collections strictly linked to a cancelled order.
 * Uses exact order_id / reference / word-boundary token matching (never loose substring matching)
 * and awaits confirmed Supabase deletion.
 */
export async function voidOrderCollectionsVerified(
  orderId: string,
  orderNumber?: string,
): Promise<{ success: boolean; voidedCount: number; voidedAmount: number; collections: Collection[]; error?: string }> {
  if (!orderId) {
    return { success: true, voidedCount: 0, voidedAmount: 0, collections: getCollections() };
  }

  const allCols = getCollections();
  const linked = allCols.filter((c: any) => {
    if (!c) return false;
    const cOrdId = String(c.order_id || c.orderId || "").trim();
    if (cOrdId && cOrdId === String(orderId).trim()) return true;
    if (
      orderNumber &&
      c.reference &&
      String(c.reference).trim().toUpperCase() === String(orderNumber).trim().toUpperCase()
    ) {
      return true;
    }
    if (orderNumber && matchesExactReferenceToken(c.notes, orderNumber)) return true;
    return false;
  });

  // Delete from Supabase first (by order_id FK and by explicit valid linked collection UUIDs)
  const validLinkedIds = linked.map((c) => String(c.id)).filter(isValidUuid);
  if (isValidUuid(orderId)) {
    const { error: byOrdErr } = await supabase
      .from("collections")
      .delete()
      .eq("order_id", orderId)
      .select("id");
    if (byOrdErr) {
      return {
        success: false,
        voidedCount: 0,
        voidedAmount: 0,
        collections: allCols,
        error: `Failed to void linked collections in database: ${byOrdErr.message}`,
      };
    }
  }
  if (validLinkedIds.length > 0) {
    const { error: byIdsErr } = await supabase
      .from("collections")
      .delete()
      .in("id", validLinkedIds)
      .select("id");
    if (byIdsErr) {
      return {
        success: false,
        voidedCount: 0,
        voidedAmount: 0,
        collections: allCols,
        error: `Failed to void linked collections in database: ${byIdsErr.message}`,
      };
    }
  }

  if (linked.length === 0) {
    return { success: true, voidedCount: 0, voidedAmount: 0, collections: allCols };
  }

  const linkedIds = new Set(linked.map((c) => String(c.id)));
  const remaining = allCols.filter((c) => !linkedIds.has(String(c.id)));
  saveCollections(remaining);

  linked.forEach((c) => {
    if (c.id) saveDeletedId(STORAGE_KEYS.DELETED_COLLECTIONS, String(c.id));
  });

  const voidedAmount = r2(linked.reduce((sum, c) => sum + Number(c.amount || 0), 0));
  dispatchGlobalStateUpdate({ orderId, type: "collection_voided" });

  return {
    success: true,
    voidedCount: linked.length,
    voidedAmount,
    collections: remaining,
  };
}

export function voidOrderCollections(
  orderId: string,
  orderNumber?: string
): { voidedCount: number; voidedAmount: number; collections: Collection[] } {
  if (!orderId) return { voidedCount: 0, voidedAmount: 0, collections: getCollections() };

  const allCols = getCollections();
  const linked = allCols.filter((c: any) => {
    if (!c) return false;
    const cOrdId = String(c.order_id || c.orderId || "").trim();
    if (cOrdId && cOrdId === String(orderId).trim()) return true;
    if (orderNumber && c.reference && String(c.reference).trim().toUpperCase() === String(orderNumber).trim().toUpperCase()) return true;
    if (orderNumber && matchesExactReferenceToken(c.notes, orderNumber)) return true;
    return false;
  });

  if (linked.length === 0) {
    return { voidedCount: 0, voidedAmount: 0, collections: allCols };
  }

  const linkedIds = new Set(linked.map((c) => String(c.id)));
  const remaining = allCols.filter((c) => !linkedIds.has(String(c.id)));
  saveCollections(remaining);

  // Tombstone each voided collection so remote sync will not bring it back
  linked.forEach((c) => {
    if (c.id) saveDeletedId(STORAGE_KEYS.DELETED_COLLECTIONS, String(c.id));
  });

  const validLinkedIds = linked.map((c) => String(c.id)).filter(isValidUuid);
  if (isValidUuid(orderId)) {
    supabase.from("collections").delete().eq("order_id", orderId).then(undefined, (err) => console.warn("Notice deleting linked collections remotely:", err));
  }
  if (validLinkedIds.length > 0) {
    supabase.from("collections").delete().in("id", validLinkedIds).then(undefined, () => {});
  }

  const voidedAmount = r2(linked.reduce((sum, c) => sum + Number(c.amount || 0), 0));
  dispatchGlobalStateUpdate({ orderId, type: "collection_voided" });

  return {
    voidedCount: linked.length,
    voidedAmount,
    collections: remaining,
  };
}

export const deleteOrder = (id: string, currentItems?: any[]): any[] & { success: boolean; error?: string } => {
  const current = getOrders();
  const targetOrder = current.find((o) => String(o.id) === String(id)) || (currentItems ? currentItems.find((o: any) => String(o.id) === String(id)) : undefined);
  const orderNumber = targetOrder?.order_number || id;
  const paidAmount = Number(targetOrder?.paid_amount ?? (targetOrder as any)?.paidAmount ?? 0);
  const collections = getCollections();
  const hasLinkedCollection = collections.some(
    (c: any) =>
      String(c.order_id) === String(id) ||
      (targetOrder?.order_number && String(c.reference) === String(targetOrder.order_number))
  );

  const isCancelled = targetOrder?.status === "Cancelled";

  if (!isCancelled && (paidAmount > 0 || hasLinkedCollection)) {
    const errorMsg = `Cannot delete order ${orderNumber} because it has recorded payments. Please void/refund the linked payment first or change status to Cancelled.`;
    const res: any = [...(currentItems && currentItems.length > 0 ? currentItems : current)];
    res.success = false;
    res.error = errorMsg;
    return res;
  }

  // If order was cancelled and has linked collections, internalDeleteOrder unlinks them
  // (order_id = null) so they convert cleanly into Customer Advance Credit Balance.
  const result = internalDeleteOrder(id, currentItems);
  if (result.success !== false) {
    if (targetOrder?.customer_id) {
      recalculateCustomerLedger(targetOrder.customer_id, result, undefined, { persist: true });
    }
    dispatchGlobalStateUpdate({ customerId: targetOrder?.customer_id, type: "order_deleted" });
  }
  return result;
};

export const adjustCustomerDue = (customerId: string, _deltaAmount?: number): void => {
  recalculateCustomerLedger(customerId, undefined, undefined, { persist: true });
};

export const getExpenses = (): Expense[] => {
  try {
    const list = getLocalData<Expense[]>(STORAGE_KEYS.EXPENSES, []);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

export const saveExpenses = (expenses: Expense[]): void => {
  setLocalData(STORAGE_KEYS.EXPENSES, expenses);
};

/**
 * Saves or updates a single expense in localStore with unsynced protection.
 */
export function saveExpense(expense: Expense | (Partial<Expense> & { id: string })): Expense[] {
  const current = getExpenses();
  const index = current.findIndex((e: Expense) => String(e.id) === String(expense.id));
  const existing = index >= 0 ? current[index] : null;
  const now = new Date().toISOString();
  const resolvedExpId = isValidUuid(expense.id) ? expense.id : generateUuid();
  const expenseToSave: Expense = {
    ...(existing || {}),
    ...expense,
    id: resolvedExpId,
    created_at: existing?.created_at || expense.created_at || now,
    _modifiedAt: Date.now(),
    _unsynced: expense._unsynced !== undefined ? expense._unsynced : (existing?._unsynced ?? true),
  } as Expense;

  let updated: Expense[];
  if (index >= 0) {
    updated = [...current];
    updated[index] = expenseToSave;
  } else {
    updated = [expenseToSave, ...current];
  }
  setLocalData(STORAGE_KEYS.EXPENSES, updated);

  // Background cloud sync to Supabase expenses table
  try {
    const cleanExp = sanitizeExpensePayload(expenseToSave, index < 0);
    if (cleanExp.category && Number(cleanExp.amount) > 0) {
      const writeModifiedAt = Number(expenseToSave._modifiedAt || 0);
      void executeWithSchemaResilience("expenses", cleanExp, (p) =>
        supabase.from("expenses").upsert(p, { onConflict: "id" })
      ).then((res) => {
        if (!res?.error && expenseToSave.id) {
          markRecordSyncState(STORAGE_KEYS.EXPENSES, String(expenseToSave.id), false, writeModifiedAt);
        } else if (res?.error && expenseToSave.id) {
          recordBackgroundSyncFailure(STORAGE_KEYS.EXPENSES, String(expenseToSave.id), res.error, writeModifiedAt);
        }
      }).catch((err) => {
        if (expenseToSave.id) {
          recordBackgroundSyncFailure(STORAGE_KEYS.EXPENSES, String(expenseToSave.id), err, writeModifiedAt);
        }
      });
    }
  } catch {
    // Non-critical
  }

  return updated;
}

export const deleteExpense = (id: string, currentItems?: Expense[]): Expense[] => {
  const current = getExpenses();
  const source = (currentItems && currentItems.length > 0) ? currentItems : (current.length > 0 ? current : []);
  const targetExp = current.find((e: Expense) => String(e.id) === String(id)) || source.find((e: Expense) => String(e.id) === String(id));
  const items = source.filter((e: Expense) => String(e.id) !== String(id));
  setLocalData(STORAGE_KEYS.EXPENSES, items);
  saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, id);

  // DEL-07: If deleting a "Supplier Payment" expense, tombstone its voucher reference and linked payment marker
  // so syncSupplierPaymentsToExpenses() will never immediately resurrect it with a new UUID.
  if (targetExp && (targetExp.category === "Supplier Payment" || String(targetExp.description || "").includes("Supplier Payment"))) {
    const desc = String(targetExp.description || "");
    const voucherMatch = desc.match(/\((PAY-[A-Z0-9-]+|DN-[A-Z0-9-]+)\)/i);
    if (voucherMatch && voucherMatch[1]) {
      const refUpper = voucherMatch[1].trim().toUpperCase();
      saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, `sp-ref:${refUpper}`);
      const allPayments = getLocalData<SupplierPayment[]>(STORAGE_KEYS.SUPPLIER_PAYMENTS, []);
      allPayments.forEach((sp) => {
        const spRef = String(sp.payment_number || sp.reference_no || "").trim().toUpperCase();
        if (spRef && spRef === refUpper && sp.id) {
          saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, `exp-spay-${sp.id}`);
        }
      });
    }
  }

  if (isValidUuid(id)) {
    supabase.from("expenses").delete().eq("id", id).then(undefined, (err) => {
      console.warn("Failed to delete expense remotely:", err);
    });
  }
  (items as any).success = true;
  return [...items];
};

/**
 * Awaited, Supabase-verified Expense deletion (DEL-07 / DEL-11).
 * Confirms remote DB deletion via `.select("id")` before removing locally.
 */
export async function deleteExpenseVerified(
  id: string,
  currentItems?: Expense[],
): Promise<{ success: boolean; expenses: Expense[]; error?: string }> {
  const current = getExpenses();
  const source = currentItems && currentItems.length > 0 ? currentItems : current;
  const targetExp = current.find((e: Expense) => String(e.id) === String(id)) || source.find((e: Expense) => String(e.id) === String(id));

  markDeleteInFlight("expenses", id);
  try {
    if (isValidUuid(id)) {
      const { data: deletedRows, error } = await supabase
        .from("expenses")
        .delete()
        .eq("id", id)
        .select("id");

      if (error) {
        return { success: false, expenses: [...source], error: `Database delete failed: ${error.message}` };
      }
      if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
        const { data: stillExists, error: chkErr } = await supabase
          .from("expenses")
          .select("id")
          .eq("id", id)
          .maybeSingle();
        if (chkErr) {
          return { success: false, expenses: [...source], error: `Failed to verify expense delete: ${chkErr.message}` };
        }
        if (stillExists) {
          return {
            success: false,
            expenses: [...source],
            error: "Delete blocked by database permissions (0 rows deleted on expenses). Check your RLS policy.",
          };
        }
      }
    }

    // Confirmed in DB: save tombstones & update local state directly (do NOT re-trigger duplicate DB delete!)
    saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, id);
    if (targetExp && (targetExp.category === "Supplier Payment" || String(targetExp.description || "").includes("Supplier Payment"))) {
      const desc = String(targetExp.description || "");
      const voucherMatch = desc.match(/\((PAY-[A-Z0-9-]+|DN-[A-Z0-9-]+)\)/i);
      if (voucherMatch && voucherMatch[1]) {
        const refUpper = voucherMatch[1].trim().toUpperCase();
        saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, `sp-ref:${refUpper}`);
      }
    }
    const remaining = source.filter((e: Expense) => String(e.id) !== String(id));
    setLocalData(STORAGE_KEYS.EXPENSES, remaining);
    return { success: true, expenses: [...remaining] };
  } finally {
    clearDeleteInFlight("expenses", id);
  }
}

export const clearReadNotifications = (currentItems?: Notification[]): Notification[] => {
  const current = getNotifications();
  const source = (currentItems && currentItems.length > 0) ? currentItems : (current.length > 0 ? current : []);
  const readItems = source.filter((n: Notification) => n.is_read);
  readItems.forEach((n: Notification) => saveDeletedId(STORAGE_KEYS.DELETED_NOTIFICATIONS, n.id));
  const remaining = source.filter((n: Notification) => !n.is_read);
  setLocalData(STORAGE_KEYS.NOTIFICATIONS, remaining);
  const validReadIds = readItems.map((n: Notification) => n.id).filter(isValidUuid);
  if (validReadIds.length > 0) {
    supabase.from("notifications").delete().in("id", validReadIds).then(undefined, (err) => {
      console.warn("Failed to clear read notifications remotely:", err);
    });
  }
  (remaining as any).success = true;
  return [...remaining];
};

/**
 * Standardized purchase price / supplier purchase cost per product unit across inventory and reports.
 * Prioritizes actual company purchase cost (purchase_cost, distributor_price, purchase_price) over selling DP rate.
 */
export function getProductPurchasePrice(p: any): number {
  if (!p) return 0;

  // 1. Explicit purchase_cost property
  if (p.purchase_cost !== undefined && p.purchase_cost !== null && !isNaN(Number(p.purchase_cost)) && Number(p.purchase_cost) > 0) {
    return Number(p.purchase_cost);
  }
  if (p.purchaseCost !== undefined && p.purchaseCost !== null && !isNaN(Number(p.purchaseCost)) && Number(p.purchaseCost) > 0) {
    return Number(p.purchaseCost);
  }

  // 2. Company Purchase Price / Cost (distributor_price in HAMKO schema)
  if (p.distributor_price !== undefined && p.distributor_price !== null && !isNaN(Number(p.distributor_price)) && Number(p.distributor_price) > 0) {
    return Number(p.distributor_price);
  }
  if (p.distributorPrice !== undefined && p.distributorPrice !== null && !isNaN(Number(p.distributorPrice)) && Number(p.distributorPrice) > 0) {
    return Number(p.distributorPrice);
  }

  // 3. purchase_price property
  if (p.purchase_price !== undefined && p.purchase_price !== null && !isNaN(Number(p.purchase_price)) && Number(p.purchase_price) > 0) {
    return Number(p.purchase_price);
  }
  if (p.purchasePrice !== undefined && p.purchasePrice !== null && !isNaN(Number(p.purchasePrice)) && Number(p.purchasePrice) > 0) {
    return Number(p.purchasePrice);
  }

  // 4. cost_price property
  if (p.cost_price !== undefined && p.cost_price !== null && !isNaN(Number(p.cost_price)) && Number(p.cost_price) > 0) {
    return Number(p.cost_price);
  }
  if (p.costPrice !== undefined && p.costPrice !== null && !isNaN(Number(p.costPrice)) && Number(p.costPrice) > 0) {
    return Number(p.costPrice);
  }

  // 5. buying_price / unit_cost / tp_price / trade_price / purchase_rate
  const otherCost = [
    p.buying_price,
    p.buyingPrice,
    p.unit_cost,
    p.unitCost,
    p.tp_price,
    p.tpPrice,
    p.trade_price,
    p.tradePrice,
    p.purchase_rate,
    p.purchaseRate,
  ].find((v) => v !== undefined && v !== null && !isNaN(Number(v)) && Number(v) > 0);

  if (otherCost !== undefined) {
    return Number(otherCost);
  }

  // CRITICAL SAFEGUARD (BUG-003):
  // NEVER fall back to customer-facing selling prices (unit_price, dealer_price, selling_price, dp_price).
  // If procurement cost is missing, return 0 to prevent distorting gross profit margins or inflating COGS to 100% of revenue.
  return 0;
}

/**
 * Standardized live inventory valuation across Inventory Page, Reports Page, and Balance Sheet:
 * SUM(quantity * purchase_cost)
 */
export function calculateInventoryStockValue(products: any[]): number {
  if (!Array.isArray(products) || products.length === 0) return 0;
  return r2(
    products.reduce((sum, p) => {
      const qty = Math.max(0, Number(p.stock_quantity ?? (p as any).stock ?? 0));
      const cost = getProductPurchasePrice(p);
      return sum + r2(qty * cost);
    }, 0)
  );
}

/**
 * Resolves the unit purchasing / buying cost of an order line item.
 * Checks item's direct cost fields first, then attached product, then matched product from catalogue.
 * Strict safeguard: NEVER falls back to customer-facing selling price (unit_price or dealer_price).
 */
export function getItemPurchaseCost(item: any, productMap?: Map<string, any>): number {
  if (!item) return 0;

  // 1. Direct explicit procurement / buying / cost fields on the item itself
  const direct = [
    item.purchase_cost,
    item.purchaseCost,
    item.distributor_price,
    item.distributorPrice,
    item.purchase_price,
    item.purchasePrice,
    item.cost_price,
    item.costPrice,
    item.buying_price,
    item.buyingPrice,
    item.unit_cost,
    item.unitCost,
    item.tp_price,
    item.trade_price,
    item.purchase_rate,
  ].find((v) => v !== undefined && v !== null && !isNaN(Number(v)) && Number(v) > 0);

  if (direct !== undefined) {
    return Number(direct);
  }

  // 2. Attached product object on the item
  if (item.product) {
    const prodCost = getProductPurchasePrice(item.product);
    if (prodCost > 0) return prodCost;
  }

  // 3. Lookup in productMap by product_id or id or sku or name
  const prodId = String(item.product_id || item.productId || item.id || "");
  const sku = item.sku_code || item.sku;
  const name = item.name || item.product_name;

  if (productMap) {
    const prod =
      (prodId && productMap.get(prodId)) ||
      (sku && productMap.get(String(sku).toLowerCase())) ||
      (name && productMap.get(String(name).trim().toLowerCase()));

    if (prod) {
      const prodCost = getProductPurchasePrice(prod);
      if (prodCost > 0) return prodCost;
    }
  }

  // 4. Fallback lookup from central product catalog if not found in productMap
  try {
    const catalog = getProducts();
    if (Array.isArray(catalog) && catalog.length > 0) {
      const matched = catalog.find((p: any) =>
        (prodId && String(p.id) === prodId) ||
        (sku && p.sku_code && String(p.sku_code).toLowerCase() === String(sku).toLowerCase()) ||
        (name && p.name && String(p.name).trim().toLowerCase() === String(name).trim().toLowerCase())
      );
      if (matched) {
        const prodCost = getProductPurchasePrice(matched);
        if (prodCost > 0) return prodCost;
      }
    }
  } catch {
    // Storage access safeguard
  }

  // 5. CRITICAL SAFEGUARD (BUG-003):
  // If procurement cost is genuinely unrecorded/0, return 0.
  // NEVER fall back to customer-facing selling prices (item.dealer_price, item.unit_price, etc.)
  // which falsely equates COGS to revenue and reports ৳0 gross margin.
  return 0;
}

/**
 * Calculates dynamic Cost of Goods Sold (COGS) for a list of sales orders:
 * SUM(item.quantity * item.unitCost) across all non-cancelled orders.
 */
export function calculateOrdersCogs(
  ordersList: any[],
  productsList?: any[]
): { totalCogs: number; totalItemsSold: number } {
  if (!Array.isArray(ordersList) || ordersList.length === 0) {
    return { totalCogs: 0, totalItemsSold: 0 };
  }

  const productMap = new Map<string, any>();
  const prods = Array.isArray(productsList) && productsList.length > 0 ? productsList : getProducts();
  if (Array.isArray(prods)) {
    prods.forEach((p) => {
      if (p.id) productMap.set(String(p.id), p);
      if (p.sku_code) productMap.set(String(p.sku_code).toLowerCase(), p);
      if (p.name) productMap.set(String(p.name).trim().toLowerCase(), p);
    });
  }

  let totalCogs = 0;
  let totalItemsSold = 0;

  ordersList.forEach((order) => {
    if (!order || isExcludedOrderStatus(order.status)) return;

    const rawItems = (Array.isArray(order.order_items) && order.order_items.length > 0)
      ? order.order_items
      : (Array.isArray(order.items) && order.items.length > 0)
      ? order.items
      : [];
    const items = deduplicateOrderItems(rawItems);

    items.forEach((item: any) => {
      const qty = Math.max(0, Number(item.quantity || 0));
      if (qty <= 0) return;
      totalItemsSold += qty;
      const unitCost = getItemPurchaseCost(item, productMap);
      totalCogs += qty * unitCost;
    });
  });

  return {
    totalCogs: r2(totalCogs),
    totalItemsSold,
  };
}

/**
 * Deduplicates orders by ID and order_number, excluding deleted orders.
 * By default, excludes 'Draft', 'Cancelled', and 'Rejected' orders for revenue and ledger consistency (CRIT-001 / RPT-01).
 */
export function deduplicateOrders(
  orders: any[],
  options?: { excludeDrafts?: boolean; excludeCancelled?: boolean }
): any[] {
  if (!Array.isArray(orders)) return [];
  const deletedOrderIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
  const seenIds = new Set<string>();
  const seenNumbers = new Set<string>();
  const result: any[] = [];

  const shouldExcludeDrafts = options?.excludeDrafts !== false; // default true
  const shouldExcludeCancelled = options?.excludeCancelled !== false; // default true

  for (const o of orders) {
    if (!o || deletedOrderIds.has(o.id)) continue;
    const st = String(o.status || "").trim().toLowerCase();
    if (
      shouldExcludeCancelled &&
      (st === "cancelled" || st === "canceled" || st === "rejected" || st === "void" || st === "voided")
    ) {
      continue;
    }
    if (shouldExcludeDrafts && st === "draft") continue;

    const oId = o.id ? String(o.id).trim() : "";
    const oNum = o.order_number ? String(o.order_number).trim().toUpperCase() : "";
    if (oId && seenIds.has(oId)) continue;
    if (oNum && seenNumbers.has(oNum)) continue;

    if (oId) seenIds.add(oId);
    if (oNum) seenNumbers.add(oNum);
    result.push(o);
  }

  return result;
}

/**
 * Calculates total recognized sales revenue across non-cancelled, non-draft deduplicated orders (CRIT-001).
 */
export function calculateTotalRevenue(orders: any[]): number {
  if (!Array.isArray(orders)) return 0;
  const validOrders = deduplicateOrders(orders, { excludeDrafts: true, excludeCancelled: true });
  return r2(
    validOrders.reduce((s: number, o: any) => s + Number(o.total_amount || 0), 0)
  );
}

/**
 * Calculates monthly sales revenue for non-cancelled, non-draft deduplicated orders using Asia/Dhaka dates (RPT-02).
 */
export function calculateMonthlySales(orders: any[], monthPrefix?: string): number {
  if (!Array.isArray(orders)) return 0;
  const prefix = monthPrefix || getDhakaTodayDateKey().slice(0, 7);
  const validOrders = deduplicateOrders(orders, { excludeDrafts: true, excludeCancelled: true });
  return r2(
    validOrders
      .filter((o: any) => getDhakaDateKey(o.order_date || o.created_at).slice(0, 7) === prefix)
      .reduce((s: number, o: any) => s + Number(o.total_amount || 0), 0)
  );
}

/**
 * Calculates daily sales revenue for non-cancelled, non-draft deduplicated orders using Asia/Dhaka dates (RPT-02).
 */
export function calculateDailySales(orders: any[], dateStr?: string): number {
  if (!Array.isArray(orders)) return 0;
  const target = dateStr || getDhakaTodayDateKey();
  const validOrders = deduplicateOrders(orders, { excludeDrafts: true, excludeCancelled: true });
  return r2(
    validOrders
      .filter((o: any) => getDhakaDateKey(o.order_date || o.created_at) === target)
      .reduce((s: number, o: any) => s + Number(o.total_amount || 0), 0)
  );
}

/**
 * BUG-020: Calculates dynamic sales return amount for an order.
 * Inspects explicit return amounts, credit notes, return flags, negative quantities, or return status.
 */
export function getOrderReturnedAmount(order: any): number {
  if (!order) return 0;
  let returned = 0;

  // 1. Explicit return / credit note fields on order
  if (order.return_amount) returned += Number(order.return_amount) || 0;
  if (order.returned_amount) returned += Number(order.returned_amount) || 0;
  if (order.credit_note_amount) returned += Number(order.credit_note_amount) || 0;

  // 2. Order items with return flags or negative quantities
  const items = order.order_items || order.items || [];
  if (Array.isArray(items)) {
    items.forEach((it: any) => {
      if (it.return_quantity && Number(it.return_quantity) > 0) {
        const uPrice = Number(it.unit_price) || 0;
        const disc = Number(it.discount) || 0;
        returned += Math.max(0, (uPrice - disc) * Number(it.return_quantity));
      } else if (it.is_return || (it.notes && it.notes.toLowerCase().includes("return"))) {
        returned += Math.abs(Number(it.subtotal) || 0);
      } else if (Number(it.quantity) < 0) {
        returned += Math.abs(Number(it.subtotal) || 0);
      }
    });
  }

  // 3. Order status is explicitly "Returned" or "Sales Return"
  const st = String(order.status || "").toLowerCase().trim();
  if (st === "returned" || st === "sales return") {
    returned = Math.max(returned, Number(order.total_amount || 0));
  }

  return r2(returned);
}

export interface OfficerCommissionDetail {
  officerId: string;
  officerName: string;
  deliveredOrdersCount: number;
  grossDeliveredSales: number;
  returnedSales: number;
  cancelledInvoicesCount: number;
  cancelledSales: number;
  netSales: number; // Gross Delivered Sales - Product Returns
  commissionRate: number; // e.g. 0.02 (2%)
  commissionAmount: number; // netSales * commissionRate
}

/**
 * BUG-020: Calculates Net Sales and Commission / Incentive per Sales Officer:
 * Net Sales = Gross Delivered Sales - Product Returns (Sales Returns) - Cancelled Invoices
 * Excludes cancelled orders from gross delivered sales and deducts all return items dynamically.
 */
export function calculateOfficerCommissions(
  ordersList: any[],
  officersList?: any[],
  options?: {
    startDate?: string;
    endDate?: string;
    commissionRate?: number; // Default 2% (0.02)
  }
): OfficerCommissionDetail[] {
  const allOrders = deduplicateOrders(Array.isArray(ordersList) ? ordersList : getOrders(), {
    excludeDrafts: true,
    excludeCancelled: false,
  });
  const rate = options?.commissionRate !== undefined ? options.commissionRate : 0.02;
  const sDate = options?.startDate ? getDhakaDateKey(options.startDate) : "";
  const eDate = options?.endDate ? getDhakaDateKey(options.endDate) : "";

  const inRange = (dStr: any) => {
    if (!dStr) return false;
    const d = getDhakaDateKey(dStr);
    if (!d) return false;
    if (sDate && d < sDate) return false;
    if (eDate && d > eDate) return false;
    return true;
  };

  const officerMap = new Map<string, {
    officerId: string;
    officerName: string;
    deliveredCount: number;
    grossDelivered: number;
    returned: number;
    cancelledCount: number;
    cancelledSales: number;
  }>();

  if (Array.isArray(officersList)) {
    officersList.forEach((o: any) => {
      const id = String(o?.id || "").trim();
      if (id) {
        officerMap.set(id, {
          officerId: id,
          officerName: o.full_name || o.name || "Sales Officer",
          deliveredCount: 0,
          grossDelivered: 0,
          returned: 0,
          cancelledCount: 0,
          cancelledSales: 0,
        });
      }
    });
  }

  allOrders.forEach((o: any) => {
    const oDate = o.order_date || o.created_at;
    if (sDate || eDate) {
      if (!inRange(oDate)) return;
    }

    const repId = String(o.sales_rep_id || o.user_id || "").trim();
    if (!repId) return;

    if (!officerMap.has(repId)) {
      const repName = o.sales_rep?.full_name || o.sales_rep_name || (o as any).created_by_name || "Sales Officer";
      officerMap.set(repId, {
        officerId: repId,
        officerName: repName,
        deliveredCount: 0,
        grossDelivered: 0,
        returned: 0,
        cancelledCount: 0,
        cancelledSales: 0,
      });
    }

    const data = officerMap.get(repId)!;
    const status = String(o.status || "").toLowerCase().trim();
    const totalAmt = Number(o.total_amount || 0);

    if (status === "cancelled" || status === "canceled" || status === "rejected" || status === "void" || status === "voided") {
      data.cancelledCount += 1;
      data.cancelledSales = r2(data.cancelledSales + totalAmt);
    } else if (status === "delivered") {
      data.deliveredCount += 1;
      data.grossDelivered = r2(data.grossDelivered + totalAmt);

      const retAmt = getOrderReturnedAmount(o);
      data.returned = r2(data.returned + retAmt);
    }
  });

  return Array.from(officerMap.values())
    .map((item) => {
      const netSales = Math.max(0, r2(item.grossDelivered - item.returned));
      const commissionAmount = r2(netSales * rate);
      return {
        officerId: item.officerId,
        officerName: item.officerName,
        deliveredOrdersCount: item.deliveredCount,
        grossDeliveredSales: item.grossDelivered,
        returnedSales: item.returned,
        cancelledInvoicesCount: item.cancelledCount,
        cancelledSales: item.cancelledSales,
        netSales,
        commissionRate: rate,
        commissionAmount,
      };
    })
    .sort((a, b) => b.netSales - a.netSales);
}

export interface TransactionLedgerDetail {
  customerId?: string;
  supplierId?: string;
  orderId?: string;
  invoiceId?: string;
  paymentId?: string;
  logId?: string;
  recordId?: string;
  type?: string;
  [key: string]: any;
}

export type GlobalStateUpdateDetail = TransactionLedgerDetail;

/**
 * SYNC-01 & PERF-02: Delegates cross-device mutation broadcast strictly to the authenticated
 * singleton RealtimeSyncManager (never opens an unauthenticated duplicate channel in localStore).
 */
function broadcastCrossDeviceRealtimeMutation(detail?: TransactionLedgerDetail) {
  try {
    if (
      detail?.fromRemoteBroadcast === true ||
      detail?.fromPull === true ||
      detail?.type === "cloud_pull_completed" ||
      detail?.type === "live_sync_forced"
    ) {
      return;
    }
    if (!getFreshCachedAccessToken()) {
      return;
    }
    if (typeof window !== "undefined" && typeof (window as any).__hamkoRealtimeBroadcast === "function") {
      void (window as any).__hamkoRealtimeBroadcast(detail);
    }
  } catch {
    // Ignore transient websocket broadcast errors when offline
  }
}

export const dispatchGlobalStateUpdate = (detail?: TransactionLedgerDetail) => {
  if (typeof window === "undefined") return;
  setTimeout(() => {
    window.dispatchEvent(new CustomEvent("sales_erp_storage_update", { detail }));
    if (detail?.customerId) {
      window.dispatchEvent(new CustomEvent("customer_ledger_updated", { detail }));
    }
    broadcastCrossTabSync({ detail });
    broadcastCrossDeviceRealtimeMutation(detail);
  }, 0);
};

export interface CustomerDueInfo {
  due: number;
  closingBalance: number;
  advanceDeposit: number;
  status: "Clear" | "Partial" | "Overdue";
  opening: number;
  billed: number;
  collected: number;
}

/**
 * Single source of truth for Customer Dues calculation across CRM, Dashboard, Accounts, and Reports.
 * Accurately tracks Opening Balance + Total Invoiced - Total Collections.
 */
export function calculateCustomerDues(
  customers: Customer[],
  orders?: any[],
  collections?: any[]
): {
  dueMap: Map<string, CustomerDueInfo>;
  totalDue: number;
} {
  const allOrders = orders !== undefined ? orders : getOrders();
  const allCols = collections !== undefined ? collections : getCollections();

  const deletedOrderIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
  const seenOrderIds = new Set<string>();
  const seenOrderNumbers = new Set<string>();
  const validOrders: any[] = [];
  for (const o of (Array.isArray(allOrders) ? allOrders : [])) {
    // Active confirmed orders (Pending, Approved, Delivered) debit customer dues; Draft, Cancelled & Rejected are excluded
    if (!o || deletedOrderIds.has(o.id) || isExcludedOrderStatus(o.status)) continue;
    const oId = o.id ? String(o.id).trim() : "";
    const oNum = o.order_number ? String(o.order_number).trim().toUpperCase() : "";
    if (oId && seenOrderIds.has(oId)) continue;
    if (oNum && seenOrderNumbers.has(oNum)) continue;
    if (oId) seenOrderIds.add(oId);
    if (oNum) seenOrderNumbers.add(oNum);
    validOrders.push(o);
  }

  // CRIT-003 / RPT-01: Collect Draft/Cancelled/Rejected order IDs so unconfirmed or void order collections do not offset customer dues asymmetrically
  const excludedOrderIds = new Set<string>();
  for (const o of (Array.isArray(allOrders) ? allOrders : [])) {
    if (o && isExcludedOrderStatus(o.status) && o.id) {
      excludedOrderIds.add(String(o.id).trim());
    }
  }

  const deletedColIds = getDeletedIds(STORAGE_KEYS.DELETED_COLLECTIONS);
  const validCols = deduplicateCollections(
    (Array.isArray(allCols) ? allCols : []).filter((c: any) => !deletedColIds.has(c.id))
  );

  const colTotalsByCustId = new Map<string, number>();
  validCols.forEach((c: any) => {
    // Guard CRIT-003: Do not credit collections tied to an unconfirmed Draft / Cancelled / Rejected order against customer dues
    if (c.order_id && excludedOrderIds.has(String(c.order_id).trim())) {
      return;
    }
    // Exact cash amount collected plus any audited authorized settlement discount (column or fallback tag)
    const amt = Number(c.amount || 0) + getEffectiveSettlementDiscount(c);
    const cId = String(c.customer_id || c.customer?.id || "").trim();
    if (cId) {
      colTotalsByCustId.set(cId, (colTotalsByCustId.get(cId) || 0) + amt);
    }
  });

  const orderTotalsByCustId = new Map<string, number>();
  validOrders.forEach((o: any) => {
    const amt = Number(o.total_amount || 0);
    const cId = String(o.customer_id || o.customer?.id || "").trim();
    if (cId) {
      orderTotalsByCustId.set(cId, (orderTotalsByCustId.get(cId) || 0) + amt);
    }
  });

  const dueMap = new Map<string, CustomerDueInfo>();
  let totalDue = 0;

  (Array.isArray(customers) ? customers : []).forEach((c) => {
    const opening = r2(Number((c as any)?.opening_due ?? c?.opening_balance ?? 0) || 0);
    const cId = String(c.id || "").trim();

    // Total Invoiced Amount = Sum of all Orders created for the specific customer ID (strict ID separation)
    const billed = r2(cId ? (orderTotalsByCustId.get(cId) || 0) : 0);

    // Total Collections = Sum of all Collections (amount) received from the specific customer ID (strict ID separation)
    const collected = r2(cId ? (colTotalsByCustId.get(cId) || 0) : 0);

    // Signed Closing Balance = (Opening Balance + Total Invoiced) - Total Collections
    // Positive = Customer owes due; Negative = Customer holds Advance Deposit
    const closingBalance = r2((opening + billed) - collected);
    const computedDue = Math.max(0, closingBalance);
    const advanceDeposit = closingBalance < 0 ? Math.abs(closingBalance) : 0;

    const status: "Clear" | "Partial" | "Overdue" =
      computedDue <= 0
        ? "Clear"
        : c.due_status === "Overdue" || computedDue >= 100000
        ? "Overdue"
        : "Partial";

    dueMap.set(c.id, { due: computedDue, closingBalance, advanceDeposit, status, opening, billed, collected });
    totalDue = r2(totalDue + computedDue);
  });

  return { dueMap, totalDue };
}

export interface RecalculatedLedgerEntry {
  id: string;
  date: string;
  formattedDate: string;
  ref: string;
  type: "Opening" | "Order" | "Collection" | "Return" | "Payment";
  invoiceAmount: number | null;
  paymentAmount: number | null;
  runningBalance: number;
  running_balance: number;
  amount?: number;
  note: string;
  isCheque?: boolean;
  chequeInfo?: string;
  supplierId?: string;
  invoiceId?: string;
  paymentId?: string;
}

export function formatLedgerDate(dateStr: string): string {
  if (!dateStr) return "—";
  try {
    const dhakaKey = getDhakaDateKey(dateStr);
    if (dhakaKey && /^\d{4}-\d{2}-\d{2}$/.test(dhakaKey)) {
      const [yyyy, mm, dd] = dhakaKey.split("-");
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const mIdx = Math.max(0, Math.min(11, parseInt(mm, 10) - 1));
      return `${dd}/${months[mIdx]}/${yyyy.slice(-2)}`;
    }
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    const day = String(d.getDate()).padStart(2, "0");
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const month = months[d.getMonth()];
    const year = String(d.getFullYear()).slice(-2);
    return `${day}/${month}/${year}`;
  } catch {
    return dateStr;
  }
}

/**
 * User-friendly balance formatting for retailers:
 * - balance < 0: "Advance Deposit: ৳ 90,000"
 * - balance > 0: "Due: ৳ 45,221"
 * - balance === 0: "Clear / ৳ 0"
 */
export function formatLedgerBalance(balance: number, lang: "en" | "bn" = "en", pureEnglish: boolean = true): {
  text: string;
  label: string;
  type: "advance" | "due" | "clear";
  variant: "success" | "warning" | "secondary";
} {
  const rounded = r2(balance);
  if (rounded < 0) {
    const amt = formatCurrency(Math.abs(rounded));
    const text = pureEnglish || lang === "en"
      ? `Advance Deposit: ৳ ${amt}`
      : `অগ্রিম জমা: ৳ ${amt} (পাবেন)`;
    return {
      text,
      label: lang === "bn" && !pureEnglish ? "অগ্রিম জমা" : "Advance Deposit",
      type: "advance",
      variant: "success",
    };
  }
  if (rounded > 0) {
    const amt = formatCurrency(rounded);
    const text = pureEnglish || lang === "en"
      ? `Due: ৳ ${amt}`
      : `বাকি: ৳ ${amt} (দেবেন)`;
    return {
      text,
      label: lang === "bn" && !pureEnglish ? "বাকি" : "Due",
      type: "due",
      variant: "warning",
    };
  }
  return {
    text: lang === "bn" && !pureEnglish ? "পরিশোধিত / ৳ ০" : "Paid / ৳0",
    label: lang === "bn" && !pureEnglish ? "পরিশোধিত" : "Paid",
    type: "clear",
    variant: "secondary",
  };
}

export interface CustomerLedgerDetails {
  customerId: string;
  customerName: string;
  openingBalance: number;
  totalInvoiced: number; // Sum of all Orders created for the customer
  totalCollected: number; // Sum of all Collections (amount) received from the customer
  currentDue: number; // (Opening Balance + Total Invoiced) - Total Collections
  closingBalance: number;
  dueStatus: "Clear" | "Partial" | "Overdue";
  entries: RecalculatedLedgerEntry[];
  summary: {
    openingBalance: number;
    totalInvoiced: number;
    totalCollected: number;
    closingBalance: number;
    currentDue?: number;
    advanceDeposit?: number;
    totalInvoices: number;
  };
}

/**
 * Single centralized function to derive customer balance across the entire ERP:
 * - Total Invoiced Amount = Sum of all Orders created for the customer.
 * - Total Collections = Sum of all Collections (amount) received from the customer.
 * - Dynamic Current Due = (Opening Balance + Total Invoiced) - Total Collections.
 */
export function getCustomerLedgerDetails(
  customerIdOrCustomer: string | Customer | null | undefined,
  orders?: any[],
  collections?: any[],
  options?: { persist?: boolean; skipRemoteSync?: boolean; customers?: Customer[] }
): CustomerLedgerDetails {
  if (!customerIdOrCustomer) {
    return {
      customerId: "",
      customerName: "",
      openingBalance: 0,
      totalInvoiced: 0,
      totalCollected: 0,
      currentDue: 0,
      closingBalance: 0,
      dueStatus: "Clear",
      entries: [],
      summary: {
        openingBalance: 0,
        totalInvoiced: 0,
        totalCollected: 0,
        closingBalance: 0,
        currentDue: 0,
        advanceDeposit: 0,
        totalInvoices: 0,
      },
    };
  }

  let customer: Customer | null = null;
  let targetId = "";
  let targetName = "";

  if (typeof customerIdOrCustomer === "string") {
    targetId = customerIdOrCustomer.trim();
    const custs = options?.customers || getCustomers();
    customer = custs.find((c: Customer) => String(c.id) === targetId || String(c.party_code || "").toLowerCase() === targetId.toLowerCase()) || null;
    if (customer) {
      targetId = String(customer.id || targetId).trim();
      targetName = String(customer.name || "").trim().toLowerCase();
    }
  } else {
    customer = customerIdOrCustomer;
    targetId = String(customer.id || "").trim();
    targetName = String(customer.name || "").trim().toLowerCase();
  }

  const allOrders = orders !== undefined ? orders : getOrders();
  const allCollections = collections !== undefined ? collections : getCollections();

  const deletedOrderIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
  const customerOrders = (Array.isArray(allOrders) ? allOrders : [])
    // Active confirmed orders (Pending, Approved, Delivered) debit customer ledger statements; Draft, Cancelled & Rejected are excluded
    .filter((o: any) => !deletedOrderIds.has(o.id) && !isExcludedOrderStatus(o.status))
    .filter((o: any) => {
      const oId = String(o.customer_id || o.customer?.id || "").trim();
      if (targetId) return oId === targetId;
      const oName = String(o.customer?.name || o.customer_name || "").trim().toLowerCase();
      return Boolean(targetName && oName && oName === targetName);
    });

  const excludedLedgerOrderIds = new Set<string>();
  (Array.isArray(allOrders) ? allOrders : []).forEach((o: any) => {
    if (o && isExcludedOrderStatus(o.status) && o.id) {
      excludedLedgerOrderIds.add(String(o.id).trim());
    }
  });

  const deletedColIds = getDeletedIds(STORAGE_KEYS.DELETED_COLLECTIONS);
  const rawCustomerCollections = (Array.isArray(allCollections) ? allCollections : [])
    .filter((c: any) => !deletedColIds.has(c.id))
    .filter((c: any) => !c.order_id || !excludedLedgerOrderIds.has(String(c.order_id).trim()))
    .filter((c: any) => {
      const cId = String(c.customer_id || c.customer?.id || "").trim();
      if (targetId) return cId === targetId;
      const cName = String(c.customer?.name || c.customer_name || "").trim().toLowerCase();
      return Boolean(targetName && cName && cName === targetName);
    });
  const customerCollections = deduplicateCollections(rawCustomerCollections);

  type RawItem = {
    id: string;
    orderId?: string;
    date: string;
    dateTimestamp: number;
    createdAt: string;
    createdAtTimestamp: number;
    ref: string;
    type: "INVOICE" | "COLLECTION" | "PAYMENT" | "RETURN";
    amount: number;
    note: string;
    isCheque?: boolean;
    chequeInfo?: string;
  };

  const rawItems: RawItem[] = [];

  customerOrders.forEach((o) => {
    const orderDateStr = o.order_date || o.created_at || new Date().toISOString();
    const orderDateObj = new Date(orderDateStr);
    const dateTimestamp = isNaN(orderDateObj.getTime()) ? 0 : orderDateObj.getTime();

    const createdAtStr = o.created_at || orderDateStr;
    const createdAtObj = new Date(createdAtStr);
    const createdAtTimestamp = isNaN(createdAtObj.getTime()) ? dateTimestamp : createdAtObj.getTime();

    let orderNote =
      o.notes && String(o.notes).trim() && String(o.notes).trim() !== "undefined"
        ? String(o.notes).trim()
        : "";

    if (!orderNote) {
      const items = o.order_items || (o as any).items;
      if (Array.isArray(items) && items.length > 0) {
        const summaries = items
          .map((it: any) => {
            const pName = it.product?.name || it.product_name || "";
            const qty = it.quantity ? `${it.quantity}P` : "";
            return pName ? (qty ? `${pName}-${qty}` : pName) : "";
          })
          .filter(Boolean);
        if (summaries.length > 0) orderNote = summaries.slice(0, 3).join(", ");
      }
    }
    if (!orderNote) orderNote = o.order_number || "Invoice";

    rawItems.push({
      id: o.id,
      orderId: String(o.id || ""),
      date: orderDateStr,
      dateTimestamp,
      createdAt: createdAtStr,
      createdAtTimestamp,
      ref: o.order_number || `ORD-${String(o.id).slice(0, 8)}`,
      type: "INVOICE",
      amount: Number(o.total_amount || 0),
      note: orderNote,
    });
  });

  customerCollections.forEach((c) => {
    const colDateStr = c.collection_date || c.created_at || new Date().toISOString();
    const colDateObj = new Date(colDateStr);
    const dateTimestamp = isNaN(colDateObj.getTime()) ? 0 : colDateObj.getTime();

    const createdAtStr = c.created_at || colDateStr;
    const createdAtObj = new Date(createdAtStr);
    const createdAtTimestamp = isNaN(createdAtObj.getTime()) ? dateTimestamp : createdAtObj.getTime();

    const chequeNo = (c.cheque_no || c.cheque_number || (c as any).chequeNo || "").trim();
    const bank = (c.bank_name || (c as any).bankName || "").trim();
    const branch = (c.branch_name || (c as any).branchName || "").trim();

    const isCheque =
      c.payment_method === "Cheque / Check" ||
      c.payment_method === "Cheque" ||
      c.payment_method === "Bank Cheque" ||
      Boolean(chequeNo || bank);

    let chequeDesc = "";
    if (isCheque && (chequeNo || bank)) {
      const bankDetails = [bank, branch ? `${branch} Br.` : ""].filter(Boolean).join(", ");
      chequeDesc = chequeNo
        ? (bankDetails ? `Cheque No: #${chequeNo}, ${bankDetails}` : `Cheque No: #${chequeNo}`)
        : bankDetails;
    }

    let colNote =
      c.notes && String(c.notes).trim() && String(c.notes).trim() !== "undefined"
        ? String(c.notes).trim()
        : "";

    if (chequeDesc) {
      if (!colNote) {
        colNote = chequeDesc;
      } else if (!colNote.includes(chequeDesc) && !colNote.includes(chequeNo)) {
        colNote = `${chequeDesc} · ${colNote}`;
      }
    } else if (c.payment_method) {
      if (!colNote.toLowerCase().includes(c.payment_method.toLowerCase())) {
        colNote = colNote
          ? `${c.payment_method} - ${colNote}`
          : `${c.payment_method} Collection`;
      }
    }
    if (!colNote || colNote === "undefined") colNote = "Cash Collection";

    rawItems.push({
      id: c.id,
      orderId: c.order_id ? String(c.order_id) : undefined,
      date: colDateStr,
      dateTimestamp,
      createdAt: createdAtStr,
      createdAtTimestamp,
      ref: c.collection_number || `COL-${String(c.id).slice(0, 8)}`,
      type: "COLLECTION",
      amount: Number(c.amount || 0) + getEffectiveSettlementDiscount(c),
      note: colNote,
      isCheque,
      chequeInfo: chequeDesc || undefined,
    });
  });

  // PAY-09: Deterministic chronological sort (Asia/Dhaka calendar day + exact creation timestamp):
  // 1. Primary: Asia/Dhaka calendar date (YYYY-MM-DD) ascending
  //    (If a collection is explicitly linked to an order and backdated earlier than its order, clamp sortDay to the order's day)
  // 2. Secondary (within same Dhaka day): Chronological timestamp (created_at / timestamp) ascending
  //    (If a collection explicitly references a same-day order, guarantee it sorts right after that order even if timestamps tie)
  // 3. Tertiary (when timestamps tie): Opening (0) -> Invoice (1) -> Collection/Payment/Return (2)
  // 4. Tiebreaker: ID ascending
  const getTypeRank = (t: string) => {
    const upper = (t || "").toUpperCase();
    if (upper === "OPENING" || upper === "OPENING BALANCE") return 0;
    if (upper === "INVOICE" || upper === "ORDER") return 1;
    if (upper === "PAYMENT" || upper === "COLLECTION" || upper === "RETURN") return 2;
    return 3;
  };

  const invoiceMetaByKey = new Map<string, { day: string; timeMs: number }>();
  for (const it of rawItems) {
    if (it.type === "INVOICE") {
      const dKey = getDhakaDateKey(it.date) || "";
      const meta = { day: dKey, timeMs: it.createdAtTimestamp || it.dateTimestamp || 0 };
      if (it.id) invoiceMetaByKey.set(String(it.id), meta);
      if (it.ref) invoiceMetaByKey.set(String(it.ref).toUpperCase(), meta);
    }
  }

  const keyedItems = rawItems.map((item) => {
    let sortDay = getDhakaDateKey(item.date) || "";
    let sortTimeMs = item.createdAtTimestamp || item.dateTimestamp || 0;
    if ((item.type === "COLLECTION" || item.type === "PAYMENT") && item.orderId) {
      const linkedMeta =
        invoiceMetaByKey.get(String(item.orderId)) ||
        invoiceMetaByKey.get(String(item.orderId).toUpperCase());
      if (linkedMeta) {
        if (linkedMeta.day && sortDay && sortDay < linkedMeta.day) {
          sortDay = linkedMeta.day;
        }
        if (linkedMeta.day === sortDay && sortTimeMs <= linkedMeta.timeMs) {
          sortTimeMs = linkedMeta.timeMs + 1;
        }
      }
    }
    return {
      item,
      sortDay,
      typeRank: getTypeRank(item.type),
      timeMs: sortTimeMs,
    };
  });

  keyedItems.sort((a, b) => {
    if (a.sortDay !== b.sortDay) {
      return a.sortDay.localeCompare(b.sortDay);
    }
    if (a.typeRank === 0 || b.typeRank === 0) {
      if (a.typeRank !== b.typeRank) return a.typeRank - b.typeRank;
    }
    if (a.timeMs !== b.timeMs) {
      return a.timeMs - b.timeMs;
    }
    if (a.typeRank !== b.typeRank) {
      return a.typeRank - b.typeRank;
    }
    return String(a.item.id || "").localeCompare(String(b.item.id || ""));
  });

  const sortedRawItems = keyedItems.map((k) => k.item);

  const openingBalance = r2(
    Number(
      (customer as any)?.opening_due ??
      customer?.opening_balance ??
      0
    ) || 0
  );

  let balance = openingBalance;
  let totalInvoiced = 0;
  let totalCollected = 0;

  const entries: RecalculatedLedgerEntry[] = [];

  if (openingBalance !== 0) {
    entries.push({
      id: "opening-entry",
      date: customer?.created_at || new Date().toISOString(),
      formattedDate: formatLedgerDate(customer?.created_at || new Date().toISOString()),
      ref: "OPENING BALANCE",
      type: "Opening",
      invoiceAmount: openingBalance > 0 ? openingBalance : null,
      paymentAmount: openingBalance < 0 ? Math.abs(openingBalance) : null,
      runningBalance: balance,
      running_balance: balance,
      amount: Math.abs(openingBalance),
      note: openingBalance > 0 ? "Opening Due Balance" : "Opening Advance Balance",
    });
  }

  // BUG-014: Sequentially calculate running_balance AFTER sorting the consolidated timeline
  for (const item of sortedRawItems) {
    if (item.type === "INVOICE") {
      const invAmt = r2(item.amount);
      balance = r2(balance + invAmt);
      totalInvoiced = r2(totalInvoiced + invAmt);

      entries.push({
        id: item.id,
        date: item.date,
        formattedDate: formatLedgerDate(item.date),
        ref: item.ref,
        type: "Order",
        invoiceAmount: invAmt,
        paymentAmount: null,
        amount: invAmt,
        runningBalance: balance,
        running_balance: balance,
        note: item.note,
      });
    } else {
      const payAmt = r2(item.amount);
      balance = r2(balance - payAmt);
      totalCollected = r2(totalCollected + payAmt);

      entries.push({
        id: item.id,
        date: item.date,
        formattedDate: formatLedgerDate(item.date),
        ref: item.ref,
        type: item.type === "RETURN" ? "Return" : "Collection",
        invoiceAmount: null,
        paymentAmount: payAmt,
        amount: payAmt,
        runningBalance: balance,
        running_balance: balance,
        note: item.note,
        isCheque: item.isCheque,
        chequeInfo: item.chequeInfo,
      });
    }
  }

  // Dynamic Current Due = (Opening Balance + Total Invoiced) - Total Collections
  const closingBalance = r2((openingBalance + totalInvoiced) - totalCollected);
  const currentDue = Math.max(0, closingBalance);
  const dueStatus: "Clear" | "Partial" | "Overdue" =
    currentDue <= 0
      ? "Clear"
      : currentDue >= 100000 || (customer as any)?.due_status === "Overdue"
      ? "Overdue"
      : "Partial";

  // Auto-persist to localStorage and dispatch global state event ONLY when explicitly requested
  if (options?.persist === true && typeof window !== "undefined" && targetId) {
    try {
      const parsed = getLocalData<any[]>(STORAGE_KEYS.CUSTOMERS, []);
      if (Array.isArray(parsed) && parsed.length > 0) {
        let modified = false;
        const next = parsed.map((c: any) => {
          // Strict ID matching ONLY (CALC-08): never overwrite other customers sharing the same name
          if (String(c.id) === targetId) {
            modified = true;
            return {
              ...c,
              current_due: currentDue,
              currentDue: currentDue,
              due_status: dueStatus,
              updated_at: new Date().toISOString(),
            };
          }
          return c;
        });
        if (modified) {
          setLocalData(STORAGE_KEYS.CUSTOMERS, next);
          dispatchGlobalStateUpdate({ customerId: targetId, type: "customer_ledger_updated" });
        }
      }
      // Background Supabase sync (guarded by isValidUuid to prevent 22P02; skipped when an atomic RPC already updated DB)
      if (isValidUuid(targetId) && !options?.skipRemoteSync) {
        supabase
          .from("customers")
          .update({ current_due: currentDue, due_status: dueStatus })
          .eq("id", targetId)
          .then(undefined, (err) => console.warn("Customer due sync notice:", err));
      }
    } catch (e) {
      console.warn("Error updating customer due in storage:", e);
    }
  }

  return {
    customerId: targetId,
    customerName: customer?.name || "",
    openingBalance,
    totalInvoiced,
    totalCollected,
    currentDue,
    closingBalance,
    dueStatus,
    entries,
    summary: {
      openingBalance,
      totalInvoiced,
      totalCollected,
      closingBalance,
      currentDue,
      advanceDeposit: closingBalance < 0 ? Math.abs(closingBalance) : 0,
      totalInvoices: customerOrders.length,
    },
  };
}

export const recalculateCustomerLedger = getCustomerLedgerDetails;

export interface CustomerCurrentBalance {
  customerId: string;
  customerName: string;
  openingBalance: number;
  totalInvoiced: number;
  totalCollected: number;
  /** Signed running balance: > 0 means Due, < 0 means Advance Deposit, === 0 means Clear */
  balance: number;
  /** Clamped positive due amount: Math.max(0, balance) */
  currentDue: number;
  /** Positive advance credit amount: balance < 0 ? Math.abs(balance) : 0 */
  advanceDeposit: number;
  balanceType: "due" | "advance" | "clear";
  dueStatus: "Clear" | "Partial" | "Overdue";
  formattedStatus: string;
}

/**
 * Unified single-source-of-truth helper for a customer's live signed running balance.
 * Computes: Opening Balance + Confirmed Invoices - Collections (including authorized settlement discounts).
 * - Negative balance => Advance Deposit (automatically offsets subsequent orders).
 * - Positive balance => Outstanding Due.
 */
export function getCustomerCurrentBalance(
  customerIdOrCustomer: string | Customer | null | undefined,
  options?: {
    orders?: any[];
    collections?: any[];
    customers?: Customer[];
    excludeOrderId?: string;
    excludeCollectionId?: string;
    lang?: "en" | "bn";
  }
): CustomerCurrentBalance {
  let effectiveOrders = options?.orders !== undefined ? options.orders : getOrders();
  let effectiveCollections = options?.collections !== undefined ? options.collections : getCollections();

  if (options?.excludeOrderId) {
    const exId = String(options.excludeOrderId).trim();
    const excludedOrderObj = (Array.isArray(effectiveOrders) ? effectiveOrders : []).find(
      (o: any) => String(o?.id || "").trim() === exId
    );
    const exOrderNumUpper = excludedOrderObj?.order_number
      ? String(excludedOrderObj.order_number).trim().toUpperCase()
      : "";

    effectiveOrders = (Array.isArray(effectiveOrders) ? effectiveOrders : []).filter(
      (o: any) => String(o?.id || "").trim() !== exId
    );

    // CALC-06: Also exclude collections linked to the excluded order so editing a partially paid
    // order NEVER turns its own linked payment into synthetic availableAdvance credit!
    effectiveCollections = (Array.isArray(effectiveCollections) ? effectiveCollections : []).filter(
      (c: any) => {
        if (!c) return false;
        const cOrdId = String(c.order_id || "").trim();
        if (cOrdId && cOrdId === exId) return false;
        if (exOrderNumUpper) {
          const cRef = String(c.reference || "").trim().toUpperCase();
          if (cRef && cRef === exOrderNumUpper) return false;
        }
        return true;
      }
    );
  }

  if (options?.excludeCollectionId) {
    const exColId = String(options.excludeCollectionId).trim();
    effectiveCollections = (Array.isArray(effectiveCollections) ? effectiveCollections : []).filter(
      (c: any) => String(c?.id || "").trim() !== exColId
    );
  }

  const ledger = getCustomerLedgerDetails(
    customerIdOrCustomer,
    effectiveOrders,
    effectiveCollections,
    { persist: false, customers: options?.customers }
  );

  const signedBalance = r2(ledger.closingBalance);
  const currentDue = Math.max(0, signedBalance);
  const advanceDeposit = signedBalance < 0 ? Math.abs(signedBalance) : 0;
  const balanceType: "due" | "advance" | "clear" =
    signedBalance > 0 ? "due" : signedBalance < 0 ? "advance" : "clear";
  const formatted = formatLedgerBalance(signedBalance, options?.lang ?? "en", options?.lang !== "bn");

  return {
    customerId: ledger.customerId,
    customerName: ledger.customerName,
    openingBalance: ledger.openingBalance,
    totalInvoiced: ledger.totalInvoiced,
    totalCollected: ledger.totalCollected,
    balance: signedBalance,
    currentDue,
    advanceDeposit,
    balanceType,
    dueStatus: ledger.dueStatus,
    formattedStatus: formatted.text,
  };
}

export interface OrderInvoiceBalanceSnapshot {
  subtotal: number;
  discount: number;
  currentBill: number;
  /** Exact signed ledger balance immediately BEFORE this order (< 0 = Advance Deposit, > 0 = Previous Due) */
  previousBalance: number;
  previousDue: number;
  previousAdvance: number;
  /** Portion of previousAdvance absorbed by this order */
  advanceAdjusted: number;
  /** Actual cash/cheque payments recorded directly against this order (never double-counting prior advance) */
  cashPaidOnOrder: number;
  /** Exact signed balance immediately AFTER this order & its linked payments: previousBalance + currentBill - cashPaidOnOrder */
  netBalance: number;
  netPayable: number;
  remainingAdvance: number;
  foundInLedger: boolean;
}

/**
 * Computes the exact synchronized financial breakdown for an order invoice (Bill of Cookware Sales Unit / Order Details)
 * directly from the chronological master customer ledger.
 *
 * Guarantees:
 * 1. Prior Advance Deposits (negative previousBalance) are subtracted from Current Bill instead of added.
 * 2. Historical re-prints always reflect the exact balance at the order's chronological point in the ledger,
 *    unaffected by later orders or unlinked collections.
 * 3. Advance deposits already reflected in previousBalance are NEVER double-counted as Cash Paid on Invoice.
 */
export function getOrderLedgerBalanceSnapshot(
  order: any,
  options?: {
    orders?: any[];
    collections?: any[];
    customers?: Customer[];
  }
): OrderInvoiceBalanceSnapshot {
  if (!order) {
    return {
      subtotal: 0,
      discount: 0,
      currentBill: 0,
      previousBalance: 0,
      previousDue: 0,
      previousAdvance: 0,
      advanceAdjusted: 0,
      cashPaidOnOrder: 0,
      netBalance: 0,
      netPayable: 0,
      remainingAdvance: 0,
      foundInLedger: false,
    };
  }

  const rawItems: any[] = order.order_items ?? order.items ?? [];
  const dedupedItems = deduplicateOrderItems(Array.isArray(rawItems) ? rawItems : []);

  const lineItemTotal = r2(dedupedItems.reduce((s: number, it: any) => s + Number(it.subtotal || 0), 0));
  const discount = Math.max(0, r2(Number(order.discount || 0)));
  const explicitTotal = r2(Number(order.total_amount ?? order.total ?? 0));
  const subtotal = lineItemTotal > 0 ? lineItemTotal : r2(Number(order.subtotal ?? (explicitTotal + discount)));
  const currentBill =
    explicitTotal > 0
      ? explicitTotal
      : Math.max(0, r2(subtotal - discount));

  const targetCustomerId = String(order.customer_id || order.customer?.id || "").trim();
  const targetCustomer = targetCustomerId || order.customer;

  const allOrders = options?.orders !== undefined ? options.orders : getOrders();
  const allCollections = options?.collections !== undefined ? options.collections : getCollections();

  const ledger = getCustomerLedgerDetails(targetCustomer, allOrders, allCollections, {
    persist: false,
    customers: options?.customers,
  });

  const orderIdStr = String(order.id || "").trim();
  const orderNumUpper = String(order.order_number || "").trim().toUpperCase();

  const matchedEntry = ledger.entries.find(
    (entry) =>
      entry.type === "Order" &&
      ((orderIdStr && String(entry.id || "").trim() === orderIdStr) ||
        (orderNumUpper && String(entry.ref || "").trim().toUpperCase() === orderNumUpper))
  );

  let previousBalance = 0;
  let cashPaidOnOrder = 0;
  let foundInLedger = false;

  if (matchedEntry) {
    foundInLedger = true;
    const entryOrderAmount = r2(matchedEntry.invoiceAmount ?? currentBill);
    // Exact signed balance immediately BEFORE this order was posted to the ledger
    previousBalance = r2(matchedEntry.runningBalance - entryOrderAmount);

    // Sum ONLY genuine same-day linked collections posted at/after this order in the ledger
    // (prevents double-subtracting earlier receipts or pulling future weeks' payments into a historical invoice snapshot)
    const deletedColIds = getDeletedIds(STORAGE_KEYS.DELETED_COLLECTIONS);
    const validCols = deduplicateCollections(
      (Array.isArray(allCollections) ? allCollections : []).filter((c: any) => c && !deletedColIds.has(c.id))
    );
    const orderDayKey = getDhakaDateKey(matchedEntry.date || order.order_date || order.created_at);
    const matchedIdx = ledger.entries.indexOf(matchedEntry);
    const ledgerEntryIndexById = new Map<string, number>();
    ledger.entries.forEach((e, idx) => {
      if (e.id) ledgerEntryIndexById.set(String(e.id).trim(), idx);
    });

    const linkedCols = validCols.filter((c: any) => {
      const cOrderId = String(c.order_id || "").trim();
      const cRef = String(c.reference || "").trim().toUpperCase();
      const isLinked = Boolean(
        (orderIdStr && cOrderId && cOrderId === orderIdStr) ||
          (orderNumUpper && cRef && cRef === orderNumUpper)
      );
      if (!isLinked) return false;
      const cIdx = ledgerEntryIndexById.get(String(c.id || "").trim());
      // Never subtract a collection that already preceded the order in previousBalance
      if (cIdx !== undefined && matchedIdx >= 0 && cIdx < matchedIdx) return false;
      // Scope historical invoice snapshot strictly to payments made on the invoice's Dhaka date
      const colDayKey = getDhakaDateKey(c.collection_date || c.created_at);
      if (orderDayKey && colDayKey && colDayKey > orderDayKey) return false;
      return true;
    });
    cashPaidOnOrder = r2(
      linkedCols.reduce((sum: number, c: any) => sum + Number(c.amount || 0) + getEffectiveSettlementDiscount(c), 0)
    );
  } else {
    // Draft / Cancelled / Unsaved Preview: use live signed closing balance from master ledger
    previousBalance = r2(ledger.closingBalance);
    if (order.status === "Cancelled") {
      cashPaidOnOrder = 0;
    } else if (order.additional_paid !== undefined && order.additional_paid !== null) {
      cashPaidOnOrder = Math.max(0, r2(Number(order.additional_paid)));
    } else {
      const rawPaid = Math.max(0, r2(Number(order.paid_amount ?? order.paidAmount ?? 0)));
      const priorAdv = previousBalance < 0 ? Math.abs(previousBalance) : 0;
      const impliedAdvUsed = Math.min(currentBill, priorAdv);
      // Avoid double-counting advance if order.paid_amount included applied advance
      cashPaidOnOrder = Math.max(0, r2(rawPaid - impliedAdvUsed));
    }
  }

  const effectiveBillImpact = order.status === "Cancelled" ? 0 : currentBill;
  const netBalance = r2(previousBalance + effectiveBillImpact - cashPaidOnOrder);
  const previousDue = previousBalance > 0 ? previousBalance : 0;
  const previousAdvance = previousBalance < 0 ? Math.abs(previousBalance) : 0;
  const advanceAdjusted = previousAdvance > 0 ? r2(Math.min(effectiveBillImpact, previousAdvance)) : 0;
  const netPayable = netBalance > 0 ? netBalance : 0;
  const remainingAdvance = netBalance < 0 ? Math.abs(netBalance) : 0;

  return {
    subtotal,
    discount,
    currentBill,
    previousBalance,
    previousDue,
    previousAdvance,
    advanceAdjusted,
    cashPaidOnOrder,
    netBalance,
    netPayable,
    remainingAdvance,
    foundInLedger,
  };
}

export interface CollectionLedgerBalanceSnapshot {
  /** Signed balance immediately BEFORE this collection (< 0 = Previous Advance, > 0 = Previous Due) */
  previousBalance: number;
  amountPaid: number;
  settlementDiscount: number;
  /** Signed balance immediately AFTER this collection (< 0 = Advance Deposit, > 0 = Remaining Due, 0 = Clear) */
  remainingBalance: number;
  remainingDue: number;
  advanceDeposit: number;
  foundInLedger: boolean;
}

/**
 * Computes the exact historical before/after signed running balance for a specific collection receipt
 * directly from the master chronological customer ledger.
 *
 * Ensures that:
 * - Advance deposits (e.g. COL-0003 of ৳20,000) accurately show Previous Balance: ৳0 -> Advance Deposit: ৳20,000.
 * - Subsequent collections (e.g. COL-0004 of ৳5,000 after a ৳30,000 order) accurately show Previous Due: ৳10,000 -> Remaining Due: ৳5,000.
 * - Re-printing older receipts after newer orders/payments NEVER corrupts the receipt's balances.
 */
export function getCollectionLedgerBalanceSnapshot(
  collection: any,
  options?: {
    orders?: any[];
    collections?: any[];
    customers?: Customer[];
  }
): CollectionLedgerBalanceSnapshot {
  if (!collection) {
    return {
      previousBalance: 0,
      amountPaid: 0,
      settlementDiscount: 0,
      remainingBalance: 0,
      remainingDue: 0,
      advanceDeposit: 0,
      foundInLedger: false,
    };
  }

  const amountPaid = r2(Number(collection.amount || 0));
  const settlementDiscount = getEffectiveSettlementDiscount(collection);
  const totalCredit = r2(amountPaid + settlementDiscount);

  const targetCustomerId = String(collection.customer_id || collection.customer?.id || "").trim();
  const targetCustomer = targetCustomerId || collection.customer;

  const allOrders = options?.orders !== undefined ? options.orders : getOrders();
  const allCollections = options?.collections !== undefined ? options.collections : getCollections();

  const ledger = getCustomerLedgerDetails(targetCustomer, allOrders, allCollections, {
    persist: false,
    customers: options?.customers,
  });

  const colIdStr = String(collection.id || "").trim();
  const colNumUpper = String(collection.collection_number || "").trim().toUpperCase();

  const matchedEntry = ledger.entries.find(
    (entry) =>
      entry.type === "Collection" &&
      ((colIdStr && String(entry.id || "").trim() === colIdStr) ||
        (colNumUpper && String(entry.ref || "").trim().toUpperCase() === colNumUpper))
  );

  if (matchedEntry) {
    const remainingBalance = r2(matchedEntry.runningBalance);
    const entryCredit = r2(matchedEntry.paymentAmount ?? totalCredit);
    const previousBalance = r2(remainingBalance + entryCredit);
    return {
      previousBalance,
      amountPaid,
      settlementDiscount,
      remainingBalance,
      remainingDue: Math.max(0, remainingBalance),
      advanceDeposit: remainingBalance < 0 ? Math.abs(remainingBalance) : 0,
      foundInLedger: true,
    };
  }

  // Fallback for unsaved/preview collection not yet persisted in ledger
  const snapPrev =
    collection.previous_due !== undefined && collection.previous_due !== null
      ? Number(collection.previous_due)
      : collection.previousDue !== undefined && collection.previousDue !== null
      ? Number(collection.previousDue)
      : null;

  const previousBalance = snapPrev !== null ? r2(snapPrev) : r2(ledger.closingBalance);
  const remainingBalance = r2(previousBalance - totalCredit);

  return {
    previousBalance,
    amountPaid,
    settlementDiscount,
    remainingBalance,
    remainingDue: Math.max(0, remainingBalance),
    advanceDeposit: remainingBalance < 0 ? Math.abs(remainingBalance) : 0,
    foundInLedger: false,
  };
}

/**
 * BUG-014: Deterministic multi-tier chronological sorting and sequential running balance calculation.
 * Normalizes all timestamps to Unix epoch milliseconds (new Date(entry.date).getTime()), sorts entries
 * stably (Date ASC -> Explicit Entry Type Order -> ID ASC), and recalculates running balance sequentially.
 */
export function sortAndCalculateCustomerLedger<T extends {
  id: string;
  date: string;
  type?: string;
  amount?: number;
  invoiceAmount?: number | null;
  paymentAmount?: number | null;
  [key: string]: any;
}>(
  openingBalance: number,
  combinedEntries: T[]
): (T & { running_balance: number; runningBalance: number })[] {
  let balance = r2(Number(openingBalance) || 0);

  const getTypeRank = (t?: string) => {
    const upper = (t || "").toUpperCase();
    if (upper === "OPENING" || upper === "OPENING BALANCE") return 0;
    if (upper === "INVOICE" || upper === "ORDER") return 1;
    if (upper === "PAYMENT" || upper === "COLLECTION" || upper === "RETURN") return 2;
    return 3;
  };

  const sorted = [...combinedEntries].sort((a, b) => {
    const rankA = getTypeRank(a.type);
    const rankB = getTypeRank(b.type);
    if (rankA === 0 || rankB === 0) {
      if (rankA !== rankB) return rankA - rankB;
    }

    const dayA = getDhakaDateKey(a.date) || "";
    const dayB = getDhakaDateKey(b.date) || "";
    if (dayA && dayB && dayA !== dayB) {
      return dayA.localeCompare(dayB);
    }

    const timeA = new Date(a.created_at || a.timestamp || a.date).getTime() || 0;
    const timeB = new Date(b.created_at || b.timestamp || b.date).getTime() || 0;
    if (timeA !== timeB) {
      return timeA - timeB;
    }

    if (rankA !== rankB) return rankA - rankB;

    return String(a.id || "").localeCompare(String(b.id || ""));
  });

  return sorted.map((entry) => {
    const upper = (entry.type || "").toUpperCase();
    const invAmt = entry.invoiceAmount !== undefined && entry.invoiceAmount !== null
      ? Number(entry.invoiceAmount)
      : (upper === "INVOICE" || upper === "ORDER" ? Number(entry.amount || 0) : 0);
    const payAmt = entry.paymentAmount !== undefined && entry.paymentAmount !== null
      ? Number(entry.paymentAmount)
      : (upper === "PAYMENT" || upper === "COLLECTION" || upper === "RETURN" ? Number(entry.amount || 0) : 0);

    if (upper === "INVOICE" || upper === "ORDER") {
      balance = r2(balance + invAmt);
    } else if (upper === "PAYMENT" || upper === "COLLECTION" || upper === "RETURN") {
      balance = r2(balance - payAmt);
    } else if (upper === "OPENING") {
      // Opening balance already set as baseline
    } else if (invAmt > 0) {
      balance = r2(balance + invAmt);
    } else if (payAmt > 0) {
      balance = r2(balance - payAmt);
    }

    return {
      ...entry,
      running_balance: balance,
      runningBalance: balance,
    };
  });
}

/**
 * Applies an authoritative server-returned signed balance directly to the local customers cache
 * WITHOUT firing any secondary `supabase.from("customers").update(...)` write.
 */
export function applyAuthoritativeCustomerBalance(
  customerId: string | null | undefined,
  signedDue: number | null | undefined,
  options?: { dispatch?: boolean }
): { currentDue: number; signedDue: number; dueStatus: "Clear" | "Partial" | "Overdue" } {
  const targetId = String(customerId || "").trim();
  const numericSigned = Number(signedDue);
  const safeSigned = Number.isFinite(numericSigned) ? r2(numericSigned) : 0;
  const currentDue = Math.max(0, safeSigned);
  let dueStatus: "Clear" | "Partial" | "Overdue" =
    currentDue <= 0 ? "Clear" : currentDue >= 100000 ? "Overdue" : "Partial";

  if (typeof window !== "undefined" && targetId) {
    try {
      const parsed = getLocalData<any[]>(STORAGE_KEYS.CUSTOMERS, []);
      if (Array.isArray(parsed) && parsed.length > 0) {
        let modified = false;
        const next = parsed.map((c: any) => {
          if (String(c.id) === targetId) {
            modified = true;
            const existingOverdue = c.due_status === "Overdue";
            dueStatus =
              currentDue <= 0
                ? "Clear"
                : currentDue >= 100000 || existingOverdue
                ? "Overdue"
                : "Partial";
            return {
              ...c,
              current_due: currentDue,
              currentDue: currentDue,
              due_status: dueStatus,
              updated_at: new Date().toISOString(),
            };
          }
          return c;
        });
        if (modified) {
          setLocalData(STORAGE_KEYS.CUSTOMERS, next);
          if (options?.dispatch !== false) {
            dispatchGlobalStateUpdate({ customerId: targetId, type: "customer_ledger_updated" });
          }
        }
      }
    } catch (e) {
      console.warn("Error applying authoritative customer balance to local cache:", e);
    }
  }

  return { currentDue, signedDue: safeSigned, dueStatus };
}

/**
 * Upserts an order into an existing order array (replaces in-place if present, prepends if absent)
 * so remote-created orders are never dropped when updating local storage.
 */
export function upsertOrderInList(list: Order[], record: Order): Order[] {
  const normalized = normalizeOrderPaymentFields(record);
  const targetId = String(normalized.id);
  const exists = list.some((item) => String(item.id) === targetId);
  if (exists) {
    return list.map((item) => (String(item.id) === targetId ? normalized : item));
  }
  return [normalized, ...list];
}

/**
 * Returns the set of collection IDs locked inside PENDING_VERIFICATION or VERIFIED cash handovers.
 */
export function getLockedHandoverCollectionIds(handovers?: any[]): Set<string> {
  const locked = new Set<string>();
  const source = Array.isArray(handovers) ? handovers : getLocalData<any[]>(STORAGE_KEYS.HANDOVERS, []);
  if (!Array.isArray(source)) return locked;
  for (const h of source) {
    if (!h) continue;
    const status = String(h.status || "").trim().toUpperCase();
    if (status !== "PENDING_VERIFICATION" && status !== "VERIFIED") continue;
    const ids = Array.isArray(h.collection_ids) ? h.collection_ids : [];
    for (const rawId of ids) {
      const cleanId = String(rawId || "").trim();
      if (cleanId) locked.add(cleanId.toLowerCase());
    }
  }
  return locked;
}

/**
 * Checks locally whether a collection is locked in a submitted or verified cash handover.
 */
export function isCollectionLockedInLocalHandovers(
  colOrId: Collection | string | null | undefined,
  handovers?: any[]
): boolean {
  if (!colOrId) return false;
  const colObj = typeof colOrId === "string" ? null : (colOrId as any);
  const colId = String(typeof colOrId === "string" ? colOrId : colObj?.id || "").trim();
  if (colObj) {
    const handoverStatus = String(colObj.handover_status || colObj.status || "").trim().toUpperCase();
    if (colObj.handover_id || handoverStatus === "VERIFIED" || handoverStatus === "PENDING_VERIFICATION") {
      return true;
    }
  }
  if (!colId) return false;
  return getLockedHandoverCollectionIds(handovers).has(colId.toLowerCase());
}

/**
 * Checks both local cache and live Supabase `public.handovers.collection_ids` to verify whether
 * a collection is locked in a PENDING_VERIFICATION or VERIFIED handover.
 */
export async function checkCollectionLockedInHandoverLive(
  collectionId: string | null | undefined,
  localCol?: any
): Promise<{ locked: boolean; handoverNumber?: string; status?: string }> {
  const cleanId = String(collectionId || localCol?.id || "").trim();
  if (isCollectionLockedInLocalHandovers(localCol ?? cleanId)) {
    return { locked: true, status: String(localCol?.handover_status || localCol?.status || "LOCKED") };
  }
  if (!cleanId || !isValidUuid(cleanId)) {
    return { locked: false };
  }
  try {
    const { data, error } = await supabase
      .from("handovers")
      .select("id, handover_number, status, collection_ids")
      .in("status", ["PENDING_VERIFICATION", "VERIFIED"])
      .contains("collection_ids", JSON.stringify([cleanId]))
      .limit(1);
    if (!error && Array.isArray(data) && data.length > 0) {
      return {
        locked: true,
        handoverNumber: (data[0] as any)?.handover_number || undefined,
        status: (data[0] as any)?.status || undefined,
      };
    }
  } catch {
    // Backend RPC / RLS enforces the authoritative lock even if client pre-check fails offline
  }
  return { locked: false };
}

/**
 * Updates a customer's live balance in local store, dispatches global sync events,
 * and optionally syncs to Supabase (skipped when `options.skipRemoteSync` is true).
 */
export function updateCustomerBalance(
  customerId: string,
  orders?: any[],
  collections?: any[],
  options?: { skipRemoteSync?: boolean }
): { currentDue: number; dueStatus: string; customer?: Customer } {
  const result = recalculateCustomerLedger(customerId, orders, collections, {
    persist: true,
    skipRemoteSync: options?.skipRemoteSync,
  });
  const customers = getCustomers();
  const updatedCust = customers.find((c) => String(c.id) === String(customerId));
  dispatchGlobalStateUpdate({ customerId, type: "customer_ledger_updated" });
  return { currentDue: result.currentDue, dueStatus: result.dueStatus, customer: updatedCust };
}

/**
 * Returns latest fresh customers from storage and triggers customer synchronization.
 */
export function refreshCustomers(): Customer[] {
  const custs = getCustomers();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("sales_erp_storage_update"));
    window.dispatchEvent(new Event("storage"));
  }
  return custs;
}

// ==========================================
// SUPPLIER PROCUREMENT & SUPPLIER LEDGER
// ==========================================

export const DEFAULT_SUPPLIERS: Supplier[] = [
  {
    id: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
    name: "HAMKO Industries Ltd.",
    company_name: "HAMKO Industries Ltd. (Cookware Unit)",
    phone: "01711-555666",
    email: "procurement@hamko.com.bd",
    address: "HAMKO Tower, Banglamotor, Dhaka - 1000",
    contact_person: "Engr. Rafiqul Islam (Senior AGM - Supply)",
    opening_balance: 0,
    current_payable: 0,
    notes: "Primary supplier for Aluminum & Non-stick Cookware, Pressure Cookers, and Kitchenware",
    created_at: new Date().toISOString(),
  }
];

/**
 * Retrieves all registered suppliers (CALC-11: preserves ALL valid user-added suppliers,
 * never wiping non-HAMKO suppliers). Upgrades legacy non-UUID IDs cleanly.
 */
export function getSuppliers(): Supplier[] {
  const list = getLocalData<Supplier[]>(STORAGE_KEYS.SUPPLIERS, []);
  const deletedSupplierIds = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIERS);
  const safeList: Supplier[] = Array.isArray(list) ? list : [];
  let needsPersist = false;

  const valid = safeList
    .filter(
      (s: Supplier) =>
        Boolean(s && s.name && s.name.trim().length > 0) &&
        !deletedSupplierIds.has(String(s.id || "")),
    )
    .map((s: Supplier) => {
      if (!isValidUuid(s.id)) {
        needsPersist = true;
        const canonicalId = s.name.toLowerCase().includes("hamko")
          ? DEFAULT_SUPPLIERS[0].id
          : generateUuid();
        return { ...s, id: canonicalId };
      }
      return s;
    });

  if (valid.length === 0) {
    setLocalData(STORAGE_KEYS.SUPPLIERS, DEFAULT_SUPPLIERS, null, true);
    return DEFAULT_SUPPLIERS;
  }

  if (valid.length !== safeList.length || needsPersist) {
    setLocalData(STORAGE_KEYS.SUPPLIERS, valid, null, true);
  }
  return valid;
}

/**
 * Matches a PurchaseInvoice or SupplierPayment record against a target Supplier across devices,
 * resilient to legacy "sup-hamko-01" IDs, null foreign keys, or different device-generated UUIDs
 * for the same supplier name.
 */
export function matchesSupplierRecord(
  record: { supplier_id?: string | null; supplier_name?: string | null } | null | undefined,
  supplier: Supplier | null | undefined,
  totalSuppliersCount = 1
): boolean {
  if (!record || !supplier) return false;
  const recSupId = String(record.supplier_id || "").trim();
  const targetSupId = String(supplier.id || "").trim();
  if (recSupId && targetSupId && recSupId === targetSupId) return true;

  const isTargetHamko = supplier.name.toLowerCase().includes("hamko");
  if (recSupId === "sup-hamko-01" && isTargetHamko) return true;

  const recSupName = String(record.supplier_name || "").trim().toLowerCase();
  const targetSupName = String(supplier.name || "").trim().toLowerCase();
  if (recSupName && targetSupName) {
    if (recSupName === targetSupName) return true;
    if (recSupName.includes("hamko") && isTargetHamko) return true;
  }

  if (totalSuppliersCount <= 1 && isTargetHamko && (!recSupId || !isValidUuid(recSupId))) {
    return true;
  }
  return false;
}

/**
 * Reconstructs and synchronizes Procurement Chalans (PurchaseInvoices) and Supplier Payments / Debit Notes
 * from cloud-synced `stock_transactions` and `expenses` tables, ensuring 100% cross-device and cold-start
 * procurement ledger hydration even when records were created via stock_transactions/expenses or have legacy supplier IDs.
 */
export function reconstructProcurementFromCloudData(
  remoteTransactions?: any[],
  remoteExpenses?: Expense[]
): void {
  try {
    const suppliers = getSuppliers();
    const primarySupplier =
      suppliers.find((s) => s.name.toLowerCase().includes("hamko")) ||
      suppliers[0] ||
      DEFAULT_SUPPLIERS[0];

    const resolveSupplier = (rawId?: string | null, rawName?: string | null): Supplier => {
      if (rawId && isValidUuid(rawId)) {
        const byId = suppliers.find((s) => s.id === rawId);
        if (byId) return byId;
      }
      if (rawName) {
        const lower = rawName.trim().toLowerCase();
        const byName = suppliers.find(
          (s) =>
            s.name.trim().toLowerCase() === lower ||
            (lower.includes("hamko") && s.name.toLowerCase().includes("hamko"))
        );
        if (byName) return byName;
      }
      return primarySupplier;
    };

    const deletedInvoiceKeys = getDeletedIds(STORAGE_KEYS.DELETED_PURCHASE_INVOICES);
    const deletedPaymentKeys = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS);
    const deletedTxKeys = getDeletedIds(STORAGE_KEYS.DELETED_STOCK_TRANSACTIONS);
    const normalizeBnToAscii = (str: string) =>
      str.replace(/[০-৯]/g, (d) => String("০১২৩৪৫৬৭৮৯".indexOf(d)));

    const rawInvoices = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
    const rawPayments = getLocalData<SupplierPayment[]>(STORAGE_KEYS.SUPPLIER_PAYMENTS, []);
    let invoicesChanged = false;
    let paymentsChanged = false;

    // 1. Normalize supplier_id and supplier_name on all existing local invoices & payments (respecting tombstones)
    const invoiceList: PurchaseInvoice[] = (Array.isArray(rawInvoices) ? rawInvoices : [])
      .filter((inv) => {
        if (!inv || !inv.id) return false;
        const numKey = String(inv.invoice_number || "").trim().toUpperCase();
        if (deletedInvoiceKeys.has(String(inv.id)) || (numKey && deletedInvoiceKeys.has(numKey))) {
          invoicesChanged = true;
          return false;
        }
        return true;
      })
      .map((inv) => {
        const sup = resolveSupplier(inv.supplier_id, inv.supplier_name);
        if (inv.supplier_id !== sup.id || !inv.supplier_name) {
          invoicesChanged = true;
          return {
            ...inv,
            supplier_id: sup.id,
            supplier_name: inv.supplier_name || sup.name,
          };
        }
        return inv;
      });

    const paymentList: SupplierPayment[] = (Array.isArray(rawPayments) ? rawPayments : [])
      .filter((pay) => {
        if (!pay || !pay.id) return false;
        const payNumKey = String(pay.payment_number || "").trim().toUpperCase();
        const refKey = String(pay.reference_no || "").trim().toUpperCase();
        if (
          deletedPaymentKeys.has(String(pay.id)) ||
          (payNumKey && deletedPaymentKeys.has(payNumKey)) ||
          (refKey && deletedPaymentKeys.has(refKey))
        ) {
          paymentsChanged = true;
          return false;
        }
        return true;
      })
      .map((pay) => {
        const sup = resolveSupplier(pay.supplier_id, pay.supplier_name);
        if (pay.supplier_id !== sup.id || !pay.supplier_name) {
          paymentsChanged = true;
          return {
            ...pay,
            supplier_id: sup.id,
            supplier_name: pay.supplier_name || sup.name,
          };
        }
        return pay;
      });

    const existingInvoiceNumbers = new Set(
      invoiceList.map((inv) => String(inv.invoice_number || "").trim().toUpperCase()).filter(Boolean)
    );
    const existingInvoiceIds = new Set(
      invoiceList.map((inv) => String(inv.id || "").trim()).filter(Boolean)
    );

    // 2. Reconstruct missing Purchase Invoices & Debit Notes from stock_transactions
    const txSource =
      remoteTransactions !== undefined
        ? remoteTransactions
        : getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
    const products = getProducts();
    const productById = new Map<string, Product>();
    products.forEach((p) => {
      if (p && p.id) productById.set(String(p.id), p);
    });

    const chalanTxGroups = new Map<string, any[]>();
    const debitNoteTxs: any[] = [];

    (Array.isArray(txSource) ? txSource : []).forEach((tx) => {
      if (!tx || !tx.id) return;
      const txRefUpper = String(tx.reference || "").trim().toUpperCase();
      if (
        deletedTxKeys.has(String(tx.id)) ||
        (txRefUpper && deletedTxKeys.has(`ref:${txRefUpper}`))
      ) {
        return;
      }
      const ref = String(tx.reference || "").trim();
      const fromWh = String(tx.from_warehouse || "").trim();
      const toWh = String(tx.to_warehouse || "").trim();
      const notes = String(tx.notes || "").trim();
      const txType = String(tx.transaction_type || "").trim();

      const isProcurementChalan =
        txType === "Stock In" &&
        (ref.toUpperCase().startsWith("CH-") ||
          ref.toUpperCase().startsWith("PI-") ||
          fromWh.toLowerCase().startsWith("supplier:") ||
          notes.toLowerCase().includes("procurement chalan"));

      if (isProcurementChalan) {
        let chalanNo = ref;
        if (!chalanNo) {
          const m = notes.match(/Procurement Chalan\s+(\S+)/i);
          if (m && m[1]) chalanNo = m[1].trim();
        }
        if (chalanNo) {
          const key = chalanNo.toUpperCase();
          if (!chalanTxGroups.has(key)) chalanTxGroups.set(key, []);
          chalanTxGroups.get(key)!.push(tx);
        }
      }

      const isDebitNoteTx =
        ref.toUpperCase().startsWith("DN-") ||
        toWh.toLowerCase().startsWith("supplier return:") ||
        notes.toLowerCase().startsWith("debit note ");
      if (isDebitNoteTx) {
        debitNoteTxs.push(tx);
      }
    });

    chalanTxGroups.forEach((txGroup, upperRef) => {
      if (existingInvoiceNumbers.has(upperRef) || deletedInvoiceKeys.has(upperRef)) return;
      const firstTx = txGroup[0];
      if (firstTx?.id && deletedInvoiceKeys.has(String(firstTx.id))) return;
      const invoiceNumber = String(firstTx.reference || upperRef).trim();
      const rawFromWh = String(firstTx.from_warehouse || "").trim();
      const rawSupName = rawFromWh.toLowerCase().startsWith("supplier:")
        ? rawFromWh.slice("supplier:".length).trim()
        : primarySupplier.name;
      const matchedSup = resolveSupplier(undefined, rawSupName);

      const items: PurchaseInvoiceItem[] = txGroup.map((tx, idx) => {
        const prod = productById.get(String(tx.product_id || ""));
        const qty = Math.max(1, Math.round(Number(tx.quantity) || 1));
        const notesStr = normalizeBnToAscii(String(tx.notes || ""));

        // Extract product name and purchase rate from e.g. "Procurement Chalan CH-2026-97158 - bl 500 (33 pcs @ 20)"
        let parsedProdName = prod?.name || "Product";
        let parsedRate = Number(prod?.distributor_price ?? prod?.unit_price ?? 0);

        const detailMatch = notesStr.match(
          /Procurement Chalan\s+\S+\s+-\s+(.+?)\s+\(\s*[\d,]+\s*pcs\s*@\s*[^0-9]*([\d,]+(?:\.\d+)?)\s*\)/i
        );
        if (detailMatch) {
          if (detailMatch[1] && detailMatch[1].trim()) {
            parsedProdName = detailMatch[1].trim();
          }
          if (detailMatch[2]) {
            const num = parseFloat(detailMatch[2].replace(/,/g, ""));
            if (!isNaN(num) && num >= 0) parsedRate = num;
          }
        } else {
          const rateOnlyMatch = notesStr.match(/\(\s*[\d,]+\s*pcs\s*@\s*[^0-9]*([\d,]+(?:\.\d+)?)\s*\)/i);
          if (rateOnlyMatch && rateOnlyMatch[1]) {
            const num = parseFloat(rateOnlyMatch[1].replace(/,/g, ""));
            if (!isNaN(num) && num >= 0) parsedRate = num;
          }
        }

        const subtotal = r2(qty * parsedRate);
        return {
          id: isValidUuid(tx.id) ? tx.id : generateUuid(),
          invoice_id: isValidUuid(firstTx.id) ? firstTx.id : `${invoiceNumber}-${idx}`,
          product_id: String(tx.product_id || ""),
          product_name: parsedProdName,
          sku_code: prod?.sku_code || "SKU",
          quantity: qty,
          purchase_rate: r2(parsedRate),
          subtotal,
        };
      });

      const totalAmount = r2(items.reduce((s, it) => s + (Number(it.subtotal) || 0), 0));
      const txDateStr = String(firstTx.transaction_date || firstTx.created_at || new Date().toISOString());
      const invoiceDate = txDateStr.slice(0, 10);
      const invoiceId =
        isValidUuid(firstTx.id) && !existingInvoiceIds.has(String(firstTx.id))
          ? String(firstTx.id)
          : generateUuid();

      let customNotes: string | null = null;
      const remarksMatch = String(firstTx.notes || "").match(/\|\s*Remarks:\s*(.+)$/i);
      if (remarksMatch && remarksMatch[1]) {
        customNotes = remarksMatch[1].trim();
      }

      const reconstructedInvoice: PurchaseInvoice = {
        id: invoiceId,
        invoice_number: invoiceNumber,
        supplier_id: matchedSup.id,
        supplier_name: matchedSup.name,
        invoice_date: invoiceDate,
        warehouse: firstTx.to_warehouse || "Main Warehouse",
        total_amount: totalAmount,
        paid_amount: 0,
        due_amount: totalAmount,
        status: "Received",
        notes: customNotes,
        items,
        created_at: txDateStr,
        updated_at: txDateStr,
        _unsynced: false,
        is_offline: false,
      };

      invoiceList.push(reconstructedInvoice);
      existingInvoiceNumbers.add(upperRef);
      existingInvoiceIds.add(invoiceId);
      invoicesChanged = true;
    });

    // 3. Reconstruct missing Supplier Payments from expenses
    const expSource =
      remoteExpenses !== undefined
        ? remoteExpenses
        : getLocalData<Expense[]>(STORAGE_KEYS.EXPENSES, []);
    const deletedExpIds = getDeletedIds(STORAGE_KEYS.DELETED_EXPENSES);

    const existingPaymentRefs = new Set<string>();
    const existingPaymentIds = new Set<string>();
    paymentList.forEach((p) => {
      if (p.id) existingPaymentIds.add(String(p.id));
      if (p.payment_number) existingPaymentRefs.add(p.payment_number.trim().toUpperCase());
      if (p.reference_no) existingPaymentRefs.add(p.reference_no.trim().toUpperCase());
    });

    (Array.isArray(expSource) ? expSource : []).forEach((exp) => {
      if (!exp || !exp.id || deletedExpIds.has(String(exp.id))) return;
      if (!isSupplierPaymentExpense(exp)) return;

      const amount = r2(Number(exp.amount) || 0);
      if (amount <= 0) return;

      const desc = String(exp.description || "").trim();
      const notes = String(exp.notes || "").trim();

      // Parse e.g. "Supplier Payment - HAMKO Industries Ltd. (PAY-0001)"
      const voucherMatch = desc.match(/\((PAY-[A-Z0-9-]+|DN-[A-Z0-9-]+)\)/i);
      const voucherRef = voucherMatch && voucherMatch[1]
        ? voucherMatch[1].trim().toUpperCase()
        : `PAY-${String(exp.id).slice(0, 4).toUpperCase()}`;

      if (
        existingPaymentIds.has(String(exp.id)) ||
        existingPaymentRefs.has(voucherRef) ||
        deletedPaymentKeys.has(String(exp.id)) ||
        deletedPaymentKeys.has(voucherRef) ||
        deletedExpIds.has(`sp-ref:${voucherRef}`)
      ) {
        return;
      }

      let rawSupName = primarySupplier.name;
      const supNameMatch = desc.match(/Supplier Payment\s*-\s*(.+?)\s*\(/i);
      if (supNameMatch && supNameMatch[1]) {
        rawSupName = supNameMatch[1].trim();
      }
      const matchedSup = resolveSupplier(undefined, rawSupName);

      let paymentMode = "Cash";
      const modeMatch = notes.match(/\(Mode:\s*([^)]+)\)/i) || notes.match(/Payment via\s+([^\s[-]+(?:\s+Transfer)?)/i);
      if (modeMatch && modeMatch[1]) {
        const mStr = modeMatch[1].trim().toLowerCase();
        if (mStr.includes("bank")) paymentMode = "Bank Transfer";
        else if (mStr.includes("cheque") || mStr.includes("check")) paymentMode = "Cheque";
        else if (
          mStr.includes("mfs") ||
          mStr.includes("mobile") ||
          mStr.includes("bkash") ||
          mStr.includes("b-kash") ||
          mStr.includes("nagad") ||
          mStr.includes("rocket") ||
          mStr.includes("upay") ||
          mStr.includes("mcash") ||
          mStr.includes("surecash")
        ) paymentMode = "MFS";
        else paymentMode = "Cash";
      }

      const chqMatch = notes.match(/\[Chq:\s*([^\]]+)\]/i);
      const bankMatch = notes.match(/\[Bank:\s*([^\]]+)\]/i);
      const txnMatch = notes.match(/\[Txn:\s*([^\]]+)\]/i);
      const invMatch = notes.match(/\[Inv:\s*([^\]]+)\]/i);

      const cleanNotes = notes
        .replace(/\s*\(Mode:[^)]+\)/gi, "")
        .replace(/\s*\[(Chq|Bank|Txn|Inv):[^\]]+\]/gi, "")
        .trim() || null;

      const payId = isValidUuid(exp.id) ? exp.id : generateUuid();
      const isDn = voucherRef.startsWith("DN-");
      const reconstructedPayment: SupplierPayment = {
        id: payId,
        payment_number: voucherRef,
        reference_no: voucherRef,
        supplier_id: matchedSup.id,
        supplier_name: matchedSup.name,
        amount,
        payment_mode: paymentMode,
        payment_type: isDn ? "Debit Note" : "Payment",
        bank_name: bankMatch ? bankMatch[1].trim() : null,
        cheque_no: chqMatch ? chqMatch[1].trim() : null,
        transaction_id: txnMatch ? txnMatch[1].trim() : null,
        invoice_id: invMatch ? invMatch[1].trim() : undefined,
        chalan_id: invMatch ? invMatch[1].trim() : undefined,
        payment_date: exp.expense_date || (exp.created_at ? exp.created_at.slice(0, 10) : new Date().toISOString().slice(0, 10)),
        notes: cleanNotes,
        created_at: exp.created_at || new Date().toISOString(),
        _unsynced: false,
        is_offline: false,
      };

      paymentList.push(reconstructedPayment);
      existingPaymentIds.add(payId);
      existingPaymentRefs.add(voucherRef);
      paymentsChanged = true;
    });

    // 4. Reconstruct missing Debit Notes from stock_transactions
    debitNoteTxs.forEach((tx) => {
      const ref = String(tx.reference || "").trim().toUpperCase();
      if (
        !ref ||
        existingPaymentRefs.has(ref) ||
        existingPaymentIds.has(String(tx.id)) ||
        deletedPaymentKeys.has(ref) ||
        deletedPaymentKeys.has(String(tx.id))
      ) {
        return;
      }

      const notes = String(tx.notes || "");
      const amtMatch = notes.match(/Amount:\s*([\d,]+(?:\.\d+)?)/i);
      const amount = amtMatch && amtMatch[1]
        ? r2(parseFloat(amtMatch[1].replace(/,/g, "")) || 0)
        : 0;
      if (amount <= 0) return;

      const toWh = String(tx.to_warehouse || "").trim();
      const rawSupName = toWh.toLowerCase().startsWith("supplier return:")
        ? toWh.slice("supplier return:".length).trim()
        : primarySupplier.name;
      const matchedSup = resolveSupplier(undefined, rawSupName);
      const txDateStr = String(tx.transaction_date || tx.created_at || new Date().toISOString());
      const payId = isValidUuid(tx.id) ? String(tx.id) : generateUuid();

      const cleanNotes = notes
        .replace(/^Debit Note\s+\S+\s*-\s*Amount:\s*[\d,]+(?:\.\d+)?\s*(?:-\s*)?/i, "")
        .trim() || "Purchase Return / Debit Note";

      const reconstructedDn: SupplierPayment = {
        id: payId,
        payment_number: ref,
        reference_no: ref,
        supplier_id: matchedSup.id,
        supplier_name: matchedSup.name,
        amount,
        payment_mode: "Cash",
        payment_type: "Debit Note",
        payment_date: txDateStr.slice(0, 10),
        reason: cleanNotes,
        notes: cleanNotes,
        created_at: txDateStr,
        _unsynced: false,
        is_offline: false,
      };

      paymentList.push(reconstructedDn);
      existingPaymentIds.add(payId);
      existingPaymentRefs.add(ref);
      paymentsChanged = true;
    });

    if (paymentsChanged) {
      paymentList.sort(
        (a, b) =>
          new Date(b.payment_date || b.created_at || 0).getTime() -
          new Date(a.payment_date || a.created_at || 0).getTime()
      );
      setLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, paymentList, null, true);
    }

    if (invoicesChanged || paymentsChanged) {
      invoiceList.sort(
        (a, b) =>
          new Date(b.invoice_date || b.created_at || 0).getTime() -
          new Date(a.invoice_date || a.created_at || 0).getTime()
      );
      const allocatedInvoices = calculateInvoicesWithPayments(invoiceList, paymentList);
      setLocalData(STORAGE_KEYS.PURCHASE_INVOICES, allocatedInvoices, null, true);

      const recalculatedSuppliers = suppliers.map((sup) => {
        const supInvoices = allocatedInvoices.filter((i) => matchesSupplierRecord(i, sup, suppliers.length));
        const supPayments = paymentList.filter((p) => matchesSupplierRecord(p, sup, suppliers.length));
        const opening = Number(sup.opening_balance || 0);
        const totalPurchased = supInvoices.reduce((s, i) => s + (Number(i.total_amount) || 0), 0);
        const totalPaid = supPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
        const netPayable = r2(Math.max(0, opening + totalPurchased - totalPaid));
        return {
          ...sup,
          current_payable: netPayable,
        };
      });
      setLocalData(STORAGE_KEYS.SUPPLIERS, recalculatedSuppliers, null, true);
    }
  } catch (err) {
    console.warn("[Procurement] Cloud reconstruction notice:", err);
  }
}

/**
 * Maps supplier payments against purchase invoices:
 * 1. Matches payments specifically linked to invoice_id, chalan_id, or invoice reference number.
 * 2. Sequential FIFO allocation for general/account-level payments to the oldest unpaid invoices.
 * 3. Accurately updates Paid (৳), Due / Payable (৳), and status badge (Paid, Partially Paid, Received).
 */
export function calculateInvoicesWithPayments(
  invoices: PurchaseInvoice[],
  payments: SupplierPayment[]
): PurchaseInvoice[] {
  if (!Array.isArray(invoices) || invoices.length === 0) return [];
  const safePayments = Array.isArray(payments) ? payments : [];
  const suppliers = getSuppliers();
  const primarySupplier = suppliers[0] || DEFAULT_SUPPLIERS[0];

  // PERF-04: Pre-index suppliers by ID & normalized name for O(1) lookup
  const supplierById = new Map<string, Supplier>();
  const supplierByNormName = new Map<string, Supplier>();
  for (let i = 0; i < suppliers.length; i++) {
    const s = suppliers[i];
    if (s?.id) supplierById.set(String(s.id), s);
    const norm = String(s?.name || "").trim().toLowerCase();
    if (norm && !supplierByNormName.has(norm)) supplierByNormName.set(norm, s);
  }

  const resolveSupplierId = (rec: { supplier_id?: string | null; supplier_name?: string | null }): string => {
    if (rec.supplier_id && supplierById.has(String(rec.supplier_id))) {
      return String(rec.supplier_id);
    }
    const normName = String(rec.supplier_name || "").trim().toLowerCase();
    if (normName && supplierByNormName.has(normName)) {
      return String(supplierByNormName.get(normName)!.id);
    }
    if (suppliers.length <= 1 && primarySupplier?.id) {
      return String(primarySupplier.id);
    }
    const matched = suppliers.find((s) => matchesSupplierRecord(rec, s, suppliers.length)) || primarySupplier;
    return String(matched?.id || rec.supplier_id || "default");
  };

  // Group invoices AND payments by canonical supplier ID in single O(I + P) passes
  const supplierGroups = new Map<string, PurchaseInvoice[]>();
  for (let i = 0; i < invoices.length; i++) {
    const inv = invoices[i];
    const sId = resolveSupplierId(inv);
    let bucket = supplierGroups.get(sId);
    if (!bucket) {
      bucket = [];
      supplierGroups.set(sId, bucket);
    }
    bucket.push(inv);
  }

  const paymentsBySupplierId = new Map<string, SupplierPayment[]>();
  for (let i = 0; i < safePayments.length; i++) {
    const p = safePayments[i];
    if (!p || Number(p.amount) <= 0) continue;
    const sId = resolveSupplierId(p);
    let bucket = paymentsBySupplierId.get(sId);
    if (!bucket) {
      bucket = [];
      paymentsBySupplierId.set(sId, bucket);
    }
    bucket.push(p);
  }

  const deletedPaymentKeys = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS);
  const updatedInvoiceMap = new Map<string, PurchaseInvoice>();

  supplierGroups.forEach((supInvoices, supplierId) => {
    const supPayments = paymentsBySupplierId.get(supplierId) || [];

    // PERF-04: Index invoices by ID and trimmed invoice_number for O(1) linked-payment matching
    const allocatedPaidMap = new Map<string, number>();
    const invById = new Map<string, PurchaseInvoice>();
    const invByNumber = new Map<string, PurchaseInvoice>();
    for (let i = 0; i < supInvoices.length; i++) {
      const inv = supInvoices[i];
      allocatedPaidMap.set(inv.id, 0);
      invById.set(inv.id, inv);
      const numKey = String(inv.invoice_number || "").trim();
      if (numKey && !invByNumber.has(numKey)) {
        invByNumber.set(numKey, inv);
      }
    }

    const generalPayments: SupplierPayment[] = [];

    // Step 1: Specifically linked payments (O(1) lookup by invoice_id, chalan_id, or reference_no)
    for (let i = 0; i < supPayments.length; i++) {
      const pay = supPayments[i];
      const payInvId = pay.invoice_id ? String(pay.invoice_id).trim() : "";
      const payChalanId = pay.chalan_id ? String(pay.chalan_id).trim() : "";
      const payRef = pay.reference_no ? String(pay.reference_no).trim() : "";

      const targetInvoice =
        (payInvId ? (invById.get(payInvId) || invByNumber.get(payInvId)) : undefined) ||
        (payChalanId ? (invById.get(payChalanId) || invByNumber.get(payChalanId)) : undefined) ||
        (payRef ? (invByNumber.get(payRef) || invById.get(payRef)) : undefined);

      if (targetInvoice) {
        const prev = allocatedPaidMap.get(targetInvoice.id) || 0;
        allocatedPaidMap.set(targetInvoice.id, r2(prev + Number(pay.amount || 0)));
      } else {
        generalPayments.push(pay);
      }
    }

    // Baseline fallback (CALC-10): only honor legacy inv.paid_amount if NO linked supplier payment was deleted
    for (let i = 0; i < supInvoices.length; i++) {
      const inv = supInvoices[i];
      const currentAllocated = allocatedPaidMap.get(inv.id) || 0;
      const hadDeletedPayment =
        deletedPaymentKeys.has(`inv:${inv.id}`) ||
        (inv.invoice_number && deletedPaymentKeys.has(`inv:${inv.invoice_number.trim().toUpperCase()}`));
      if (currentAllocated === 0 && !hadDeletedPayment && Number(inv.paid_amount) > 0) {
        allocatedPaidMap.set(inv.id, r2(Math.min(Number(inv.total_amount || 0), Number(inv.paid_amount || 0))));
      }
    }

    // Step 2: Sort general payments chronologically (FIFO by payment_date, then created_at)
    generalPayments.sort((a, b) => {
      const dateA = new Date(a.payment_date || a.created_at).getTime();
      const dateB = new Date(b.payment_date || b.created_at).getTime();
      if (dateA !== dateB) return dateA - dateB;
      return (a.created_at || "").localeCompare(b.created_at || "");
    });

    // Step 3: Sort invoices chronologically (FIFO: oldest invoice first)
    const fifoInvoices = [...supInvoices].sort((a, b) => {
      const dateA = new Date(a.invoice_date || a.created_at).getTime();
      const dateB = new Date(b.invoice_date || b.created_at).getTime();
      if (dateA !== dateB) return dateA - dateB;
      return (a.created_at || "").localeCompare(b.created_at || "");
    });

    // Step 4: Auto-allocate general payments sequentially (FIFO) with two-pointer scan O(P + I)
    let fifoIdx = 0;
    for (let i = 0; i < generalPayments.length; i++) {
      let unallocated = Number(generalPayments[i].amount) || 0;
      while (unallocated > 0 && fifoIdx < fifoInvoices.length) {
        const inv = fifoInvoices[fifoIdx];
        const total = r2(Number(inv.total_amount) || 0);
        const currentPaid = allocatedPaidMap.get(inv.id) || 0;
        const due = r2(Math.max(0, total - currentPaid));

        if (due > 0) {
          const applied = r2(Math.min(unallocated, due));
          allocatedPaidMap.set(inv.id, r2(currentPaid + applied));
          unallocated = r2(unallocated - applied);
          if (r2(due - applied) <= 0) {
            fifoIdx++;
          }
        } else {
          fifoIdx++;
        }
      }
    }

    // Step 5: Construct updated invoice structures
    for (let i = 0; i < supInvoices.length; i++) {
      const inv = supInvoices[i];
      const total = r2(Number(inv.total_amount) || 0);
      const paid = r2(allocatedPaidMap.get(inv.id) || 0);
      const due = r2(Math.max(0, total - paid));
      let status: InvoiceStatus = inv.status;

      if (due <= 0 && total > 0) {
        status = "Paid";
      } else if (paid > 0 && due > 0) {
        status = "Partially Paid";
      } else if (total > 0 && paid === 0) {
        status = "Received";
      }

      updatedInvoiceMap.set(inv.id, {
        ...inv,
        paid_amount: paid,
        due_amount: due,
        status,
      });
    }
  });

  return invoices.map((inv) => updatedInvoiceMap.get(inv.id) || inv);
}

/**
 * Retrieves all purchase invoices with auto-calculated paid and due amounts reflecting all supplier payments.
 */
export function getPurchaseInvoices(): PurchaseInvoice[] {
  const list = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
  const safeList = Array.isArray(list) ? list : [];
  const payments = getSupplierPayments();
  return calculateInvoicesWithPayments(safeList, payments);
}

/**
 * Calculates the next sequential payment voucher number in PAY-XXXX format (e.g., PAY-0001, PAY-0002).
 * Utilizes the collision-free generateSupplierVoucherNumber helper.
 */
export function getNextSupplierPaymentNumber(): string {
  return generateSupplierVoucherNumber();
}

/**
 * Retrieves all supplier payment records.
 * Automatically normalizes legacy payment references to standard PAY-XXXX sequence
 * while preserving Cheque No and Bank Txn ID in dedicated fields.
 */
/**
 * Pure read of supplier payments (CALC-12: never mutates/re-numbers voucher IDs in localStorage on read,
 * preventing expense deduplication breakage and duplicate cash outflows).
 */
export function getSupplierPayments(): SupplierPayment[] {
  const list = getLocalData<SupplierPayment[]>(STORAGE_KEYS.SUPPLIER_PAYMENTS, []);
  if (!Array.isArray(list)) return [];
  const deletedPayIds = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS);
  return list.filter((p) => p && !deletedPayIds.has(String(p.id)));
}

/**
 * Generates a deterministic RFC-4122-shaped UUID from a stable seed string (CALC-12),
 * preventing multi-device duplicate expense rows when mirroring supplier payments.
 */
export function deterministicUuid(seed: string): string {
  const s = String(seed || "");
  let h1 = 0xdeadbeef ^ s.length;
  let h2 = 0x41c6ce57 ^ s.length;
  let h3 = 0x9e3779b9 ^ s.length;
  let h4 = 0x85ebca6b ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
    h3 = Math.imul(h3 ^ ch, 2246822519);
    h4 = Math.imul(h4 ^ ch, 3266489917);
  }
  const toHex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  const hex = `${toHex(h1)}${toHex(h2)}${toHex(h3)}${toHex(h4)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Retrieves all procurement and payment audit logs.
 */
export function getProcurementAuditLogs(): ProcurementAuditLog[] {
  const logs = getLocalData<ProcurementAuditLog[]>(STORAGE_KEYS.PROCUREMENT_AUDIT_LOGS, []);
  return Array.isArray(logs) ? logs : [];
}

/**
 * Appends a new audit record for tracking changes in procurement/supplier ledger.
 */
export function logProcurementAudit(
  entry: Omit<ProcurementAuditLog, "id" | "timestamp"> & { id?: string; timestamp?: string }
): ProcurementAuditLog {
  const logs = getProcurementAuditLogs();
  const newLog: ProcurementAuditLog = {
    id: entry.id || `audit-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: entry.timestamp || new Date().toISOString(),
    action: entry.action,
    entity_type: entry.entity_type,
    entity_id: entry.entity_id,
    reference: entry.reference ?? "N/A",
    supplier_name: entry.supplier_name,
    user: entry.user || "Admin / User",
    details: entry.details,
    amount: entry.amount,
    metadata: entry.metadata,
  };

  // Keep most recent 500 audit logs
  setLocalData(STORAGE_KEYS.PROCUREMENT_AUDIT_LOGS, [newLog, ...logs].slice(0, 500));
  dispatchGlobalStateUpdate({ type: "audit_log_created", logId: newLog.id });
  return newLog;
}

/**
 * Clears procurement audit logs.
 */
export function clearProcurementAuditLogs(): void {
  setLocalData(STORAGE_KEYS.PROCUREMENT_AUDIT_LOGS, []);
  dispatchGlobalStateUpdate({ type: "audit_logs_cleared" });
}

/**
 * Adds or updates a Supplier.
 */
export function saveSupplier(
  supplierData: Partial<Supplier> & { name: string },
  options?: { skipCloudSync?: boolean; synced?: boolean }
): Supplier {
  const suppliers = getSuppliers();
  const now = new Date().toISOString();
  let savedSupplier: Supplier;
  const existing = supplierData.id ? suppliers.find((s) => s.id === supplierData.id) : undefined;
  const isUpdate = Boolean(existing);
  const isSynced = Boolean(options?.synced);

  if (supplierData.id && existing) {
    const resolvedId = isValidUuid(supplierData.id) ? supplierData.id : generateUuid();
    savedSupplier = {
      ...existing,
      ...supplierData,
      id: resolvedId,
      name: supplierData.name ? supplierData.name.trim() : existing.name,
      company_name:
        supplierData.company_name !== undefined
          ? supplierData.company_name?.trim() || null
          : existing.company_name || null,
      phone:
        supplierData.phone !== undefined
          ? supplierData.phone?.trim() || null
          : existing.phone || null,
      email:
        supplierData.email !== undefined
          ? supplierData.email?.trim() || null
          : existing.email || null,
      address:
        supplierData.address !== undefined
          ? supplierData.address?.trim() || null
          : existing.address || null,
      contact_person:
        supplierData.contact_person !== undefined
          ? supplierData.contact_person?.trim() || null
          : existing.contact_person || null,
      notes:
        supplierData.notes !== undefined
          ? supplierData.notes?.trim() || null
          : existing.notes || null,
      updated_at: now,
      _unsynced: !isSynced,
      is_offline: !isSynced,
      _modifiedAt: Date.now(),
    };
    const updated = suppliers.map((s) => (s.id === supplierData.id ? savedSupplier : s));
    setLocalData(STORAGE_KEYS.SUPPLIERS, updated);
  } else {
    const newId = isValidUuid(supplierData.id) ? supplierData.id! : generateUuid();
    savedSupplier = {
      id: newId,
      name: supplierData.name.trim(),
      company_name: supplierData.company_name?.trim() || null,
      phone: supplierData.phone?.trim() || null,
      email: supplierData.email?.trim() || null,
      address: supplierData.address?.trim() || null,
      contact_person: supplierData.contact_person?.trim() || null,
      opening_balance: Number(supplierData.opening_balance) || 0,
      current_payable: Number(supplierData.current_payable ?? supplierData.opening_balance) || 0,
      notes: supplierData.notes?.trim() || null,
      created_at: now,
      updated_at: now,
      _unsynced: !isSynced,
      is_offline: !isSynced,
      _modifiedAt: Date.now(),
    };
    setLocalData(STORAGE_KEYS.SUPPLIERS, [savedSupplier, ...suppliers]);
  }

  // Audit Log
  logProcurementAudit({
    action: isUpdate ? "UPDATE_SUPPLIER" : "CREATE_SUPPLIER",
    entity_type: "Supplier",
    entity_id: savedSupplier.id,
    reference: savedSupplier.name,
    supplier_name: savedSupplier.name,
    user: "Admin",
    details: isUpdate
      ? `Updated supplier details for ${savedSupplier.name}${savedSupplier.phone ? ` (Phone: ${savedSupplier.phone})` : ""}`
      : `Created new supplier ${savedSupplier.name} with initial opening balance ৳${savedSupplier.opening_balance || 0}`,
    amount: savedSupplier.opening_balance,
  });

  dispatchGlobalStateUpdate({ type: "supplier_updated", supplierId: savedSupplier.id });

  // Background Cloud Sync to Supabase SSOT (skipped when caller already persisted to Supabase)
  if (!options?.skipCloudSync) {
    try {
      const cleanSupplier = sanitizeSupplierPayload(savedSupplier, !isUpdate);
      executeWithSchemaResilience("suppliers", cleanSupplier, (p) =>
        supabase.from("suppliers").upsert(p)
      ).then(
        ({ error }) => {
          if (!error) {
            const current = getLocalData<Supplier[]>(STORAGE_KEYS.SUPPLIERS, []);
            setLocalData(
              STORAGE_KEYS.SUPPLIERS,
              current.map((s) => (s.id === savedSupplier.id ? { ...s, _unsynced: false, is_offline: false } : s)),
              null,
              true
            );
          } else {
            console.warn("Supabase supplier upsert notice:", error.message);
          }
        },
        (err) => console.warn("Supabase supplier upsert notice:", err)
      );
    } catch (err) {
      console.warn("Supabase supplier sync error:", err);
    }
  }

  return savedSupplier;
}

/**
 * Saves a new Purchase Invoice:
 * 1. Inserts the Purchase Invoice with frozen immutable line-item rates.
 * 2. Increments inventory stock for each product.
 * 3. Logs "Stock In" warehouse transactions for traceability.
 * 4. Adds to Supplier's current payable balance.
 */
export function savePurchaseInvoice(
  invoiceData: Omit<PurchaseInvoice, "id" | "created_at" | "updated_at"> & { id?: string },
  options?: { skipCloudSync?: boolean; synced?: boolean; serverPayment?: SupplierPayment | null }
): PurchaseInvoice {
  const invoices = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
  const now = new Date().toISOString();
  const invoiceId = isValidUuid(invoiceData.id) ? invoiceData.id! : generateUuid();
  const invoiceNumber = invoiceData.invoice_number?.trim() || generatePurchaseInvoiceNumber(invoices);
  const isSynced = Boolean(options?.synced);
  const skipCloud = Boolean(options?.skipCloudSync);

  // Idempotency guard: prevent duplicate purchase invoice entries and double stock increments
  const existingInvoice = invoices.find(
    (i) => (invoiceId && i.id === invoiceId) || (invoiceNumber && i.invoice_number?.trim().toUpperCase() === invoiceNumber.toUpperCase())
  );
  if (existingInvoice) {
    console.warn(`Idempotency guard: Purchase invoice ${invoiceNumber} already recorded.`);
    return existingInvoice;
  }

  const totalAmount = r2(invoiceData.total_amount || 0);
  const paidAmount = r2(invoiceData.paid_amount || 0);
  const dueAmount = r2(Math.max(0, totalAmount - paidAmount));

  const newInvoice: PurchaseInvoice = {
    ...invoiceData,
    id: invoiceId,
    invoice_number: invoiceNumber,
    total_amount: totalAmount,
    paid_amount: paidAmount,
    due_amount: dueAmount,
    status: dueAmount <= 0 && totalAmount > 0 ? "Paid" : paidAmount > 0 ? "Partially Paid" : "Received",
    created_at: now,
    updated_at: now,
    _unsynced: !isSynced,
    is_offline: !isSynced,
    _modifiedAt: Date.now(),
  };

  // 1. Save invoice
  setLocalData(STORAGE_KEYS.PURCHASE_INVOICES, [newInvoice, ...invoices]);

  // 2. Increment stock quantity for each line item in Product Inventory & Warehouse (Single source of truth)
  // PROC-01: Aggregate duplicate product lines & prevent duplicate Stock In transactions for the same (reference, product_id)
  if (Array.isArray(newInvoice.items) && newInvoice.items.length > 0) {
    const existingTransactions = getLocalData<any>(STORAGE_KEYS.TRANSACTIONS, []);
    const newTransactions: any[] = [];
    const whName = (newInvoice as any).warehouse || "Main Warehouse";
    const invRefUpper = String(newInvoice.invoice_number || "").trim().toUpperCase();
    const txDateKey = getDhakaDateKey(newInvoice.invoice_date) || getDhakaTodayDateKey();

    const aggregatedItems = new Map<string, { product_id: string; product_name: string; quantity: number; purchase_rate: number }>();
    newInvoice.items.forEach((item) => {
      const pid = String(item.product_id || "").trim();
      const qty = Math.max(0, Math.round(Number(item.quantity) || 0));
      if (!pid || qty <= 0) return;
      const prev = aggregatedItems.get(pid);
      if (prev) {
        prev.quantity += qty;
      } else {
        aggregatedItems.set(pid, {
          product_id: pid,
          product_name: item.product_name || "Product",
          quantity: qty,
          purchase_rate: Number(item.purchase_rate || 0),
        });
      }
    });

    aggregatedItems.forEach((agg) => {
      const alreadyHasStockIn = existingTransactions.some(
        (tx: any) =>
          String(tx?.reference || "").trim().toUpperCase() === invRefUpper &&
          String(tx?.product_id || "").trim() === agg.product_id &&
          String(tx?.transaction_type || "").toLowerCase() === "stock in"
      );
      if (alreadyHasStockIn) return;

      // Single source of truth: adjustProductStock updates products & warehouse inventory (skip remote update when RPC already applied atomically)
      adjustProductStock(agg.product_id, agg.quantity, whName, { skipRemoteProductUpdate: skipCloud });

      newTransactions.push({
        id: generateUuid(),
        product_id: agg.product_id,
        transaction_type: "Stock In",
        quantity: agg.quantity,
        from_warehouse: `Supplier: ${newInvoice.supplier_name}`,
        to_warehouse: whName,
        reference: newInvoice.invoice_number,
        notes: `Procurement Chalan ${newInvoice.invoice_number} - ${agg.product_name} (${agg.quantity} pcs @ ${formatCurrency(agg.purchase_rate)})`,
        transaction_date: txDateKey,
        created_at: now,
        _unsynced: !isSynced,
        is_offline: !isSynced,
        _modifiedAt: Date.now(),
      });
    });

    if (newTransactions.length > 0) {
      setLocalData(STORAGE_KEYS.TRANSACTIONS, [...newTransactions, ...existingTransactions], null, true, false);
    }

    // Background sync stock transactions to Supabase (skipped when atomic RPC already inserted them)
    if (!skipCloud && newTransactions.length > 0) {
      try {
        const dbTxPayload = newTransactions.map((tx: any) => sanitizeStockTxPayload(tx, true));
        supabase
          .from("stock_transactions")
          .insert(dbTxPayload)
          .then(
            ({ error }) => {
              if (!error) {
                const currentTx = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
                const txIdSet = new Set(newTransactions.map((t) => t.id));
                const reconciledTx = currentTx.map((t) => txIdSet.has(t.id) ? { ...t, _unsynced: false, is_offline: false } : t);
                setLocalData(STORAGE_KEYS.TRANSACTIONS, reconciledTx, null, true);
              } else {
                console.warn("Supabase stock_transactions insert notice:", error.message);
              }
            },
            (err) => console.warn("Supabase stock_transactions insert notice:", err)
          );
      } catch (err) {
        console.warn("Supabase stock tx error:", err);
      }
    }
  }

  // 3. Add to Supplier's current payable balance
  const suppliers = getSuppliers();
  const supplierIndex = suppliers.findIndex((s) => s.id === newInvoice.supplier_id);
  if (supplierIndex >= 0) {
    const sup = suppliers[supplierIndex];
    const prevPayable = Number(sup.current_payable || 0);
    // Net payable increase is the invoice amount minus any immediate payment made upon purchase
    const newPayable = r2(prevPayable + dueAmount);
    suppliers[supplierIndex] = {
      ...sup,
      current_payable: newPayable,
      updated_at: now,
    };
    setLocalData(STORAGE_KEYS.SUPPLIERS, suppliers, null, true, false);
  }

  // If immediate payment was made with invoice, record supplier payment in localStorage (and Supabase only if not already inserted by atomic RPC)
  if (paidAmount > 0) {
    const srvPay = options?.serverPayment;
    const paymentId = srvPay?.id && isValidUuid(srvPay.id) ? srvPay.id : generateUuid();
    const nextPayNum = srvPay?.payment_number || getNextSupplierPaymentNumber();
    const paymentRecord: SupplierPayment = {
      id: paymentId,
      payment_number: nextPayNum,
      supplier_id: newInvoice.supplier_id,
      supplier_name: newInvoice.supplier_name,
      amount: paidAmount,
      payment_mode: srvPay?.payment_mode || "Cash",
      reference_no: srvPay?.reference_no || nextPayNum,
      payment_date: srvPay?.payment_date || newInvoice.invoice_date || now,
      notes: srvPay?.notes || `Advance/Initial payment on Chalan ${newInvoice.invoice_number}`,
      created_at: srvPay?.created_at || now,
      invoice_id: invoiceId,
      chalan_id: invoiceId,
      _unsynced: !isSynced,
      is_offline: !isSynced,
      _modifiedAt: Date.now(),
    };
    const payments = getSupplierPayments().filter((p) => p.id !== paymentId);
    setLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, [paymentRecord, ...payments], null, true, false);
    recordSupplierPaymentExpense(paymentRecord, { skipCloudSync: skipCloud });

    if (!skipCloud) {
      try {
        const cleanUpfrontPay = sanitizeSupplierPaymentPayload(paymentRecord, true);
        executeWithSchemaResilience("supplier_payments", cleanUpfrontPay, (p) =>
          supabase.from("supplier_payments").upsert(p)
        ).then(
          ({ error }) => {
            if (!error) {
              const currentPays = getLocalData<SupplierPayment[]>(STORAGE_KEYS.SUPPLIER_PAYMENTS, []);
              const updatedPays = currentPays.map((p) =>
                p.id === paymentRecord.id ? { ...p, _unsynced: false, is_offline: false } : p
              );
              setLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, updatedPays, null, true);
            } else {
              console.warn("Supabase upfront supplier_payments insert notice:", error.message);
            }
          },
          (err) => console.warn("Supabase upfront supplier_payments insert notice:", err)
        );
      } catch (err) {
        console.warn("Supabase upfront supplier payment sync error:", err);
      }
    }
  }

  // Audit Log
  logProcurementAudit({
    action: "CREATE_INVOICE",
    entity_type: "Invoice",
    entity_id: newInvoice.id,
    reference: newInvoice.invoice_number,
    supplier_name: newInvoice.supplier_name,
    user: "Admin",
    details: `Created Purchase Chalan ${newInvoice.invoice_number} (${newInvoice.items?.length || 0} line items) for ৳${newInvoice.total_amount}. Due: ৳${newInvoice.due_amount}`,
    amount: newInvoice.total_amount,
    metadata: {
      itemsCount: newInvoice.items?.length || 0,
      paidAmount: newInvoice.paid_amount,
      dueAmount: newInvoice.due_amount,
    },
  });

  dispatchGlobalStateUpdate({ type: "purchase_invoice_created", invoiceId });

  // Background Cloud Sync to Supabase SSOT (skipped when caller already persisted via atomic RPC or direct insert)
  if (!skipCloud) {
    try {
      const cleanInvoice = sanitizePurchaseInvoicePayload(newInvoice, true);
      executeWithSchemaResilience("purchase_invoices", cleanInvoice, (p) =>
        supabase.from("purchase_invoices").upsert(p)
      ).then(
        ({ error }) => {
          if (!error) {
            const current = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
            const updated = current.map((i) => i.id === newInvoice.id ? { ...i, _unsynced: false, is_offline: false } : i);
            setLocalData(STORAGE_KEYS.PURCHASE_INVOICES, updated, null, true);
          } else {
            console.warn("Supabase purchase_invoices upsert notice:", error.message);
          }
        },
        (err) => console.warn("Supabase purchase_invoices upsert notice:", err)
      );
    } catch (err) {
      console.warn("Supabase purchase invoice sync error:", err);
    }
  }

  return newInvoice;
}

/**
 * Records a Cash Outflow / Expense entry in central Cash Book & Expenses for a Supplier Payment.
 */
export function recordSupplierPaymentExpense(
  payment: SupplierPayment,
  options?: { skipCloudSync?: boolean; serverExpense?: Expense | null }
): Expense | null {
  const isDebitNote =
    payment.payment_type === "Debit Note" ||
    payment.payment_mode === "Debit Note" ||
    (payment.reference_no && payment.reference_no.startsWith("DN-"));

  if (isDebitNote) return null;

  const amount = r2(Number(payment.amount) || 0);
  if (amount <= 0) return null;

  const legacyExpenseId = `exp-spay-${payment.id}`;
  const now = new Date().toISOString();
  const dateVal = getDhakaDateKey(payment.payment_date || payment.created_at) || getDhakaTodayDateKey();
  const voucherRef = payment.payment_number || payment.reference_no || `PAY-${String(payment.id).slice(0, 6)}`;
  const supplierName = payment.supplier_name || "Supplier";
  const desc = `Supplier Payment - ${supplierName} (${voucherRef})`;
  const metaSuffix = `${payment.bank_name ? ` [Bank: ${payment.bank_name}]` : ""}${payment.cheque_no ? ` [Chq: ${payment.cheque_no}]` : ""}${payment.transaction_id ? ` [Txn: ${payment.transaction_id}]` : ""}${payment.invoice_id ? ` [Inv: ${payment.invoice_id}]` : ""}`;
  const notes = payment.notes
    ? `${payment.notes} (Mode: ${payment.payment_mode || "Cash"})${metaSuffix}`
    : `Payment via ${payment.payment_mode || "Cash"} (Mode: ${payment.payment_mode || "Cash"})${metaSuffix}`;

  const existingExpenses = getExpenses();
  const existingMatch = existingExpenses.find(
    (e) =>
      e.id === legacyExpenseId ||
      e.description === desc ||
      (e.category === "Supplier Payment" && voucherRef && e.description?.includes(voucherRef))
  );
  const srvExp = options?.serverExpense;
  const expenseId =
    srvExp?.id && isValidUuid(srvExp.id)
      ? srvExp.id
      : existingMatch && isValidUuid(existingMatch.id)
        ? existingMatch.id
        : generateUuid();

  const expenseRecord: Expense = srvExp
    ? ({
        ...srvExp,
        id: expenseId,
        _unsynced: false,
        is_offline: false,
        _modifiedAt: Date.now(),
      } as any)
    : ({
        id: expenseId,
        category: "Supplier Payment",
        description: desc,
        amount: amount,
        expense_date: dateVal,
        recorded_by: "Admin",
        notes: notes,
        created_at: payment.created_at || now,
        _unsynced: !options?.skipCloudSync,
        is_offline: !options?.skipCloudSync,
        _modifiedAt: Date.now(),
      } as any);

  const filtered = existingExpenses.filter(
    (e) =>
      e.id !== expenseId &&
      e.id !== legacyExpenseId &&
      e.description !== desc &&
      !(e.category === "Supplier Payment" && voucherRef && e.description?.includes(`(${voucherRef})`))
  );
  const updatedExpenses = [expenseRecord, ...filtered];
  setLocalData(STORAGE_KEYS.EXPENSES, updatedExpenses, null, Boolean(options?.skipCloudSync), !options?.skipCloudSync);

  // Background persistence to Supabase using sanitized UUID payload (skipped when atomic RPC already inserted it)
  if (!options?.skipCloudSync) {
    try {
      const cleanExp = sanitizeExpensePayload(expenseRecord, true);
      executeWithSchemaResilience("expenses", cleanExp, (p) =>
        supabase.from("expenses").upsert(p, { onConflict: "id" })
      ).then(undefined, (err) => console.warn("Notice syncing supplier payment expense to Supabase:", err));
    } catch (err) {
      console.warn("Notice: Exception syncing supplier payment expense to Supabase:", err);
    }
  }

  return expenseRecord;
}

/**
 * Checks whether an expense record represents a supplier procurement payment.
 */
export function isSupplierPaymentExpense(expense?: any | null): boolean {
  if (!expense) return false;
  const cat = String(expense.category || "").trim().toLowerCase();
  const idStr = String(expense.id || "");
  const desc = String(expense.description || "").toLowerCase();
  return (
    cat === "supplier payment" ||
    cat === "supplier payments" ||
    cat.includes("supplier payment") ||
    idStr.startsWith("exp-spay-") ||
    desc.startsWith("supplier payment")
  );
}

/**
 * Ensures all non-debit-note supplier payments have a corresponding cash outflow entry in Expenses.
 */
export function syncSupplierPaymentsToExpenses(
  currentExpenses?: Expense[],
  options?: { silent?: boolean; skipCloudWrite?: boolean }
): Expense[] {
  const isSilent = Boolean(options?.silent);
  const skipCloudWrite = Boolean(options?.skipCloudWrite);
  const exps = currentExpenses && currentExpenses.length > 0 ? [...currentExpenses] : getExpenses();
  const deletedExpIds = getDeletedIds(STORAGE_KEYS.DELETED_EXPENSES);
  const deletedPayIds = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS);
  const supplierPayments = getSupplierPayments();

  let hasChanges = false;
  const expMap = new Map<string, Expense>();
  // PERF-04: Pre-index supplier payment expenses by voucher reference so lookup is O(1) instead of O(P * E)
  const expByVoucherUpper = new Map<string, Expense>();
  exps.forEach((e) => {
    if (!deletedExpIds.has(e.id)) {
      expMap.set(String(e.id), e);
      if (e.category === "Supplier Payment" && e.description) {
        const match = String(e.description).match(/\(([^()]+)\)\s*$/);
        if (match && match[1]) {
          expByVoucherUpper.set(match[1].trim().toUpperCase(), e);
        }
      }
    }
  });

  supplierPayments.forEach((sp) => {
    const refStr = String(sp.reference_no || sp.payment_number || "").trim();
    const notesStr = String(sp.notes || "").trim();
    // CALC-12: Robust Debit Note detection even if cloud sync stripped `payment_type` or user chose a custom reference without `DN-`
    const isDebitNote =
      sp.payment_type === "Debit Note" ||
      sp.payment_mode === "Debit Note" ||
      String((sp as any).payment_method || "").toLowerCase() === "debit_note" ||
      /^DN-/i.test(refStr) ||
      /\[DEBIT_NOTE\]/i.test(notesStr) ||
      /purchase return|debit note/i.test(notesStr);

    if (isDebitNote) return;

    const amount = r2(Number(sp.amount) || 0);
    if (amount <= 0) return;

    const voucherRef = sp.payment_number || sp.reference_no || `PAY-${String(sp.id).slice(0, 6)}`;
    const voucherUpper = voucherRef.trim().toUpperCase();
    const legacyExpId = `exp-spay-${sp.id}`;
    const deterministicExpId = deterministicUuid(`exp-spay:${sp.id}`);
    if (
      deletedExpIds.has(legacyExpId) ||
      deletedExpIds.has(deterministicExpId) ||
      deletedExpIds.has(`sp-ref:${voucherUpper}`) ||
      deletedPayIds.has(String(sp.id)) ||
      deletedPayIds.has(voucherUpper)
    ) {
      return;
    }
    const supplierName = sp.supplier_name || "Supplier";
    const expectedDesc = `Supplier Payment - ${supplierName} (${voucherRef})`;

    // O(1) lookup by deterministic UUID, legacy ID, or indexed voucher reference
    const existingEntry =
      expMap.get(deterministicExpId) ||
      expMap.get(legacyExpId) ||
      expByVoucherUpper.get(voucherUpper);

    if (existingEntry) {
      if (deletedExpIds.has(existingEntry.id)) return;
      if (!isValidUuid(existingEntry.id)) {
        const upgradedExp: Expense = {
          ...existingEntry,
          id: deterministicExpId,
        };
        expMap.delete(existingEntry.id);
        expMap.set(deterministicExpId, upgradedExp);
        expByVoucherUpper.set(voucherUpper, upgradedExp);
        hasChanges = true;
        if (!skipCloudWrite) {
          try {
            const cleanExp = sanitizeExpensePayload(upgradedExp, true);
            supabase
              .from("expenses")
              .upsert(cleanExp, { onConflict: "id" })
              .then(undefined, (err) => console.warn("Supabase expense upgrade sync notice:", err));
          } catch (err) {
            console.warn("Expense upgrade sync exception:", err);
          }
        }
      }
      return;
    }

    const now = new Date().toISOString();
    const newExp: Expense = {
      id: deterministicExpId,
      category: "Supplier Payment",
      description: expectedDesc,
      amount: amount,
      expense_date: sp.payment_date || (sp.created_at ? getDhakaDateKey(sp.created_at) : getDhakaTodayDateKey()),
      recorded_by: "Admin",
      notes: sp.notes || `Supplier payment via ${sp.payment_mode || "Cash"}`,
      created_at: sp.created_at || now,
    };
    expMap.set(deterministicExpId, newExp);
    expByVoucherUpper.set(voucherUpper, newExp);
    hasChanges = true;

    // Sync to Supabase using deterministic UUID so multi-device syncs upsert the exact same row (zero duplicates)
    if (!skipCloudWrite) {
      try {
        const cleanExp = sanitizeExpensePayload(newExp, true);
        supabase
          .from("expenses")
          .upsert(cleanExp, { onConflict: "id" })
          .then(undefined, (err) => console.warn("Supabase expense sync notice:", err));
      } catch (err) {
        console.warn("Expense sync exception:", err);
      }
    }
  });

  const result = Array.from(expMap.values()).sort(
    (a, b) => new Date(b.expense_date || b.created_at || 0).getTime() - new Date(a.expense_date || a.created_at || 0).getTime()
  );

  if (hasChanges) {
    setLocalData(STORAGE_KEYS.EXPENSES, result, null, isSilent, !isSilent);
  }

  return result;
}

/**
 * Saves a Supplier Payment:
 * 1. Inserts the payment transaction.
 * 2. Deducts payable balance from the supplier.
 * 3. Auto-allocates payments to purchase invoices and updates them.
 * 4. Records Cash Outflow / Expense entry in Cash Book.
 * 5. Dispatches global state update.
 */
export function saveSupplierPayment(
  paymentData: Omit<SupplierPayment, "id" | "created_at"> & { id?: string },
  options?: { skipCloudSync?: boolean; synced?: boolean; serverExpense?: Expense | null }
): SupplierPayment {
  const payments = getSupplierPayments();
  const now = new Date().toISOString();
  const paymentId = isValidUuid(paymentData.id) ? paymentData.id! : generateUuid();
  const amount = r2(Number(paymentData.amount) || 0);
  const isSynced = Boolean(options?.synced);
  const skipCloud = Boolean(options?.skipCloudSync);

  const isDebitNote =
    paymentData.payment_type === "Debit Note" ||
    paymentData.payment_mode === "Debit Note" ||
    (paymentData.reference_no && paymentData.reference_no.startsWith("DN-"));

  // Ensure standardized sequential PAY-XXXX voucher number for payments
  let finalPaymentNumber = paymentData.payment_number;
  if (!isDebitNote) {
    if (!finalPaymentNumber || !/^PAY-\d{4,}$/i.test(finalPaymentNumber)) {
      finalPaymentNumber = generateSupplierVoucherNumber(payments);
    }
  }

  const finalReferenceNo = isDebitNote
    ? paymentData.reference_no || generateDebitNoteNumber(payments)
    : finalPaymentNumber;

  // Idempotency guard: prevent duplicate supplier payment entries and double payable deductions
  const existingPayment = payments.find(
    (p) => (paymentId && p.id === paymentId) || (finalPaymentNumber && p.payment_number === finalPaymentNumber)
  );
  if (existingPayment) {
    console.warn(`Idempotency guard: Supplier payment ${finalPaymentNumber} already recorded.`);
    return existingPayment;
  }

  const newPayment: SupplierPayment = {
    ...paymentData,
    id: paymentId,
    payment_number: finalPaymentNumber,
    reference_no: finalReferenceNo,
    amount,
    created_at: now,
    _unsynced: !isSynced,
    is_offline: !isSynced,
    _modifiedAt: Date.now(),
  };

  // 1. Save payment
  const allPayments = [newPayment, ...payments];
  setLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, allPayments);

  // 2. Deduct from Supplier's current payable balance
  const suppliers = getSuppliers();
  const supplierIndex = suppliers.findIndex((s) => s.id === newPayment.supplier_id);
  if (supplierIndex >= 0) {
    const sup = suppliers[supplierIndex];
    const prevPayable = Number(sup.current_payable || 0);
    // Preserve signed advance balances (negative = advance paid to supplier)
    const newPayable = r2(prevPayable - amount);
    suppliers[supplierIndex] = {
      ...sup,
      current_payable: newPayable,
      updated_at: now,
    };
    setLocalData(STORAGE_KEYS.SUPPLIERS, suppliers, null, true, false);
  }

  // 3. Update all purchase invoices in storage with updated paid_amount, due_amount, status
  const rawInvoices = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
  if (Array.isArray(rawInvoices) && rawInvoices.length > 0) {
    const updatedInvoices = calculateInvoicesWithPayments(rawInvoices, allPayments);
    setLocalData(STORAGE_KEYS.PURCHASE_INVOICES, updatedInvoices, null, true, false);

    // Sync any purchase invoices whose paid/due/status changed to Supabase (skipped when atomic RPC already recalculated)
    if (!skipCloud) {
      updatedInvoices.forEach((inv) => {
        const prev = rawInvoices.find((r) => r.id === inv.id);
        if (
          isValidUuid(inv.id) &&
          (!prev || prev.paid_amount !== inv.paid_amount || prev.due_amount !== inv.due_amount || prev.status !== inv.status)
        ) {
          const cleanInv = sanitizePurchaseInvoicePayload(inv, false);
          supabase
            .from("purchase_invoices")
            .update(cleanInv)
            .eq("id", inv.id)
            .then(undefined, () => {});
        }
      });
    }
  }

  // Audit Log
  logProcurementAudit({
    action: isDebitNote ? "RECORD_DEBIT_NOTE" : "RECORD_PAYMENT",
    entity_type: isDebitNote ? "Debit Note" : "Payment",
    entity_id: newPayment.id,
    reference: newPayment.payment_number || newPayment.reference_no || "",
    supplier_name: newPayment.supplier_name,
    user: "Admin",
    details: isDebitNote
      ? `Recorded Purchase Return / Debit Note ${newPayment.reference_no} for ৳${newPayment.amount}. Reason: ${newPayment.notes || newPayment.reason || "Damaged goods return"}`
      : `Recorded voucher ${newPayment.payment_number} for ৳${newPayment.amount} via ${newPayment.payment_mode}${newPayment.bank_name ? ` (${newPayment.bank_name})` : ""}${newPayment.cheque_no ? ` [Chq #${newPayment.cheque_no}]` : ""}${newPayment.transaction_id ? ` [Txn ID: ${newPayment.transaction_id}]` : ""}`,
    amount: newPayment.amount,
    metadata: {
      payment_mode: newPayment.payment_mode,
      bank_name: newPayment.bank_name,
      cheque_no: newPayment.cheque_no,
      transaction_id: newPayment.transaction_id,
    },
  });

  // 4. Record Cash Outflow/Expense entry in Cash Book & Accounts
  if (!isDebitNote && amount > 0) {
    recordSupplierPaymentExpense(newPayment, { skipCloudSync: skipCloud, serverExpense: options?.serverExpense });
  }

  dispatchGlobalStateUpdate({ type: "supplier_payment_recorded", paymentId });

  // Background Cloud Sync to Supabase SSOT (skipped when caller already persisted via atomic RPC or direct insert)
  if (!skipCloud) {
    try {
      const cleanPayment = sanitizeSupplierPaymentPayload(newPayment, true);
      executeWithSchemaResilience("supplier_payments", cleanPayment, (p) =>
        supabase.from("supplier_payments").upsert(p)
      ).then(
        ({ error }) => {
          if (!error) {
            const current = getLocalData<SupplierPayment[]>(STORAGE_KEYS.SUPPLIER_PAYMENTS, []);
            const updated = current.map((p) => p.id === newPayment.id ? { ...p, _unsynced: false, is_offline: false } : p);
            setLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, updated, null, true);
          } else {
            console.warn("Supabase supplier_payments upsert notice:", error.message);
          }
        },
        (err) => console.warn("Supabase supplier payment sync error:", err)
      );
    } catch (err) {
      console.warn("Supabase supplier payment sync error:", err);
    }
  }

  return newPayment;
}

/**
 * Saves a Supplier Debit Note (Purchase Return for damaged goods):
 * 1. Inserts the debit note as a supplier payment with payment_type="Debit Note" and reference "DN-YYYY-XXX".
 * 2. Deducts the amount from the supplier's payable balance.
 * 3. Auto-allocates to invoices and updates global state.
 */
export function saveSupplierDebitNote(
  data: {
    id?: string;
    supplier_id: string;
    supplier_name: string;
    amount: number;
    reference_no?: string;
    payment_date?: string;
    reason?: string;
    notes?: string;
    invoice_id?: string;
    returnedItems?: Array<{ product_id: string; quantity: number }>;
  },
  options?: { skipCloudSync?: boolean; synced?: boolean }
): SupplierPayment {
  const existingPayments = getSupplierPayments();
  const dnNumber = data.reference_no?.trim() || generateDebitNoteNumber(existingPayments);
  const now = new Date().toISOString();
  const rawNote = data.notes || data.reason || "Purchase Return / Debit Note";
  // Embed [DEBIT_NOTE] marker so cloud sync never mistakes a custom-numbered Debit Note for a cash expense (CALC-12)
  const taggedNotes = /\[DEBIT_NOTE\]/i.test(rawNote) ? rawNote : `[DEBIT_NOTE] ${rawNote}`;

  const debitNotePayment = saveSupplierPayment(
    {
      id: data.id && isValidUuid(data.id) ? data.id : generateUuid(),
      payment_number: dnNumber,
      supplier_id: data.supplier_id,
      supplier_name: data.supplier_name,
      amount: data.amount,
      payment_mode: "Debit Note",
      payment_type: "Debit Note",
      reference_no: dnNumber,
      payment_date: data.payment_date || getDhakaTodayDateKey(),
      reason: data.reason || "Damaged goods return",
      notes: taggedNotes,
      invoice_id: data.invoice_id,
    },
    options
  );

  // CALC-09: NEVER log bogus qty=1 Stock Out on prods[0]!
  // Only deduct real SKU stock when specific returned items & quantities are provided.
  if (Array.isArray(data.returnedItems) && data.returnedItems.length > 0) {
    try {
      const existingTx = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
      const newTxs: any[] = [];
      for (const ret of data.returnedItems) {
        const pid = String(ret?.product_id || "").trim();
        const qty = Math.max(0, Math.round(Number(ret?.quantity) || 0));
        if (!pid || qty <= 0) continue;
        adjustProductStock(pid, -qty, "Main Warehouse");
        const dnTx = {
          id: generateUuid(),
          product_id: pid,
          transaction_type: "Stock Out",
          quantity: qty,
          from_warehouse: "Main",
          to_warehouse: `Supplier Return: ${data.supplier_name}`,
          reference: dnNumber,
          notes: `Debit Note ${dnNumber} - Returned ${qty} pcs - ${rawNote}`,
          transaction_date: data.payment_date ? parseDhakaDateTimeToIso(data.payment_date) : now,
          created_at: now,
        };
        newTxs.push(dnTx);
        if (isValidUuid(pid)) {
          const cleanDnTx = sanitizeStockTxPayload(dnTx, true);
          supabase
            .from("stock_transactions")
            .upsert(cleanDnTx)
            .then(undefined, () => {});
        }
      }
      if (newTxs.length > 0) {
        setLocalData(STORAGE_KEYS.TRANSACTIONS, [...newTxs, ...(Array.isArray(existingTx) ? existingTx : [])], null, true);
      }
    } catch {
      // Non-critical
    }
  }

  return debitNotePayment;
}

/**
 * Fully synchronizes and recalculates suppliers' current_payable balances and purchase invoices.
 * Accepts `{ silent, skipCloudWrite }` so background cloud pulls recompute balances cleanly
 * without firing redundant Supabase UPDATEs or cross-device Realtime broadcast loops (SYNC-03).
 */
export function recalculateSupplierBalances(options?: {
  silent?: boolean;
  skipCloudWrite?: boolean;
}): void {
  const isSilent = Boolean(options?.silent);
  const skipCloudWrite = Boolean(options?.skipCloudWrite);
  const suppliers = getSuppliers();
  const rawInvoices = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
  const payments = getSupplierPayments();

  const updatedInvoices = calculateInvoicesWithPayments(rawInvoices, payments);
  setLocalData(STORAGE_KEYS.PURCHASE_INVOICES, updatedInvoices, null, isSilent, !isSilent);

  // PERF-04: Pre-index raw invoices & suppliers by ID/name so updates and totals run in O(S + I + P)
  const rawInvoiceById = new Map<string, PurchaseInvoice>();
  for (let i = 0; i < rawInvoices.length; i++) {
    if (rawInvoices[i]?.id) rawInvoiceById.set(rawInvoices[i].id, rawInvoices[i]);
  }

  // Sync any recalculated purchase invoice paid/due/status changes to Supabase
  if (!skipCloudWrite) {
    updatedInvoices.forEach((inv) => {
      const prev = rawInvoiceById.get(inv.id);
      if (
        isValidUuid(inv.id) &&
        (!prev || prev.paid_amount !== inv.paid_amount || prev.due_amount !== inv.due_amount || prev.status !== inv.status)
      ) {
        const cleanInv = sanitizePurchaseInvoicePayload(inv, false);
        supabase
          .from("purchase_invoices")
          .update(cleanInv)
          .eq("id", inv.id)
          .then(undefined, () => {});
      }
    });
  }

  const supplierById = new Map<string, Supplier>();
  const supplierByNormName = new Map<string, Supplier>();
  for (let i = 0; i < suppliers.length; i++) {
    const s = suppliers[i];
    if (s?.id) supplierById.set(String(s.id), s);
    const norm = String(s?.name || "").trim().toLowerCase();
    if (norm && !supplierByNormName.has(norm)) supplierByNormName.set(norm, s);
  }
  const primarySupplier = suppliers[0];

  const resolveSupId = (rec: { supplier_id?: string | null; supplier_name?: string | null }): string => {
    if (rec.supplier_id && supplierById.has(String(rec.supplier_id))) return String(rec.supplier_id);
    const norm = String(rec.supplier_name || "").trim().toLowerCase();
    if (norm && supplierByNormName.has(norm)) return String(supplierByNormName.get(norm)!.id);
    if (suppliers.length <= 1 && primarySupplier?.id) return String(primarySupplier.id);
    const matched = suppliers.find((s) => matchesSupplierRecord(rec, s, suppliers.length));
    return matched ? String(matched.id) : "";
  };

  const purchaseTotalBySup = new Map<string, number>();
  for (let i = 0; i < updatedInvoices.length; i++) {
    const inv = updatedInvoices[i];
    const sid = resolveSupId(inv);
    if (sid) {
      purchaseTotalBySup.set(sid, (purchaseTotalBySup.get(sid) || 0) + (Number(inv.total_amount) || 0));
    }
  }

  const paidTotalBySup = new Map<string, number>();
  for (let i = 0; i < payments.length; i++) {
    const pay = payments[i];
    const sid = resolveSupId(pay);
    if (sid) {
      paidTotalBySup.set(sid, (paidTotalBySup.get(sid) || 0) + (Number(pay.amount) || 0));
    }
  }

  const recalculatedSuppliers = suppliers.map((sup) => {
    const opening = Number(sup.opening_balance || 0);
    const totalPurchased = purchaseTotalBySup.get(String(sup.id)) || 0;
    const totalPaid = paidTotalBySup.get(String(sup.id)) || 0;
    // CALC-17: Preserve exact signed net balance so supplier advances (< 0) are never silently erased
    const signedPayable = r2(opening + totalPurchased - totalPaid);
    return {
      ...sup,
      current_payable: signedPayable,
    };
  });

  setLocalData(STORAGE_KEYS.SUPPLIERS, recalculatedSuppliers, null, isSilent, !isSilent);

  // Sync recalculated supplier payables back to Supabase (DEL-03)
  if (!skipCloudWrite) {
    recalculatedSuppliers.forEach((sup) => {
      const prev = supplierById.get(String(sup.id));
      if (isValidUuid(sup.id) && (!prev || prev.current_payable !== sup.current_payable)) {
        supabase
          .from("suppliers")
          .update({ current_payable: sup.current_payable, updated_at: new Date().toISOString() })
          .eq("id", sup.id)
          .then(undefined, () => {});
      }
    });
  }

  if (!isSilent) {
    dispatchGlobalStateUpdate({ type: "supplier_balances_recalculated" });
  }
}

/**
 * CRIT-002 / CALC-13 / CALC-17: Calculates historical supplier payables & supplier advance deposits up to a given Dhaka date.
 * Accepts optional cloud-fetched `(suppliers, invoices, payments)` so ReportsPage Balance Sheet never relies solely on localStorage!
 */
export function calculateSupplierPayablesUpToDate(
  asOfDate?: string,
  cloudData?: {
    suppliers?: Supplier[];
    purchaseInvoices?: PurchaseInvoice[];
    supplierPayments?: SupplierPayment[];
  }
): {
  totalPayable: number;
  totalSupplierAdvance: number;
  netPayable: number;
  payableBySupplierId: Map<string, number>;
} {
  const suppliers = cloudData?.suppliers !== undefined ? cloudData.suppliers : getSuppliers();
  const allInvoices =
    cloudData?.purchaseInvoices !== undefined
      ? cloudData.purchaseInvoices
      : getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
  const allPayments =
    cloudData?.supplierPayments !== undefined ? cloudData.supplierPayments : getSupplierPayments();

  const targetDate = asOfDate ? getDhakaDateKey(asOfDate) : "";
  const payableBySupplierId = new Map<string, number>();
  let totalPayable = 0;
  let totalSupplierAdvance = 0;
  let netPayable = 0;

  for (const sup of Array.isArray(suppliers) ? suppliers : []) {
    const opening = Number(sup.opening_balance || 0);

    const supInvoices = (Array.isArray(allInvoices) ? allInvoices : []).filter((inv) => {
      if (!matchesSupplierRecord(inv, sup, suppliers.length)) return false;
      if (!targetDate) return true;
      const d = getDhakaDateKey(inv.invoice_date || inv.created_at);
      return !d || d <= targetDate;
    });

    const supPayments = (Array.isArray(allPayments) ? allPayments : []).filter((pay) => {
      if (!matchesSupplierRecord(pay, sup, suppliers.length)) return false;
      if (!targetDate) return true;
      const d = getDhakaDateKey(pay.payment_date || pay.created_at);
      return !d || d <= targetDate;
    });

    const totalPurchased = supInvoices.reduce((s, i) => s + (Number(i.total_amount) || 0), 0);
    const totalPaid = supPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    const signedBalance = r2(opening + totalPurchased - totalPaid);

    payableBySupplierId.set(sup.id, signedBalance);
    netPayable = r2(netPayable + signedBalance);
    if (signedBalance > 0) {
      totalPayable = r2(totalPayable + signedBalance);
    } else if (signedBalance < 0) {
      totalSupplierAdvance = r2(totalSupplierAdvance + Math.abs(signedBalance));
    }
  }

  return { totalPayable, totalSupplierAdvance, netPayable, payableBySupplierId };
}

/**
 * Updates an existing Purchase Chalan (Invoice), reconciles real SKU stock deltas (CALC-09),
 * syncs to Supabase, and recalculates running balances.
 */
export function updatePurchaseInvoice(
  invoiceId: string,
  updates: Partial<PurchaseInvoice>,
  options?: { skipPrimaryCloudUpdate?: boolean }
): PurchaseInvoice | null {
  const invoices = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
  const index = invoices.findIndex((i) => i.id === invoiceId);
  if (index === -1) return null;

  const existing = invoices[index];
  const now = new Date().toISOString();

  let totalAmount = existing.total_amount;
  if (updates.items && Array.isArray(updates.items) && updates.items.length > 0) {
    totalAmount = r2(
      updates.items.reduce(
        (s, it) =>
          s +
          (Number(it.subtotal || it.total_amount) ||
            (Number(it.quantity) || 0) * (Number(it.purchase_rate) || 0)),
        0
      )
    );
  } else if (updates.total_amount !== undefined) {
    totalAmount = r2(Number(updates.total_amount) || 0);
  }

  // CALC-09: Adjust real SKU stock quantities whenever Purchase Chalan line items/quantities change
  if (updates.items && Array.isArray(updates.items)) {
    const oldQtyByProduct = new Map<string, number>();
    for (const it of Array.isArray(existing.items) ? existing.items : []) {
      const pid = String((it as any)?.product_id || "").trim();
      const q = Math.max(0, Math.round(Number((it as any)?.quantity) || 0));
      if (pid && q > 0) oldQtyByProduct.set(pid, (oldQtyByProduct.get(pid) || 0) + q);
    }

    const newQtyByProduct = new Map<string, number>();
    for (const it of updates.items) {
      const pid = String((it as any)?.product_id || "").trim();
      const q = Math.max(0, Math.round(Number((it as any)?.quantity) || 0));
      if (pid && q > 0) newQtyByProduct.set(pid, (newQtyByProduct.get(pid) || 0) + q);
    }

    const allPids = new Set([...oldQtyByProduct.keys(), ...newQtyByProduct.keys()]);
    const stockAdjTxs: any[] = [];
    for (const pid of allPids) {
      const delta = (newQtyByProduct.get(pid) || 0) - (oldQtyByProduct.get(pid) || 0);
      if (delta === 0) continue;
      adjustProductStock(pid, delta, (existing as any).warehouse || "Main Warehouse");
      const txObj = {
        id: generateUuid(),
        product_id: pid,
        transaction_type: delta > 0 ? "Stock In" : "Stock Out",
        quantity: Math.abs(delta),
        from_warehouse: "Main",
        to_warehouse: "Main",
        reference: updates.invoice_number || existing.invoice_number,
        notes: `Chalan ${updates.invoice_number || existing.invoice_number} edited (${delta > 0 ? `+${delta}` : delta} pcs stock adjustment)`,
        transaction_date: updates.invoice_date ? parseDhakaDateTimeToIso(updates.invoice_date) : now,
        created_at: now,
      };
      stockAdjTxs.push(txObj);
      if (isValidUuid(pid)) {
        supabase
          .from("stock_transactions")
          .insert(sanitizeStockTxPayload(txObj, true))
          .then(undefined, () => {});
      }
    }
    if (stockAdjTxs.length > 0) {
      const existingTx = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
      setLocalData(STORAGE_KEYS.TRANSACTIONS, [...stockAdjTxs, ...(Array.isArray(existingTx) ? existingTx : [])], null, true);
    }
  }

  const updated: PurchaseInvoice = {
    ...existing,
    ...updates,
    total_amount: totalAmount,
    updated_at: now,
  };

  invoices[index] = updated;
  setLocalData(STORAGE_KEYS.PURCHASE_INVOICES, invoices);

  // Recalculate allocations and balances
  recalculateSupplierBalances();

  // Retrieve final recalculated invoice with updated paid_amount, due_amount, and status
  const latestInvoices = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
  const finalInvoice = latestInvoices.find((i) => i.id === invoiceId) || updated;

  // Also synchronize any mirrored stock_transactions rows for this chalan
  try {
    const oldRef = String(existing.invoice_number || "").trim();
    const newRef = String(finalInvoice.invoice_number || oldRef).trim();
    if (oldRef) {
      const currentTxs = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
      let txChanged = false;
      const updatedTxs = currentTxs.map((tx) => {
        if (tx && String(tx.reference || "").trim().toUpperCase() === oldRef.toUpperCase()) {
          txChanged = true;
          const qty = Math.max(1, Number(tx.quantity) || 1);
          const newRate =
            existing.total_amount !== finalInvoice.total_amount && (finalInvoice.items?.length || 1) === 1
              ? r2(finalInvoice.total_amount / qty)
              : undefined;
          let nextNotes = String(tx.notes || "").replace(oldRef, newRef);
          if (newRate !== undefined) {
            nextNotes = nextNotes.replace(
              /\(\s*[\d,]+\s*pcs\s*@\s*[^)]+\)/i,
              `(${qty} pcs @ ${formatCurrency(newRate)})`
            );
          }
          const nextTx = {
            ...tx,
            reference: newRef,
            transaction_date: finalInvoice.invoice_date || tx.transaction_date,
            notes: nextNotes,
          };
          if (isValidUuid(nextTx.id)) {
            supabase
              .from("stock_transactions")
              .update({
                reference: nextTx.reference,
                transaction_date: nextTx.transaction_date,
                notes: nextTx.notes,
              })
              .eq("id", nextTx.id)
              .then(undefined, () => {});
          }
          return nextTx;
        }
        return tx;
      });
      if (txChanged) {
        setLocalData(STORAGE_KEYS.TRANSACTIONS, updatedTxs, null, true);
      }
    }
  } catch {
    // Non-critical
  }

  // Direct Supabase update on purchase_invoices table (skipped when caller already persisted and verified DB row)
  if (!options?.skipPrimaryCloudUpdate) {
    try {
      const cleanInvoice = sanitizePurchaseInvoicePayload(finalInvoice, false);
      if (isValidUuid(invoiceId)) {
        executeWithSchemaResilience("purchase_invoices", cleanInvoice, (p) =>
          supabase.from("purchase_invoices").update(p).eq("id", invoiceId)
        ).then(
          ({ error }) => {
            if (error) {
              console.warn("Supabase purchase_invoices update notice:", error.message);
            }
          },
          (err) => console.warn("Supabase purchase_invoices update notice:", err)
        );
      } else if (finalInvoice.invoice_number) {
        executeWithSchemaResilience("purchase_invoices", cleanInvoice, (p) =>
          supabase.from("purchase_invoices").update(p).eq("invoice_number", finalInvoice.invoice_number)
        ).then(undefined, () => {});
      }
    } catch (err) {
      console.warn("Supabase purchase_invoices update error:", err);
    }
  }

  logProcurementAudit({
    action: "UPDATE_INVOICE",
    entity_type: "Invoice",
    entity_id: finalInvoice.id,
    reference: finalInvoice.invoice_number,
    supplier_name: finalInvoice.supplier_name,
    user: "Admin",
    details: `Updated Purchase Chalan ${finalInvoice.invoice_number} (New Total: ৳${finalInvoice.total_amount}).`,
    amount: finalInvoice.total_amount,
  });

  dispatchGlobalStateUpdate({ type: "purchase_invoice_updated", invoiceId });
  return finalInvoice;
}

/**
 * PROC-03: Verifies whether reversing a purchase invoice's stock is safe
 * (i.e. warehouse stock has not already been sold below the invoice quantity).
 */
export function checkPurchaseInvoiceDeletionStockSafety(invoice: PurchaseInvoice | null | undefined): {
  safe: boolean;
  shortfalls: Array<{ product_id: string; product_name: string; required: number; available: number }>;
} {
  if (!invoice || !Array.isArray(invoice.items) || invoice.items.length === 0) {
    return { safe: true, shortfalls: [] };
  }
  const products = getProducts();
  const prodById = new Map<string, any>();
  products.forEach((p: any) => {
    if (p?.id) prodById.set(String(p.id), p);
  });

  const qtyByProduct = new Map<string, { name: string; qty: number }>();
  invoice.items.forEach((item: any) => {
    const pid = String(item?.product_id || "").trim();
    const qty = Math.max(0, Math.round(Number(item?.quantity) || 0));
    if (!pid || qty <= 0) return;
    const prev = qtyByProduct.get(pid);
    if (prev) {
      prev.qty += qty;
    } else {
      qtyByProduct.set(pid, { name: item?.product_name || prodById.get(pid)?.name || pid, qty });
    }
  });

  const shortfalls: Array<{ product_id: string; product_name: string; required: number; available: number }> = [];
  qtyByProduct.forEach((entry, pid) => {
    const prod = prodById.get(pid);
    if (!prod) return;
    const available = Math.max(0, Math.round(Number(prod.stock_quantity ?? prod.stock ?? 0)));
    if (available < entry.qty) {
      shortfalls.push({
        product_id: pid,
        product_name: prod.name || entry.name,
        required: entry.qty,
        available,
      });
    }
  });

  return { safe: shortfalls.length === 0, shortfalls };
}

/**
 * Awaited, tombstone-persisting Purchase Chalan deletion (DEL-03 / PROC-03).
 * Deletes from Supabase first (purchase_invoices, mirrored stock_transactions, linked payments & expenses),
 * blocks deletion if stock has already been sold below the chalan quantity,
 * persists full tombstones so reconstructProcurementFromCloudData() never resurrects the chalan,
 * reverts inventory stock, and recalculates supplier balances.
 */
export async function deletePurchaseInvoice(invoiceId: string): Promise<{ success: boolean; error?: string }> {
  const purchaseId = invoiceId;
  const invoices = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
  const invoice = invoices.find((i) => i.id === invoiceId);
  if (!invoice) return { success: false, error: "Purchase chalan not found." };

  const invRefUpper = String(invoice.invoice_number || "").trim().toUpperCase();

  // 1. Delete via atomic Postgres RPC FIRST (falling back ONLY if RPC not yet deployed; never swallow schema-cache errors!)
  const isMissingTable = (err: any) =>
    Boolean(err && (err.code === "PGRST205" || err.code === "42P01"));

  let rpcHandledCascade = false;
  markDeleteInFlight("purchase_invoices", invoiceId);
  try {
    if (isValidUuid(invoiceId)) {
      const { error: rpcErr } = await supabase.rpc("delete_purchase_invoice_atomic", {
        p_invoice_id: invoiceId,
      });
      if (!rpcErr) {
        rpcHandledCascade = true;
      } else if (!isRpcMissingError(rpcErr)) {
        return { success: false, error: rpcErr.message || "Database delete failed" };
      }
    }

    if (!rpcHandledCascade) {
      // PROC-03 client fallback guard: never allow stock reversal if units were already sold
      const stockCheck = checkPurchaseInvoiceDeletionStockSafety(invoice);
      if (!stockCheck.safe) {
        const first = stockCheck.shortfalls[0];
        return {
          success: false,
          error: `Cannot delete chalan ${invoice.invoice_number}: stock for "${first.product_name}" is already sold below invoice quantity (current stock: ${first.available}, chalan qty: ${first.required}).`,
        };
      }
      if (isValidUuid(invoiceId)) {
        const { data: deletedRows, error: piErr } = await supabase
          .from("purchase_invoices")
          .delete()
          .eq("id", invoiceId)
          .select("id");
        if (piErr && !isMissingTable(piErr)) {
          return { success: false, error: `Database delete failed: ${piErr.message}` };
        }
        if (!piErr && (!Array.isArray(deletedRows) || deletedRows.length === 0)) {
          const { data: stillExists, error: chkErr } = await supabase
            .from("purchase_invoices")
            .select("id")
            .eq("id", invoiceId)
            .maybeSingle();
          if (chkErr && !isMissingTable(chkErr)) {
            return { success: false, error: `Could not verify chalan deletion: ${chkErr.message}` };
          }
          if (stillExists) {
            return {
              success: false,
              error: "Permission denied: Database blocked deletion of this purchase chalan (0 rows deleted). Only Super Admin can delete procurement chalans.",
            };
          }
        }
      } else if (invoice.invoice_number) {
        const { data: deletedRows, error: piErr } = await supabase
          .from("purchase_invoices")
          .delete()
          .eq("invoice_number", invoice.invoice_number)
          .select("id");
        if (piErr && !isMissingTable(piErr)) {
          return { success: false, error: `Database delete failed: ${piErr.message}` };
        }
        if (!piErr && (!Array.isArray(deletedRows) || deletedRows.length === 0)) {
          const { data: stillExists, error: chkErr } = await supabase
            .from("purchase_invoices")
            .select("id")
            .eq("invoice_number", invoice.invoice_number)
            .maybeSingle();
          if (chkErr && !isMissingTable(chkErr)) {
            return { success: false, error: `Could not verify chalan deletion: ${chkErr.message}` };
          }
          if (stillExists) {
            return {
              success: false,
              error: "Permission denied: Database blocked deletion of this purchase chalan (0 rows deleted). Only Super Admin can delete procurement chalans.",
            };
          }
        }
      }

      if (invoice.invoice_number) {
        const cleanRef = invoice.invoice_number.trim();
        const { data: deletedTxs, error: txErr } = await supabase
          .from("stock_transactions")
          .delete()
          .eq("reference", cleanRef)
          .select("id");
        if (txErr && !isMissingTable(txErr)) {
          return { success: false, error: `Failed to delete chalan stock movements: ${txErr.message}` };
        }
        if (!txErr && (!Array.isArray(deletedTxs) || deletedTxs.length === 0)) {
          const { data: txStillExists } = await supabase
            .from("stock_transactions")
            .select("id")
            .eq("reference", cleanRef)
            .limit(1);
          if (Array.isArray(txStillExists) && txStillExists.length > 0) {
            return {
              success: false,
              error: "Permission denied: Database blocked deletion of chalan stock movements (0 rows deleted). Only Super Admin can delete procurement chalans.",
            };
          }
        }
      }
    }

    // 2. Persist tombstones immediately so Realtime / cloud reconstruction NEVER resurrects the chalan
    saveDeletedId(STORAGE_KEYS.DELETED_PURCHASE_INVOICES, invoiceId);
    if (invRefUpper) {
      saveDeletedId(STORAGE_KEYS.DELETED_PURCHASE_INVOICES, invRefUpper);
      saveDeletedId(STORAGE_KEYS.DELETED_STOCK_TRANSACTIONS, `ref:${invRefUpper}`);
    }

    const filtered = invoices.filter((i) => i.id !== invoiceId);
    setLocalData(STORAGE_KEYS.PURCHASE_INVOICES, filtered);

    if (invRefUpper) {
      const currentTxs = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
      const remainingTxs = currentTxs.filter((tx) => {
        const matchesRef = String(tx?.reference || "").trim().toUpperCase() === invRefUpper;
        if (matchesRef && tx?.id) {
          saveDeletedId(STORAGE_KEYS.DELETED_STOCK_TRANSACTIONS, String(tx.id));
        }
        return !matchesRef;
      });
      if (remainingTxs.length !== currentTxs.length) {
        setLocalData(STORAGE_KEYS.TRANSACTIONS, remainingTxs, null, true, false);
      }
    }

    // 3. Revert local inventory stock (skip remote write if atomic RPC already reversed inventory)
    if (Array.isArray(invoice.items) && invoice.items.length > 0) {
      const whName = (invoice as any).warehouse || "Main Warehouse";
      invoice.items.forEach((item) => {
        const qty = Math.max(1, Math.round(Number(item.quantity) || 1));
        adjustProductStock(item.product_id, -qty, whName, { skipRemoteProductUpdate: rpcHandledCascade });
      });
    }

    // 4. Remove all payments directly linked to this invoice (matches UUID OR invoice_number)
    const payments = getSupplierPayments();
    const linkedPayments = payments.filter(
      (p) =>
        p.invoice_id === invoiceId ||
        p.chalan_id === invoiceId ||
        (invRefUpper &&
          (String(p.invoice_id || "").trim().toUpperCase() === invRefUpper ||
            String(p.chalan_id || "").trim().toUpperCase() === invRefUpper)),
    );
    const linkedPaymentIds = new Set(linkedPayments.map((p) => p.id));
    if (linkedPayments.length > 0) {
      linkedPayments.forEach((p) => {
        saveDeletedId(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS, String(p.id));
        const pRef = String(p.payment_number || p.reference_no || "").trim().toUpperCase();
        if (pRef) {
          saveDeletedId(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS, pRef);
          saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, `sp-ref:${pRef}`);
        }
        saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, `exp-spay-${p.id}`);
      });

      const remainingPayments = payments.filter((p) => !linkedPaymentIds.has(p.id));
      setLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, remainingPayments);

      if (!rpcHandledCascade) {
        const validLinkedPaymentUuids = Array.from(linkedPaymentIds).filter(isValidUuid);
        if (validLinkedPaymentUuids.length > 0) {
          const { error: lpErr } = await supabase
            .from("supplier_payments")
            .delete()
            .in("id", validLinkedPaymentUuids);
          if (lpErr && !isMissingTable(lpErr)) {
            console.warn("Linked supplier payment delete error:", lpErr.message);
          }
        }
      }
    }

    // 5. Purge corresponding expense cash-out entries using exact token matching
    const expenses = getExpenses();
    const expIdsToDelete: string[] = [];
    const linkedVoucherRefs = linkedPayments
      .map((p) => p.payment_number || p.reference_no)
      .filter(Boolean) as string[];

    const updatedExpenses = expenses.filter((exp: any) => {
      const isDirectMatch =
        exp.id === `exp-spay-${purchaseId}` ||
        exp.purchase_id === purchaseId ||
        exp.reference_id === purchaseId;

      const isLinkedPaymentMatch =
        (exp.payment_id && linkedPaymentIds.has(exp.payment_id)) ||
        (typeof exp.id === "string" && Array.from(linkedPaymentIds).some((pId) => exp.id === `exp-spay-${pId}`)) ||
        (typeof exp.description === "string" && linkedVoucherRefs.some((ref) => matchesExactReferenceToken(exp.description, ref)));

      const isVoucherMatch = Boolean(
        invoice.invoice_number &&
          typeof exp.description === "string" &&
          matchesExactReferenceToken(exp.description, invoice.invoice_number),
      );

      if (isDirectMatch || isLinkedPaymentMatch || isVoucherMatch) {
        if (exp.id) {
          expIdsToDelete.push(String(exp.id));
          saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, String(exp.id));
        }
        return false;
      }
      return true;
    });
    saveExpenses(updatedExpenses);

    if (!rpcHandledCascade) {
      const validExpUuids = expIdsToDelete.filter(isValidUuid);
      if (validExpUuids.length > 0) {
        const { error: expDelErr } = await supabase
          .from("expenses")
          .delete()
          .in("id", validExpUuids);
        if (expDelErr && !isMissingTable(expDelErr)) {
          console.warn("Linked procurement expense delete error:", expDelErr.message);
        }
      }
    }

    // 6. Recalculate supplier balances
    recalculateSupplierBalances();

    logProcurementAudit({
      action: "DELETE_INVOICE",
      entity_type: "Invoice",
      entity_id: invoice.id,
      reference: invoice.invoice_number,
      supplier_name: invoice.supplier_name,
      user: "Admin",
      details: `Deleted Purchase Chalan ${invoice.invoice_number} (৳${invoice.total_amount}). Purged linked cash outflow records.`,
      amount: invoice.total_amount,
    });

    dispatchGlobalStateUpdate({ type: "purchase_invoice_deleted", invoiceId });
    return { success: true };
  } finally {
    clearDeleteInFlight("purchase_invoices", invoiceId);
  }
}

export const deletePurchase = deletePurchaseInvoice;

/**
 * Updates a Supplier Payment or Debit Note, syncs to Supabase, and recalculates running balances.
 */
export function updateSupplierPayment(
  paymentId: string,
  updates: Partial<SupplierPayment>,
  options?: { skipPrimaryCloudUpdate?: boolean }
): SupplierPayment | null {
  const payments = getSupplierPayments();
  const index = payments.findIndex((p) => p.id === paymentId);
  if (index === -1) return null;

  const existing = payments[index];
  const isDebitNote =
    existing.payment_type === "Debit Note" ||
    existing.payment_mode === "Debit Note" ||
    (existing.reference_no && existing.reference_no.startsWith("DN-"));

  const updatedAmount =
    updates.amount !== undefined ? r2(Number(updates.amount) || 0) : existing.amount;

  const updated: SupplierPayment = {
    ...existing,
    ...updates,
    amount: updatedAmount,
    _unsynced: !options?.skipPrimaryCloudUpdate,
    is_offline: !options?.skipPrimaryCloudUpdate,
    _modifiedAt: Date.now(),
  };

  payments[index] = updated;
  setLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, payments);

  // Direct Supabase update on supplier_payments table (skipped when caller already verified DB update)
  if (!options?.skipPrimaryCloudUpdate) {
    try {
      const cleanPayment = sanitizeSupplierPaymentPayload(updated, false);
      if (isValidUuid(paymentId)) {
        executeWithSchemaResilience("supplier_payments", cleanPayment, (p) =>
          supabase.from("supplier_payments").update(p).eq("id", paymentId)
        ).then(
          ({ error }) => {
            if (error) console.warn("Supabase supplier_payments update notice:", error.message);
          },
          (err) => console.warn("Supabase supplier_payments update notice:", err)
        );
      } else if (updated.payment_number) {
        executeWithSchemaResilience("supplier_payments", cleanPayment, (p) =>
          supabase.from("supplier_payments").update(p).eq("payment_number", updated.payment_number)
        ).then(undefined, () => {});
      }
    } catch (err) {
      console.warn("Supabase supplier_payments update error:", err);
    }
  }

  // Recalculate allocations and balances
  recalculateSupplierBalances();

  // Also update corresponding expense in Cash Book if present
  const legacyExpId = `exp-spay-${paymentId}`;
  const exps = getExpenses();
  const voucherRef = updated.payment_number || updated.reference_no;
  const expIdx = exps.findIndex(
    (e) =>
      e.id === legacyExpId ||
      (e.category === "Supplier Payment" && voucherRef && e.description?.includes(voucherRef))
  );
  if (expIdx >= 0) {
    const updatedDesc = `Supplier Payment - ${updated.supplier_name || "Supplier"} (${voucherRef || "PAY"})`;
    const targetExpId = isValidUuid(exps[expIdx].id) ? exps[expIdx].id : generateUuid();
    exps[expIdx] = {
      ...exps[expIdx],
      id: targetExpId,
      description: updatedDesc,
      amount: updated.amount,
      expense_date: updated.payment_date || exps[expIdx].expense_date,
      notes: updated.notes || exps[expIdx].notes,
    };
    setLocalData(STORAGE_KEYS.EXPENSES, exps);
    const cleanExp = sanitizeExpensePayload(exps[expIdx], true);
    supabase
      .from("expenses")
      .upsert(cleanExp, { onConflict: "id" })
      .then(undefined, () => {});
  }

  logProcurementAudit({
    action: isDebitNote ? "UPDATE_DEBIT_NOTE" : "UPDATE_PAYMENT",
    entity_type: isDebitNote ? "Debit Note" : "Payment",
    entity_id: updated.id,
    reference: updated.payment_number || updated.reference_no || "",
    supplier_name: updated.supplier_name,
    user: "Admin",
    details: `Updated ${isDebitNote ? "Debit Note" : "Payment Voucher"} ${updated.payment_number || updated.reference_no} to ৳${updated.amount}.`,
    amount: updated.amount,
  });

  dispatchGlobalStateUpdate({ type: "supplier_payment_updated", paymentId });
  return updated;
}

/**
 * Awaited, tombstone-persisting Supplier Payment / Debit Note deletion (DEL-03, CALC-10).
 * Deletes from Supabase first (supplier_payments, linked expenses / debit-note stock_transactions),
 * persists tombstones, decrements linked invoice paid_amount so calculateInvoicesWithPayments
 * never resurrects the deleted payment, and recalculates supplier balances.
 */
export async function deleteSupplierPayment(paymentId: string): Promise<{ success: boolean; error?: string }> {
  const payments = getSupplierPayments();
  const payment = payments.find((p) => p.id === paymentId);
  if (!payment) return { success: false, error: "Payment voucher not found." };

  const isDebitNote =
    payment.payment_type === "Debit Note" ||
    payment.payment_mode === "Debit Note" ||
    (payment.reference_no && payment.reference_no.startsWith("DN-"));

  const voucherRef = String(payment.payment_number || payment.reference_no || "").trim();
  const voucherUpper = voucherRef.toUpperCase();

  const isMissingTable = (err: any) =>
    Boolean(err && (err.code === "PGRST205" || err.code === "42P01"));

  let rpcHandledCascade = false;
  markDeleteInFlight("supplier_payments", paymentId);
  try {
    // 1. Delete via atomic Postgres RPC first (falling back ONLY on RPC not found)
    if (isValidUuid(paymentId)) {
      const { error: rpcErr } = await supabase.rpc("delete_supplier_payment_atomic", {
        p_payment_id: paymentId,
      });
      if (!rpcErr) {
        rpcHandledCascade = true;
      } else if (!isRpcMissingError(rpcErr)) {
        return { success: false, error: rpcErr.message || "Database delete failed" };
      }
    }

    if (!rpcHandledCascade) {
      if (isValidUuid(paymentId)) {
        const { data: deletedRows, error: spErr } = await supabase
          .from("supplier_payments")
          .delete()
          .eq("id", paymentId)
          .select("id");
        if (spErr && !isMissingTable(spErr)) {
          return { success: false, error: `Database delete failed: ${spErr.message}` };
        }
        if (!spErr && (!Array.isArray(deletedRows) || deletedRows.length === 0)) {
          const { data: stillExists, error: chkErr } = await supabase
            .from("supplier_payments")
            .select("id")
            .eq("id", paymentId)
            .maybeSingle();
          if (chkErr && !isMissingTable(chkErr)) {
            return { success: false, error: `Could not verify payment deletion: ${chkErr.message}` };
          }
          if (stillExists) {
            return {
              success: false,
              error: "Permission denied: Database blocked deletion of this supplier payment (0 rows deleted). Only Super Admin can delete supplier payments.",
            };
          }
        }
      } else if (payment.payment_number) {
        const { data: deletedRows, error: spErr } = await supabase
          .from("supplier_payments")
          .delete()
          .eq("payment_number", payment.payment_number)
          .select("id");
        if (spErr && !isMissingTable(spErr)) {
          return { success: false, error: `Database delete failed: ${spErr.message}` };
        }
        if (!spErr && (!Array.isArray(deletedRows) || deletedRows.length === 0)) {
          const { data: stillExists, error: chkErr } = await supabase
            .from("supplier_payments")
            .select("id")
            .eq("payment_number", payment.payment_number)
            .maybeSingle();
          if (chkErr && !isMissingTable(chkErr)) {
            return { success: false, error: `Could not verify payment deletion: ${chkErr.message}` };
          }
          if (stillExists) {
            return {
              success: false,
              error: "Permission denied: Database blocked deletion of this supplier payment (0 rows deleted). Only Super Admin can delete supplier payments.",
            };
          }
        }
      }

      if (isDebitNote && voucherRef) {
        const { error: dnTxErr } = await supabase
          .from("stock_transactions")
          .delete()
          .eq("reference", voucherRef);
        if (dnTxErr && !isMissingTable(dnTxErr)) {
          console.warn("Debit note stock tx delete error:", dnTxErr.message);
        }
      }
    }

    // 2. Persist targeted tombstones (without flooding tombstone cap with unrelated invoices!)
    saveDeletedId(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS, paymentId);
    if (voucherUpper) {
      saveDeletedId(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS, voucherUpper);
      saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, `sp-ref:${voucherUpper}`);
      if (isDebitNote) {
        saveDeletedId(STORAGE_KEYS.DELETED_STOCK_TRANSACTIONS, `ref:${voucherUpper}`);
      }
    }
    const legacyExpId = `exp-spay-${paymentId}`;
    saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, legacyExpId);

    const linkedInvRef = String(payment.invoice_id || payment.chalan_id || "").trim();
    const rawInvoices = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
    let invoicesTouched = false;
    const adjustedInvoices = rawInvoices.map((inv) => {
      const matchesLinked =
        (linkedInvRef && (inv.id === linkedInvRef || inv.invoice_number === linkedInvRef)) ||
        (payment.reference_no &&
          payment.reference_no.trim() !== "" &&
          (payment.reference_no.trim() === inv.invoice_number.trim() || payment.reference_no.trim() === inv.id));
      if (matchesLinked) {
        saveDeletedId(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS, `inv:${inv.id}`);
        const nextPaid = Math.max(0, r2(Number(inv.paid_amount || 0) - Number(payment.amount || 0)));
        const nextDue = Math.max(0, r2(Number(inv.total_amount || 0) - nextPaid));
        invoicesTouched = true;
        return {
          ...inv,
          paid_amount: nextPaid,
          due_amount: nextDue,
          status: (nextDue <= 0 && Number(inv.total_amount || 0) > 0 ? "Paid" : nextPaid > 0 ? "Partially Paid" : "Received") as InvoiceStatus,
        };
      }
      return inv;
    });
    if (invoicesTouched) {
      setLocalData(STORAGE_KEYS.PURCHASE_INVOICES, adjustedInvoices, null, true, false);
    }

    // 3. Remove locally from supplier_payments, stock_transactions (debit notes), and expenses
    const filtered = payments.filter((p) => p.id !== paymentId);
    setLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, filtered);

    if (isDebitNote && voucherUpper) {
      const currentTxs = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
      const remainingTxs = currentTxs.filter((tx) => {
        const isMatch = String(tx?.reference || "").trim().toUpperCase() === voucherUpper;
        if (isMatch && tx?.id) {
          saveDeletedId(STORAGE_KEYS.DELETED_STOCK_TRANSACTIONS, String(tx.id));
        }
        return !isMatch;
      });
      if (remainingTxs.length !== currentTxs.length) {
        setLocalData(STORAGE_KEYS.TRANSACTIONS, remainingTxs, null, true, false);
      }
    }

    const exps = getExpenses();
    const removedExpUuids: string[] = [];
    const filteredExps = exps.filter((e) => {
      const isMatch =
        e.id === legacyExpId ||
        Boolean(voucherRef && e.category === "Supplier Payment" && matchesExactReferenceToken(e.description, voucherRef)) ||
        Boolean(e.notes && String(e.notes).includes(`[SPAY_ID:${paymentId}]`));
      if (isMatch) {
        saveDeletedId(STORAGE_KEYS.DELETED_EXPENSES, String(e.id));
        if (isValidUuid(e.id)) {
          removedExpUuids.push(e.id);
        }
        return false;
      }
      return true;
    });
    if (filteredExps.length !== exps.length) {
      setLocalData(STORAGE_KEYS.EXPENSES, filteredExps);
      if (!rpcHandledCascade && removedExpUuids.length > 0) {
        const { error: expErr } = await supabase
          .from("expenses")
          .delete()
          .in("id", removedExpUuids);
        if (expErr && !isMissingTable(expErr)) {
          console.warn("Linked supplier payment expense delete error:", expErr.message);
        }
      }
    }

    // 4. Recalculate allocations and supplier balances
    recalculateSupplierBalances();

    logProcurementAudit({
      action: isDebitNote ? "DELETE_DEBIT_NOTE" : "DELETE_PAYMENT",
      entity_type: isDebitNote ? "Debit Note" : "Payment",
      entity_id: payment.id,
      reference: voucherRef,
      supplier_name: payment.supplier_name,
      user: "Admin",
      details: `Deleted ${isDebitNote ? "Debit Note" : "Payment Voucher"} ${voucherRef} (৳${payment.amount}).`,
      amount: payment.amount,
    });

    dispatchGlobalStateUpdate({ type: "supplier_payment_deleted", paymentId });
    return { success: true };
  } finally {
    clearDeleteInFlight("supplier_payments", paymentId);
  }
}

/**
 * Calculates isolated Supplier Ledger Statement details with chronological running balance.
 */
export function getSupplierLedgerDetails(
  supplierId: string,
  options?: { startDate?: string; endDate?: string },
  sourceSuppliers?: Supplier[],
  sourceInvoices?: PurchaseInvoice[],
  sourcePayments?: SupplierPayment[]
): {
  supplier: Supplier | null;
  openingBalance: number;
  totalPurchases: number;
  totalPaid: number;
  closingPayable: number;
  entries: SupplierLedgerEntry[];
} {
  const suppliers = sourceSuppliers && sourceSuppliers.length > 0 ? sourceSuppliers : getSuppliers();
  const supplier =
    suppliers.find((s) => s.id === supplierId) ||
    (supplierId === "sup-hamko-01" ? suppliers.find((s) => s.name.toLowerCase().includes("hamko")) : null) ||
    suppliers[0] ||
    null;

  if (!supplier) {
    return {
      supplier: null,
      openingBalance: 0,
      totalPurchases: 0,
      totalPaid: 0,
      closingPayable: 0,
      entries: [],
    };
  }

  const baseOpening = r2(Number(supplier.opening_balance || 0));
  const invoices = (sourceInvoices && sourceInvoices.length > 0 ? sourceInvoices : getPurchaseInvoices()).filter((inv) =>
    matchesSupplierRecord(inv, supplier, suppliers.length)
  );
  const payments = (sourcePayments && sourcePayments.length > 0 ? sourcePayments : getSupplierPayments()).filter((pay) =>
    matchesSupplierRecord(pay, supplier, suppliers.length)
  );

  // Combine invoices and payments into a chronological sequence
  type RawEvent = {
    id: string;
    date: string;
    createdAt: string;
    type: "Purchase" | "Payment" | "Debit Note";
    reference: string;
    particulars: string;
    purchaseAmount: number;
    paidAmount: number;
    notes?: string;
    paymentMode?: string;
    paymentType?: string;
    bankName?: string;
    chequeNo?: string;
    transactionId?: string;
  };

  const rawEvents: RawEvent[] = [];

  invoices.forEach((inv) => {
    rawEvents.push({
      id: inv.id,
      date: inv.invoice_date || inv.created_at.slice(0, 10),
      createdAt: inv.created_at,
      type: "Purchase",
      reference: inv.invoice_number,
      particulars: `Purchase Chalan (${inv.items?.length || 0} items)`,
      purchaseAmount: r2(inv.total_amount || 0),
      paidAmount: 0,
      notes: inv.notes || undefined,
    });
  });

  payments.forEach((pay) => {
    const isDebitNote =
      pay.payment_type === "Debit Note" ||
      pay.payment_mode === "Debit Note" ||
      (pay.reference_no && pay.reference_no.startsWith("DN-"));

    let desc = "";
    if (isDebitNote) {
      const dnRef = pay.reference_no || pay.payment_number;
      desc = `${dnRef} - Purchase Return${pay.notes ? `: ${pay.notes}` : pay.reason ? `: ${pay.reason}` : ""}`;
    } else {
      desc = `Payment (${pay.payment_mode || "Cash"})`;
      if (pay.bank_name) desc += ` - ${pay.bank_name}`;
      if (pay.notes) desc += ` - ${pay.notes}`;
    }

    const voucherRef = isDebitNote
      ? (pay.reference_no || pay.payment_number || "DN")
      : (pay.payment_number || pay.reference_no || "PAY-0001");

    rawEvents.push({
      id: pay.id,
      date: pay.payment_date || pay.created_at.slice(0, 10),
      createdAt: pay.created_at,
      type: isDebitNote ? "Debit Note" : "Payment",
      reference: voucherRef,
      particulars: desc,
      purchaseAmount: 0,
      paidAmount: r2(pay.amount || 0),
      notes: pay.notes || undefined,
      paymentMode: pay.payment_mode,
      paymentType: pay.payment_type,
      bankName: pay.bank_name || undefined,
      chequeNo: pay.cheque_no || undefined,
      transactionId: pay.transaction_id || undefined,
    });
  });

  // Sort chronologically ascending
  rawEvents.sort((a, b) => {
    const dDiff = new Date(a.date).getTime() - new Date(b.date).getTime();
    if (dDiff !== 0) return dDiff;
    return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  });

  const startDate = options?.startDate?.trim();
  const endDate = options?.endDate?.trim();

  // Dynamic Opening Balance calculation:
  // If startDate is set, Opening Balance = baseOpening + all purchases prior to startDate - all payments prior to startDate
  let priorPurchases = 0;
  let priorPaid = 0;

  if (startDate) {
    rawEvents.forEach((ev) => {
      if (ev.date && ev.date < startDate) {
        if (ev.type === "Purchase") {
          priorPurchases = r2(priorPurchases + ev.purchaseAmount);
        } else {
          priorPaid = r2(priorPaid + ev.paidAmount);
        }
      }
    });
  }

  const openingBalance = startDate
    ? r2(baseOpening + priorPurchases - priorPaid)
    : baseOpening;

  let runningBalance = openingBalance;
  let periodPurchases = 0;
  let periodPaid = 0;

  const entries: SupplierLedgerEntry[] = [];

  // Initial opening balance row if startDate is specified OR openingBalance !== 0
  if (startDate || openingBalance !== 0) {
    entries.push({
      id: `open-${supplier.id}-${startDate || "init"}`,
      date: startDate || supplier.created_at?.slice(0, 10) || new Date().toISOString().slice(0, 10),
      type: "Opening Balance",
      reference: "OPENING",
      particulars: startDate
        ? `Opening Balance (as of ${startDate})`
        : "Opening Payable Balance Brought Forward",
      purchaseAmount: 0,
      paidAmount: 0,
      balance: openingBalance,
      notes: startDate ? `Calculated cumulative balance prior to ${startDate}` : "Initial balance brought forward",
    });
  }

  rawEvents.forEach((ev) => {
    if (startDate && ev.date && ev.date < startDate) return;
    if (endDate && ev.date && ev.date > endDate) return;

    periodPurchases = r2(periodPurchases + ev.purchaseAmount);
    periodPaid = r2(periodPaid + ev.paidAmount);
    runningBalance = r2(runningBalance + ev.purchaseAmount - ev.paidAmount);

    entries.push({
      id: ev.id,
      date: ev.date,
      type: ev.type,
      reference: ev.reference,
      particulars: ev.particulars,
      purchaseAmount: ev.purchaseAmount,
      paidAmount: ev.paidAmount,
      balance: runningBalance,
      notes: ev.notes,
      paymentMode: ev.paymentMode,
      paymentType: ev.paymentType,
      bankName: ev.bankName,
      chequeNo: ev.chequeNo,
      transactionId: ev.transactionId,
    });
  });

  return {
    supplier,
    openingBalance,
    totalPurchases: periodPurchases,
    totalPaid: periodPaid,
    closingPayable: runningBalance,
    entries,
  };
}

export interface ProcurementBackupData {
  backup_version: "1.0";
  exported_at: string;
  system: string;
  suppliers: Supplier[];
  purchase_invoices: PurchaseInvoice[];
  supplier_payments: SupplierPayment[];
  procurement_audit_logs: ProcurementAuditLog[];
  stats: {
    suppliersCount: number;
    invoicesCount: number;
    paymentsCount: number;
    auditLogsCount: number;
    totalPurchasesAmount: number;
    totalPaymentsAmount: number;
  };
}

/**
 * Bundles the entire procurement and supplier accounting dataset into a clean JSON object for backup.
 */
export function exportProcurementBackupData(): ProcurementBackupData {
  const suppliers = getSuppliers();
  const purchase_invoices = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
  const supplier_payments = getSupplierPayments();
  const procurement_audit_logs = getProcurementAuditLogs();

  const totalPurchasesAmount = purchase_invoices.reduce((sum, inv) => sum + (Number(inv.total_amount) || 0), 0);
  const totalPaymentsAmount = supplier_payments.reduce((sum, pay) => sum + (Number(pay.amount) || 0), 0);

  return {
    backup_version: "1.0",
    exported_at: new Date().toISOString(),
    system: "Sales ERP Pro - Procurement Module",
    suppliers,
    purchase_invoices,
    supplier_payments,
    procurement_audit_logs,
    stats: {
      suppliersCount: suppliers.length,
      invoicesCount: purchase_invoices.length,
      paymentsCount: supplier_payments.length,
      auditLogsCount: procurement_audit_logs.length,
      totalPurchasesAmount: r2(totalPurchasesAmount),
      totalPaymentsAmount: r2(totalPaymentsAmount),
    },
  };
}

/**
 * Restores procurement dataset atomically from a validated JSON backup object (FILE-01):
 * - Requires complete procurement snapshots when `requireCompleteSnapshot` is enabled, and
 *   always preserves omitted tables rather than silently wiping chalans/payments to `[]`.
 * - Captures a full raw pre-restore snapshot across all 8 touched localStorage keys and
 *   rolls back atomically if any calculation or storage write (e.g. QuotaExceededError) fails.
 * - Reconciles warehouse stock (products, inventory, stock_transactions) by net chalan delta
 *   and reconciles supplier payment cash-flow expenses instead of tagging rows for raw upserts.
 * - Records the actual authenticated user in procurement audit logs instead of hardcoded `"Admin"`.
 */
export function restoreProcurementBackupData(
  backup: any,
  options?: { actorName?: string; requireCompleteSnapshot?: boolean },
): { success: boolean; message: string; stats?: any } {
  if (!backup || typeof backup !== "object" || Array.isArray(backup)) {
    return { success: false, message: "Invalid backup file: Not a valid JSON object." };
  }

  const actorName = String(options?.actorName || "").trim() || "Authenticated User";
  const hasSuppliers = Array.isArray(backup.suppliers);
  const hasInvoices = Array.isArray(backup.purchase_invoices);
  const hasPayments = Array.isArray(backup.supplier_payments);

  if (options?.requireCompleteSnapshot) {
    const missing: string[] = [];
    if (!hasSuppliers) missing.push("suppliers");
    if (!hasInvoices) missing.push("purchase_invoices");
    if (!hasPayments) missing.push("supplier_payments");
    if (missing.length > 0) {
      return {
        success: false,
        message: `Incomplete backup snapshot: missing required table(s) (${missing.join(", ")}). Restore aborted to prevent data loss.`,
      };
    }
  } else if (!hasSuppliers && !hasInvoices && !hasPayments) {
    return {
      success: false,
      message: "Invalid backup file: Missing suppliers, invoices, or payment records.",
    };
  }

  const stripUnsafeKeys = <T,>(val: T, depth = 0): T => {
    if (depth > 20 || val === null || typeof val !== "object") return val;
    if (Array.isArray(val)) {
      return val.map((item) => stripUnsafeKeys(item, depth + 1)) as unknown as T;
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val as Record<string, any>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      out[k] = stripUnsafeKeys(v, depth + 1);
    }
    return out as T;
  };

  // Capture exact raw pre-restore localStorage snapshot across ALL 8 touched keys for atomic rollback
  const touchedKeys: string[] = [
    STORAGE_KEYS.SUPPLIERS,
    STORAGE_KEYS.PURCHASE_INVOICES,
    STORAGE_KEYS.SUPPLIER_PAYMENTS,
    STORAGE_KEYS.PROCUREMENT_AUDIT_LOGS,
    STORAGE_KEYS.PRODUCTS,
    STORAGE_KEYS.INVENTORY,
    STORAGE_KEYS.TRANSACTIONS,
    STORAGE_KEYS.EXPENSES,
  ];
  const hasStorage = typeof window !== "undefined" && Boolean(window.localStorage);
  const rawBackupSnapshot = new Map<string, string | null>();
  if (hasStorage) {
    for (const k of touchedKeys) {
      rawBackupSnapshot.set(k, window.localStorage.getItem(k));
    }
  }

  const rollbackStorageAtomically = () => {
    if (!hasStorage) return;
    for (const [k, rawVal] of rawBackupSnapshot.entries()) {
      try {
        if (rawVal === null) {
          window.localStorage.removeItem(k);
        } else {
          window.localStorage.setItem(k, rawVal);
        }
      } catch (rbErr) {
        console.error(`[RestoreRollback] Failed rolling back key ${k}:`, rbErr);
      }
    }
  };

  const writeStrictKey = <T,>(key: string, value: T): void => {
    if (!hasStorage) return;
    const ok = setItemWithTTL(key, value, null);
    if (!ok) {
      throw new Error(`Storage write failed for "${key}" (browser storage quota exceeded).`);
    }
  };

  try {
    const existingSuppliers = getSuppliers();
    const existingInvoices = getLocalData<PurchaseInvoice[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);
    const existingPayments = getSupplierPayments();
    const existingLogs = getProcurementAuditLogs();
    const existingProducts = getLocalData<any[]>(STORAGE_KEYS.PRODUCTS, []);
    const existingInventory = getLocalData<any[]>(STORAGE_KEYS.INVENTORY, []);
    const existingTransactions = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
    const existingExpenses = getExpenses();

    // Preserve omitted tables instead of silently wiping them to []
    const suppliers: Supplier[] = hasSuppliers
      ? stripUnsafeKeys(backup.suppliers).filter((s: any) => s && typeof s === "object" && (s.id || s.name))
      : existingSuppliers;
    const invoices: PurchaseInvoice[] = hasInvoices
      ? stripUnsafeKeys(backup.purchase_invoices).filter((i: any) => i && typeof i === "object" && (i.id || i.invoice_number))
      : existingInvoices;
    const payments: SupplierPayment[] = hasPayments
      ? stripUnsafeKeys(backup.supplier_payments).filter((p: any) => p && typeof p === "object" && (p.id || p.payment_number || p.amount !== undefined))
      : existingPayments;
    const incomingLogs: ProcurementAuditLog[] = Array.isArray(backup.procurement_audit_logs)
      ? stripUnsafeKeys(backup.procurement_audit_logs).filter((l: any) => l && typeof l === "object" && l.id)
      : [];

    // Update purchase invoices with payments allocation
    const updatedInvoices = calculateInvoicesWithPayments(invoices, payments);
    const restoreTs = Date.now();
    const nowIso = new Date().toISOString();

    // Recalculate suppliers' current_payable balances (preserve signed advance balances).
    // Do NOT blindly tag restored historical rows `_unsynced: true` so raw unguarded table upserts
    // in background cloudSync cannot bypass atomic stock/expense RPCs.
    const recalculatedSuppliers = suppliers.map((sup) => {
      const supInvoices = updatedInvoices.filter((i) => i.supplier_id === sup.id);
      const supPayments = payments.filter((p) => p.supplier_id === sup.id);
      const opening = Number(sup.opening_balance || 0);
      const totalPurchased = supInvoices.reduce((s, i) => s + (Number(i.total_amount) || 0), 0);
      const totalPaid = supPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
      const netPayable = r2(opening + totalPurchased - totalPaid);
      return {
        ...sup,
        current_payable: netPayable,
        _unsynced: false,
        is_offline: false,
        _modifiedAt: restoreTs,
      };
    });

    const normalizedInvoices = updatedInvoices.map((inv) => ({
      ...inv,
      _unsynced: false,
      is_offline: false,
      _modifiedAt: restoreTs,
    }));

    const normalizedPayments = payments.map((p) => ({
      ...p,
      _unsynced: false,
      is_offline: false,
      _modifiedAt: restoreTs,
    }));

    // 1. Reconcile warehouse stock & stock_transactions by exact NET delta between old vs restored chalans
    const normWh = (raw?: string | null): string => {
      const clean = String(raw || "").trim();
      if (!clean || clean === "Main Warehouse") return "Main";
      return clean;
    };

    const collectQtyMap = (invList: PurchaseInvoice[]) => {
      const byProductWh = new Map<string, { productId: string; warehouse: string; qty: number }>();
      const byProductTotal = new Map<string, number>();
      for (const inv of invList) {
        if (!inv || !Array.isArray(inv.items)) continue;
        const wh = normWh((inv as any).warehouse);
        for (const item of inv.items) {
          const pid = String(item?.product_id || "").trim();
          const qty = Math.max(0, Math.round(Number(item?.quantity) || 0));
          if (!pid || qty <= 0) continue;
          const key = `${pid}::${wh}`;
          const prev = byProductWh.get(key) || { productId: pid, warehouse: wh, qty: 0 };
          prev.qty += qty;
          byProductWh.set(key, prev);
          byProductTotal.set(pid, (byProductTotal.get(pid) || 0) + qty);
        }
      }
      return { byProductWh, byProductTotal };
    };

    const oldQty = collectQtyMap(existingInvoices);
    const newQty = collectQtyMap(normalizedInvoices);

    // Apply net delta to PRODUCTS
    const allProductIds = new Set<string>([
      ...oldQty.byProductTotal.keys(),
      ...newQty.byProductTotal.keys(),
    ]);
    const reconciledProducts = existingProducts.map((p: any) => {
      const pid = String(p?.id || "").trim();
      if (!pid || !allProductIds.has(pid)) return p;
      const delta = (newQty.byProductTotal.get(pid) || 0) - (oldQty.byProductTotal.get(pid) || 0);
      if (delta === 0) return p;
      const curStock = Math.max(0, Math.round(Number(p.stock_quantity ?? p.stock ?? 0)));
      const nextStock = Math.max(0, curStock + delta);
      return {
        ...p,
        stock_quantity: nextStock,
        stock: nextStock,
        updated_at: nowIso,
        _modifiedAt: restoreTs,
      };
    });

    // Apply net delta to warehouse INVENTORY
    const reconciledInventory = existingInventory.map((row: any) => ({ ...row }));
    const allWhKeys = new Set<string>([
      ...oldQty.byProductWh.keys(),
      ...newQty.byProductWh.keys(),
    ]);
    for (const key of allWhKeys) {
      const oldEntry = oldQty.byProductWh.get(key);
      const newEntry = newQty.byProductWh.get(key);
      const delta = (newEntry?.qty || 0) - (oldEntry?.qty || 0);
      if (delta === 0) continue;
      const pid = newEntry?.productId || oldEntry!.productId;
      const wh = newEntry?.warehouse || oldEntry!.warehouse;
      const idx = reconciledInventory.findIndex(
        (inv: any) => String(inv?.product_id || "").trim() === pid && normWh(inv?.warehouse) === wh,
      );
      if (idx >= 0) {
        const curQty = Math.max(0, Math.round(Number(reconciledInventory[idx].quantity) || 0));
        reconciledInventory[idx] = {
          ...reconciledInventory[idx],
          warehouse: wh,
          quantity: Math.max(0, curQty + delta),
          updated_at: nowIso,
          _modifiedAt: restoreTs,
        };
      } else if (delta > 0) {
        reconciledInventory.push({
          id: deterministicUuid(`inv-restore:${pid}:${wh}`),
          product_id: pid,
          warehouse: wh,
          quantity: delta,
          updated_at: nowIso,
          _modifiedAt: restoreTs,
        });
      }
    }

    // Reconcile procurement chalan Stock In transactions (remove orphaned removed-chalan txs; add missing restored-chalan txs)
    const oldChalanRefs = new Set(
      existingInvoices.map((i) => String(i?.invoice_number || "").trim().toUpperCase()).filter(Boolean),
    );
    const newChalanRefs = new Set(
      normalizedInvoices.map((i) => String(i?.invoice_number || "").trim().toUpperCase()).filter(Boolean),
    );
    const removedChalanRefs = new Set<string>();
    for (const ref of oldChalanRefs) {
      if (!newChalanRefs.has(ref)) removedChalanRefs.add(ref);
    }

    const retainedTxs = existingTransactions.filter((tx: any) => {
      const refUpper = String(tx?.reference || "").trim().toUpperCase();
      if (
        refUpper &&
        removedChalanRefs.has(refUpper) &&
        String(tx?.transaction_type || "") === "Stock In" &&
        String(tx?.notes || "").includes("Procurement Chalan")
      ) {
        return false;
      }
      return true;
    });

    const existingTxRefKeys = new Set<string>(
      retainedTxs
        .filter((tx: any) => String(tx?.transaction_type || "") === "Stock In")
        .map((tx: any) => `${String(tx?.reference || "").trim().toUpperCase()}::${String(tx?.product_id || "").trim()}`),
    );

    const addedRestoreTxs: any[] = [];
    for (const inv of normalizedInvoices) {
      const refStr = String(inv.invoice_number || "").trim();
      const refUpper = refStr.toUpperCase();
      if (!refStr || !Array.isArray(inv.items)) continue;
      const wh = normWh((inv as any).warehouse);
      for (const item of inv.items) {
        const pid = String(item?.product_id || "").trim();
        const qty = Math.max(0, Math.round(Number(item?.quantity) || 0));
        if (!pid || qty <= 0) continue;
        const txKey = `${refUpper}::${pid}`;
        if (existingTxRefKeys.has(txKey)) continue;
        existingTxRefKeys.add(txKey);
        addedRestoreTxs.push({
          id: deterministicUuid(`tx-restore:${inv.id}:${pid}`),
          product_id: pid,
          transaction_type: "Stock In",
          quantity: qty,
          from_warehouse: `Supplier: ${inv.supplier_name || "Supplier"}`,
          to_warehouse: wh,
          reference: refStr,
          notes: `Procurement Chalan ${refStr} - ${item.product_name || "Product"} (${qty} pcs @ ${formatCurrency(Number(item.purchase_rate || 0))})`,
          transaction_date: inv.invoice_date || inv.created_at || nowIso,
          created_at: inv.created_at || nowIso,
          _unsynced: false,
          is_offline: false,
          _modifiedAt: restoreTs,
        });
      }
    }
    const reconciledTransactions = [...addedRestoreTxs, ...retainedTxs];

    // 2. Reconcile supplier payment cash-flow expenses (remove orphaned payment expenses; add missing non-debit-note payment expenses)
    const isDebitNotePayment = (sp: SupplierPayment): boolean => {
      const refStr = String(sp.reference_no || sp.payment_number || "").trim();
      const notesStr = String(sp.notes || "").trim();
      return (
        sp.payment_type === "Debit Note" ||
        sp.payment_mode === "Debit Note" ||
        String((sp as any).payment_method || "").toLowerCase() === "debit_note" ||
        /^DN-/i.test(refStr) ||
        /\[DEBIT_NOTE\]/i.test(notesStr) ||
        /purchase return|debit note/i.test(notesStr)
      );
    };

    const newPaymentIdSet = new Set(normalizedPayments.map((p) => String(p.id)));
    const newPaymentDetExpIds = new Set(normalizedPayments.map((p) => deterministicUuid(`exp-spay:${p.id}`)));
    const newPaymentVouchers = new Set(
      normalizedPayments
        .map((p) => String(p.payment_number || p.reference_no || "").trim().toUpperCase())
        .filter(Boolean),
    );
    const oldRemovedPayments = existingPayments.filter((p) => !newPaymentIdSet.has(String(p.id)));
    const removedPayExpIds = new Set<string>();
    const removedPayVouchers = new Set<string>();
    for (const rp of oldRemovedPayments) {
      removedPayExpIds.add(`exp-spay-${rp.id}`);
      removedPayExpIds.add(deterministicUuid(`exp-spay:${rp.id}`));
      const vRef = String(rp.payment_number || rp.reference_no || "").trim().toUpperCase();
      if (vRef && !newPaymentVouchers.has(vRef)) {
        removedPayVouchers.add(vRef);
      }
    }

    const expMap = new Map<string, Expense>();
    for (const exp of existingExpenses) {
      const expId = String(exp?.id || "");
      const descUpper = String(exp?.description || "").toUpperCase();
      const isRemovedPaymentExp =
        removedPayExpIds.has(expId) ||
        (isSupplierPaymentExpense(exp) &&
          Array.from(removedPayVouchers).some((v) => descUpper.includes(`(${v})`)));
      if (!isRemovedPaymentExp) {
        expMap.set(expId, exp);
      }
    }

    for (const sp of normalizedPayments) {
      if (isDebitNotePayment(sp)) continue;
      const amount = r2(Number(sp.amount) || 0);
      if (amount <= 0) continue;
      const detId = deterministicUuid(`exp-spay:${sp.id}`);
      const legacyId = `exp-spay-${sp.id}`;
      const voucherRef = sp.payment_number || sp.reference_no || `PAY-${String(sp.id).slice(0, 6)}`;
      const voucherUpper = voucherRef.trim().toUpperCase();
      const existingExp = Array.from(expMap.values()).find(
        (e) =>
          e.id === detId ||
          e.id === legacyId ||
          (isSupplierPaymentExpense(e) &&
            String(e.description || "").toUpperCase().includes(`(${voucherUpper})`)),
      );
      if (!existingExp && !newPaymentDetExpIds.has(legacyId)) {
        expMap.set(detId, {
          id: detId,
          category: "Supplier Payment",
          description: `Supplier Payment - ${sp.supplier_name || "Supplier"} (${voucherRef})`,
          amount,
          expense_date: sp.payment_date || (sp.created_at ? getDhakaDateKey(sp.created_at) : getDhakaTodayDateKey()),
          recorded_by: actorName,
          recorded_by_name: actorName,
          notes: sp.notes || `Supplier payment via ${sp.payment_mode || "Cash"}`,
          created_at: sp.created_at || nowIso,
          _unsynced: false,
          is_offline: false,
        });
      }
    }
    const reconciledExpenses = Array.from(expMap.values()).sort(
      (a, b) =>
        new Date(b.expense_date || b.created_at || 0).getTime() -
        new Date(a.expense_date || a.created_at || 0).getTime(),
    );

    // Merge procurement audit logs & append the restore entry with the authenticated actor
    const restoreAuditEntry: ProcurementAuditLog = {
      id: `aud-rst-${restoreTs}`,
      timestamp: nowIso,
      action: "RESTORE_BACKUP",
      entity_type: "System",
      entity_id: `rst-${restoreTs}`,
      reference: `RESTORE-${nowIso.slice(0, 10)}`,
      user: actorName,
      details: `Procurement backup restored atomically by ${actorName}. Restored ${recalculatedSuppliers.length} suppliers, ${normalizedInvoices.length} invoices, and ${normalizedPayments.length} payment/return vouchers with warehouse stock and expense reconciliation.`,
    };
    const mergedLogs = [restoreAuditEntry, ...incomingLogs, ...existingLogs];
    const uniqueLogsMap = new Map<string, ProcurementAuditLog>();
    mergedLogs.forEach((l) => {
      if (l && l.id && !uniqueLogsMap.has(l.id)) {
        uniqueLogsMap.set(l.id, l);
      }
    });
    const finalAuditLogs = Array.from(uniqueLogsMap.values()).slice(0, 500);

    // 3. Commit ALL 8 keys strictly — if ANY write fails (e.g. QuotaExceededError), roll back EVERYTHING atomically!
    writeStrictKey(STORAGE_KEYS.SUPPLIERS, recalculatedSuppliers);
    writeStrictKey(STORAGE_KEYS.PURCHASE_INVOICES, normalizedInvoices);
    writeStrictKey(STORAGE_KEYS.SUPPLIER_PAYMENTS, normalizedPayments);
    writeStrictKey(STORAGE_KEYS.PRODUCTS, reconciledProducts);
    writeStrictKey(STORAGE_KEYS.INVENTORY, reconciledInventory);
    writeStrictKey(STORAGE_KEYS.TRANSACTIONS, reconciledTransactions);
    writeStrictKey(STORAGE_KEYS.EXPENSES, reconciledExpenses);
    writeStrictKey(STORAGE_KEYS.PROCUREMENT_AUDIT_LOGS, finalAuditLogs);

    dispatchGlobalStateUpdate({ type: "backup_restored" });

    return {
      success: true,
      message: `Successfully restored ${recalculatedSuppliers.length} suppliers, ${normalizedInvoices.length} chalans, and ${normalizedPayments.length} payments!`,
      stats: {
        suppliers: recalculatedSuppliers.length,
        invoices: normalizedInvoices.length,
        payments: normalizedPayments.length,
      },
    };
  } catch (err: any) {
    rollbackStorageAtomically();
    console.error("[ProcurementRestore] Atomic restore failed; rolled back all local keys:", err);
    return {
      success: false,
      message: `Restore failed and was rolled back safely (no partial changes applied): ${err?.message || "Unexpected error"}`,
    };
  }
}

