import { useState, useEffect, useCallback, useRef, startTransition } from "react";
import { toast } from "sonner";
import {
  supabase,
  SUPABASE_TABLE_SELECTS,
  type Order,
  type Collection,
  type Product,
  type Customer,
} from "@/lib/supabase";
import { useAuth, hasActiveSessionToken } from "@/lib/auth";
import {
  withQueryTimeout,
  fetchAllPaginated,
  classifySupabaseError,
  isRlsOrPermissionError,
  DASHBOARD_QUERY_TIMEOUT_MS,
  type SupabaseFailureKind,
} from "@/lib/supabaseQuery";
import { getDhakaDateKey, getDhakaTodayDateKey, shiftDateKey } from "@/lib/utils";
import { useAutoSync } from "@/hooks/useAutoSync";
import {
  STORAGE_KEYS,
  getDeletedIds,
  getOrders,
  getCollections,
  getCustomers,
  getProducts,
  calculateCustomerDues,
  reconcileProductsWithRemote,
  reconcileOrdersWithRemote,
  reconcileCollectionsWithRemote,
  mergeAndEnrichCustomers,
  isExcludedOrderStatus,
} from "@/utils/localStore";
import { filterActiveProducts } from "@/utils/productUtils";

export interface PrevDashboardMetrics {
  prevCollection: number;
  prevDue: number;
  prevCustCount: number;
}

export interface DashboardConnectionIssue {
  kind: SupabaseFailureKind;
  message: string;
  messageBn: string;
  failedResources: string[];
}

export interface UseDashboardDataResult {
  orders: Order[];
  collections: Collection[];
  customers: Customer[];
  products: Product[];
  prevMetrics: PrevDashboardMetrics;
  loading: boolean;
  refreshing: boolean;
  isFallbackData: boolean;
  lastSynced: Date | null;
  connectionIssue: DashboardConnectionIssue | null;
  refresh: (isManual?: boolean) => Promise<void>;
}

interface SafeQueryResult<T> {
  data: T[] | null;
  error: unknown;
}

const SKELETON_HARD_CAP_MS = 3500;
const MIN_AUTO_FETCH_INTERVAL_MS = 1500;

/**
 * Yields control back to the browser's main thread so rendering and user input never freeze.
 */
const yieldToMain = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/**
 * Wraps an async Supabase PostgREST call inside an explicit try/catch + timeout boundary (8–10s)
 * with 1 automatic retry for transient mobile/edge network drops.
 * Guarantees that network timeouts, CORS blocks, or schema errors return a clean result object
 * without throwing unhandled rejections or blocking the main browser thread.
 */
async function executeTimedQuery<T>(
  queryFactory: () => PromiseLike<{ data: T[] | null; error: any }>,
  label: string,
  timeoutMs = DASHBOARD_QUERY_TIMEOUT_MS,
  maxRetries = 1,
): Promise<SafeQueryResult<T>> {
  let lastError: unknown = null;
  const totalAttempts = Math.max(1, maxRetries + 1);

  for (let attempt = 0; attempt < totalAttempts; attempt++) {
    try {
      const res = await withQueryTimeout(queryFactory(), timeoutMs, label);
      if (!res.error) {
        return { data: Array.isArray(res.data) ? res.data : [], error: null };
      }
      lastError = res.error;
      // Do not mask 401/403 or RLS errors as empty successful datasets!
      // Treating authorization or JWT errors as empty datasets wipes local state and renders false zeros.
      if (attempt < totalAttempts - 1) {
        const classified = classifySupabaseError(lastError);
        if (
          classified.kind === "timeout" ||
          classified.kind === "cors_or_network" ||
          classified.kind === "server"
        ) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
      }
      return { data: null, error: lastError };
    } catch (err) {
      lastError = err;
      if (attempt < totalAttempts - 1) {
        const classified = classifySupabaseError(lastError);
        if (
          classified.kind === "timeout" ||
          classified.kind === "cors_or_network" ||
          classified.kind === "server"
        ) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
      }
      return { data: null, error: lastError };
    }
  }
  return { data: null, error: lastError };
}

/**
 * Schedules non-critical localStorage persistence during browser idle time
 * so synchronous JSON.stringify never blocks Dashboard paint or interactions.
 */
function scheduleIdleTask(cb: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  let cancelled = false;
  const ric = (window as any).requestIdleCallback;
  const cic = (window as any).cancelIdleCallback;
  if (typeof ric === "function") {
    const idleId = ric(
      () => {
        if (cancelled) return;
        try {
          cb();
        } catch (e) {
          console.warn("[Dashboard] Idle cache write warning:", e);
        }
      },
      { timeout: 1500 },
    );
    return () => {
      cancelled = true;
      if (typeof cic === "function") {
        try {
          cic(idleId);
        } catch {
          // ignore
        }
      }
    };
  }
  const timerId = setTimeout(() => {
    if (cancelled) return;
    try {
      cb();
    } catch (e) {
      console.warn("[Dashboard] Deferred cache write warning:", e);
    }
  }, 200);
  return () => {
    cancelled = true;
    clearTimeout(timerId);
  };
}

function computePreviousMetrics(
  ordersList: Order[],
  collectionsList: Collection[],
  customersList: Customer[],
  prevMonthStart: string,
  monthStart: string,
  prevWeekEndDateKey: string,
): PrevDashboardMetrics {
  // CALC-19 / RPT-01: Exclude Draft/Cancelled/Rejected orders & their collections symmetrically
  const excludedIds = new Set<string>();
  for (const o of Array.isArray(ordersList) ? ordersList : []) {
    if (o && isExcludedOrderStatus(o.status) && o.id) {
      excludedIds.add(String(o.id).trim());
    }
  }

  let prevCollection = 0;
  for (let i = 0; i < collectionsList.length; i++) {
    const c = collectionsList[i];
    if (c?.order_id && excludedIds.has(String(c.order_id).trim())) continue;
    const cDate = getDhakaDateKey(c?.collection_date || c?.created_at);
    if (cDate && cDate >= prevMonthStart && cDate < monthStart) {
      prevCollection += Number(c?.amount || 0);
    }
  }

  // CALC-19: Compute true historical customer due as of 7 days ago instead of summing today's current_due
  const ordersUpToPrevWeek = (Array.isArray(ordersList) ? ordersList : []).filter((o: any) => {
    if (!o || isExcludedOrderStatus(o.status)) return false;
    const d = getDhakaDateKey(o?.order_date || o?.created_at);
    return !d || d <= prevWeekEndDateKey;
  });
  const colsUpToPrevWeek = (Array.isArray(collectionsList) ? collectionsList : []).filter((c: any) => {
    if (c?.order_id && excludedIds.has(String(c.order_id).trim())) return false;
    const d = getDhakaDateKey(c?.collection_date || c?.created_at);
    return !d || d <= prevWeekEndDateKey;
  });
  const activeCustomersThen = (Array.isArray(customersList) ? customersList : []).filter((cust) => {
    if (!cust || cust.is_active === false || cust.status === "Inactive") return false;
    const createdKey = getDhakaDateKey(cust.created_at);
    return !createdKey || createdKey <= prevWeekEndDateKey;
  });

  const prevCustCount = activeCustomersThen.length;
  const { totalDue: prevDue } = calculateCustomerDues(
    activeCustomersThen,
    ordersUpToPrevWeek,
    colsUpToPrevWeek,
  );

  return { prevCollection, prevDue, prevCustCount };
}

export function useDashboardData(lang: "en" | "bn" = "en"): UseDashboardDataResult {
  const { session, loading: authLoading, sessionVerified, verifySession } = useAuth();
  const userId = session?.user?.id ?? null;

  // Store changing auth objects in refs so callbacks & effects NEVER re-trigger in loops
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const verifySessionRef = useRef(verifySession);
  verifySessionRef.current = verifySession;
  const langRef = useRef(lang);
  langRef.current = lang;

  const [orders, setOrders] = useState<Order[]>(() => getOrders());
  const [collections, setCollections] = useState<Collection[]>(() => getCollections());
  const [customers, setCustomers] = useState<Customer[]>(() => getCustomers());
  const [products, setProducts] = useState<Product[]>(() =>
    filterActiveProducts(getProducts(), getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS)),
  );
  const [prevMetrics, setPrevMetrics] = useState<PrevDashboardMetrics>({
    prevCollection: 0,
    prevDue: 0,
    prevCustCount: 0,
  });

  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [isFallbackData, setIsFallbackData] = useState<boolean>(false);
  const [lastSynced, setLastSynced] = useState<Date | null>(null);
  const [connectionIssue, setConnectionIssue] = useState<DashboardConnectionIssue | null>(null);

  const mountedRef = useRef<boolean>(true);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const fetchVersionRef = useRef<number>(0);
  const pendingFollowupRef = useRef<{ isManual: boolean } | null>(null);
  const cancelIdleTaskRef = useRef<(() => void) | null>(null);
  const lastAutoFetchAtRef = useRef<number>(0);
  const initialFetchedForUserRef = useRef<string | null>(null);

  // Stable identity (no session object in deps!) prevents infinite useEffect re-execution loops
  const fetchFromSupabase = useCallback(
    async (isManual = false): Promise<void> => {
      if (inFlightRef.current) {
        // Queue a trailing refresh if a manual/authenticated/realtime request arrives while an earlier fetch is active
        pendingFollowupRef.current = {
          isManual: Boolean(isManual || pendingFollowupRef.current?.isManual),
        };
        return inFlightRef.current;
      }

      const nowMs = Date.now();
      if (!isManual && nowMs - lastAutoFetchAtRef.current < MIN_AUTO_FETCH_INTERVAL_MS) {
        return;
      }
      lastAutoFetchAtRef.current = nowMs;
      const myVersion = ++fetchVersionRef.current;

      if (isManual) {
        initialFetchedForUserRef.current = null;
        lastAutoFetchAtRef.current = 0;
        if (mountedRef.current) {
          setRefreshing(true);
        }
      }

      const task = (async () => {
        try {
          // 0. Fast-path when browser reports offline
          if (typeof navigator !== "undefined" && navigator.onLine === false) {
            if (!mountedRef.current) return;
            setLoading(false);
            setRefreshing(false);
            return;
          }

          // 1. Verify active Supabase session token via refs before firing heavy queries
          const currentSess = sessionRef.current;
          const activeSession = hasActiveSessionToken(currentSess)
            ? currentSess
            : await verifySessionRef.current(isManual);

          if (!activeSession) {
            console.warn("[Dashboard] Session token absent or expired; proceeding with public cloud read.");
          }

          const todayDhaka = getDhakaTodayDateKey();
          const [todayYr, todayMo] = todayDhaka.split("-").map(Number);
          const monthStart = `${todayYr}-${String(todayMo).padStart(2, "0")}-01`;
          const prevMoYear = todayMo === 1 ? todayYr - 1 : todayYr;
          const prevMoNum = todayMo === 1 ? 12 : todayMo - 1;
          const prevMonthStart = `${prevMoYear}-${String(prevMoNum).padStart(2, "0")}-01`;
          const prevWeekEnd = shiftDateKey(todayDhaka, -7);

          const isSchemaOrRelationErr = (err: any): boolean => {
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

          // 2. Paginated cloud queries (CALC-14: cleanly fetches beyond PostgREST's 1,000-row cap)
          // Only fall back to reduced column selects on genuine schema/relationship errors (never on timeouts or empty tables!)
          const fetchProductsSafe = async (): Promise<SafeQueryResult<Product>> => {
            const fullRes = await fetchAllPaginated<Product>(
              (from, to) =>
                supabase
                  .from("products")
                  .select(SUPABASE_TABLE_SELECTS.productsFull)
                  .order("name", { ascending: true })
                  .range(from, to) as unknown as PromiseLike<{ data: Product[] | null; error: any }>,
              { label: "Dashboard products", timeoutMs: 12000 },
            );
            if (!fullRes.error || !isSchemaOrRelationErr(fullRes.error)) return fullRes;

            const coreRes = await fetchAllPaginated<Product>(
              (from, to) =>
                supabase
                  .from("products")
                  .select(SUPABASE_TABLE_SELECTS.productsCoreFallback)
                  .order("name", { ascending: true })
                  .range(from, to) as unknown as PromiseLike<{ data: Product[] | null; error: any }>,
              { label: "Dashboard products fallback", timeoutMs: 12000 },
            );
            if (!coreRes.error || !isSchemaOrRelationErr(coreRes.error)) return coreRes;

            return fetchAllPaginated<Product>(
              (from, to) =>
                supabase
                  .from("products")
                  .select(SUPABASE_TABLE_SELECTS.productsFlatFallback)
                  .order("name", { ascending: true })
                  .range(from, to) as unknown as PromiseLike<{ data: Product[] | null; error: any }>,
              { label: "Dashboard products flat fallback", timeoutMs: 12000 },
            );
          };

          const fetchOrdersSafe = async (): Promise<SafeQueryResult<Order>> => {
            const fullRes = await fetchAllPaginated<Order>(
              (from, to) =>
                supabase
                  .from("orders")
                  .select(SUPABASE_TABLE_SELECTS.ordersWithItemsAndCustomer)
                  .order("order_date", { ascending: false })
                  .range(from, to) as unknown as PromiseLike<{ data: Order[] | null; error: any }>,
              { label: "Dashboard orders", timeoutMs: 12000 },
            );
            if (!fullRes.error || !isSchemaOrRelationErr(fullRes.error)) return fullRes;

            const coreRes = await fetchAllPaginated<Order>(
              (from, to) =>
                supabase
                  .from("orders")
                  .select(SUPABASE_TABLE_SELECTS.ordersCoreFallback)
                  .order("order_date", { ascending: false })
                  .range(from, to) as unknown as PromiseLike<{ data: Order[] | null; error: any }>,
              { label: "Dashboard orders fallback", timeoutMs: 12000 },
            );
            if (!coreRes.error || !isSchemaOrRelationErr(coreRes.error)) return coreRes;

            return fetchAllPaginated<Order>(
              (from, to) =>
                supabase
                  .from("orders")
                  .select(SUPABASE_TABLE_SELECTS.ordersFlatFallback)
                  .order("order_date", { ascending: false })
                  .range(from, to) as unknown as PromiseLike<{ data: Order[] | null; error: any }>,
              { label: "Dashboard orders flat fallback", timeoutMs: 12000 },
            );
          };

          const [oRes, colRes, custRes, prodRes] = await Promise.all([
            fetchOrdersSafe(),
            fetchAllPaginated<Collection>(
              (from, to) =>
                supabase
                  .from("collections")
                  .select(SUPABASE_TABLE_SELECTS.collections)
                  .order("collection_date", { ascending: false })
                  .range(from, to) as unknown as PromiseLike<{ data: Collection[] | null; error: any }>,
              { label: "Dashboard collections", timeoutMs: 12000 },
            ),
            fetchAllPaginated<Customer>(
              (from, to) =>
                supabase
                  .from("customers")
                  .select(SUPABASE_TABLE_SELECTS.customers)
                  .order("name", { ascending: true })
                  .range(from, to) as unknown as PromiseLike<{ data: Customer[] | null; error: any }>,
              { label: "Dashboard customers", timeoutMs: 12000 },
            ),
            fetchProductsSafe(),
          ]);

          if (!mountedRef.current || fetchVersionRef.current !== myVersion) return;

          // Yield to browser frame before CPU data merging so scrolling/clicks stay responsive
          await yieldToMain();
          if (!mountedRef.current || fetchVersionRef.current !== myVersion) return;

          const failedResources: string[] = [];
          let firstError: unknown = null;

          const recordFailure = (name: string, err: unknown) => {
            failedResources.push(name);
            if (!firstError) firstError = err;
          };

          // ── Orders (Cloud-Authoritative + Tombstone Filtered) ───────────────
          const deletedOrderIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
          let resolvedOrders: Order[] | null = null;
          if (!oRes.error && Array.isArray(oRes.data)) {
            resolvedOrders = (oRes.data as Order[]).filter((o) => o && !deletedOrderIds.has(String(o.id)));
          } else {
            recordFailure("orders", oRes.error);
          }

          // ── Collections (Cloud-Authoritative + Tombstone Filtered) ──────────
          const deletedColIds = getDeletedIds(STORAGE_KEYS.DELETED_COLLECTIONS);
          let resolvedCollections: Collection[] | null = null;
          if (!colRes.error && Array.isArray(colRes.data)) {
            resolvedCollections = (colRes.data as Collection[]).filter((c) => c && !deletedColIds.has(String(c.id)));
          } else {
            recordFailure("collections", colRes.error);
          }

          // Yield again before customer enrichment & state commit
          await yieldToMain();
          if (!mountedRef.current || fetchVersionRef.current !== myVersion) return;

          // ── Customers (Cloud-Authoritative + Tombstone Filtered) ────────────
          const deletedCustIds = getDeletedIds(STORAGE_KEYS.DELETED_CUSTOMERS);
          let resolvedCustomers: Customer[] | null = null;
          if (!custRes.error && Array.isArray(custRes.data)) {
            resolvedCustomers = (custRes.data as Customer[]).filter((c) => c && !deletedCustIds.has(String(c.id)));
          } else {
            recordFailure("customers", custRes.error);
          }

          // ── Products (Cloud-Authoritative, Active-Filtered SSOT) ────────────
          const deletedProdIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
          let resolvedProducts: Product[] | null = null;
          if (!prodRes.error && Array.isArray(prodRes.data)) {
            resolvedProducts = filterActiveProducts(prodRes.data as Product[], deletedProdIds);
          } else {
            recordFailure("products", prodRes.error);
          }

          const effectiveOrdersForPrev = resolvedOrders ?? getOrders();
          const effectiveCollectionsForPrev = resolvedCollections ?? getCollections();
          const effectiveCustomersForPrev = resolvedCustomers ?? getCustomers();
          const computedPrev = computePreviousMetrics(
            effectiveOrdersForPrev,
            effectiveCollectionsForPrev,
            effectiveCustomersForPrev,
            prevMonthStart,
            monthStart,
            prevWeekEnd,
          );

          // Commit ONLY slices that succeeded (only guard empty [] when unauthenticated!)
          startTransition(() => {
            if (!mountedRef.current || fetchVersionRef.current !== myVersion) return;
            if (resolvedOrders !== null) {
              setOrders((prev) => (resolvedOrders!.length === 0 && prev.length > 0 && !activeSession ? prev : resolvedOrders!));
            }
            if (resolvedCollections !== null) {
              setCollections((prev) => (resolvedCollections!.length === 0 && prev.length > 0 && !activeSession ? prev : resolvedCollections!));
            }
            if (resolvedCustomers !== null) {
              setCustomers((prev) => (resolvedCustomers!.length === 0 && prev.length > 0 && !activeSession ? prev : resolvedCustomers!));
            }
            if (resolvedProducts !== null) {
              setProducts((prev) => (resolvedProducts!.length === 0 && prev.length > 0 && !activeSession ? prev : resolvedProducts!));
            }
            setPrevMetrics(computedPrev);
          });

          // Warm persistent localStore silently (silent: true prevents read-triggered storage/broadcast storms)
          // Cancel any stale prior idle task and double-check fetchVersionRef before writing
          cancelIdleTaskRef.current?.();
          cancelIdleTaskRef.current = scheduleIdleTask(() => {
            if (!mountedRef.current || fetchVersionRef.current !== myVersion || !activeSession) return;
            if (resolvedOrders !== null) {
              reconcileOrdersWithRemote(resolvedOrders as any, { persist: true, silent: true });
            }
            if (resolvedCollections !== null) {
              reconcileCollectionsWithRemote(resolvedCollections as any, { persist: true, silent: true });
            }
            if (resolvedCustomers !== null) {
              mergeAndEnrichCustomers(resolvedCustomers as any, { persist: true, silent: true });
            }
            if (resolvedProducts !== null) {
              reconcileProductsWithRemote(resolvedProducts as any, { persist: true, silent: true });
            }
          });

          // ── Connection diagnostics & user feedback ──────────────────────────
          if (failedResources.length > 0 && firstError) {
            const classified = classifySupabaseError(firstError);
            setConnectionIssue({
              kind: classified.kind,
              message:
                classified.userMessage ||
                `Partial cloud sync (${failedResources.join(", ")} failed) — showing cached data.`,
              messageBn:
                classified.userMessageBn ||
                `আংশিক ক্লাউড সিঙ্ক ব্যর্থ (${failedResources.join(", ")}) — ক্যাশড ডেটা দেখানো হচ্ছে।`,
              failedResources,
            });
            setIsFallbackData(true);
            console.warn(
              `[Dashboard] Cloud resource failure (${failedResources.join(", ")}):`,
              classified.rawMessage,
            );
          } else {
            setConnectionIssue(null);
            setIsFallbackData(false);
            setLastSynced(new Date());
            if (isManual) {
              toast.success(
                langRef.current === "bn"
                  ? "ড্যাশবোর্ড সফলভাবে আপডেট হয়েছে"
                  : "Dashboard synced with cloud",
                { duration: 2500 },
              );
            }
          }
        } catch (err) {
          console.warn("Dashboard Supabase fetch error:", err);
          if (!mountedRef.current) return;
          const classified = classifySupabaseError(err);
          setConnectionIssue({
            kind: classified.kind,
            message: classified.userMessage || "Unable to reach cloud database — showing cached data.",
            messageBn: classified.userMessageBn || "ক্লাউড ডেটাবেজে সংযোগ করা যাচ্ছে না — ক্যাশড ডেটা দেখানো হচ্ছে।",
            failedResources: ["orders", "collections", "customers", "products"],
          });
          setIsFallbackData(true);
        } finally {
          inFlightRef.current = null;
          if (mountedRef.current) {
            setLoading(false);
            setRefreshing(false);
            const pending = pendingFollowupRef.current;
            if (pending) {
              pendingFollowupRef.current = null;
              lastAutoFetchAtRef.current = 0;
              setTimeout(() => {
                if (mountedRef.current) void fetchFromSupabase(pending.isManual);
              }, 250);
            }
          }
        }
      })();

      inFlightRef.current = task;
      return task;
    },
    [],
  );

  // Hard loading timeout: guarantees Dashboard skeleton exits cleanly within 3.5s
  useEffect(() => {
    mountedRef.current = true;
    const watchdog = setTimeout(() => {
      if (mountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }, SKELETON_HARD_CAP_MS);

    return () => {
      mountedRef.current = false;
      cancelIdleTaskRef.current?.();
      cancelIdleTaskRef.current = null;
      clearTimeout(watchdog);
    };
  }, []);

  // Initial cloud fetch from Supabase SSOT (re-triggers cleanly if auth userId resolves mid-flight)
  useEffect(() => {
    if (authLoading) return;
    const targetKey = userId ?? "__public__";
    if (initialFetchedForUserRef.current === targetKey) return;

    const runForUser = async () => {
      lastAutoFetchAtRef.current = 0;
      if (inFlightRef.current) {
        await inFlightRef.current.catch(() => {});
        if (!mountedRef.current) return;
        lastAutoFetchAtRef.current = 0;
      }
      await fetchFromSupabase(false);
      if (mountedRef.current) {
        initialFetchedForUserRef.current = targetKey;
      }
    };

    void runForUser().catch(() => {
      initialFetchedForUserRef.current = null;
    });
  }, [authLoading, userId, fetchFromSupabase]);

  // PERF-02: Reuse the single global RealtimeSyncManager stream via scoped storage events
  // instead of opening a duplicate `dashboard_live_sync_*` WebSocket channel.
  useEffect(() => {
    const DASHBOARD_TABLES = new Set(["orders", "order_items", "collections", "customers", "products"]);
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleSync = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (!mountedRef.current) return;
        if (inFlightRef.current) {
          pendingFollowupRef.current = { isManual: false };
          return;
        }
        lastAutoFetchAtRef.current = 0;
        void fetchFromSupabase(false);
      }, 500);
    };

    const handleRealtimeEvent = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const eventType = String(detail?.type || "");
      if (eventType !== "realtime_cdc" && eventType !== "scoped_pull_completed") return;
      const changedTables: string[] = [];
      if (typeof detail?.table === "string") changedTables.push(detail.table);
      if (Array.isArray(detail?.tables)) changedTables.push(...detail.tables);
      if (Array.isArray(detail?.updatedTables)) changedTables.push(...detail.updatedTables);
      if (changedTables.some((t) => DASHBOARD_TABLES.has(t))) {
        scheduleSync();
      }
    };

    window.addEventListener("sales_erp_storage_update", handleRealtimeEvent);
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      window.removeEventListener("sales_erp_storage_update", handleRealtimeEvent);
    };
  }, [fetchFromSupabase]);

  // Auto-sync on mobile app resume / focus / online reconnect (PERF-05: removed ignored 6000ms pollIntervalMs)
  useAutoSync(
    () => {
      if (!loading && !refreshing && !inFlightRef.current) {
        lastAutoFetchAtRef.current = 0;
        void fetchFromSupabase(false);
      }
    },
    !loading,
    1000,
    0,
    ["orders", "order_items", "collections", "customers", "products"],
  );

  return {
    orders,
    collections,
    customers,
    products,
    prevMetrics,
    loading,
    refreshing,
    isFallbackData,
    lastSynced,
    connectionIssue,
    refresh: fetchFromSupabase,
  };
}
