import { supabase, SUPABASE_TABLE_SELECTS } from "@/lib/supabase";
import { hasActiveSessionToken, ensureValidSession } from "@/lib/auth";
import { classifySupabaseError, isRlsOrPermissionError, fetchAllPaginated } from "@/lib/supabaseQuery";
import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  getDeletedIds,
  isPendingOfflineRecord,
  markRecordSyncState,
  mergeAndEnrichCustomers,
  reconcileOrdersWithRemote,
  reconcileCollectionsWithRemote,
  reconcileProductsWithRemote,
  reconcileCategoriesWithRemote,
  reconcileExpensesWithRemote,
  reconcileVisitsWithRemote,
  reconcileAreasWithRemote,
  reconcileInventoryWithRemote,
  reconcileSuppliersWithRemote,
  reconcilePurchaseInvoicesWithRemote,
  reconcileSupplierPaymentsWithRemote,
  reconcileSalesTargetsWithRemote,
  reconcileNotificationsWithRemote,
  reconcileUsersWithRemote,
  reconcileStockTransactionsWithRemote,
  reconcileRoutePlanWithRemote,
  reconcileHandoversWithRemote,
  reconstructProcurementFromCloudData,
  recalculateSupplierBalances,
  syncSupplierPaymentsToExpenses,
  broadcastCrossTabSync,
  getProducts,
  getProductPurchasePrice,
  getCustomers,
  getOrders,
  getCollections,
  getAreas,
} from "./localStore";
import { toast } from "sonner";
import { exportJsonBackup } from "./export";
import {
  sanitizeCustomerPayload,
  sanitizeOrderPayload,
  sanitizeOrderItemPayload,
  sanitizeCollectionPayload,
  sanitizeExpensePayload,
  sanitizeInventoryPayload,
  sanitizeProductPayload,
  sanitizeSupplierPayload,
  sanitizePurchaseInvoicePayload,
  sanitizeSupplierPaymentPayload,
  sanitizeVisitPayload,
  sanitizeSalesTargetPayload,
  sanitizeRoutePlanPayload,
  sanitizeHandoverPayload,
  sanitizeStockTxPayload,
  sanitizeTerritoryPayload,
  sanitizeUserPayload,
  executeWithSchemaResilience,
} from "@/lib/payloadSanitizer";

export interface SyncProgress {
  phase: string;
  total: number;
  completed: number;
  errorCount: number;
  details: string[];
}

export interface SyncSummary {
  categories: number;
  products: number;
  customers: number;
  orders: number;
  orderItems: number;
  collections: number;
  expenses: number;
  inventory: number;
  suppliers?: number;
  purchaseInvoices?: number;
  supplierPayments?: number;
  territories?: number;
  visits?: number;
  salesTargets?: number;
  routePlan?: number;
  handovers?: number;
  stockTransactions?: number;
  errors: string[];
}

/**
 * Validates if a string is a standard RFC 4122 UUID
 */
function isValidUUID(str?: string | null): boolean {
  if (!str || typeof str !== "string") return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str.trim());
}

/**
 * Generates an RFC 4122 compliant UUID v4
 */
function generateUUID(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Encodes extra customer metadata into the notes string using standardized tags
 * recognized identically across Web and Mobile (`parseCustomerNotes`).
 */
export function encodeCustomerNotes(cust: any): string {
  const safeTag = (val: unknown) =>
    String(val ?? "").trim().replace(/\[/g, "(").replace(/\]/g, ")");
  const parts: string[] = [];
  const rawStatus =
    cust?.status === "Inactive" || cust?.is_active === false ? "Inactive" : "Active";
  parts.push(`[STATUS:${rawStatus}]`);

  const party = safeTag(cust?.party_code);
  const area = safeTag(cust?.area || cust?.city);
  const alt = safeTag(cust?.alt_phone);
  if (party) parts.push(`[PARTY:${party}]`);
  if (area) parts.push(`[AREA:${area}]`);
  if (alt) parts.push(`[ALT:${alt}]`);

  const chk = safeTag(cust?.securityChequeNo ?? cust?.security_cheque_no);
  const bnk = safeTag(cust?.securityBankName ?? cust?.security_bank_name);
  const brn = safeTag(cust?.securityBranchName ?? cust?.security_branch_name);
  const dt = safeTag(cust?.securityChequeDate ?? cust?.security_cheque_date);
  const sNotes = safeTag(cust?.securityNotes ?? cust?.security_notes);

  if (chk) parts.push(`[SEC_CHEQUE:${chk}]`);
  if (bnk) parts.push(`[SEC_BANK:${bnk}]`);
  if (brn) parts.push(`[SEC_BRANCH:${brn}]`);
  if (dt) parts.push(`[SEC_DATE:${dt}]`);
  if (sNotes) parts.push(`[SEC_NOTES:${sNotes}]`);

  if (cust?.notes && typeof cust.notes === "string") {
    const clean = cust.notes
      .replace(/\[(?:STATUS|PARTY|party_code|AREA|area|ALT|alt_phone|SEC_CHEQUE|SEC_BANK|SEC_BRANCH|SEC_DATE|SEC_NOTES|security_cheque):[^\]]*\]/gi, "")
      .trim();
    if (clean) parts.push(clean);
  }
  return parts.join(" ").trim();
}

/**
 * Concurrency execution guard to prevent overlapping or infinite recursive synchronization calls.
 */
let isCloudSyncing = false;
let inFlightCloudPull: Promise<CloudPullResult> | null = null;
let cloudPullVersion = 0;
let lastCloudPullAt = 0;
let lastCloudErrorToastAt = 0;

export interface CloudPullResult {
  synced: boolean;
  updatedTables: string[];
  offline?: boolean;
  error?: string | null;
}

export function getIsCloudSyncing(): boolean {
  return isCloudSyncing;
}

/**
 * Yields control back to the browser's event loop to prevent "Page Unresponsive" freezing
 */
const yieldToUI = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Wraps asynchronous Supabase operations with a timeout to prevent network dropouts from hanging the thread
 */
async function withTimeout<T>(promise: PromiseLike<T>, ms = 25000, label = "Operation"): Promise<T> {
  let timer: any;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms / 1000}s (network dropped or server unresponsive)`));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function isRetryableNetworkFailure(err: any): boolean {
  if (!err) return false;
  const msg = `${err?.message || ""} ${err?.details || ""} ${err?.hint || ""}`.toLowerCase();
  return (
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("aborted") ||
    msg.includes("fetch failed") ||
    msg.includes("failed to fetch") ||
    msg.includes("networkerror") ||
    msg.includes("load failed")
  );
}

async function safeTimedQuery<TRes extends { data: any; error: any }>(
  promiseOrFactory: PromiseLike<TRes> | (() => PromiseLike<TRes>),
  ms = 10000,
  label = "Database operation",
  maxRetries = 1,
): Promise<{ data: TRes["data"] | null; error: any }> {
  const isFactory = typeof promiseOrFactory === "function";
  const attempts = isFactory ? Math.max(1, maxRetries + 1) : 1;
  let lastError: any = null;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const targetPromise = isFactory
        ? (promiseOrFactory as () => PromiseLike<TRes>)()
        : promiseOrFactory;
      const res = await withTimeout(targetPromise, ms, label);
      if (!res?.error) {
        return { data: res?.data ?? null, error: null };
      }
      lastError = res.error;
      // If RLS or permission issue, treat as non-authoritative failure so it does not overwrite cache with empty arrays
      if (isRlsOrPermissionError(lastError)) {
        console.warn(`[CloudSync] ${label} restricted by RLS/permissions — preserving local state.`);
        return { data: null, error: lastError };
      }
      if (attempt < attempts - 1 && isRetryableNetworkFailure(lastError)) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      return { data: null, error: lastError };
    } catch (err: any) {
      lastError = { message: err?.message || `${label} failed` };
      if (isRlsOrPermissionError(lastError) || isRlsOrPermissionError(err)) {
        console.warn(`[CloudSync] ${label} exception (RLS/permissions) — preserving local state.`);
        return { data: null, error: lastError };
      }
      if (attempt < attempts - 1 && isRetryableNetworkFailure(lastError)) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      return { data: null, error: lastError };
    }
  }
  return { data: null, error: lastError };
}

export function normalizeDueStatus(rawStatus: unknown, currentDue: number): "Clear" | "Overdue" | "Partial" {
  if (rawStatus === "Clear" || rawStatus === "Overdue" || rawStatus === "Partial") {
    return rawStatus;
  }
  return currentDue > 0 ? "Partial" : "Clear";
}

export function normalizeOrderStatus(rawStatus: unknown): "Draft" | "Pending" | "Approved" | "Delivered" | "Cancelled" {
  if (
    rawStatus === "Draft" ||
    rawStatus === "Pending" ||
    rawStatus === "Approved" ||
    rawStatus === "Delivered" ||
    rawStatus === "Cancelled"
  ) {
    return rawStatus;
  }
  return "Delivered";
}

export function normalizePaymentStatus(rawStatus: unknown, paidAmount: number, totalAmount: number): "Unpaid" | "Partial" | "Paid" {
  if (rawStatus === "Unpaid" || rawStatus === "Partial" || rawStatus === "Paid") {
    return rawStatus;
  }
  if (totalAmount > 0 && paidAmount >= totalAmount) return "Paid";
  if (paidAmount > 0) return "Partial";
  return "Unpaid";
}

export type PaymentMethodBucket = "cash" | "mfs" | "cheque" | "bank";

export function classifyPaymentMethodBucket(rawMethod: unknown): PaymentMethodBucket {
  const lower = String(rawMethod || "").trim().toLowerCase();
  if (!lower || lower === "cash" || lower === "cash on delivery" || lower === "cod") {
    return "cash";
  }
  if (lower.includes("cheque") || lower.includes("check")) {
    return "cheque";
  }
  if (
    lower.includes("bkash") ||
    lower.includes("b-kash") ||
    lower.includes("nagad") ||
    lower.includes("rocket") ||
    lower.includes("upay") ||
    lower.includes("mcash") ||
    lower.includes("surecash") ||
    lower.includes("mfs") ||
    lower.includes("mobile")
  ) {
    return "mfs";
  }
  if (lower.includes("bank") || lower.includes("transfer") || lower.includes("eft") || lower.includes("rtgs") || lower.includes("beftn") || lower.includes("deposit")) {
    return "bank";
  }
  return "cash";
}

export function normalizePaymentMethod(rawMethod: unknown): "Cash" | "Cheque" | "Bank Transfer" | "Mobile Banking" {
  const clean = String(rawMethod || "").trim();
  if (clean === "Cash" || clean === "Cheque" || clean === "Bank Transfer" || clean === "Mobile Banking") {
    return clean;
  }
  const bucket = classifyPaymentMethodBucket(clean);
  if (bucket === "cheque") return "Cheque";
  if (bucket === "bank") return "Bank Transfer";
  if (bucket === "mfs") return "Mobile Banking";
  return "Cash";
}

/**
 * Performs a 100% comprehensive push of all local ERP data from browser localStorage to Supabase.
 * Respects table foreign-key hierarchies and sanitizes all physical PostgreSQL schema columns.
 */
export async function pushAllLocalDataToSupabase(
  onProgress?: (progress: SyncProgress) => void,
  options?: { forcePushAll?: boolean },
): Promise<SyncSummary> {
  const onlyPending = options?.forcePushAll !== true;
  const summary: SyncSummary = {
    categories: 0,
    products: 0,
    customers: 0,
    orders: 0,
    orderItems: 0,
    collections: 0,
    expenses: 0,
    inventory: 0,
    errors: [],
  };

  // Execution guard: Reject duplicate or recursive synchronization calls
  if (isCloudSyncing) {
    console.warn("[CloudSync] Duplicate synchronization call blocked by isCloudSyncing execution guard.");
    toast.warning("Cloud synchronization is already in progress. Please wait...");
    summary.errors.push("Synchronization already in progress");
    return summary;
  }

  // Offline guard: surface explicit offline state immediately instead of timing out sockets
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    const offlineMsg = "Device is currently offline. Connect to the internet to synchronize with cloud.";
    toast.warning(offlineMsg);
    summary.errors.push(offlineMsg);
    return summary;
  }

  // Authentication & auto-refresh guard: verify or refresh mobile JWT before pushing data
  try {
    const sessionCheck = await ensureValidSession();
    if (sessionCheck.offline) {
      const offlineMsg = "Network disconnected before cloud sync could start.";
      toast.warning(offlineMsg);
      summary.errors.push(offlineMsg);
      return summary;
    }
    if (!sessionCheck.session || !hasActiveSessionToken(sessionCheck.session)) {
      const errMsg = sessionCheck.error?.userMessage || "User session is missing or expired. Please sign in again.";
      console.warn("[CloudSync] Cloud sync skipped:", errMsg);
      toast.error(errMsg);
      summary.errors.push(errMsg);
      return summary;
    }
  } catch (authErr: any) {
    const classified = classifySupabaseError(authErr);
    console.warn("[CloudSync] Cloud sync aborted: Unable to verify auth session:", authErr);
    toast.error(classified.userMessage);
    summary.errors.push(classified.userMessage);
    return summary;
  }

  isCloudSyncing = true;

  const report = (phase: string, completed: number, total: number, msg?: string) => {
    if (msg) summary.errors.push(msg);
    if (onProgress) {
      onProgress({
        phase,
        completed,
        total,
        errorCount: summary.errors.length,
        details: [msg || `${phase}: ${completed}/${total}`],
      });
    }
  };

  try {
    // ---------------------------------------------------------
    // 1. SYNC CATEGORIES
    // ---------------------------------------------------------
    report("Synchronizing Categories", 0, 1);
    const localCategories = getLocalData<any[]>(STORAGE_KEYS.CATEGORIES, []);
    const { data: remoteCategories } = await fetchAllPaginated<any>(
      (from, to) => supabase.from("categories").select("id, name").range(from, to),
      { label: "Categories fetch", timeoutMs: 12000 },
    );
    const categoryMap = new Map<string, string>(); // name.toLowerCase() -> id

    (remoteCategories || []).forEach((rc: any) => {
      if (rc.name && rc.id) categoryMap.set(rc.name.trim().toLowerCase(), rc.id);
    });

    const deletedCategoryIds = getDeletedIds(STORAGE_KEYS.DELETED_CATEGORIES);
    for (const cat of localCategories) {
      if (!cat || !cat.name) continue;
      if (cat.id && deletedCategoryIds.has(String(cat.id))) continue;
      // Only push genuinely offline/unsynced categories so deleted remote categories
      // are never resurrected from a stale browser cache.
      if (!isPendingOfflineRecord(cat)) continue;
      const cleanName = cat.name.trim();
      const lowerName = cleanName.toLowerCase();
      if (!categoryMap.has(lowerName)) {
        const catPayload = {
          id: isValidUUID(cat.id) ? cat.id : generateUUID(),
          name: cleanName,
          description: cat.description || null,
        };
        let { data, error } = await safeTimedQuery(
          supabase
            .from("categories")
            .upsert(catPayload, { onConflict: "name" })
            .select("id, name")
            .single(),
          10000,
          `Category upsert (${cleanName})`,
        );

        if (error) {
          // If upsert fails due to policy or conflict, attempt to select existing by name
          const { data: existing } = await safeTimedQuery(
            supabase
              .from("categories")
              .select("id, name")
              .ilike("name", cleanName)
              .maybeSingle(),
            10000,
            `Category lookup (${cleanName})`,
          );

          if (existing) {
            categoryMap.set(lowerName, existing.id);
            summary.categories++;
            error = null;
          }
        }

        if (error) {
          summary.errors.push(`Category "${cleanName}": ${error.message}`);
        } else if (data) {
          categoryMap.set(lowerName, data.id);
          summary.categories++;
        }
      }
    }

    // ---------------------------------------------------------
    // 2. SYNC PRODUCTS (SYNC-01: push ONLY genuinely pending/offline records; never default stock to 100 or overwrite cost with DP)
    // ---------------------------------------------------------
    const deletedProdIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
    const localProducts = getProducts().filter(
      (p) => p && !deletedProdIds.has(String(p.id)) && (!onlyPending || isPendingOfflineRecord(p)),
    );
    report("Synchronizing Products", 0, localProducts.length);

    for (let i = 0; i < localProducts.length; i++) {
      const p = localProducts[i];
      if (!p || !p.name) continue;

      let categoryId = p.category_id || (p.category && p.category.id) || null;
      if (!categoryId && p.category) {
        const catName = typeof p.category === "string" ? p.category : p.category.name;
        if (catName && categoryMap.has(catName.trim().toLowerCase())) {
          categoryId = categoryMap.get(catName.trim().toLowerCase());
        }
      }

      const skuCode = (p.sku_code || (p as any).sku || `PRD-${Date.now()}-${i}`).trim();
      const productId = isValidUUID(p.id) ? p.id : generateUUID();
      const resolvedCost = getProductPurchasePrice(p);

      const prodPayload: Record<string, any> = {
        id: productId,
        sku_code: skuCode,
        name: p.name.trim(),
        category_id: isValidUUID(categoryId) ? categoryId : null,
        unit_price: Number(p.unit_price) || Number(p.dealer_price) || 0,
        dealer_price: Number(p.dealer_price) || Number(p.unit_price) || 0,
        distributor_price: resolvedCost > 0 ? resolvedCost : (Number(p.distributor_price) || 0),
        d10_price: Number(p.d10_price) || null,
        b12_price: Number(p.b12_price) || null,
        stock_quantity: Math.max(0, Math.round(Number(p.stock_quantity ?? p.stock ?? 0))),
        reorder_level: Math.max(0, Math.round(Number(p.reorder_level ?? 10))),
        unit: p.unit || "pcs",
        image_url: p.image_url || null,
        is_active: p.is_active !== false,
        updated_at: new Date().toISOString(),
      };

      if (p.brand && typeof p.brand === "string" && p.brand.trim().length > 0) {
        prodPayload.brand = p.brand.trim();
      }

      const currentPayload: Record<string, any> = { ...prodPayload };
      let lastError: any = null;
      let syncSuccess = false;

      for (let attempt = 0; attempt < 6; attempt++) {
        // Primary upsert by UUID PK so partial unique index on active sku_code (DEL-06) works cleanly
        let { error } = await safeTimedQuery(
          supabase.from("products").upsert(currentPayload, { onConflict: "id" }),
          10000,
          `Product upsert (${p.name})`,
        );

        // Fallback if a legacy DB has a row under the same active sku_code with a different UUID
        if (
          error &&
          (error.code === "23505" || String(error.message || "").toLowerCase().includes("sku_code"))
        ) {
          const retrySku = await safeTimedQuery(
            supabase.from("products").upsert(currentPayload, { onConflict: "sku_code" }),
            10000,
            `Product SKU upsert fallback (${p.name})`,
          );
          if (
            !retrySku.error ||
            (retrySku.error.code !== "42P10" &&
              !String(retrySku.error.message || "").toLowerCase().includes("no unique or exclusion constraint"))
          ) {
            error = retrySku.error;
          }
        }

        if (!error) {
          syncSuccess = true;
          p._unsynced = false;
          p.is_offline = false;
          markRecordSyncState(STORAGE_KEYS.PRODUCTS, String(p.id), false, Number(p._modifiedAt || 0));
          lastError = null;
          break;
        }

        lastError = error;
        const match = error.message?.match(/Could not find the '([^']+)' column/i);
        if (match && match[1] && match[1] in currentPayload) {
          delete currentPayload[match[1]];
          continue;
        }

        if (error.message?.includes("distributor_price") && "distributor_price" in currentPayload) {
          delete currentPayload.distributor_price;
          continue;
        }
        if (error.message?.includes("brand") && "brand" in currentPayload) {
          delete currentPayload.brand;
          continue;
        }
        if (error.message?.includes("price_tiers") && "price_tiers" in currentPayload) {
          delete currentPayload.price_tiers;
          continue;
        }
        if (error.message?.includes("d10_price") && "d10_price" in currentPayload) {
          delete currentPayload.d10_price;
          continue;
        }
        if (error.message?.includes("b12_price") && "b12_price" in currentPayload) {
          delete currentPayload.b12_price;
          continue;
        }

        break;
      }

      if (!syncSuccess && lastError) {
        summary.errors.push(`Product "${p.name}": ${lastError.message}`);
      } else {
        summary.products++;
      }
      if (i % 5 === 0) await yieldToUI();
      report("Synchronizing Products", i + 1, localProducts.length);
    }

    // ---------------------------------------------------------
    // 3. SYNC CUSTOMERS
    // ---------------------------------------------------------
    const deletedCustIds = getDeletedIds(STORAGE_KEYS.DELETED_CUSTOMERS);
    const localCustomers = getCustomers().filter(
      (c) => c && !deletedCustIds.has(String(c.id)) && (!onlyPending || isPendingOfflineRecord(c)),
    );
    report("Synchronizing Customers", 0, localCustomers.length);

    const { data: remoteTerritories } = await fetchAllPaginated<any>(
      (from, to) => supabase.from("territories").select("id, name").range(from, to),
      { label: "Territories fetch", timeoutMs: 12000 },
    );
    const territoryMap = new Map<string, string>();
    (remoteTerritories || []).forEach((t: any) => {
      if (t.name && t.id) territoryMap.set(t.name.trim().toLowerCase(), t.id);
    });

    for (let i = 0; i < localCustomers.length; i++) {
      const c = localCustomers[i];
      if (!c || !c.name) continue;

      let territoryId = c.territory_id || (c.territory && c.territory.id) || null;
      if (!territoryId && (c.city || c.area)) {
        const areaName = (c.city || c.area || "").trim().toLowerCase();
        if (territoryMap.has(areaName)) territoryId = territoryMap.get(areaName);
      }

      const custType = ["Dealer", "Retailer", "Wholesale"].includes(c.customer_type)
        ? c.customer_type
        : "Retailer";

      const customerId = isValidUUID(c.id) ? c.id : generateUUID();

      const custPayload = sanitizeCustomerPayload({
        id: customerId,
        name: (c.outlet_name || c.name).trim(),
        customer_type: custType,
        contact_person: c.contact_person || c.name || null,
        phone: c.phone || null,
        email: c.email || null,
        address: c.address || null,
        city: c.city || c.area || null,
        territory_id: isValidUUID(territoryId) ? territoryId : null,
        trade_license_number: c.trade_license_number || null,
        latitude: c.latitude !== null && !isNaN(Number(c.latitude)) ? Number(c.latitude) : null,
        longitude: c.longitude !== null && !isNaN(Number(c.longitude)) ? Number(c.longitude) : null,
        opening_balance: Number(c.opening_balance) || 0,
        current_due: Number(c.current_due) || 0,
        due_status: normalizeDueStatus(c.due_status, Number(c.current_due) || 0),
        notes: encodeCustomerNotes(c),
        assigned_to: isValidUUID(c.assigned_to) ? c.assigned_to : null,
        is_active: c.is_active !== false,
        updated_at: new Date().toISOString(),
      });

      let { error } = await safeTimedQuery(
        supabase.from("customers").upsert(custPayload, { onConflict: "id" }),
        10000,
        `Customer upsert (${c.name})`,
      );

      if (error && (error.code === "23503" || error.message?.includes("foreign key"))) {
        console.warn(`Customer "${c.name}" FK mismatch; retrying with nullified assigned_to & territory_id:`, error.message);
        const fallbackPayload = sanitizeCustomerPayload({
          ...custPayload,
          assigned_to: null,
          territory_id: null,
        });
        const retryRes = await safeTimedQuery(
          supabase.from("customers").upsert(fallbackPayload, { onConflict: "id" }),
          10000,
          `Customer upsert retry (${c.name})`,
        );
        error = retryRes.error;
      }

      if (error) {
        summary.errors.push(`Customer "${c.name}": ${error.message}`);
      } else {
        summary.customers++;
        c._unsynced = false;
        c.is_offline = false;
        markRecordSyncState(STORAGE_KEYS.CUSTOMERS, String(c.id), false, Number(c._modifiedAt || 0));
      }
      if (i % 5 === 0) await yieldToUI();
      report("Synchronizing Customers", i + 1, localCustomers.length);
    }

    // ---------------------------------------------------------
    // 4. SYNC ORDERS & ORDER ITEMS
    // ---------------------------------------------------------
    const deletedOrderIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
    const localOrders = getOrders().filter(
      (o) => o && !deletedOrderIds.has(String(o.id)) && (!onlyPending || isPendingOfflineRecord(o)),
    );
    report("Synchronizing Orders", 0, localOrders.length);

    // Fetch existing customer IDs to avoid foreign-key violations (PERF-03: paginated beyond 1,000 rows)
    const { data: dbCustomers } = await fetchAllPaginated<any>(
      (from, to) => supabase.from("customers").select("id, name").range(from, to),
      { label: "Customers fetch", timeoutMs: 12000 },
    );
    const validCustIds = new Set<string>((dbCustomers || []).map((dc: any) => dc.id));
    const custNameToId = new Map<string, string>();
    (dbCustomers || []).forEach((dc: any) => {
      if (dc?.name && dc?.id) custNameToId.set(dc.name.trim().toLowerCase(), dc.id);
    });

    // Fetch products to map order product IDs (PERF-03: paginated beyond 1,000 rows)
    const { data: dbProducts } = await fetchAllPaginated<any>(
      (from, to) => supabase.from("products").select("id, name, sku_code").range(from, to),
      { label: "Products fetch", timeoutMs: 12000 },
    );
    const validProdIds = new Set<string>((dbProducts || []).map((dp: any) => dp.id));
    const prodNameToId = new Map<string, string>();
    (dbProducts || []).forEach((dp: any) => {
      if (dp?.name && dp?.id) prodNameToId.set(dp.name.trim().toLowerCase(), dp.id);
      if (dp?.sku_code && dp?.id) prodNameToId.set(dp.sku_code.trim().toLowerCase(), dp.id);
    });

    for (let i = 0; i < localOrders.length; i++) {
      const o = localOrders[i];
      if (!o || !o.order_number) continue;

      let targetCustId: string | null = o.customer_id || (o.customer && o.customer.id) || null;
      if (!targetCustId || !validCustIds.has(targetCustId)) {
        const cName = o.customer?.name || o.customer?.outlet_name;
        if (cName && custNameToId.has(cName.trim().toLowerCase())) {
          targetCustId = custNameToId.get(cName.trim().toLowerCase()) || null;
        }
      }

      if (!targetCustId || !validCustIds.has(targetCustId)) {
        // Never silently reassign an unlinked order to dbCustomers[0] (prevents ledger corruption)
        summary.errors.push(`Order ${o.order_number} skipped: Customer "${o.customer?.name || o.customer_id || "unknown"}" not found in cloud database.`);
        continue;
      }

      const orderId = isValidUUID(o.id) ? o.id : generateUUID();

      const orderTotal = Number(o.total_amount) || 0;
      const orderPaid = Number(o.paid_amount) || 0;
      const orderPayload = sanitizeOrderPayload({
        id: orderId,
        order_number: o.order_number.trim(),
        customer_id: targetCustId,
        sales_rep_id: isValidUUID(o.sales_rep_id) ? o.sales_rep_id : null,
        order_date: o.order_date || new Date().toISOString().slice(0, 10),
        delivery_date: o.delivery_date || null,
        status: normalizeOrderStatus(o.status),
        subtotal: Number(o.subtotal) || orderTotal,
        discount: Number(o.discount) || 0,
        total_amount: orderTotal,
        paid_amount: orderPaid,
        due_amount: Number(o.due_amount) || 0,
        payment_status: normalizePaymentStatus(o.payment_status, orderPaid, orderTotal),
        notes: o.notes || null,
        updated_at: new Date().toISOString(),
      });

      let { error: orderError } = await safeTimedQuery(
        supabase.from("orders").upsert(orderPayload, { onConflict: "order_number" }),
        10000,
        `Order upsert (${o.order_number})`,
      );

      // Resilience against 42P10 (missing UNIQUE constraint on order_number in custom DB schemas)
      if (
        orderError &&
        (orderError.code === "42P10" ||
          String(orderError.message || "").toLowerCase().includes("no unique or exclusion constraint"))
      ) {
        const { data: existingOrd } = await safeTimedQuery(
          supabase
            .from("orders")
            .select("id")
            .eq("order_number", orderPayload.order_number)
            .maybeSingle(),
          10000,
          `Order lookup (${orderPayload.order_number})`,
        );
        if (existingOrd?.id) {
          orderPayload.id = existingOrd.id;
          const retryOrd = await safeTimedQuery(
            supabase.from("orders").update(orderPayload).eq("id", existingOrd.id),
            10000,
            `Order update fallback (${orderPayload.order_number})`,
          );
          orderError = retryOrd.error;
        } else {
          const retryOrd = await safeTimedQuery(
            supabase.from("orders").upsert(orderPayload, { onConflict: "id" }),
            10000,
            `Order PK upsert fallback (${orderPayload.order_number})`,
          );
          orderError = retryOrd.error;
        }
      }

      if (orderError) {
        summary.errors.push(`Order ${o.order_number}: ${orderError.message}`);
      } else {
        summary.orders++;
        o._unsynced = false;
        o.is_offline = false;
        markRecordSyncState(STORAGE_KEYS.ORDERS, String(o.id), false, Number(o._modifiedAt || 0));

        // Sync order items
        const rawItems = (o as any).items || (o as any).order_items || [];
        if (Array.isArray(rawItems) && rawItems.length > 0) {
          for (const item of rawItems) {
            let prodId: string | null = item.product_id || (item.product && item.product.id) || null;
            if (!prodId || !validProdIds.has(prodId)) {
              const pName = item.product?.name || item.name;
              if (pName && prodNameToId.has(pName.trim().toLowerCase())) {
                prodId = prodNameToId.get(pName.trim().toLowerCase()) || null;
              }
            }

            if (prodId && validProdIds.has(prodId)) {
              const itemPayload = sanitizeOrderItemPayload({
                id: isValidUUID(item.id) ? item.id : generateUUID(),
                order_id: orderId,
                product_id: prodId,
                product_name: item.product_name || item.product?.name || null,
                sku_code: item.sku_code || item.product?.sku_code || null,
                quantity: Math.max(1, Math.round(Number(item.quantity) || 1)),
                unit_price: Number(item.unit_price) || 0,
                discount: Number(item.discount) || 0,
                subtotal: Number(item.subtotal) || (Number(item.quantity || 1) * Number(item.unit_price || 0)),
                price_tier: item.price_tier || "DP",
              });

              // Attempt insert first to avoid PostgREST RLS UPDATE policy violations on existing items
              let { error: itemError } = await safeTimedQuery(
                supabase.from("order_items").insert(itemPayload),
                10000,
                `Order item insert (${itemPayload.id})`,
              );

              if (
                itemError &&
                (itemError.code === "PGRST204" ||
                  String(itemError.message || "").includes("product_name") ||
                  String(itemError.message || "").includes("sku_code"))
              ) {
                const { product_name: _pn, sku_code: _sk, ...legacyItemPayload } = itemPayload;
                const retryLegacy = await safeTimedQuery(
                  supabase.from("order_items").insert(legacyItemPayload),
                  10000,
                  `Order item legacy insert (${itemPayload.id})`,
                );
                itemError = retryLegacy.error;
              }

              if (!itemError) {
                summary.orderItems++;
              } else if (itemError.code === "23505" || itemError.message?.includes("duplicate") || itemError.message?.includes("unique")) {
                // Item already exists in cloud database
                summary.orderItems++;
              } else {
                // Fallback attempt with upsert
                const { error: retryError } = await safeTimedQuery(
                  supabase.from("order_items").upsert(itemPayload, { onConflict: "id" }),
                  10000,
                  `Order item upsert (${itemPayload.id})`,
                );
                if (!retryError) {
                  summary.orderItems++;
                } else {
                  console.warn(`Order item sync notice (${itemPayload.id}):`, retryError.message);
                  summary.errors.push(`Order item (${o.order_number}): ${retryError.message}`);
                }
              }
            }
          }
        }
      }
      if (i % 5 === 0) await yieldToUI();
      report("Synchronizing Orders", i + 1, localOrders.length);
    }

    // ---------------------------------------------------------
    // 5. SYNC COLLECTIONS
    // ---------------------------------------------------------
    const deletedColIds = getDeletedIds(STORAGE_KEYS.DELETED_COLLECTIONS);
    const localCollections = getCollections().filter(
      (c) => c && !deletedColIds.has(String(c.id)) && (!onlyPending || isPendingOfflineRecord(c)),
    );
    report("Synchronizing Collections", 0, localCollections.length);

    // Pre-fetch remote collection IDs by collection_number (PERF-03: paginated beyond 1,000 rows)
    const { data: dbCollections } = await fetchAllPaginated<any>(
      (from, to) => supabase.from("collections").select("id, collection_number").range(from, to),
      { label: "Collections lookup fetch", timeoutMs: 12000 },
    );
    const colNumToRemoteId = new Map<string, string>();
    (dbCollections || []).forEach((rc: any) => {
      if (rc?.collection_number && rc?.id) {
        colNumToRemoteId.set(String(rc.collection_number).trim().toLowerCase(), rc.id);
      }
    });

    for (let i = 0; i < localCollections.length; i++) {
      const col = localCollections[i];
      if (!col || !col.collection_number) continue;

      let custId: string | null = col.customer_id || (col.customer && col.customer.id) || null;
      if (!custId || !validCustIds.has(custId)) {
        const cName = col.customer?.name;
        if (cName && custNameToId.has(cName.trim().toLowerCase())) {
          custId = custNameToId.get(cName.trim().toLowerCase()) || null;
        }
      }

      if (!custId || !validCustIds.has(custId)) {
        // Never silently reassign an unlinked collection to dbCustomers[0] (prevents ledger corruption)
        summary.errors.push(`Collection ${col.collection_number} skipped: Customer "${col.customer?.name || col.customer_id || "unknown"}" not found in cloud database.`);
        continue;
      }

      const colAmount = Number(col.amount) || 0;
      if (colAmount <= 0) continue;

      const cleanColNumber = col.collection_number.trim();
      const remoteExistingId = colNumToRemoteId.get(cleanColNumber.toLowerCase());
      const resolvedColId = remoteExistingId || (isValidUUID(col.id) ? col.id : generateUUID());

      const settlementDisc = Number((col as any).settlement_discount || 0);
      const settlementReason = (col as any).settlement_reason ? String((col as any).settlement_reason).trim() : null;
      const baseColNotes = col.notes || null;
      const colPayload = sanitizeCollectionPayload({
        id: resolvedColId,
        collection_number: cleanColNumber,
        customer_id: custId,
        order_id: isValidUUID(col.order_id) ? col.order_id : null,
        amount: colAmount,
        settlement_discount: settlementDisc > 0 ? settlementDisc : 0,
        settlement_reason: settlementReason,
        payment_method: normalizePaymentMethod(col.payment_method),
        collection_date: col.collection_date || new Date().toISOString().slice(0, 10),
        collected_by: isValidUUID((col as any).collected_by) ? (col as any).collected_by : null,
        notes: baseColNotes,
      });

      // Primary strategy: upsert on primary key `id` (with pre-migration fallback if settlement_discount column is absent)
      let { error: colError } = await safeTimedQuery(
        supabase.from("collections").upsert(colPayload, { onConflict: "id" }),
        10000,
        `Collection upsert (${cleanColNumber})`,
      );
      if (
        colError &&
        (colError.code === "PGRST204" ||
          String(colError.message || "").includes("settlement_discount") ||
          String(colError.message || "").includes("settlement_reason"))
      ) {
        const { settlement_discount: _sd, settlement_reason: _sr, ...legacyColPayload } = colPayload;
        if (settlementDisc > 0 && !String(legacyColPayload.notes || "").includes("[SETTLEMENT_DISCOUNT:")) {
          legacyColPayload.notes = `${legacyColPayload.notes ? `${legacyColPayload.notes} ` : ""}[SETTLEMENT_DISCOUNT:${settlementDisc}${settlementReason ? `|${settlementReason}` : ""}]`;
        }
        const retryLegacy = await safeTimedQuery(
          supabase.from("collections").upsert(legacyColPayload, { onConflict: "id" }),
          10000,
          `Collection legacy upsert (${cleanColNumber})`,
        );
        colError = retryLegacy.error;
      }

      // Secondary strategy: if duplicate collection_number exists under another id (23505) or onConflict fallback needed
      if (colError) {
        const errCode = String(colError.code || "");
        const errMsg = String(colError.message || "").toLowerCase();
        if (
          errCode === "23505" ||
          errCode === "42P10" ||
          errMsg.includes("duplicate") ||
          errMsg.includes("unique") ||
          errMsg.includes("no unique or exclusion constraint")
        ) {
          const { data: existingCol } = await safeTimedQuery(
            supabase
              .from("collections")
              .select("id")
              .eq("collection_number", cleanColNumber)
              .maybeSingle(),
            10000,
            `Collection lookup (${cleanColNumber})`,
          );

          if (existingCol?.id) {
            colPayload.id = existingCol.id;
            colNumToRemoteId.set(cleanColNumber.toLowerCase(), existingCol.id);
            const retryRes = await safeTimedQuery(
              supabase.from("collections").update(colPayload).eq("id", existingCol.id),
              10000,
              `Collection update (${cleanColNumber})`,
            );
            colError = retryRes.error;
          } else {
            const insRes = await safeTimedQuery(
              supabase.from("collections").insert(colPayload),
              10000,
              `Collection insert (${cleanColNumber})`,
            );
            colError = insRes.error;
          }
        }
      }

      if (colError) {
        summary.errors.push(`Collection ${cleanColNumber}: ${colError.message}`);
      } else {
        const originalLocalColId = String(col.id);
        summary.collections++;
        col.id = colPayload.id;
        col._unsynced = false;
        col.is_offline = false;
        markRecordSyncState(STORAGE_KEYS.COLLECTIONS, originalLocalColId, false, Number(col._modifiedAt || 0));
        if (colPayload.id !== originalLocalColId) {
          markRecordSyncState(STORAGE_KEYS.COLLECTIONS, String(colPayload.id), false, Number(col._modifiedAt || 0));
        }
        colNumToRemoteId.set(cleanColNumber.toLowerCase(), colPayload.id);
      }
      if (i % 5 === 0) await yieldToUI();
      report("Synchronizing Collections", i + 1, localCollections.length);
    }

    // ---------------------------------------------------------
    // 6. SYNC EXPENSES (including all Supplier Payment cash outflows)
    // ---------------------------------------------------------
    syncSupplierPaymentsToExpenses();
    const deletedExpIds = getDeletedIds(STORAGE_KEYS.DELETED_EXPENSES);
    const localExpenses = getLocalData<any[]>(STORAGE_KEYS.EXPENSES, []).filter(
      (e) => e && !deletedExpIds.has(String(e.id)) && (!onlyPending || isPendingOfflineRecord(e)),
    );
    report("Synchronizing Expenses", 0, localExpenses.length);

    for (let i = 0; i < localExpenses.length; i++) {
      const exp = localExpenses[i];
      if (!exp || !exp.category) continue;

      const expAmount = Number(exp.amount) || 0;
      if (expAmount <= 0) continue;

      const expPayload = sanitizeExpensePayload({
        id: isValidUUID(exp.id) ? exp.id : generateUUID(),
        category: exp.category,
        description: exp.description || exp.category,
        amount: expAmount,
        expense_date: exp.expense_date || exp.date || new Date().toISOString().slice(0, 10),
        recorded_by: isValidUUID(exp.recorded_by) ? exp.recorded_by : null,
        notes: exp.notes || null,
      });

      const { error: expError } = await safeTimedQuery(
        supabase.from("expenses").upsert(expPayload, { onConflict: "id" }),
        10000,
        `Expense upsert (${exp.category})`,
      );

      if (expError) {
        summary.errors.push(`Expense "${exp.category}": ${expError.message}`);
      } else {
        summary.expenses++;
        exp._unsynced = false;
        exp.is_offline = false;
        markRecordSyncState(STORAGE_KEYS.EXPENSES, String(exp.id), false, Number(exp._modifiedAt || 0));
      }
      if (i % 5 === 0) await yieldToUI();
      report("Synchronizing Expenses", i + 1, localExpenses.length);
    }

    // ---------------------------------------------------------
    // 7. SYNC INVENTORY
    // ---------------------------------------------------------
    const localInventory = getLocalData<any[]>(STORAGE_KEYS.INVENTORY, []).filter(
      (inv) => inv && (!onlyPending || isPendingOfflineRecord(inv)),
    );
    report("Synchronizing Inventory", 0, localInventory.length);

    for (let i = 0; i < localInventory.length; i++) {
      const inv = localInventory[i];
      if (!inv || !inv.product_id) continue;

      if (inv.product_id && validProdIds.has(String(inv.product_id))) {
        const invPayload = sanitizeInventoryPayload({
          product_id: inv.product_id,
          warehouse: inv.warehouse === "Main Warehouse" ? "Main" : (inv.warehouse || "Main"),
          quantity: Math.max(0, Math.round(Number(inv.quantity) || 0)),
          updated_at: new Date().toISOString(),
        });

        let { error: invError } = await safeTimedQuery(
          supabase.from("inventory").upsert(invPayload, { onConflict: "product_id,warehouse" }),
          10000,
          `Inventory upsert (${inv.product_id})`,
        );

        if (
          invError &&
          (invError.code === "42P10" ||
            String(invError.message || "").toLowerCase().includes("no unique or exclusion constraint"))
        ) {
          const { data: existingInv } = await safeTimedQuery(
            supabase
              .from("inventory")
              .select("id")
              .eq("product_id", invPayload.product_id)
              .eq("warehouse", invPayload.warehouse)
              .maybeSingle(),
            10000,
            `Inventory lookup (${inv.product_id})`,
          );
          if (existingInv?.id) {
            const retryInv = await safeTimedQuery(
              supabase.from("inventory").update(invPayload).eq("id", existingInv.id),
              10000,
              `Inventory update fallback (${inv.product_id})`,
            );
            invError = retryInv.error;
          } else {
            const retryInv = await safeTimedQuery(
              supabase.from("inventory").insert(invPayload),
              10000,
              `Inventory insert fallback (${inv.product_id})`,
            );
            invError = retryInv.error;
          }
        }

        if (!invError) {
          summary.inventory++;
          if (inv.id) markRecordSyncState(STORAGE_KEYS.INVENTORY, String(inv.id), false, Number(inv._modifiedAt || 0));
        } else {
          summary.errors.push(`Inventory (${inv.product_id}): ${invError.message}`);
        }
      }
      if (i % 5 === 0) await yieldToUI();
      report("Synchronizing Inventory", i + 1, localInventory.length);
    }

    const isMissingTableNotice = (err: any): boolean => {
      if (!err) return false;
      const code = String(err.code || "");
      const msg = String(err.message || "").toLowerCase();
      return code === "PGRST205" || code === "42P01" || msg.includes("schema cache") || msg.includes("does not exist");
    };

    // ---------------------------------------------------------
    // 8. SYNC SUPPLIERS
    // ---------------------------------------------------------
    const deletedSupplierIds = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIERS);
    const localSuppliers = getLocalData<any[]>(STORAGE_KEYS.SUPPLIERS, []).filter(
      (s) => s && !deletedSupplierIds.has(String(s.id)) && (!onlyPending || isPendingOfflineRecord(s)),
    );
    summary.suppliers = 0;
    if (localSuppliers.length > 0) {
      report("Synchronizing Suppliers", 0, localSuppliers.length);
      for (let i = 0; i < localSuppliers.length; i++) {
        const sup = localSuppliers[i];
        if (!sup || !sup.name) continue;
        try {
          const cleanSup = sanitizeSupplierPayload(sup, true);
          const { error: supErr } = await executeWithSchemaResilience(
            "suppliers",
            cleanSup,
            (p) => supabase.from("suppliers").upsert(p)
          );
          if (!supErr || isMissingTableNotice(supErr)) {
            summary.suppliers++;
            if (!supErr && sup.id) markRecordSyncState(STORAGE_KEYS.SUPPLIERS, String(sup.id), false, Number(sup._modifiedAt || 0));
          } else {
            summary.errors.push(`Supplier (${sup.name}): ${supErr.message}`);
          }
        } catch (supEx: any) {
          summary.errors.push(`Supplier (${sup.name}): ${supEx?.message || String(supEx)}`);
        }
        report("Synchronizing Suppliers", i + 1, localSuppliers.length);
      }
    }

    // ---------------------------------------------------------
    // 9. SYNC PURCHASE INVOICES (respecting deleted tombstones & pending-only guard)
    // ---------------------------------------------------------
    const deletedInvKeys = getDeletedIds(STORAGE_KEYS.DELETED_PURCHASE_INVOICES);
    const localInvoices = getLocalData<any[]>(STORAGE_KEYS.PURCHASE_INVOICES, []).filter((inv) => {
      if (!inv || !inv.id) return false;
      const invRefUpper = String(inv.invoice_number || "").trim().toUpperCase();
      if (deletedInvKeys.has(String(inv.id)) || (invRefUpper && deletedInvKeys.has(invRefUpper))) return false;
      return !onlyPending || isPendingOfflineRecord(inv);
    });
    const existingLocalTxs = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
    const existingChalanTxRefs = new Set(
      existingLocalTxs
        .map((tx) => String(tx?.reference || "").trim().toUpperCase())
        .filter(Boolean)
    );
    const synthesizedChalanTxs: any[] = [];

    summary.purchaseInvoices = 0;
    if (localInvoices.length > 0) {
      report("Synchronizing Purchase Invoices", 0, localInvoices.length);
      for (let i = 0; i < localInvoices.length; i++) {
        const inv = localInvoices[i];
        if (!inv || !inv.id) continue;

        // Ensure every local purchase invoice has corresponding Stock In rows in STORAGE_KEYS.TRANSACTIONS
        const invRef = String(inv.invoice_number || "").trim();
        if (invRef && !existingChalanTxRefs.has(invRef.toUpperCase()) && Array.isArray(inv.items)) {
          inv.items.forEach((item: any) => {
            if (!item || !item.product_id) return;
            const qty = Math.max(1, Math.round(Number(item.quantity) || 1));
            const rate = Number(item.purchase_rate) || 0;
            synthesizedChalanTxs.push({
              id: generateUUID(),
              product_id: item.product_id,
              transaction_type: "Stock In",
              quantity: qty,
              from_warehouse: `Supplier: ${inv.supplier_name || "HAMKO Industries Ltd."}`,
              to_warehouse: inv.warehouse || "Main Warehouse",
              reference: invRef,
              notes: `Procurement Chalan ${invRef} - ${item.product_name || "Product"} (${qty} pcs @ ${rate})${inv.notes ? ` | Remarks: ${inv.notes}` : ""}`,
              transaction_date: inv.invoice_date || inv.created_at || new Date().toISOString(),
            });
          });
          existingChalanTxRefs.add(invRef.toUpperCase());
        }

        try {
          const cleanInv = sanitizePurchaseInvoicePayload(inv, true);
          const { error: invErr } = await executeWithSchemaResilience(
            "purchase_invoices",
            cleanInv,
            (p) => supabase.from("purchase_invoices").upsert(p)
          );
          if (!invErr || isMissingTableNotice(invErr)) {
            summary.purchaseInvoices++;
            if (!invErr && inv.id) markRecordSyncState(STORAGE_KEYS.PURCHASE_INVOICES, String(inv.id), false, Number(inv._modifiedAt || 0));
          } else {
            summary.errors.push(`Purchase Invoice (${inv.invoice_number || inv.id}): ${invErr.message}`);
          }
        } catch (invEx: any) {
          summary.errors.push(`Purchase Invoice (${inv.invoice_number || inv.id}): ${invEx?.message || String(invEx)}`);
        }
        report("Synchronizing Purchase Invoices", i + 1, localInvoices.length);
      }
      if (synthesizedChalanTxs.length > 0) {
        setLocalData(STORAGE_KEYS.TRANSACTIONS, [...synthesizedChalanTxs, ...existingLocalTxs], null, true);
      }
    }

    // ---------------------------------------------------------
    // 10. SYNC SUPPLIER PAYMENTS (respecting deleted tombstones & pending-only guard)
    // ---------------------------------------------------------
    const deletedPayKeys = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS);
    const localPayments = getLocalData<any[]>(STORAGE_KEYS.SUPPLIER_PAYMENTS, []).filter((pay) => {
      if (!pay || !pay.id) return false;
      const pNum = String(pay.payment_number || "").trim().toUpperCase();
      const pRef = String(pay.reference_no || "").trim().toUpperCase();
      if (
        deletedPayKeys.has(String(pay.id)) ||
        (pNum && deletedPayKeys.has(pNum)) ||
        (pRef && deletedPayKeys.has(pRef))
      ) {
        return false;
      }
      return !onlyPending || isPendingOfflineRecord(pay);
    });
    summary.supplierPayments = 0;
    if (localPayments.length > 0) {
      report("Synchronizing Supplier Payments", 0, localPayments.length);
      for (let i = 0; i < localPayments.length; i++) {
        const pay = localPayments[i];
        if (!pay || !pay.id) continue;
        try {
          const cleanPay = sanitizeSupplierPaymentPayload(pay, true);
          const { error: payErr } = await executeWithSchemaResilience(
            "supplier_payments",
            cleanPay,
            (p) => supabase.from("supplier_payments").upsert(p)
          );
          if (!payErr || isMissingTableNotice(payErr)) {
            summary.supplierPayments++;
            if (!payErr && pay.id) markRecordSyncState(STORAGE_KEYS.SUPPLIER_PAYMENTS, String(pay.id), false, Number(pay._modifiedAt || 0));
          } else {
            summary.errors.push(`Supplier Payment (${pay.payment_number || pay.id}): ${payErr.message}`);
          }
        } catch (payEx: any) {
          summary.errors.push(`Supplier Payment (${pay.payment_number || pay.id}): ${payEx?.message || String(payEx)}`);
        }
        report("Synchronizing Supplier Payments", i + 1, localPayments.length);
      }
    }

    // ---------------------------------------------------------
    // 11. SYNC TERRITORIES / AREAS
    // ---------------------------------------------------------
    const deletedAreaIds = getDeletedIds(STORAGE_KEYS.DELETED_AREAS);
    const localAreas = getAreas().filter(
      (a) =>
        a &&
        !deletedAreaIds.has(String(a.id)) &&
        !deletedAreaIds.has(String(a.name || "").trim().toLowerCase()) &&
        (!onlyPending || isPendingOfflineRecord(a)),
    );
    summary.territories = 0;
    if (localAreas.length > 0) {
      report("Synchronizing Territories", 0, localAreas.length);
      for (let i = 0; i < localAreas.length; i++) {
        const area = localAreas[i];
        if (!area || !area.name) continue;
        try {
          const cleanArea = sanitizeTerritoryPayload(area, true);
          const { error: areaErr } = await executeWithSchemaResilience(
            "territories",
            cleanArea,
            (p) => supabase.from("territories").upsert(p)
          );
          if (!areaErr || isMissingTableNotice(areaErr)) {
            summary.territories++;
            if (!areaErr && area.id) markRecordSyncState(STORAGE_KEYS.AREAS, String(area.id), false, Number(area._modifiedAt || 0));
          } else {
            summary.errors.push(`Territory (${area.name}): ${areaErr.message}`);
          }
        } catch (areaEx: any) {
          summary.errors.push(`Territory (${area.name}): ${areaEx?.message || String(areaEx)}`);
        }
        report("Synchronizing Territories", i + 1, localAreas.length);
      }
    }

    // ---------------------------------------------------------
    // 12. SYNC SFA VISITS (respecting deleted tombstones & pending-only guard)
    // ---------------------------------------------------------
    const deletedVisitIds = getDeletedIds(STORAGE_KEYS.DELETED_VISITS);
    const localVisits = getLocalData<any[]>(STORAGE_KEYS.VISITS, []).filter(
      (v) => Boolean(v && v.id) && !deletedVisitIds.has(String(v.id)) && (!onlyPending || isPendingOfflineRecord(v)),
    );
    summary.visits = 0;
    if (localVisits.length > 0) {
      report("Synchronizing SFA Visits", 0, localVisits.length);
      for (let i = 0; i < localVisits.length; i++) {
        const v = localVisits[i];
        if (!v) continue;
        try {
          const cleanVisit = sanitizeVisitPayload(v, true);
          if (!cleanVisit.customer_id) continue;
          const { error: vErr } = await executeWithSchemaResilience(
            "visits",
            cleanVisit,
            (p) => supabase.from("visits").upsert(p)
          );
          if (!vErr || isMissingTableNotice(vErr)) {
            summary.visits++;
            if (!vErr && v.id) markRecordSyncState(STORAGE_KEYS.VISITS, String(v.id), false, Number(v._modifiedAt || 0));
          } else {
            summary.errors.push(`Visit (${v.id}): ${vErr.message}`);
          }
        } catch (vEx: any) {
          summary.errors.push(`Visit (${v.id}): ${vEx?.message || String(vEx)}`);
        }
        report("Synchronizing SFA Visits", i + 1, localVisits.length);
      }
    }

    // ---------------------------------------------------------
    // 13. SYNC SALES TARGETS (respecting deleted tombstones & pending-only guard)
    // ---------------------------------------------------------
    const deletedTargetIds = getDeletedIds(STORAGE_KEYS.DELETED_TARGETS);
    const localTargets = getLocalData<any[]>(STORAGE_KEYS.TARGETS, []).filter(
      (t) => Boolean(t && t.id) && !deletedTargetIds.has(String(t.id)) && (!onlyPending || isPendingOfflineRecord(t)),
    );
    summary.salesTargets = 0;
    if (localTargets.length > 0) {
      report("Synchronizing Sales Targets", 0, localTargets.length);
      for (let i = 0; i < localTargets.length; i++) {
        const t = localTargets[i];
        if (!t) continue;
        try {
          const cleanTarget = sanitizeSalesTargetPayload(t, true);
          const { error: tErr } = await executeWithSchemaResilience(
            "sales_targets",
            cleanTarget,
            (p) => supabase.from("sales_targets").upsert(p)
          );
          if (!tErr || isMissingTableNotice(tErr)) {
            summary.salesTargets++;
            if (!tErr && t.id) markRecordSyncState(STORAGE_KEYS.TARGETS, String(t.id), false, Number(t._modifiedAt || 0));
          } else {
            summary.errors.push(`Sales Target (${t.id}): ${tErr.message}`);
          }
        } catch (tEx: any) {
          summary.errors.push(`Sales Target (${t.id}): ${tEx?.message || String(tEx)}`);
        }
        report("Synchronizing Sales Targets", i + 1, localTargets.length);
      }
    }

    // ---------------------------------------------------------
    // 14. SYNC ROUTE PLAN (respecting deleted tombstones & pending-only guard)
    // ---------------------------------------------------------
    const deletedRouteKeys = getDeletedIds(STORAGE_KEYS.DELETED_ROUTE_PLAN);
    const localRoutes = getLocalData<any[]>(STORAGE_KEYS.ROUTE_PLAN, []).filter(
      (r) =>
        Boolean(r && r.customer_id) &&
        !deletedRouteKeys.has(String(r.customer_id)) &&
        (!r.id || !deletedRouteKeys.has(String(r.id))) &&
        (!onlyPending || isPendingOfflineRecord(r)),
    );
    summary.routePlan = 0;
    if (localRoutes.length > 0) {
      report("Synchronizing Route Plan", 0, localRoutes.length);
      for (let i = 0; i < localRoutes.length; i++) {
        const r = localRoutes[i];
        if (!r || !r.customer_id) continue;
        try {
          const cleanRoute = sanitizeRoutePlanPayload(r);
          const { error: rErr } = await executeWithSchemaResilience(
            "route_plan",
            cleanRoute,
            async (p) => {
              const res = await supabase.from("route_plan").upsert(p, { onConflict: "customer_id" });
              if (
                res.error &&
                (res.error.code === "42P10" ||
                  String(res.error.message || "").toLowerCase().includes("no unique or exclusion constraint"))
              ) {
                const { data: existingRoute } = await supabase
                  .from("route_plan")
                  .select("id")
                  .eq("customer_id", p.customer_id)
                  .maybeSingle();
                if (existingRoute?.id) {
                  return supabase.from("route_plan").update({ ...p, id: existingRoute.id }).eq("id", existingRoute.id);
                }
                return supabase.from("route_plan").upsert(p, { onConflict: "id" });
              }
              return res;
            }
          );
          if (!rErr || isMissingTableNotice(rErr)) {
            summary.routePlan++;
            if (!rErr && r.id) markRecordSyncState(STORAGE_KEYS.ROUTE_PLAN, String(r.id), false, Number(r._modifiedAt || 0));
          } else {
            summary.errors.push(`Route Plan (${r.customer_id}): ${rErr.message}`);
          }
        } catch (rEx: any) {
          summary.errors.push(`Route Plan (${r.customer_id}): ${rEx?.message || String(rEx)}`);
        }
        report("Synchronizing Route Plan", i + 1, localRoutes.length);
      }
    }

    // ---------------------------------------------------------
    // 15. SYNC DAY-END HANDOVERS (SFA-01: never upsert plaintext PINs or directly UPDATE verified handovers)
    // ---------------------------------------------------------
    const localHandovers = getLocalData<any[]>(STORAGE_KEYS.HANDOVERS, []).filter(
      (h) =>
        h &&
        String(h.status || "").toUpperCase() === "PENDING_VERIFICATION" &&
        isPendingOfflineRecord(h),
    );
    summary.handovers = 0;
    if (localHandovers.length > 0) {
      report("Synchronizing Handovers", 0, localHandovers.length);
      for (let i = 0; i < localHandovers.length; i++) {
        const h = localHandovers[i];
        if (!h) continue;
        try {
          const cleanHandover = sanitizeHandoverPayload(h, true);
          const { error: hErr } = await supabase.rpc("create_handover_with_pin", {
            p_payload: cleanHandover,
          });
          if (!hErr || isMissingTableNotice(hErr)) {
            summary.handovers++;
            if (!hErr && h.id) markRecordSyncState(STORAGE_KEYS.HANDOVERS, String(h.id), false, Number(h._modifiedAt || 0));
          } else {
            summary.errors.push(`Handover (${h.handover_number || h.id}): ${hErr.message}`);
          }
        } catch (hEx: any) {
          summary.errors.push(`Handover (${h.handover_number || h.id}): ${hEx?.message || String(hEx)}`);
        }
        report("Synchronizing Handovers", i + 1, localHandovers.length);
      }
    }

    // ---------------------------------------------------------
    // 16. SYNC STOCK TRANSACTIONS
    // ---------------------------------------------------------
    const deletedTxKeys = getDeletedIds(STORAGE_KEYS.DELETED_STOCK_TRANSACTIONS);
    const localStockTx = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []).filter(
      (tx) =>
        tx &&
        !deletedTxKeys.has(String(tx.id || "")) &&
        (!onlyPending || isPendingOfflineRecord(tx)),
    );
    summary.stockTransactions = 0;
    if (localStockTx.length > 0) {
      report("Synchronizing Stock Transactions", 0, localStockTx.length);
      for (let i = 0; i < localStockTx.length; i++) {
        const stx = localStockTx[i];
        if (!stx || !stx.product_id) continue;
        try {
          const cleanStx = sanitizeStockTxPayload(stx, true);
          const { error: stxErr } = await executeWithSchemaResilience(
            "stock_transactions",
            cleanStx,
            (p) => supabase.from("stock_transactions").upsert(p)
          );
          if (!stxErr || isMissingTableNotice(stxErr)) {
            summary.stockTransactions++;
            if (!stxErr && stx.id) markRecordSyncState(STORAGE_KEYS.TRANSACTIONS, String(stx.id), false, Number(stx._modifiedAt || 0));
          } else {
            summary.errors.push(`Stock Transaction (${stx.reference || stx.id}): ${stxErr.message}`);
          }
        } catch (stxEx: any) {
          summary.errors.push(`Stock Transaction (${stx.reference || stx.id}): ${stxEx?.message || String(stxEx)}`);
        }
        report("Synchronizing Stock Transactions", i + 1, localStockTx.length);
      }
    }

    // ---------------------------------------------------------
    // 17. SYNC USERS DIRECTORY
    // ---------------------------------------------------------
    const deletedUserIds = getDeletedIds(STORAGE_KEYS.DELETED_USERS);
    const localUsers = getLocalData<any[]>(STORAGE_KEYS.USERS, []).filter(
      (u) =>
        u &&
        (u.id || u.email) &&
        !deletedUserIds.has(String(u.id || "")) &&
        !deletedUserIds.has(String(u.email || "").toLowerCase()) &&
        (!onlyPending || isPendingOfflineRecord(u)),
    );
    if (localUsers.length > 0) {
      report("Synchronizing Users Directory", 0, localUsers.length);
      for (let i = 0; i < localUsers.length; i++) {
        const usr = localUsers[i];
        if (!usr || !usr.email) continue;
        try {
          const cleanUsr = sanitizeUserPayload(usr, true);
          const { error: usrErr } = await executeWithSchemaResilience(
            "users",
            cleanUsr,
            (p) => supabase.from("users").upsert(p, { onConflict: "id" }),
          );
          if (!usrErr) {
            usr._unsynced = false;
            usr.is_offline = false;
            if (usr.id) {
              markRecordSyncState(STORAGE_KEYS.USERS, String(usr.id), false, Number(usr._modifiedAt || 0));
            }
          } else {
            summary.errors.push(`User (${usr.email}): ${usrErr.message}`);
          }
        } catch (usrEx: any) {
          summary.errors.push(`User (${usr.email}): ${usrEx?.message || String(usrEx)}`);
        }
        report("Synchronizing Users Directory", i + 1, localUsers.length);
      }
    }

    // Pull authoritative cloud state back so local IDs/flags converge 100% with Supabase
    const pullOutcome = await pullFreshCloudStateToLocalStore({ force: true, silent: true });

    // Final Storage update dispatch (single CustomEvent + BroadcastChannel)
    if (typeof window !== "undefined") {
      const detail = { type: "cloud_sync_completed" };
      window.dispatchEvent(new CustomEvent("sales_erp_storage_update", { detail }));
      broadcastCrossTabSync({ detail });
    }

    // [API-06] Never emit a false-positive "Synced" toast if connection dropped mid-sync or errors occurred
    const offlineNow = (typeof navigator !== "undefined" && navigator.onLine === false) || Boolean(pullOutcome.offline);
    if (offlineNow) {
      toast.warning("Connection lost during sync. Pending offline changes remain safely queued for next reconnect.");
    } else if (summary.errors.length > 0) {
      toast.warning(
        `Cloud sync completed with ${summary.errors.length} issue(s): ${summary.errors[0]}`,
      );
    } else if (!pullOutcome.synced && pullOutcome.error) {
      toast.warning(`Cloud sync notice: ${pullOutcome.error}`);
    } else {
      toast.success(
        `Cloud Sync Complete: ${summary.products} products, ${summary.customers} customers, ${summary.orders} orders synchronized to Supabase!`
      );
    }
  } catch (err: any) {
    const classified = classifySupabaseError(err);
    const errorMsg = classified.userMessage || err?.message || String(err);
    summary.errors.push(errorMsg);
    toast.error(`Sync error: ${errorMsg}`);
  } finally {
    isCloudSyncing = false;
  }

  return summary;
}

/**
 * Pulls authoritative cloud data from Supabase and reconciles localStorage mirrors
 * so Web and Mobile platforms always render identical state on startup, reconnect, or Realtime updates.
 */
export function clearCloudPullThrottle(): void {
  // Never clear inFlightCloudPull mid-flight (doing so allows overlapping pulls to overwrite each other out of order)
  lastCloudPullAt = 0;
}

export async function pullFreshCloudStateToLocalStore(options?: {
  force?: boolean;
  silent?: boolean;
  notifyOnError?: boolean;
}): Promise<CloudPullResult> {
  if (typeof window === "undefined") {
    return { synced: false, updatedTables: [], error: null };
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { synced: false, updatedTables: [], offline: true, error: null };
  }

  const hasCachedData = (() => {
    try {
      const orders = localStorage.getItem(STORAGE_KEYS.ORDERS);
      const custs = localStorage.getItem(STORAGE_KEYS.CUSTOMERS);
      return Boolean((orders && orders !== "[]") || (custs && custs !== "[]"));
    } catch {
      return false;
    }
  })();

  const now = Date.now();
  if (options?.force || !hasCachedData) {
    lastCloudPullAt = 0;
  } else if (now - lastCloudPullAt < 1500) {
    return inFlightCloudPull ?? { synced: false, updatedTables: [], error: null };
  }
  // Serialize concurrent force pulls cleanly so two pulls never race and overwrite newer state
  while (inFlightCloudPull) {
    if (options?.force) {
      await inFlightCloudPull.catch(() => null);
    } else {
      return inFlightCloudPull;
    }
  }

  const myPullVersion = ++cloudPullVersion;

  const task = (async (): Promise<CloudPullResult> => {
    try {
      const sessionCheck = await ensureValidSession(options?.force);
      if (sessionCheck.offline) {
        return { synced: false, updatedTables: [], offline: true, error: null };
      }
      const hasToken = Boolean(sessionCheck.session && hasActiveSessionToken(sessionCheck.session));
      if (!hasToken) {
        // Strict auth guard: never execute unauthenticated cloud pulls that could overwrite local state
        return {
          synced: false,
          updatedTables: [],
          error: sessionCheck.error?.userMessage || null,
        };
      }

      lastCloudPullAt = Date.now();

      const isSchemaOrRelationError = (err: any): boolean => {
        if (!err) return false;
        const code = String(err.code || "");
        const msg = String(err.message || "").toLowerCase();
        return (
          code === "42703" ||
          code === "PGRST200" ||
          code === "PGRST204" ||
          code === "PGRST201" ||
          msg.includes("column") ||
          msg.includes("relationship") ||
          msg.includes("schema cache")
        );
      };

      // Paginated fetches beyond PostgREST's 1,000-row cap; only fall back to reduced selects on genuine schema errors
      const fetchProductsSafe = async () => {
        const full = await fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("products")
              .select(SUPABASE_TABLE_SELECTS.productsFull)
              .order("name", { ascending: true })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull products", timeoutMs: 12000 },
        );
        if (!full.error || !isSchemaOrRelationError(full.error)) return full;
        const core = await fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("products")
              .select(SUPABASE_TABLE_SELECTS.productsCoreFallback)
              .order("name", { ascending: true })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull products fallback", timeoutMs: 12000 },
        );
        if (!core.error || !isSchemaOrRelationError(core.error)) return core;
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("products")
              .select(SUPABASE_TABLE_SELECTS.productsFlatFallback)
              .order("name", { ascending: true })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull products flat fallback", timeoutMs: 12000 },
        );
      };

      const fetchOrdersSafe = async () => {
        const full = await fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("orders")
              .select(SUPABASE_TABLE_SELECTS.ordersWithItemsAndCustomer)
              .order("order_date", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull orders", timeoutMs: 12000 },
        );
        if (!full.error || !isSchemaOrRelationError(full.error)) return full;
        const core = await fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("orders")
              .select(SUPABASE_TABLE_SELECTS.ordersCoreFallback)
              .order("order_date", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull orders fallback", timeoutMs: 12000 },
        );
        if (!core.error || !isSchemaOrRelationError(core.error)) return core;
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("orders")
              .select(SUPABASE_TABLE_SELECTS.ordersFlatFallback)
              .order("order_date", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull orders flat fallback", timeoutMs: 12000 },
        );
      };

      const fetchCollectionsSafe = async () => {
        const full = await fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("collections")
              .select(SUPABASE_TABLE_SELECTS.collections)
              .order("collection_date", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull collections", timeoutMs: 12000 },
        );
        if (!full.error || !isSchemaOrRelationError(full.error)) return full;
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("collections")
              .select(SUPABASE_TABLE_SELECTS.collectionsCoreFallback)
              .order("collection_date", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull collections fallback", timeoutMs: 12000 },
        );
      };

      const fetchCustomersSafe = async () => {
        const full = await fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("customers")
              .select(SUPABASE_TABLE_SELECTS.customers)
              .order("name", { ascending: true })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull customers", timeoutMs: 12000 },
        );
        if (!full.error) return full;
        if (isSchemaOrRelationError(full.error)) {
          return fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("customers")
                .select(SUPABASE_TABLE_SELECTS.customersCoreFallback)
                .order("name", { ascending: true })
                .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
            { label: "Cloud pull customers fallback", timeoutMs: 12000 },
          );
        }
        return full;
      };

      const fetchCategoriesSafe = async () => {
        const full = await fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("categories")
              .select("id, name, description, created_at")
              .order("name", { ascending: true })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull categories", timeoutMs: 10000 },
        );
        if (!full.error) return full;
        if (isSchemaOrRelationError(full.error)) {
          return fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("categories")
                .select("id, name")
                .order("name", { ascending: true })
                .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
            { label: "Cloud pull categories fallback", timeoutMs: 10000 },
          );
        }
        return full;
      };

      const fetchExpensesSafe = async () => {
        const full = await fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("expenses")
              .select("id, category, description, amount, expense_date, recorded_by, notes, created_at")
              .order("expense_date", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull expenses", timeoutMs: 12000 },
        );
        if (!full.error) return full;
        if (isSchemaOrRelationError(full.error)) {
          return fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("expenses")
                .select("id, category, amount, expense_date, created_at")
                .order("expense_date", { ascending: false })
                .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
            { label: "Cloud pull expenses fallback", timeoutMs: 12000 },
          );
        }
        return full;
      };

      const fetchVisitsSafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("visits")
              .select(SUPABASE_TABLE_SELECTS.visits)
              .order("visit_date", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull visits", timeoutMs: 12000 },
        );
      };

      const fetchTerritoriesSafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("territories")
              .select(SUPABASE_TABLE_SELECTS.territories)
              .order("name", { ascending: true })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull territories", timeoutMs: 10000 },
        );
      };

      const fetchInventorySafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("inventory")
              .select(SUPABASE_TABLE_SELECTS.inventory)
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull inventory", timeoutMs: 12000 },
        );
      };

      const fetchSuppliersSafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("suppliers")
              .select("*")
              .order("name", { ascending: true })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull suppliers", timeoutMs: 10000 },
        );
      };

      const fetchPurchaseInvoicesSafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("purchase_invoices")
              .select("*")
              .order("invoice_date", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull purchase invoices", timeoutMs: 12000 },
        );
      };

      const fetchSupplierPaymentsSafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("supplier_payments")
              .select("*")
              .order("payment_date", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull supplier payments", timeoutMs: 12000 },
        );
      };

      const fetchSalesTargetsSafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("sales_targets")
              .select("*")
              .order("created_at", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull targets", timeoutMs: 10000 },
        );
      };

      const fetchUsersSafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("users")
              .select("id, email, full_name, role_name, phone, is_active, created_at, updated_at")
              .order("full_name", { ascending: true })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull users", timeoutMs: 10000 },
        );
      };

      const fetchNotificationsSafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("notifications")
              .select("*")
              .order("created_at", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull notifications", timeoutMs: 10000, maxRows: 2000 },
        );
      };

      const fetchStockTransactionsSafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("stock_transactions")
              .select("*")
              .order("transaction_date", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull stock transactions", timeoutMs: 12000 },
        );
      };

      const fetchRoutePlanSafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("route_plan")
              .select("*")
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull route plan", timeoutMs: 10000 },
        );
      };

      const HANDOVER_SAFE_COLUMNS =
        "id, handover_date, sales_rep_id, total_collected, cash_handed_over, notes, status, created_at, handover_number, officer_id, officer_name, session_date, total_amount, cash_amount, mfs_amount, cheque_amount, collection_ids, verified_at, verified_by, updated_at";

      const fetchHandoversSafe = async () => {
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("handovers")
              .select(HANDOVER_SAFE_COLUMNS)
              .order("created_at", { ascending: false })
              .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
          { label: "Cloud pull handovers", timeoutMs: 10000 },
        );
      };

      const [ordersRes, colsRes, custRes, prodRes, catRes, expRes, visitsRes, terrRes, invRes, supRes, piRes, spRes, targetsRes, usersRes, notifsRes, txRes, routePlanRes, handoversRes] = await Promise.allSettled([
        fetchOrdersSafe(),
        fetchCollectionsSafe(),
        fetchCustomersSafe(),
        fetchProductsSafe(),
        fetchCategoriesSafe(),
        fetchExpensesSafe(),
        fetchVisitsSafe(),
        fetchTerritoriesSafe(),
        fetchInventorySafe(),
        fetchSuppliersSafe(),
        fetchPurchaseInvoicesSafe(),
        fetchSupplierPaymentsSafe(),
        fetchSalesTargetsSafe(),
        fetchUsersSafe(),
        fetchNotificationsSafe(),
        fetchStockTransactionsSafe(),
        fetchRoutePlanSafe(),
        fetchHandoversSafe(),
      ]);

      await yieldToUI();
      // Abort stale pull if a newer pull was initiated while this pull was in flight
      if (cloudPullVersion !== myPullVersion) {
        return { synced: false, updatedTables: [], error: null };
      }

      const updatedTables: string[] = [];
      const tableErrors: Array<{ table: string; error: any }> = [];

      // Self-deletion guardrail across ALL 18 tables: never overwrite populated local caches with empty arrays
      // when session is absent or when an unexpected empty payload arrives for a populated core table
      const shouldPersist = (data: any[], storageKey?: string): boolean => {
        if (data.length > 0) return true;
        if (!hasToken) return false;
        if (storageKey) {
          const existing = getLocalData<any[]>(storageKey, []);
          // Protect heavily-populated core tables (>= 5 rows) from transient empty RLS responses,
          // while allowing legitimate deletion of the last 1–4 rows!
          if (Array.isArray(existing) && existing.length >= 5) {
            console.warn(`[CloudSync] Guardrail preserved ${existing.length} local records in "${storageKey}" against unexpected empty cloud response.`);
            return false;
          }
        }
        return true;
      };

      // 1. ORDERS
      try {
        const res = ordersRes.status === "fulfilled" ? ordersRes.value : { data: null, error: ordersRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.ORDERS)) {
            reconcileOrdersWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("orders");
          }
        } else if (res.error) {
          tableErrors.push({ table: "orders", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "orders", error: e });
        console.warn("[CloudSync] Orders reconcile notice:", e);
      }

      // 2. COLLECTIONS
      try {
        const res = colsRes.status === "fulfilled" ? colsRes.value : { data: null, error: colsRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.COLLECTIONS)) {
            reconcileCollectionsWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("collections");
          }
        } else if (res.error) {
          tableErrors.push({ table: "collections", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "collections", error: e });
        console.warn("[CloudSync] Collections reconcile notice:", e);
      }

      // 3. CUSTOMERS
      try {
        const res = custRes.status === "fulfilled" ? custRes.value : { data: null, error: custRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.CUSTOMERS)) {
            mergeAndEnrichCustomers(res.data as any, { persist: true, silent: true });
            updatedTables.push("customers");
          }
        } else if (res.error) {
          tableErrors.push({ table: "customers", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "customers", error: e });
        console.warn("[CloudSync] Customers reconcile notice:", e);
      }

      // 4. PRODUCTS
      try {
        const res = prodRes.status === "fulfilled" ? prodRes.value : { data: null, error: prodRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.PRODUCTS)) {
            reconcileProductsWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("products");
          }
        } else if (res.error) {
          tableErrors.push({ table: "products", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "products", error: e });
        console.warn("[CloudSync] Products reconcile notice:", e);
      }

      // 5. CATEGORIES
      try {
        const res = catRes.status === "fulfilled" ? catRes.value : { data: null, error: catRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.CATEGORIES)) {
            reconcileCategoriesWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("categories");
          }
        } else if (res.error) {
          tableErrors.push({ table: "categories", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "categories", error: e });
        console.warn("[CloudSync] Categories reconcile notice:", e);
      }

      // 6. EXPENSES
      try {
        const res = expRes.status === "fulfilled" ? expRes.value : { data: null, error: expRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.EXPENSES)) {
            reconcileExpensesWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("expenses");
          }
        } else if (res.error) {
          tableErrors.push({ table: "expenses", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "expenses", error: e });
        console.warn("[CloudSync] Expenses reconcile notice:", e);
      }

      // 7. VISITS
      try {
        const res = visitsRes.status === "fulfilled" ? visitsRes.value : { data: null, error: visitsRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.VISITS)) {
            reconcileVisitsWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("visits");
          }
        } else if (res.error) {
          tableErrors.push({ table: "visits", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "visits", error: e });
        console.warn("[CloudSync] Visits reconcile notice:", e);
      }

      // 8. TERRITORIES
      try {
        const res = terrRes.status === "fulfilled" ? terrRes.value : { data: null, error: terrRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.AREAS)) {
            reconcileAreasWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("territories");
          }
        } else if (res.error) {
          tableErrors.push({ table: "territories", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "territories", error: e });
        console.warn("[CloudSync] Territories reconcile notice:", e);
      }

      // 9. INVENTORY
      try {
        const res = invRes.status === "fulfilled" ? invRes.value : { data: null, error: invRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.INVENTORY)) {
            reconcileInventoryWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("inventory");
          }
        } else if (res.error) {
          tableErrors.push({ table: "inventory", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "inventory", error: e });
        console.warn("[CloudSync] Inventory reconcile notice:", e);
      }

      // 10. SUPPLIERS
      try {
        const res = supRes.status === "fulfilled" ? supRes.value : { data: null, error: supRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.SUPPLIERS)) {
            reconcileSuppliersWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("suppliers");
          }
        } else if (res.error) {
          tableErrors.push({ table: "suppliers", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "suppliers", error: e });
        console.warn("[CloudSync] Suppliers reconcile notice:", e);
      }

      // 11. PURCHASE INVOICES
      try {
        const res = piRes.status === "fulfilled" ? piRes.value : { data: null, error: piRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.PURCHASE_INVOICES)) {
            reconcilePurchaseInvoicesWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("purchase_invoices");
          }
        } else if (res.error) {
          tableErrors.push({ table: "purchase_invoices", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "purchase_invoices", error: e });
        console.warn("[CloudSync] Purchase invoices reconcile notice:", e);
      }

      // 12. SUPPLIER PAYMENTS
      try {
        const res = spRes.status === "fulfilled" ? spRes.value : { data: null, error: spRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.SUPPLIER_PAYMENTS)) {
            reconcileSupplierPaymentsWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("supplier_payments");
          }
        } else if (res.error) {
          tableErrors.push({ table: "supplier_payments", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "supplier_payments", error: e });
        console.warn("[CloudSync] Supplier payments reconcile notice:", e);
      }

      // 13. SALES TARGETS
      try {
        const res = targetsRes.status === "fulfilled" ? targetsRes.value : { data: null, error: targetsRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.TARGETS)) {
            reconcileSalesTargetsWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("sales_targets");
          }
        } else if (res.error) {
          tableErrors.push({ table: "sales_targets", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "sales_targets", error: e });
        console.warn("[CloudSync] Targets reconcile notice:", e);
      }

      // 14. USERS
      try {
        const res = usersRes.status === "fulfilled" ? usersRes.value : { data: null, error: usersRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.USERS)) {
            reconcileUsersWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("users");
          }
        } else if (res.error) {
          tableErrors.push({ table: "users", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "users", error: e });
        console.warn("[CloudSync] Users reconcile notice:", e);
      }

      // 15. NOTIFICATIONS
      try {
        const res = notifsRes.status === "fulfilled" ? notifsRes.value : { data: null, error: notifsRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.NOTIFICATIONS)) {
            reconcileNotificationsWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("notifications");
          }
        } else if (res.error) {
          tableErrors.push({ table: "notifications", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "notifications", error: e });
        console.warn("[CloudSync] Notifications reconcile notice:", e);
      }

      // 16. STOCK TRANSACTIONS
      try {
        const res = txRes.status === "fulfilled" ? txRes.value : { data: null, error: txRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.TRANSACTIONS)) {
            reconcileStockTransactionsWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("stock_transactions");
          }
        } else if (res.error) {
          tableErrors.push({ table: "stock_transactions", error: res.error });
        }
      } catch (e) {
        tableErrors.push({ table: "stock_transactions", error: e });
        console.warn("[CloudSync] Stock transactions reconcile notice:", e);
      }

      // 17. ROUTE PLAN
      try {
        const res = routePlanRes.status === "fulfilled" ? routePlanRes.value : { data: null, error: routePlanRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.ROUTE_PLAN)) {
            reconcileRoutePlanWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("route_plan");
          }
        } else if (res.error && res.error.code !== "PGRST205" && res.error.code !== "42P01") {
          tableErrors.push({ table: "route_plan", error: res.error });
        }
      } catch (e) {
        console.warn("[CloudSync] Route plan reconcile notice:", e);
      }

      // 18. HANDOVERS
      try {
        const res = handoversRes.status === "fulfilled" ? handoversRes.value : { data: null, error: handoversRes.reason };
        if (!res.error && Array.isArray(res.data)) {
          if (shouldPersist(res.data, STORAGE_KEYS.HANDOVERS)) {
            reconcileHandoversWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("handovers");
          }
        } else if (res.error && res.error.code !== "PGRST205" && res.error.code !== "42P01") {
          tableErrors.push({ table: "handovers", error: res.error });
        }
      } catch (e) {
        console.warn("[CloudSync] Handovers reconcile notice:", e);
      }

      // Reconstruct and hydrate Procurement Chalans & Supplier Payments silently (SYNC-03: reads must NEVER broadcast mutations)
      reconstructProcurementFromCloudData();
      recalculateSupplierBalances({ silent: true, skipCloudWrite: true });

      if (updatedTables.length > 0 || options?.force) {
        const detail = { type: "cloud_pull_completed", updatedTables, fromPull: true };
        window.dispatchEvent(new CustomEvent("sales_erp_storage_update", { detail }));
        broadcastCrossTabSync({ detail });
      }

      if (tableErrors.length > 0) {
        const firstErr = tableErrors[0].error;
        const classified = classifySupabaseError(firstErr);
        if (classified.kind === "auth") {
          void ensureValidSession(true).catch(() => {});
        }
        const failedTableList = tableErrors.map((t) => t.table).join(", ");
        const errorMessage = `Cloud synchronization incomplete. Failed to fetch: ${failedTableList}. (${classified.userMessage || String(firstErr?.message || firstErr)})`;
        console.warn(`[CloudSync] ${errorMessage}`, tableErrors);

        if (!options?.silent) {
          toast.error(errorMessage);
        }

        return {
          synced: updatedTables.length > 0,
          updatedTables,
          offline: classified.kind === "offline" || classified.kind === "cors_or_network",
          error: errorMessage,
        };
      }

      return { synced: updatedTables.length > 0, updatedTables, error: null };
    } catch (err: any) {
      lastCloudPullAt = 0;
      const classified = classifySupabaseError(err);
      const errorMessage = classified.userMessage || err?.message || "Failed to synchronize data with cloud database";
      console.warn("[CloudSync] Background cloud pull notice:", err);
      if (!options?.silent) {
        toast.error(errorMessage);
      }
      return {
        synced: false,
        updatedTables: [],
        offline: classified.kind === "offline" || classified.kind === "cors_or_network",
        error: errorMessage,
      };
    } finally {
      inFlightCloudPull = null;
    }
  })();

  inFlightCloudPull = task;
  return task;
}

/**
 * PERF-02: Scoped table puller used by RealtimeSyncManager so CDC events refresh ONLY the
 * affected relational table(s) instead of firing a full 18-table pull storm on every row mutation.
 */
export async function pullTablesToLocalStore(
  tables: string[],
  options?: { silent?: boolean },
): Promise<CloudPullResult> {
  if (typeof window === "undefined") {
    return { synced: false, updatedTables: [], error: null };
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { synced: false, updatedTables: [], offline: true, error: null };
  }
  const uniqueTables = Array.from(new Set((Array.isArray(tables) ? tables : []).map((t) => String(t).trim()).filter(Boolean)));
  if (uniqueTables.length === 0) {
    return { synced: false, updatedTables: [], error: null };
  }

  // Wait if a full pull is currently active so we never overwrite fresher full-pull data
  if (inFlightCloudPull) {
    await inFlightCloudPull.catch(() => null);
  }

  try {
    const sessionCheck = await ensureValidSession(false);
    if (sessionCheck.offline) {
      return { synced: false, updatedTables: [], offline: true, error: null };
    }
    if (!sessionCheck.session || !hasActiveSessionToken(sessionCheck.session)) {
      return { synced: false, updatedTables: [], error: null };
    }

    const updatedTables: string[] = [];
    const tasks = uniqueTables.map(async (table) => {
      switch (table) {
        case "orders":
        case "order_items": {
          const res = await fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("orders")
                .select(SUPABASE_TABLE_SELECTS.ordersWithItemsAndCustomer)
                .order("order_date", { ascending: false })
                .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
            { label: "Scoped pull orders", timeoutMs: 12000 },
          );
          if (!res.error && Array.isArray(res.data)) {
            reconcileOrdersWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("orders");
          }
          break;
        }
        case "collections": {
          const res = await fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("collections")
                .select(SUPABASE_TABLE_SELECTS.collections)
                .order("collection_date", { ascending: false })
                .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
            { label: "Scoped pull collections", timeoutMs: 12000 },
          );
          if (!res.error && Array.isArray(res.data)) {
            reconcileCollectionsWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("collections");
          }
          break;
        }
        case "customers": {
          const res = await fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("customers")
                .select(SUPABASE_TABLE_SELECTS.customers)
                .order("name", { ascending: true })
                .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
            { label: "Scoped pull customers", timeoutMs: 12000 },
          );
          if (!res.error && Array.isArray(res.data)) {
            mergeAndEnrichCustomers(res.data as any, { persist: true, silent: true });
            updatedTables.push("customers");
          }
          break;
        }
        case "products": {
          const res = await fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("products")
                .select(SUPABASE_TABLE_SELECTS.productsFull)
                .order("name", { ascending: true })
                .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
            { label: "Scoped pull products", timeoutMs: 12000 },
          );
          if (!res.error && Array.isArray(res.data)) {
            reconcileProductsWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("products");
          }
          break;
        }
        case "inventory": {
          const res = await fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("inventory")
                .select(SUPABASE_TABLE_SELECTS.inventory)
                .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
            { label: "Scoped pull inventory", timeoutMs: 12000 },
          );
          if (!res.error && Array.isArray(res.data)) {
            reconcileInventoryWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("inventory");
          }
          break;
        }
        case "suppliers": {
          const res = await fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("suppliers")
                .select("*")
                .order("name", { ascending: true })
                .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
            { label: "Scoped pull suppliers", timeoutMs: 10000 },
          );
          if (!res.error && Array.isArray(res.data)) {
            reconcileSuppliersWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("suppliers");
          }
          break;
        }
        case "purchase_invoices": {
          const res = await fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("purchase_invoices")
                .select("*")
                .order("invoice_date", { ascending: false })
                .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
            { label: "Scoped pull purchase_invoices", timeoutMs: 12000 },
          );
          if (!res.error && Array.isArray(res.data)) {
            reconcilePurchaseInvoicesWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("purchase_invoices");
          }
          break;
        }
        case "supplier_payments": {
          const res = await fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("supplier_payments")
                .select("*")
                .order("payment_date", { ascending: false })
                .range(from, to) as unknown as PromiseLike<{ data: any[] | null; error: any }>,
            { label: "Scoped pull supplier_payments", timeoutMs: 12000 },
          );
          if (!res.error && Array.isArray(res.data)) {
            reconcileSupplierPaymentsWithRemote(res.data as any, { persist: true, silent: true });
            updatedTables.push("supplier_payments");
          }
          break;
        }
        default:
          break;
      }
    });

    await Promise.allSettled(tasks);

    if (
      updatedTables.includes("suppliers") ||
      updatedTables.includes("purchase_invoices") ||
      updatedTables.includes("supplier_payments")
    ) {
      recalculateSupplierBalances({ silent: true, skipCloudWrite: true });
    }

    if (updatedTables.length > 0 && !options?.silent) {
      const detail = { type: "scoped_pull_completed", updatedTables, tables: updatedTables, fromPull: true };
      window.dispatchEvent(new CustomEvent("sales_erp_storage_update", { detail }));
      broadcastCrossTabSync({ detail });
    } else if (updatedTables.length > 0) {
      const detail = { type: "scoped_pull_completed", updatedTables, tables: updatedTables, fromPull: true };
      window.dispatchEvent(new CustomEvent("sales_erp_storage_update", { detail }));
    }

    return { synced: updatedTables.length > 0, updatedTables, error: null };
  } catch (err: any) {
    console.warn("[CloudSync] Scoped table pull notice:", err?.message || err);
    return { synced: false, updatedTables: [], error: err?.message || null };
  }
}

/**
 * Downloads a complete full-fidelity JSON dump of ALL ERP stores (refreshing from cloud first when online).
 */
export async function exportAllLocalData(options?: { pullCloudFirst?: boolean }): Promise<{ totalRecords: number }> {
  if (options?.pullCloudFirst && (typeof navigator === "undefined" || navigator.onLine !== false)) {
    try {
      await pullFreshCloudStateToLocalStore({ force: true, silent: true });
    } catch (err) {
      console.warn("[Backup] Cloud pre-pull notice, exporting available local state:", err);
    }
  }

  const tables = {
    categories: getLocalData(STORAGE_KEYS.CATEGORIES, []),
    products: getProducts(),
    customers: getCustomers(),
    orders: getOrders(),
    collections: getCollections(),
    expenses: getLocalData(STORAGE_KEYS.EXPENSES, []),
    inventory: getLocalData(STORAGE_KEYS.INVENTORY, []),
    stock_transactions: getLocalData(STORAGE_KEYS.TRANSACTIONS, []),
    areas: getAreas(),
    users: getLocalData(STORAGE_KEYS.USERS, []),
    suppliers: getLocalData(STORAGE_KEYS.SUPPLIERS, []),
    purchase_invoices: getLocalData(STORAGE_KEYS.PURCHASE_INVOICES, []),
    supplier_payments: getLocalData(STORAGE_KEYS.SUPPLIER_PAYMENTS, []),
    visits: getLocalData(STORAGE_KEYS.VISITS, []),
    sales_targets: getLocalData(STORAGE_KEYS.TARGETS, []),
    route_plan: getLocalData(STORAGE_KEYS.ROUTE_PLAN, []),
    handovers: getLocalData(STORAGE_KEYS.HANDOVERS, []),
    notifications: getLocalData(STORAGE_KEYS.NOTIFICATIONS, []),
    procurement_audit_logs: getLocalData(STORAGE_KEYS.PROCUREMENT_AUDIT_LOGS, []),
  };

  const recordCounts: Record<string, number> = {};
  let totalRecords = 0;
  for (const [key, arr] of Object.entries(tables)) {
    const len = Array.isArray(arr) ? arr.length : 0;
    recordCounts[key] = len;
    totalRecords += len;
  }

  const exportData = {
    version: "3.0.0",
    exportedAt: new Date().toISOString(),
    source: options?.pullCloudFirst ? "supabase_cloud_and_local" : "local_snapshot",
    recordCounts,
    ...tables,
  };

  const jsonStr = JSON.stringify(exportData, null, 2);
  const dateStr = new Date().toISOString().slice(0, 10);
  await exportJsonBackup(`hamko_erp_full_backup_${dateStr}.json`, jsonStr);
  return { totalRecords };
}

/**
 * Manually triggered global Live Sync override.
 * Clears throttle locks, forces an authoritative cloud pull across 100% of tables,
 * and broadcasts an explicit storage re-hydration event to all active views.
 */
export async function triggerGlobalLiveSync(options?: { silent?: boolean }): Promise<CloudPullResult> {
  clearCloudPullThrottle();
  const res = await pullFreshCloudStateToLocalStore({ force: true, silent: options?.silent ?? false });
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("sales_erp_storage_update", {
        detail: { type: "live_sync_forced", updatedTables: res.updatedTables },
      }),
    );
    window.dispatchEvent(new CustomEvent("customer_ledger_updated"));
  }
  return res;
}
