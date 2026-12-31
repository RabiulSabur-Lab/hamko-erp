import { useEffect, useState, useMemo, useRef, useCallback } from "react";
import { supabase, SUPABASE_TABLE_SELECTS, type Collection, type Expense, type Customer, type Order } from "@/lib/supabase";
import { fetchAllPaginated } from "@/lib/supabaseQuery";
import { useAutoSync } from "@/hooks/useAutoSync";
import { useI18n } from "@/lib/i18n";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
import { useRouter } from "@/router";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui/empty";
import { formatBDT, formatDate, cn, toBnDigit, getDhakaDateKey, getDhakaTodayDateKey, getDhakaNowDateTimeLocal, parseDhakaDateTimeToIso } from "@/lib/utils";
import { exportToExcel } from "@/lib/export";
import { Plus, Download, Wallet, Loader2, DollarSign, TrendingDown, BookOpen, CreditCard, Trash2, Calendar, X, User, AlertCircle, Phone, RefreshCw, ArrowDownLeft, ArrowUpRight } from "lucide-react";
import { toast } from "sonner";
import {
  fetchActiveSalesOfficers,
  getLocalSalesOfficers,
  resolveOfficerName,
  buildUserLookupMap,
  fetchAllUsersMap,
  type ManagedUser,
  type UserLookupInfo,
} from "@/services/userService";
import { useUsers } from "@/context/UsersContext";
import {
  sanitizeCollectionPayload,
  sanitizeExpensePayload,
  sanitizeCustomerPayload,
  sanitizeOrderPayload,
  executeWithSchemaResilience,
} from "@/lib/payloadSanitizer";

import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  saveCollections,
  saveExpenses,
  saveOrders,
  optimisticAdd,
  optimisticDelete,
  getCollections,
  getExpenses,
  getCustomers,
  getOrders,
  deleteCollection,
  deleteCollectionVerified,
  deleteExpense,
  deleteExpenseVerified,
  getDeletedIds,
  mergeAndEnrichCustomers,
  reconcileOrdersWithRemote,
  reconcileCollectionsWithRemote,
  calculateCustomerDues,
  getCustomerLedgerDetails,
  getCustomerCurrentBalance,
  recalculateCustomerLedger,
  applyAuthoritativeCustomerBalance,
  upsertOrderInList,
  isCollectionLockedInLocalHandovers,
  checkCollectionLockedInHandoverLive,
  updateCustomerBalance,
  refreshCustomers,
  dispatchGlobalStateUpdate,
  r2,
  deduplicateCollections,
  syncSupplierPaymentsToExpenses,
  generateCollectionNumber,
  isSupplierPaymentExpense,
  isSettlementDiscountExpense,
  getEffectiveSettlementDiscount,
  isPendingOfflineRecord,
  isRpcMissingError,
  isDeleteInFlight,
  isExcludedOrderStatus,
} from "@/utils/localStore";
import { normalizePaymentMethod, classifyPaymentMethodBucket, triggerGlobalLiveSync, clearCloudPullThrottle } from "@/utils/cloudSync";
import { CustomerLedgerModal } from "@/components/CustomerLedgerModal";
import { OrderDetailsModal } from "@/components/OrderDetailsModal";
import { CollectionDetailsModal } from "@/components/CollectionDetailsModal";

const paymentMethods = ["Cash", "Bank Transfer", "Cheque / Check", "Mobile Banking"] as const;
const expenseCategories = ["Salary", "Rent", "Utilities", "Transport", "Marketing", "Supplier Payment", "Miscellaneous"] as const;

export const BANGLADESH_BANKS = [
  "Dutch-Bangla Bank (DBBL)",
  "Islami Bank Bangladesh (IBBL)",
  "BRAC Bank",
  "The City Bank",
  "Eastern Bank (EBL)",
  "Sonali Bank",
  "Pubali Bank",
  "United Commercial Bank (UCB)",
  "Mutual Trust Bank (MTB)",
  "Prime Bank",
  "Southeast Bank",
  "Dhaka Bank",
  "Al-Arafah Islami Bank",
  "Janata Bank",
  "Agrani Bank",
  "Rupali Bank",
  "Standard Chartered Bank",
  "HSBC",
] as const;

interface TableDateRangePickerProps {
  startDate: string;
  endDate: string;
  onStartDateChange: (val: string) => void;
  onEndDateChange: (val: string) => void;
  onClear: () => void;
}

function TableDateRangePicker({
  startDate,
  endDate,
  onStartDateChange,
  onEndDateChange,
  onClear,
}: TableDateRangePickerProps) {
  const isInverted = Boolean(startDate && endDate && startDate > endDate);

  const handleStartChange = (val: string) => {
    if (val && endDate && val > endDate) {
      toast.warning("শুরুর তারিখ শেষের তারিখের চেয়ে পরে হতে পারে না। তারিখ স্বয়ংক্রিয়ভাবে সংশোধন করা হয়েছে।");
      onStartDateChange(endDate);
      onEndDateChange(val);
    } else {
      onStartDateChange(val);
    }
  };

  const handleEndChange = (val: string) => {
    if (startDate && val && startDate > val) {
      toast.warning("শুরুর তারিখ শেষের তারিখের চেয়ে পরে হতে পারে না। তারিখ স্বয়ংক্রিয়ভাবে সংশোধন করা হয়েছে।");
      onStartDateChange(val);
      onEndDateChange(startDate);
    } else {
      onEndDateChange(val);
    }
  };

  return (
    <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 w-full sm:w-auto min-w-0">
      <div className={cn(
        "flex flex-wrap sm:flex-nowrap items-center gap-1.5 bg-background border rounded-md px-2 py-1 shadow-sm text-xs transition-colors w-full sm:w-auto min-w-0",
        isInverted ? "border-amber-500/60 ring-1 ring-amber-500/30" : "border-border/80"
      )}>
        <Calendar className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        <input
          type="date"
          value={startDate}
          onChange={(e) => handleStartChange(e.target.value)}
          className="h-6 min-w-0 flex-1 sm:flex-none sm:w-28 bg-transparent text-xs text-foreground focus:outline-none cursor-pointer"
          title="Start Date"
        />
        <span className="text-muted-foreground text-xs font-normal shrink-0">to</span>
        <input
          type="date"
          value={endDate}
          onChange={(e) => handleEndChange(e.target.value)}
          className="h-6 min-w-0 flex-1 sm:flex-none sm:w-28 bg-transparent text-xs text-foreground focus:outline-none cursor-pointer"
          title="End Date"
        />
        {(startDate || endDate) && (
          <button
            type="button"
            onClick={onClear}
            className="h-5 w-5 shrink-0 flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-muted ml-0.5 transition-colors"
            title="Clear date filter"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {isInverted && (
        <span className="text-[11px] text-amber-600 dark:text-amber-400 font-medium flex items-center gap-1">
          <AlertCircle className="h-3 w-3 shrink-0" />
          তারিখ ক্রমানুসারে সংশোধন করা হয়েছে
        </span>
      )}
    </div>
  );
}

export function AccountsPage() {
  const { t, lang } = useI18n();
  const { profile, user } = useAuth();

  const { isFinancialAuditor: isManagerOrAdmin } = resolveVerifiedRole(profile, user);

  const currentUserId = profile?.id || user?.id;

  // Strict Edit-Own Permission Rule:
  // - All authenticated Sales Officers can VIEW all collections across the system (Read Access).
  // - Sales Officers can ONLY delete/modify collections recorded by themselves (collected_by = auth.uid()).
  // - Admins, Managers, and Accountants retain full modification permissions.
  const canModifyCollection = (c?: Collection | null): boolean => {
    if (isManagerOrAdmin) return true;
    if (!c) return false;
    const ownerId = c.collected_by || (c as any).user_id;
    return Boolean(currentUserId && ownerId && ownerId === currentUserId);
  };
  const { query, path } = useRouter();
  const [tab, setTab] = useState("collections");

  // Sync active tab or open collection dialog based on URL parameters
  useEffect(() => {
    if (query?.tab) {
      setTab(query.tab);
    } else if (path?.includes("cashbook")) {
      setTab("cashbook");
    } else if (path?.includes("collection")) {
      setTab("collections");
    } else if (path?.includes("due")) {
      setTab("dues");
    }
    if (query?.action === "new" || query?.action === "collection") {
      openCollection();
    }
  }, [query?.tab, query?.action, path]);

  // Ensure Sales Officers / non-admin roles default to collections if expenses tab is requested
  useEffect(() => {
    if (!isManagerOrAdmin && tab === "expenses") {
      setTab("collections");
    }
  }, [isManagerOrAdmin, tab]);

  const [loading, setLoading] = useState(true);
  const [collections, setCollections] = useState<Collection[]>(() => getCollections());
  const [expenses, setExpenses] = useState<Expense[]>(() => getExpenses());
  const [customers, setCustomers] = useState<Customer[]>(() => getCustomers());
  const [orders, setOrders] = useState<Order[]>(() => getOrders());
  const [isOfflineMode, setIsOfflineMode] = useState<boolean>(() => typeof navigator !== "undefined" && !navigator.onLine);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [selectedLedgerCustomer, setSelectedLedgerCustomer] = useState<Customer | null>(null);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [orderDetailsOpen, setOrderDetailsOpen] = useState(false);
  const [selectedCollection, setSelectedCollection] = useState<Collection | null>(null);
  const [collectionDetailsOpen, setCollectionDetailsOpen] = useState(false);
  const [dialogType, setDialogType] = useState<"collection" | "expense">("collection");
  const [form, setForm] = useState<any>({});
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const loadVersionRef = useRef(0);
  const isSubmittingRef = useRef(false);
  const pendingColNumberRef = useRef<string | null>(null);

  // Tab-level date range filter states
  const [colStartDate, setColStartDate] = useState("");
  const [colEndDate, setColEndDate] = useState("");
  const { getUserName, getSalesOfficerById, salesOfficers: contextOfficers } = useUsers();
  const [salesOfficers, setSalesOfficers] = useState<ManagedUser[]>(() => getLocalSalesOfficers());
  const [colOfficerFilter, setColOfficerFilter] = useState("");
  const [expStartDate, setExpStartDate] = useState("");
  const [expEndDate, setExpEndDate] = useState("");
  const [cashbookStartDate, setCashbookStartDate] = useState("");
  const [cashbookEndDate, setCashbookEndDate] = useState("");
  const [cashbookFlowFilter, setCashbookFlowFilter] = useState<"all" | "in" | "out">("all");
  const [dueStartDate, setDueStartDate] = useState("");
  const [dueEndDate, setDueEndDate] = useState("");

  // Date Range Inversion Auto-Swap & Notification Validation
  useEffect(() => {
    if (colStartDate && colEndDate && colStartDate > colEndDate) {
      toast.warning("শুরুর তারিখ শেষের তারিখের চেয়ে পরে হতে পারে না। তারিখ স্বয়ংক্রিয়ভাবে সংশোধন করা হয়েছে।");
      const temp = colStartDate;
      setColStartDate(colEndDate);
      setColEndDate(temp);
    }
  }, [colStartDate, colEndDate]);

  useEffect(() => {
    if (expStartDate && expEndDate && expStartDate > expEndDate) {
      toast.warning("শুরুর তারিখ শেষের তারিখের চেয়ে পরে হতে পারে না। তারিখ স্বয়ংক্রিয়ভাবে সংশোধন করা হয়েছে।");
      const temp = expStartDate;
      setExpStartDate(expEndDate);
      setExpEndDate(temp);
    }
  }, [expStartDate, expEndDate]);

  useEffect(() => {
    if (cashbookStartDate && cashbookEndDate && cashbookStartDate > cashbookEndDate) {
      toast.warning("শুরুর তারিখ শেষের তারিখের চেয়ে পরে হতে পারে না। তারিখ স্বয়ংক্রিয়ভাবে সংশোধন করা হয়েছে।");
      const temp = cashbookStartDate;
      setCashbookStartDate(cashbookEndDate);
      setCashbookEndDate(temp);
    }
  }, [cashbookStartDate, cashbookEndDate]);

  useEffect(() => {
    if (dueStartDate && dueEndDate && dueStartDate > dueEndDate) {
      toast.warning("শুরুর তারিখ শেষের তারিখের চেয়ে পরে হতে পারে না। তারিখ স্বয়ংক্রিয়ভাবে সংশোধন করা হয়েছে।");
      const temp = dueStartDate;
      setDueStartDate(dueEndDate);
      setDueEndDate(temp);
    }
  }, [dueStartDate, dueEndDate]);

  // Globally accessible User Lookup Map in state, populated synchronously on mount
  const [usersMap, setUsersMap] = useState<Record<string, UserLookupInfo>>(() => buildUserLookupMap(profile));

  // Sync usersMap whenever authenticated user profile changes
  useEffect(() => {
    if (profile?.id) {
      setUsersMap((prev) => {
        if (prev[profile.id]?.full_name === profile.full_name) return prev;
        return {
          ...prev,
          [profile.id]: {
            id: profile.id,
            full_name: profile.full_name,
            email: profile.email,
            role_name: profile.role_name,
          },
        };
      });
    }
  }, [profile]);

  const officersMap = useMemo(() => {
    const map = new Map<string, ManagedUser>();
    salesOfficers.forEach((so) => map.set(String(so.id), so));
    Object.values(usersMap).forEach((u) => {
      if (!map.has(u.id)) {
        map.set(u.id, {
          id: u.id,
          email: u.email || "",
          full_name: u.full_name || "",
          role: "sales_officer",
          role_name: u.role_name || "Sales Officer",
          is_active: true,
          created_at: new Date().toISOString(),
        });
      }
    });
    return map;
  }, [salesOfficers, usersMap]);

  const profileRef = useRef(profile);
  profileRef.current = profile;
  const getUserNameRef = useRef(getUserName);
  getUserNameRef.current = getUserName;
  const mountedRef = useRef(true);

  const loadAccountsData = useCallback(async (isManual = false) => {
    const myVersion = ++loadVersionRef.current;
    if (isManual) {
      setLoading(true);
    }
    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Accounts fetch timeout")), 15000)
      );
      // CALC-14: Paginated fetches beyond PostgREST's 1,000-row cap so lifetime dues & cashbook stay exact
      const [usersRes, colRes, expRes, cRes, oRes, officersData] = await Promise.race([
        Promise.all([
          fetchAllPaginated<any>(
            (from, to) => supabase.from("users").select("id, full_name, email, role_name").range(from, to),
            { label: "Accounts users" },
          ),
          fetchAllPaginated<any>(
            (from, to) =>
              supabase.from("collections").select(SUPABASE_TABLE_SELECTS.collections).order("collection_date", { ascending: false }).range(from, to),
            { label: "Accounts collections" },
          ),
          isManagerOrAdmin
            ? fetchAllPaginated<any>(
                (from, to) => supabase.from("expenses").select("*").order("expense_date", { ascending: false }).range(from, to),
                { label: "Accounts expenses" },
              )
            : Promise.resolve({ data: [] as any[], error: null }),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("customers").select("*").order("name").range(from, to),
            { label: "Accounts customers" },
          ),
          fetchAllPaginated<any>(
            (from, to) =>
              supabase.from("orders").select(SUPABASE_TABLE_SELECTS.ordersWithItemsAndCustomer).order("order_date", { ascending: false }).range(from, to),
            { label: "Accounts orders" },
          ),
          fetchActiveSalesOfficers(),
        ]),
        timeoutPromise,
      ]);
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;

      const activeProfile = profileRef.current;
      // Build enriched user lookup map from database query, officers list, and collections
      const updatedUsersMap: Record<string, UserLookupInfo> = { ...buildUserLookupMap(activeProfile) };

      if (!usersRes.error && Array.isArray(usersRes.data)) {
        usersRes.data.forEach((u: any) => {
          if (u.id) {
            updatedUsersMap[String(u.id)] = {
              id: String(u.id),
              full_name: u.full_name || u.name || "",
              email: u.email,
              role_name: u.role_name,
            };
          }
        });
      }

      if (Array.isArray(officersData) && officersData.length > 0) {
        officersData.forEach((so) => {
          if (so.id) {
            updatedUsersMap[String(so.id)] = {
              id: String(so.id),
              full_name: so.full_name || updatedUsersMap[String(so.id)]?.full_name || "",
              email: so.email || updatedUsersMap[String(so.id)]?.email,
              role_name: so.role_name || updatedUsersMap[String(so.id)]?.role_name,
            };
          }
        });
        setSalesOfficers(officersData);
      }

      if (!colRes.error && Array.isArray(colRes.data)) {
        (colRes.data as any[]).forEach((col) => {
          if (col.collected_by && col.collector?.full_name) {
            updatedUsersMap[String(col.collected_by)] = {
              id: String(col.collected_by),
              full_name: col.collector.full_name,
              email: col.collector.email || updatedUsersMap[String(col.collected_by)]?.email,
            };
          }
        });
      }

      setUsersMap(updatedUsersMap);

      const deletedColIds = getDeletedIds(STORAGE_KEYS.DELETED_COLLECTIONS);
      let remoteCols: Collection[] | null = null;

      if (!colRes.error && Array.isArray(colRes.data)) {
        remoteCols = (colRes.data as Collection[]).filter(
          (c: any) => !deletedColIds.has(c.id) && !isDeleteInFlight("collections", c.id)
        );
      } else if (colRes.error) {
        try {
          const fallbackRes = await fetchAllPaginated<any>(
            (from, to) => supabase.from("collections").select("*").order("collection_date", { ascending: false }).range(from, to),
            { label: "Accounts collections fallback" },
          );
          if (!mountedRef.current || myVersion !== loadVersionRef.current) return;
          if (!fallbackRes.error && Array.isArray(fallbackRes.data)) {
            remoteCols = (fallbackRes.data as Collection[]).filter(
              (c: any) => !deletedColIds.has(c.id) && !isDeleteInFlight("collections", c.id)
            );
          }
        } catch (fbErr) {
          console.warn("Fallback collections fetch notice:", fbErr);
        }
      }

      const deletedCustIds = getDeletedIds(STORAGE_KEYS.DELETED_CUSTOMERS);
      const deletedOrdIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
      const allCustomers: Customer[] = (!cRes.error && Array.isArray(cRes.data))
        ? (cRes.data as Customer[]).filter(
            (c: any) => !deletedCustIds.has(String(c.id)) && !isDeleteInFlight("customers", c.id)
          )
        : [];

      let allOrders: Order[] = [];
      if (!oRes.error && Array.isArray(oRes.data)) {
        allOrders = (oRes.data as unknown as Order[]).filter(
          (o: any) => !deletedOrdIds.has(String(o.id)) && !isDeleteInFlight("orders", o.id)
        );
      }

      if (remoteCols !== null) {
        // PERF-04: Pre-index customers & orders in O(1) Maps instead of linear .find() inside remoteCols.map()
        const customerById = new Map<string, Customer>();
        for (let i = 0; i < allCustomers.length; i++) {
          if (allCustomers[i]?.id) customerById.set(String(allCustomers[i].id), allCustomers[i]);
        }
        const orderById = new Map<string, Order>();
        for (let i = 0; i < allOrders.length; i++) {
          if (allOrders[i]?.id) orderById.set(String(allOrders[i].id), allOrders[i]);
        }

        const enrichedCols: Collection[] = remoteCols.map((c: Collection) => {
          const resolvedCollectorName = getUserNameRef.current(
            c.collected_by,
            c.collector?.full_name || (c as any).collector_name || (c as any).collected_by_name || (c as any).sales_rep_name || "Sales Officer"
          );
          return {
            ...c,
            customer: c.customer || (c.customer_id ? customerById.get(String(c.customer_id)) : undefined),
            order: c.order || (c.order_id ? orderById.get(String(c.order_id)) : undefined),
            collector_name: resolvedCollectorName || (c as any).collector_name || null,
            collected_by_name: resolvedCollectorName || (c as any).collected_by_name || null,
          };
        }).sort(
          (a, b) => new Date(b.collection_date || b.created_at || 0).getTime() - new Date(a.collection_date || a.created_at || 0).getTime()
        );
        setCollections(enrichedCols);
      } else {
        // Preserve in-memory collections during remote fetch issues instead of wiping to empty array
        setIsOfflineMode(true);
        if (isManual) {
          toast.error("Unable to load latest collections from cloud. Showing cached financial records.");
        }
      }

      const deletedExpIds = getDeletedIds(STORAGE_KEYS.DELETED_EXPENSES);
      if (!expRes.error && Array.isArray(expRes.data)) {
        // Pure silent in-memory merge during reads (NEVER fire Supabase upserts or broadcasts from a read!)
        const finalExps = syncSupplierPaymentsToExpenses(
          (expRes.data as Expense[]).filter(
            (e: any) => !deletedExpIds.has(String(e.id)) && !isDeleteInFlight("expenses", e.id)
          ),
          { silent: true, skipCloudWrite: true }
        );
        setExpenses(finalExps);
      }

      if (!cRes.error && Array.isArray(cRes.data)) {
        setCustomers(allCustomers);
      }
      if (!oRes.error && Array.isArray(oRes.data)) {
        setOrders(allOrders);
      }
      setIsOfflineMode(false);
      if (isManual) {
        toast.success(lang === "bn" ? "অ্যাকাউন্টস ডাটা সফলভাবে সিন্ক হয়েছে" : "Accounts data synchronized with cloud");
      }
    } catch (err: any) {
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;
      console.warn("Accounts fetch notice:", err);
      setIsOfflineMode(true);
      if (isManual) {
        toast.error(err?.message || "Error synchronizing accounts data. Showing cached state.");
      }
    } finally {
      if (mountedRef.current && myVersion === loadVersionRef.current) setLoading(false);
    }
  }, [lang, isManagerOrAdmin]);

  useAutoSync(
    () => {
      void loadAccountsData(false);
    },
    true,
    5000,
    0,
    ["collections", "expenses", "orders", "customers"],
  );

  useEffect(() => {
    mountedRef.current = true;
    void loadAccountsData(false);

    // Watchdog timer: automatically release loading spinner within 3.5s
    const watchdog = setTimeout(() => {
      if (mountedRef.current) {
        setLoading(false);
      }
    }, 3500);

    const handleOnline = () => setIsOfflineMode(false);
    const handleOffline = () => setIsOfflineMode(true);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    // PERF-02: Reuse the single global RealtimeSyncManager stream instead of a duplicate page channel
    const ACCOUNTS_TABLES = new Set(["collections", "expenses", "orders", "customers"]);
    let realtimeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleAccountsReload = () => {
      if (realtimeTimer) clearTimeout(realtimeTimer);
      realtimeTimer = setTimeout(() => {
        if (mountedRef.current) void loadAccountsData();
      }, 450);
    };
    const handleScopedRealtime = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const eventType = String(detail?.type || "");
      if (eventType !== "realtime_cdc" && eventType !== "scoped_pull_completed") return;
      const changed: string[] = [];
      if (typeof detail?.table === "string") changed.push(detail.table);
      if (Array.isArray(detail?.tables)) changed.push(...detail.tables);
      if (Array.isArray(detail?.updatedTables)) changed.push(...detail.updatedTables);
      if (changed.some((t) => ACCOUNTS_TABLES.has(t))) {
        scheduleAccountsReload();
      }
    };
    window.addEventListener("sales_erp_storage_update", handleScopedRealtime);

    return () => {
      mountedRef.current = false;
      clearTimeout(watchdog);
      if (realtimeTimer) clearTimeout(realtimeTimer);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("sales_erp_storage_update", handleScopedRealtime);
    };
  }, [loadAccountsData]);

  const { dueMap, totalDue } = useMemo(() => {
    const uniqueCols = deduplicateCollections(collections);
    const nonCancelledOrders = orders.filter((o: any) => o && !isExcludedOrderStatus(o.status));
    return calculateCustomerDues(customers, nonCancelledOrders, uniqueCols);
  }, [customers, orders, collections]);

  // BUG-023 & PAY-05: Liquid account balance derived strictly from actual Cash Book entries
  // (COLLECTIONS cash inflows and EXPENSES cash outflows), separating Cash vs MFS vs Bank/Cheque cleanly.
  const {
    todayCollection,
    todayCollectionCount,
    todayCashTotal,
    todayMfsTotal,
    todayBankChequeTotal,
    totalCollection,
    totalExpense,
    opexExpense,
    supplierExpense,
    netCash,
    myCollectionTotal,
  } = useMemo(() => {
    const uniqueCols = deduplicateCollections(collections);
    const todayStr = getDhakaTodayDateKey();

    let todayCol = 0;
    let todayColCount = 0;
    let todayCash = 0;
    let todayMfs = 0;
    let todayBankChq = 0;
    let tc = 0;
    for (let i = 0; i < uniqueCols.length; i++) {
      const c = uniqueCols[i];
      const amt = Number(c?.amount || 0);
      tc += amt;
      const cDate = getDhakaDateKey(c?.collection_date || (c as any)?.date || c?.created_at || (c as any)?.timestamp);
      if (cDate === todayStr) {
        todayCol += amt;
        todayColCount++;
        const bucket = classifyPaymentMethodBucket(c?.payment_method);
        if (bucket === "cash") todayCash += amt;
        else if (bucket === "mfs") todayMfs += amt;
        else todayBankChq += amt;
      }
    }
    todayCol = r2(todayCol);
    todayCash = r2(todayCash);
    todayMfs = r2(todayMfs);
    todayBankChq = r2(todayBankChq);
    tc = r2(tc);

    // CALC-07: Exclude non-cash Settlement Discount records from Cash outflows & Net Cash
    const cashExpenses = expenses.filter((e: any) => !isSettlementDiscountExpense(e));
    const te = r2(cashExpenses.reduce((s, e) => s + Number(e.amount || 0), 0));
    const se = r2(
      cashExpenses
        .filter((e: any) => isSupplierPaymentExpense(e))
        .reduce((s, e) => s + Number(e.amount || 0), 0)
    );
    const oe = r2(Math.max(0, te - se));
    const myCols = currentUserId
      ? uniqueCols.filter((c) => c.collected_by === currentUserId || (c as any).user_id === currentUserId)
      : [];
    const myTotal = r2(myCols.reduce((s, c) => s + Number(c.amount || 0), 0));
    return {
      todayCollection: todayCol,
      todayCollectionCount: todayColCount,
      todayCashTotal: todayCash,
      todayMfsTotal: todayMfs,
      todayBankChequeTotal: todayBankChq,
      totalCollection: tc,
      totalExpense: te,
      opexExpense: oe,
      supplierExpense: se,
      netCash: r2(tc - te),
      myCollectionTotal: myTotal,
    };
  }, [collections, expenses, currentUserId]);

  const customersWithDue = useMemo(() => {
    return customers
      .map((c) => {
        const info = dueMap.get(c.id);
        const due = info ? info.due : Number(c.current_due || 0);
        const status = info ? info.status : (c.due_status || "Clear");
        return { customer: c, due, status, opening: info ? info.opening : (c.opening_balance || 0) };
      })
      .filter((item) => item.due > 0)
      .sort((a, b) => b.due - a.due);
  }, [customers, dueMap]);

  const cashbookEntries = useMemo(() => {
    const uniqueCols = deduplicateCollections(collections);
    const entries: any[] = [
      ...uniqueCols.map((c) => ({
        date: c.collection_date,
        type: "Collection",
        ref: c.collection_number || `COL-${String(c.id).slice(0, 8)}`,
        in: Number(c.amount || 0),
        out: 0,
        collection: c,
      })),
      ...expenses
        .filter((e: any) => !isSettlementDiscountExpense(e))
        .map((e) => ({
          date: e.expense_date,
          type: e.category,
          ref: e.description ?? "",
          in: 0,
          out: Number(e.amount || 0),
          collection: null,
        })),
    ];
    const chronological = [...entries].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
    let running = 0;
    const withBalance = chronological.map((e) => {
      running = r2(running + e.in - e.out);
      return { ...e, balance: running };
    });
    return withBalance.reverse();
  }, [collections, expenses]);

  const filteredCollections = useMemo(() => {
    const uniqueCols = deduplicateCollections(collections);
    const effStart = (colStartDate && colEndDate && colStartDate > colEndDate) ? colEndDate : colStartDate;
    const effEnd = (colStartDate && colEndDate && colStartDate > colEndDate) ? colStartDate : colEndDate;
    return uniqueCols.filter((c) => {
      const dateVal = c.collection_date || c.created_at;
      if (dateVal) {
        const d = getDhakaDateKey(dateVal);
        if (effStart && d < effStart) return false;
        if (effEnd && d > effEnd) return false;
      }
      if (colOfficerFilter && String(c.collected_by) !== String(colOfficerFilter)) return false;
      return true;
    });
  }, [collections, colStartDate, colEndDate, colOfficerFilter]);

  const filteredExpenses = useMemo(() => {
    const effStart = (expStartDate && expEndDate && expStartDate > expEndDate) ? expEndDate : expStartDate;
    const effEnd = (expStartDate && expEndDate && expStartDate > expEndDate) ? expStartDate : expEndDate;
    return expenses.filter((e) => {
      if (isSettlementDiscountExpense(e)) return false;
      const dateVal = e.expense_date || e.created_at;
      if (!dateVal) return true;
      const d = getDhakaDateKey(dateVal);
      if (effStart && d < effStart) return false;
      if (effEnd && d > effEnd) return false;
      return true;
    });
  }, [expenses, expStartDate, expEndDate]);

  const filteredCashbookEntries = useMemo(() => {
    const effStart = (cashbookStartDate && cashbookEndDate && cashbookStartDate > cashbookEndDate) ? cashbookEndDate : cashbookStartDate;
    const effEnd = (cashbookStartDate && cashbookEndDate && cashbookStartDate > cashbookEndDate) ? cashbookStartDate : cashbookEndDate;
    return cashbookEntries.filter((e) => {
      if (!e.date) return true;
      const d = getDhakaDateKey(e.date);
      if (effStart && d < effStart) return false;
      if (effEnd && d > effEnd) return false;
      return true;
    });
  }, [cashbookEntries, cashbookStartDate, cashbookEndDate]);

  // Mobile-only (< 1024px) Nagad-style ALL / IN / OUT segmented Cash Book filter (desktop table unaffected)
  const mobileCashbookEntries = useMemo(() => {
    if (cashbookFlowFilter === "in") return filteredCashbookEntries.filter((e) => e.in > 0);
    if (cashbookFlowFilter === "out") return filteredCashbookEntries.filter((e) => e.out > 0);
    return filteredCashbookEntries;
  }, [filteredCashbookEntries, cashbookFlowFilter]);

  const filteredCustomersWithDue = useMemo(() => {
    const effStart = (dueStartDate && dueEndDate && dueStartDate > dueEndDate) ? dueEndDate : dueStartDate;
    const effEnd = (dueStartDate && dueEndDate && dueStartDate > dueEndDate) ? dueStartDate : dueEndDate;
    if (!effStart && !effEnd) return customersWithDue;

    // PERF-04: Single O(O + C) pass indexing customers that have activity in date range via Set
    const activeCustIdsInRange = new Set<string>();
    for (let i = 0; i < orders.length; i++) {
      const o = orders[i];
      const cid = String(o?.customer_id || (o as any)?.customerId || "");
      if (!cid || activeCustIdsInRange.has(cid)) continue;
      const d = getDhakaDateKey(o.order_date || o.created_at);
      if (d && (!effStart || d >= effStart) && (!effEnd || d <= effEnd)) {
        activeCustIdsInRange.add(cid);
      }
    }
    for (let i = 0; i < collections.length; i++) {
      const col = collections[i];
      const cid = String(col?.customer_id || (col as any)?.customerId || "");
      if (!cid || activeCustIdsInRange.has(cid)) continue;
      const d = getDhakaDateKey(col.collection_date || col.created_at);
      if (d && (!effStart || d >= effStart) && (!effEnd || d <= effEnd)) {
        activeCustIdsInRange.add(cid);
      }
    }

    return customersWithDue.filter(({ customer: c }) => {
      if (activeCustIdsInRange.has(String(c.id))) return true;
      const cDate = getDhakaDateKey(c.created_at || c.updated_at);
      if (cDate) {
        if (effStart && cDate < effStart) return false;
        if (effEnd && cDate > effEnd) return false;
        return true;
      }
      return false;
    });
  }, [customersWithDue, orders, collections, dueStartDate, dueEndDate]);

  function openCollection() {
    setCustomers((prev) => (prev.length > 0 ? prev : getCustomers()));
    pendingColNumberRef.current = null;
    setDialogType("collection");
    setForm({
      customer_id: "",
      order_id: "",
      amount: 0,
      payment_method: "Cash",
      bank_name: "",
      branch_name: "",
      cheque_number: "",
      cheque_date: "",
      settlement_discount: 0,
      settlement_reason: "",
      notes: "",
      collection_date: getDhakaNowDateTimeLocal(),
    });
    setDialogOpen(true);
  }

  function openExpense() {
    if (!isManagerOrAdmin) {
      toast.error("Permission denied: Only Managers, Accountants, or Super Admins can record expenses.");
      return;
    }
    setDialogType("expense");
    setForm({ category: "Miscellaneous", description: "", amount: 0, expense_date: getDhakaTodayDateKey(), notes: "" });
    setDialogOpen(true);
  }

  async function save() {
    if (isSubmittingRef.current || saving) return;
    if (dialogType === "collection") {
      if (!form.customer_id || !form.amount) { toast.error("Customer and amount required"); return; }
      const amt = r2(Number(form.amount));
      if (!Number.isFinite(amt) || amt <= 0) { toast.error("Amount must be greater than 0"); return; }

      const isCheque = form.payment_method === "Cheque / Check" || form.payment_method === "Cheque";
      const bankName = isCheque ? (form.bank_name?.trim() || null) : null;
      const branchName = isCheque ? (form.branch_name?.trim() || null) : null;
      const chequeNumber = isCheque ? (form.cheque_number?.trim() || null) : null;
      const chequeDate = isCheque ? (form.cheque_date || null) : null;

      if (isCheque && !bankName) {
        toast.error("Bank Name is required for Cheque collections");
        return;
      }
      if (isCheque && !chequeNumber) {
        toast.error("Cheque Number is required for Cheque collections");
        return;
      }

      // PAY-04: Validate Admin settlement discount if entered
      const discAmt = isManagerOrAdmin ? r2(Number(form.settlement_discount || 0)) : 0;
      const discReason = isManagerOrAdmin ? String(form.settlement_reason || "").trim() : "";
      if (!Number.isFinite(discAmt) || discAmt < 0) {
        toast.error("Settlement discount cannot be negative");
        return;
      }
      if (discAmt > 0 && !discReason) {
        toast.error("Settlement discount requires an explicit approval reason");
        return;
      }

      const linkedOrder = form.order_id ? orders.find((o: Order) => String(o.id) === String(form.order_id)) : undefined;
      if (linkedOrder) {
        if (isExcludedOrderStatus(linkedOrder.status)) {
          toast.error(`Cannot link collection to a ${linkedOrder.status} order.`);
          return;
        }
        const orderRemDue = Math.max(
          0,
          r2(
            Number(
              linkedOrder.due_amount ??
                Math.max(0, Number(linkedOrder.total_amount || 0) - Number(linkedOrder.paid_amount || 0))
            )
          )
        );
        if (r2(amt + discAmt) > orderRemDue + 0.01) {
          toast.error(
            `Collection (${formatBDT(r2(amt + discAmt))}) exceeds order ${linkedOrder.order_number} remaining due (${formatBDT(orderRemDue)}). Clear the order selection to record as unallocated customer advance.`
          );
          return;
        }
      }

      // PAY-07: Rapid duplicate submission guard (10s window)
      const normalizedMethodCheck = normalizePaymentMethod(form.payment_method || "Cash");
      const nowMs = Date.now();
      const dupCol = collections.find((c) => {
        if (!c || String(c.customer_id) !== String(form.customer_id)) return false;
        if (String(c.order_id || "") !== String(form.order_id || "")) return false;
        if (Math.abs(r2(Number(c.amount || 0)) - amt) > 0.01) return false;
        if (normalizePaymentMethod(c.payment_method) !== normalizedMethodCheck) return false;
        const ts = new Date(c.created_at || 0).getTime();
        return Number.isFinite(ts) && Math.abs(nowMs - ts) < 10_000;
      });
      if (dupCol) {
        toast.error(
          `Duplicate collection blocked: identical payment (${formatBDT(amt)}) was recorded seconds ago (${dupCol.collection_number || dupCol.id}).`
        );
        return;
      }

      isSubmittingRef.current = true;
      setSaving(true);
      try {
        if (!pendingColNumberRef.current) {
          pendingColNumberRef.current = generateCollectionNumber(collections);
        }
        const colNum = pendingColNumberRef.current;
        const customer = customers.find((c: Customer) => c.id === form.customer_id);
        const order = linkedOrder;
        const tempId = crypto.randomUUID ? crypto.randomUUID() : `col-${Date.now()}`;

        // Format note with cheque details
        let finalNotes = form.notes?.trim() || "";
        if (isCheque && chequeNumber) {
          const bankStr = [bankName, branchName ? `${branchName} Br.` : ""].filter(Boolean).join(" - ");
          const chequeTag = `Cheque: #${chequeNumber}${bankStr ? ` (${bankStr})` : ""}`;
          finalNotes = finalNotes ? `${chequeTag} · ${finalNotes}` : chequeTag;
        }
        if (discAmt > 0) {
          const discTag = `[Settlement Discount: ৳${discAmt} approved by ${profile?.full_name || "Admin"}: ${discReason}]`;
          finalNotes = finalNotes ? `${finalNotes} · ${discTag}` : discTag;
        }

        const normalizedColIso = parseDhakaDateTimeToIso(form.collection_date);
        const normalizedMethod = normalizedMethodCheck;
        const collectionPayload: Record<string, any> = {
          id: tempId,
          collection_number: colNum,
          customer_id: form.customer_id,
          order_id: form.order_id || null,
          amount: amt,
          settlement_discount: discAmt,
          settlement_reason: discReason || null,
          payment_method: normalizedMethod,
          collection_date: normalizedColIso,
          collected_by: profile?.id || user?.id || null,
          notes: finalNotes || null,
        };

        // 1. Persist collection to Supabase FIRST via atomic `record_collection` RPC
        let savedId: string | null = null;
        let rpcHandledBalances = false;
        let rpcAuthoritativeSignedDue: number | null = null;
        let rpcOrderPaid: number | null = null;
        let rpcOrderDue: number | null = null;
        let rpcOrderPayStatus: string | null = null;
        let lastDbError: string | null = null;
        const colDateKey = getDhakaDateKey(normalizedColIso) || getDhakaTodayDateKey();

        const { data: rpcData, error: rpcError } = await supabase.rpc("record_collection", {
          p_collection_number: colNum,
          p_customer_id: form.customer_id,
          p_order_id: form.order_id || null,
          p_amount: amt,
          p_payment_method: normalizedMethod,
          p_collection_date: colDateKey,
          p_collected_by: profile?.id || user?.id || null,
          p_notes: finalNotes || form.notes?.trim() || "",
          p_settlement_discount: discAmt,
          p_settlement_reason: discReason || null,
        });
        const resolvedRpcId = (rpcData as any)?.collection?.id || (rpcData as any)?.id;
        if (!rpcError && resolvedRpcId) {
          savedId = String(resolvedRpcId);
          rpcHandledBalances = true;
          if ((rpcData as any)?.customer_signed_due != null) {
            rpcAuthoritativeSignedDue = Number((rpcData as any).customer_signed_due);
          }
          if ((rpcData as any)?.order_paid_amount != null) {
            rpcOrderPaid = Number((rpcData as any).order_paid_amount);
          }
          if ((rpcData as any)?.order_due_amount != null) {
            rpcOrderDue = Number((rpcData as any).order_due_amount);
          }
          if ((rpcData as any)?.order_payment_status) {
            rpcOrderPayStatus = String((rpcData as any).order_payment_status);
          }
        } else if (rpcError && !isRpcMissingError(rpcError)) {
          // NEVER fall back on network/timeout/permission errors (prevents duplicate inserts!)
          toast.error(`Collection rejected: ${rpcError.message}`);
          return;
        } else if (rpcError && isRpcMissingError(rpcError)) {
          const cleanCol = sanitizeCollectionPayload(collectionPayload, true);
          const { data, error: insertError } = await executeWithSchemaResilience("collections", cleanCol, (p) =>
            supabase.from("collections").insert(p).select().single(),
          );
          const insertData: any = data;
          if (insertError) {
            lastDbError = insertError.message;
            toast.error(`Failed to record collection in database: ${insertError.message}`);
            return;
          } else if (insertData?.id) {
            savedId = insertData.id;
          }
        }

        if (!savedId) {
          toast.error(`Failed to record collection: ${lastDbError || "No database confirmation returned"}`);
          return;
        }

        // 2. Confirmed in Supabase: compute exact snapshot & update local caches atomically
        let prevDueCalc = 0;
        let remDueCalc = 0;
        if (form.customer_id) {
          const bal = getCustomerCurrentBalance(form.customer_id, { orders, collections });
          prevDueCalc = bal.balance;
          remDueCalc = r2(prevDueCalc - amt - discAmt);
        }

        const currentOfficerName = getUserName(profile?.id || user?.id, "Sales Officer");
        const newCollection: Collection = {
          id: savedId,
          collection_number: colNum,
          customer_id: form.customer_id,
          order_id: form.order_id || null,
          amount: amt,
          settlement_discount: discAmt,
          ...(discReason ? { settlement_reason: discReason } : {}),
          payment_method: form.payment_method || "Cash",
          collection_date: normalizedColIso,
          collected_by: profile?.id || user?.id || null,
          collector_name: currentOfficerName,
          collected_by_name: currentOfficerName,
          collector: profile ? ({ id: profile.id, full_name: profile.full_name, email: profile.email } as any) : undefined,
          notes: finalNotes || null,
          created_at: new Date().toISOString(),
          bank_name: bankName,
          branch_name: branchName,
          cheque_number: chequeNumber,
          cheque_date: chequeDate,
          previous_due: prevDueCalc,
          remaining_due: remDueCalc,
          previousDue: prevDueCalc,
          remainingDue: remDueCalc,
          customer,
          order,
          _unsynced: false,
          _modifiedAt: Date.now(),
          is_offline: false,
        };

        const nextCollectionsList = deduplicateCollections([newCollection, ...collections.filter((c) => c.id !== savedId)]);
        saveCollections(deduplicateCollections([newCollection, ...getCollections().filter((c) => c.id !== savedId)]));
        setCollections(nextCollectionsList);

        // 3. Apply authoritative RPC balance locally (never fire secondary client customers.update after RPC!)
        const secondaryErrors: string[] = [];
        if (form.customer_id) {
          let updatedCustDue = 0;
          let updatedCustStatus: any = "Clear";
          if (rpcHandledBalances && rpcAuthoritativeSignedDue != null) {
            const applied = applyAuthoritativeCustomerBalance(form.customer_id, rpcAuthoritativeSignedDue);
            updatedCustDue = applied.currentDue;
            updatedCustStatus = applied.dueStatus;
          } else {
            const res = updateCustomerBalance(form.customer_id, orders, nextCollectionsList, { skipRemoteSync: true });
            updatedCustDue = res.currentDue;
            updatedCustStatus = res.dueStatus;
            if (customer && !rpcHandledBalances) {
              const cleanCust = sanitizeCustomerPayload({
                current_due: updatedCustDue,
                due_status: updatedCustStatus,
              });
              const { error: custErr } = await supabase.from("customers").update(cleanCust).eq("id", customer.id);
              if (custErr) secondaryErrors.push(`customer due sync: ${custErr.message}`);
            }
          }
          setCustomers((prev) =>
            prev.map((c) =>
              c.id === form.customer_id
                ? { ...c, current_due: updatedCustDue, due_status: updatedCustStatus }
                : c
            )
          );
        }

        // 4. If order linked, hydrate local order state from authoritative RPC result (includes settlement_discount credit!)
        if (order) {
          const totalAmt = Number(order.total_amount || 0);
          const totalCredit = r2(amt + discAmt);
          const newPaid =
            rpcHandledBalances && rpcOrderPaid != null
              ? Math.max(0, r2(rpcOrderPaid))
              : Math.min(totalAmt > 0 ? totalAmt : Number.MAX_SAFE_INTEGER, r2((order.paid_amount || 0) + totalCredit));
          const newDue =
            rpcHandledBalances && rpcOrderDue != null
              ? Math.max(0, r2(rpcOrderDue))
              : Math.max(0, r2(totalAmt - newPaid));
          const newStatus =
            rpcHandledBalances && rpcOrderPayStatus
              ? rpcOrderPayStatus
              : newDue <= 0.01 && totalAmt > 0
              ? "Paid"
              : newPaid > 0
              ? "Partial"
              : "Unpaid";
          const updatedOrderObj: Order = { ...order, paid_amount: newPaid, paidAmount: newPaid, due_amount: newDue, dueAmount: newDue, payment_status: newStatus as any };
          const nextOrdersList = upsertOrderInList(getOrders(), updatedOrderObj);
          saveOrders(nextOrdersList);
          setOrders((prev: Order[]) => upsertOrderInList(prev, updatedOrderObj));
          if (!rpcHandledBalances) {
            const cleanOrd = sanitizeOrderPayload({
              paid_amount: newPaid,
              due_amount: newDue,
              payment_status: newStatus,
            });
            const { error: ordErr } = await supabase.from("orders").update(cleanOrd).eq("id", order.id);
            if (ordErr) secondaryErrors.push(`order balance sync: ${ordErr.message}`);
          }
        }

        pendingColNumberRef.current = null;
        if (secondaryErrors.length > 0) {
          toast.warning(`Collection recorded, but balance sync reported an issue (${secondaryErrors.join("; ")}).`);
        } else {
          toast.success(t("created"));
        }
        setDialogOpen(false);
        dispatchGlobalStateUpdate({ customerId: form.customer_id, type: "collection_created" });
      } catch (e: any) { toast.error(e.message); } finally { isSubmittingRef.current = false; setSaving(false); }
    } else {
      if (!isManagerOrAdmin) {
        toast.error("Permission denied: Only Managers, Accountants, or Super Admins can record expenses.");
        return;
      }
      // PAY-10: Strict validation of category, positive amount, description, and Asia/Dhaka date key
      if (!form.category || !(expenseCategories as readonly string[]).includes(String(form.category))) {
        toast.error("Please select a valid expense category");
        return;
      }
      const amt = r2(Number(form.amount));
      if (!Number.isFinite(amt) || amt <= 0) { toast.error("Expense amount must be greater than 0"); return; }
      if (!String(form.description || "").trim()) {
        toast.error("Expense description is required");
        return;
      }
      const resolvedExpenseDate = form.expense_date ? getDhakaDateKey(form.expense_date) : getDhakaTodayDateKey();
      if (!resolvedExpenseDate || !/^\d{4}-\d{2}-\d{2}$/.test(resolvedExpenseDate)) {
        toast.error("Please select a valid expense date");
        return;
      }

      isSubmittingRef.current = true;
      setSaving(true);
      try {
        // 1. Await authoritative Supabase insert FIRST before mutating local state or confirming success
        const cleanExpense = sanitizeExpensePayload({
          category: form.category,
          description: form.description.trim(),
          amount: amt,
          expense_date: resolvedExpenseDate,
          recorded_by: profile?.id,
          notes: form.notes?.trim() || null,
        }, true);

        const { data, error } = await executeWithSchemaResilience("expenses", cleanExpense, (p) =>
          supabase.from("expenses").insert(p).select().single(),
        );

        if (error || !data) {
          toast.error(`Failed to record expense: ${error?.message || "Database confirmation failed"}`);
          return;
        }

        const confirmedExpense: Expense = {
          ...(data as Expense),
          recorded_by_name: getUserName(profile?.id) || null,
          is_offline: false,
          _unsynced: false,
          _modifiedAt: Date.now(),
        };

        setExpenses((prev) => optimisticAdd(prev, confirmedExpense, STORAGE_KEYS.EXPENSES));
        toast.success(t("created"));
        setDialogOpen(false);
        window.dispatchEvent(new Event("sales_erp_storage_update"));
        dispatchGlobalStateUpdate({ type: "expense_created" });
      } catch (e: any) { toast.error(e.message); } finally { isSubmittingRef.current = false; setSaving(false); }
    }
  }

  const handleDeleteCollection = async (id: string) => {
    if (deletingId) return;
    const target = collections.find((c) => String(c.id) === String(id)) || getCollections().find((c) => String(c.id) === String(id));

    if (target && !canModifyCollection(target)) {
      toast.error("Permission denied: You can only delete collections recorded by yourself.");
      return;
    }

    if (isCollectionLockedInLocalHandovers(target ?? id)) {
      toast.error("Cannot delete a collection that is locked in a submitted or verified cash handover.");
      return;
    }

    const liveHandoverLock = await checkCollectionLockedInHandoverLive(id, target);
    if (liveHandoverLock.locked) {
      toast.error(
        `Cannot delete collection${liveHandoverLock.handoverNumber ? ` (handover ${liveHandoverLock.handoverNumber})` : ""}: it is locked in a submitted or verified cash handover.`
      );
      return;
    }

    const colLabel = target?.collection_number ? ` ${target.collection_number}` : "";
    if (
      !window.confirm(
        t("confirmDelete") ||
          `Are you sure you want to delete collection${colLabel}? This will recalculate the customer due balance.`
      )
    ) {
      return;
    }

    setDeletingId(id);
    try {
      // 1. Verify deletion in Supabase FIRST (atomic delete_collection_atomic RPC when deployed)
      const delRes = await deleteCollectionVerified(id, collections);
      if (!delRes.success) {
        toast.error(delRes.error || "Failed to delete collection from database.");
        return;
      }

      const updatedCollections = delRes.collections;
      setCollections([...updatedCollections]);
      const rpcHandledBalances = Boolean((delRes as any).rpcHandledBalances);
      const rpcDeleteResult = (delRes as any).rpcResult || null;

      // 2. Synchronously compute and persist parent order paid/due reversal
      let updatedOrdersSnapshot: Order[] | undefined = undefined;
      let orderSyncFailed = false;
      if (target?.order_id) {
        let baseOrder: Partial<Order> | null =
          orders.find((ord) => String(ord.id) === String(target.order_id)) ||
          getOrders().find((ord) => String(ord.id) === String(target.order_id)) ||
          null;

        if (!rpcHandledBalances || rpcDeleteResult?.order_paid_amount == null) {
          try {
            const { data: liveOrd, error: liveErr } = await supabase
              .from("orders")
              .select("id, total_amount, paid_amount, due_amount, payment_status, status")
              .eq("id", target.order_id)
              .maybeSingle();
            if (!liveErr && liveOrd) {
              baseOrder = { ...(baseOrder || {}), ...(liveOrd as any) };
            }
          } catch {
            // Fallback to local snapshot when offline
          }
        }

        if (baseOrder) {
          const orderTotal = Number(baseOrder.total_amount || 0);
          const currentPaid = Number(baseOrder.paid_amount || 0);
          const targetCredit = r2(Number(target.amount || 0) + getEffectiveSettlementDiscount(target));
          // Prefer authoritative values returned directly by delete_collection_atomic RPC
          const nextOrderPaid =
            rpcHandledBalances && rpcDeleteResult?.order_paid_amount != null
              ? Math.max(0, r2(Number(rpcDeleteResult.order_paid_amount)))
              : rpcHandledBalances
              ? Math.max(0, r2(currentPaid))
              : Math.max(0, r2(currentPaid - targetCredit));
          const nextOrderDue =
            rpcHandledBalances && rpcDeleteResult?.order_due_amount != null
              ? Math.max(0, r2(Number(rpcDeleteResult.order_due_amount)))
              : rpcHandledBalances
              ? Math.max(0, r2(Number(baseOrder.due_amount ?? Math.max(0, orderTotal - nextOrderPaid))))
              : Math.max(0, r2(orderTotal - nextOrderPaid));
          const nextOrderStatus: "Unpaid" | "Partial" | "Paid" =
            rpcHandledBalances && rpcDeleteResult?.order_payment_status
              ? rpcDeleteResult.order_payment_status
              : nextOrderPaid <= 0
              ? "Unpaid"
              : nextOrderDue <= 0
              ? "Paid"
              : "Partial";
          const nowIso = new Date().toISOString();
          const nowTs = Date.now();

          if (!rpcHandledBalances) {
            const { error: ordUpdateErr } = await supabase
              .from("orders")
              .update({
                paid_amount: nextOrderPaid,
                due_amount: nextOrderDue,
                payment_status: nextOrderStatus,
                updated_at: nowIso,
              })
              .eq("id", target.order_id);

            if (ordUpdateErr) {
              orderSyncFailed = true;
              console.error("Supabase order paid/due revert error:", ordUpdateErr.message);
              toast.error(`Collection deleted, but parent order balance sync failed: ${ordUpdateErr.message}. Refreshing authoritative data...`);
              void loadAccountsData(false);
            }
          }

          if (!orderSyncFailed) {
            const patchedOrder = {
              ...(baseOrder as Order),
              id: String(target.order_id),
              paid_amount: nextOrderPaid,
              paidAmount: nextOrderPaid,
              due_amount: nextOrderDue,
              dueAmount: nextOrderDue,
              payment_status: nextOrderStatus as any,
              updated_at: nowIso,
              _modifiedAt: nowTs,
            } as Order;
            const currentOrdersList = getOrders();
            updatedOrdersSnapshot = upsertOrderInList(currentOrdersList, patchedOrder);
            saveOrders(updatedOrdersSnapshot);
            setOrders((prev) => upsertOrderInList(prev, patchedOrder));
          }
        }
      }

      // 3. Apply authoritative customer balance from RPC (never overwrite DB from localStorage after RPC!)
      if (target?.customer_id && !orderSyncFailed) {
        if (rpcHandledBalances && rpcDeleteResult?.customer_signed_due != null) {
          const applied = applyAuthoritativeCustomerBalance(
            target.customer_id,
            Number(rpcDeleteResult.customer_signed_due)
          );
          setCustomers((prev) =>
            prev.map((c) =>
              String(c.id) === String(target.customer_id)
                ? { ...c, current_due: applied.currentDue, due_status: applied.dueStatus as any }
                : c
            )
          );
        } else {
          const recalc = recalculateCustomerLedger(target.customer_id, updatedOrdersSnapshot, updatedCollections, {
            persist: true,
            skipRemoteSync: rpcHandledBalances,
          });
          setCustomers((prev) =>
            prev.map((c) =>
              String(c.id) === String(target.customer_id)
                ? { ...c, current_due: recalc.currentDue, due_status: recalc.dueStatus as any }
                : c
            )
          );
        }
      }
      if (!orderSyncFailed) {
        toast.success(t("deleted"));
      }
    } catch (err: any) {
      toast.error(err?.message || "Failed to delete collection.");
      void loadAccountsData(false);
    } finally {
      setDeletingId(null);
    }
  };

  const removeCollection = (c: Collection) => handleDeleteCollection(c.id);

  const handleDeleteExpense = async (id: string) => {
    if (deletingId) return;
    if (!isManagerOrAdmin) {
      toast.error("Permission denied: Only Administrators, Managers, or Accountants can delete expenses.");
      return;
    }
    if (!window.confirm(t("confirmDelete") || "Are you sure you want to delete this expense?")) {
      return;
    }
    setDeletingId(id);
    try {
      const delRes = await deleteExpenseVerified(id, expenses);
      if (!delRes.success) {
        toast.error(delRes.error || "Failed to delete expense from database.");
        return;
      }
      setExpenses([...delRes.expenses]);
      toast.success(t("deleted"));
    } catch (err: any) {
      toast.error(err?.message || "Failed to delete expense.");
    } finally {
      setDeletingId(null);
    }
  };

  const removeExpense = (e: Expense) => handleDeleteExpense(e.id);

  function handleExportCollections() {
    exportToExcel("collections", filteredCollections.map((c) => ({
      CollectionNo: c.collection_number, Customer: c.customer?.name ?? "",
      Date: formatDate(c.collection_date), Amount: c.amount,
      Method: c.payment_method, Order: c.order?.order_number ?? "",
    })));
  }

  function handleExportExpenses() {
    exportToExcel("expenses", filteredExpenses.map((e) => ({
      Category: e.category, Description: e.description ?? "",
      Date: formatDate(e.expense_date), Amount: e.amount, Notes: e.notes ?? "",
    })));
  }

  function handleExportCashbook() {
    exportToExcel("daily_cash_book", filteredCashbookEntries.map((e) => ({
      Date: formatDate(e.date), Type: e.type, Reference: e.ref ?? "",
      In: e.in > 0 ? e.in : 0, Out: e.out > 0 ? e.out : 0, Balance: e.balance,
    })));
  }

  function handleExportCustomerDues() {
    exportToExcel("customer_dues", filteredCustomersWithDue.map(({ customer: c, due, status }) => ({
      Customer: c.outlet_name || c.name,
      Type: c.customer_type,
      Phone: c.phone ?? "",
      Due: due,
      Status: status,
    })));
  }
  return (
    <div className="space-y-4 min-w-0 max-w-full">
      {/* KPI cards */}
      <div className="grid grid-cols-2 gap-2.5 sm:gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <Card interactive className="min-w-0 overflow-hidden bg-gradient-to-br from-teal-100/50 via-white/35 to-cyan-50/40 border-teal-200/80 dark:from-teal-500/20 dark:via-slate-900/40 dark:to-slate-900/45 dark:border-teal-400/25">
          <CardContent className="p-3 sm:p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-teal-800 dark:text-teal-300 truncate">{t("todaysCollection") || (lang === "bn" ? "আজকের কালেকশন" : "Today's Collection")}</p>
              <div className="flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-xl bg-teal-500/12 text-teal-600 dark:bg-teal-500/15 dark:text-teal-400 ring-1 ring-inset ring-teal-500/20">
                <Wallet className="h-4 w-4" />
              </div>
            </div>
            <p className="text-base sm:text-xl font-bold tabular-nums tracking-tight mt-2 text-teal-700 dark:text-teal-400 truncate">{formatBDT(todayCollection, lang)}</p>
            <p className="text-[11px] text-muted-foreground mt-1">
              {lang === "bn"
                ? `আজ ${toBnDigit(todayCollectionCount)}টি রিসিট আদায়`
                : `${todayCollectionCount} ${todayCollectionCount === 1 ? "receipt" : "receipts"} today`}
            </p>
            {todayCollection > 0 && (
              <div className="flex items-center gap-1.5 mt-1 text-[10px] text-muted-foreground flex-wrap">
                <span>Cash: {formatBDT(todayCashTotal, lang)}</span>
                {todayMfsTotal > 0 && (
                  <>
                    <span>•</span>
                    <span className="text-pink-600 dark:text-pink-400 font-medium">MFS: {formatBDT(todayMfsTotal, lang)}</span>
                  </>
                )}
                {todayBankChequeTotal > 0 && (
                  <>
                    <span>•</span>
                    <span>Bank/Chq: {formatBDT(todayBankChequeTotal, lang)}</span>
                  </>
                )}
              </div>
            )}
          </CardContent>
        </Card>
        <Card interactive className="min-w-0 overflow-hidden">
          <CardContent className="p-3 sm:p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{t("totalCollection")}</p>
              <div className="flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400 ring-1 ring-inset ring-emerald-500/20">
                <DollarSign className="h-4 w-4" />
              </div>
            </div>
            <p className="text-base sm:text-xl font-bold tabular-nums tracking-tight mt-2 text-emerald-600 dark:text-emerald-400 truncate">{formatBDT(totalCollection)}</p>
          </CardContent>
        </Card>
        {isManagerOrAdmin ? (
          <Card interactive className="min-w-0 overflow-hidden">
            <CardContent className="p-3 sm:p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-medium text-muted-foreground truncate">{t("totalExpenses")}</p>
                <div className="flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/12 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400 ring-1 ring-inset ring-rose-500/20">
                  <TrendingDown className="h-4 w-4" />
                </div>
              </div>
              <p className="text-base sm:text-xl font-bold tabular-nums tracking-tight mt-2 text-rose-600 dark:text-rose-400 truncate">{formatBDT(totalExpense)}</p>
              <div className="flex items-center gap-1.5 mt-1 text-[11px] text-muted-foreground flex-wrap">
                <span>OPEX: {formatBDT(opexExpense)}</span>
                <span>•</span>
                <span>Supplier: {formatBDT(supplierExpense)}</span>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card interactive className="min-w-0 overflow-hidden">
            <CardContent className="p-3 sm:p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-medium text-muted-foreground truncate">{t("myTotalCollections")}</p>
                <div className="flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400 ring-1 ring-inset ring-emerald-500/20">
                  <DollarSign className="h-4 w-4" />
                </div>
              </div>
              <p className="text-base sm:text-xl font-bold tabular-nums tracking-tight mt-2 text-emerald-700 dark:text-emerald-400 truncate">{formatBDT(myCollectionTotal)}</p>
              <p className="text-[11px] text-muted-foreground mt-1">{t("loggedByYou")}</p>
            </CardContent>
          </Card>
        )}
        <Card interactive className="min-w-0 overflow-hidden">
          <CardContent className="p-3 sm:p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{t("netCashFlow")}</p>
              <div className="flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-xl bg-blue-500/12 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400 ring-1 ring-inset ring-blue-500/20">
                <Wallet className="h-4 w-4" />
              </div>
            </div>
            <p className={`text-base sm:text-xl font-bold tabular-nums tracking-tight mt-2 truncate ${netCash >= 0 ? "text-blue-600 dark:text-blue-400" : "text-rose-600 dark:text-rose-400"}`}>{formatBDT(netCash)}</p>
            <p className="text-[11px] text-muted-foreground mt-1">{t("collectionsMinusOutflows")}</p>
          </CardContent>
        </Card>
        <Card interactive className="min-w-0 overflow-hidden col-span-2 sm:col-span-1 border-amber-500/25 lg:border-white/80 dark:lg:border-white/15">
          <CardContent className="p-3 sm:p-4 flex sm:block items-center justify-between gap-3">
            <div className="flex items-center sm:justify-between gap-2.5 min-w-0">
              <div className="flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/12 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400 ring-1 ring-inset ring-amber-500/20 sm:order-2">
                <BookOpen className="h-4 w-4" />
              </div>
              <p className="text-xs font-medium text-muted-foreground truncate sm:order-1">{t("totalDue")}</p>
            </div>
            <p className="text-base sm:text-xl font-bold tabular-nums tracking-tight sm:mt-2 text-amber-600 dark:text-amber-400 shrink-0 truncate">{formatBDT(totalDue)}</p>
          </CardContent>
        </Card>
      </div>

      <div className="flex flex-wrap items-center justify-start lg:justify-end gap-2">
        {isOfflineMode && (
          <Badge variant="outline" className="gap-1 border-amber-500/40 bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-400">
            <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
            Offline Mode
          </Badge>
        )}
        <Button
          variant="outline"
          size="sm"
          onClick={() => loadAccountsData(true)}
          disabled={loading}
          title="Live cloud sync"
          className="gap-1.5 rounded-full lg:rounded-md min-h-[42px] lg:min-h-0 px-3.5 lg:px-3"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin text-primary' : ''}`} />
          <span className="sm:hidden">{loading ? "..." : "Sync"}</span>
          <span className="hidden sm:inline">{loading ? "Syncing..." : "Live Sync"}</span>
        </Button>
        {isManagerOrAdmin && (
          <Button
            size="sm"
            variant="outline"
            onClick={openExpense}
            className="rounded-full lg:rounded-md min-h-[42px] lg:min-h-0 px-3.5 lg:px-3 border-rose-500/25 bg-rose-50/70 text-rose-700 hover:bg-rose-100/80 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-500/30 lg:border-input lg:bg-background lg:text-foreground lg:hover:bg-accent"
          >
            <Plus className="h-4 w-4" /> {t("expenseEntry")}
          </Button>
        )}
        <Button
          size="sm"
          onClick={openCollection}
          className="rounded-full lg:rounded-md min-h-[42px] lg:min-h-0 px-4 lg:px-3"
        >
          <Plus className="h-4 w-4" /> {t("cashCollection")}
        </Button>
      </div>

      <Tabs value={tab} onValueChange={setTab} className="min-w-0 max-w-full">
        <TabsList>
          <TabsTrigger value="collections">{t("cashCollection")}</TabsTrigger>
          {isManagerOrAdmin && <TabsTrigger value="expenses">{t("expenseEntry")}</TabsTrigger>}
          <TabsTrigger value="cashbook">{t("cashBook")}</TabsTrigger>
          <TabsTrigger value="dues">{t("customerDue")}</TabsTrigger>
        </TabsList>

        <TabsContent value="collections">
          <Card className="min-w-0 overflow-hidden">
            <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2">
              <CardTitle className="text-base">{t("collectionReport")}</CardTitle>
              <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto min-w-0">
                <TableDateRangePicker
                  startDate={colStartDate}
                  endDate={colEndDate}
                  onStartDateChange={setColStartDate}
                  onEndDateChange={setColEndDate}
                  onClear={() => { setColStartDate(""); setColEndDate(""); }}
                />
                <Select
                  value={colOfficerFilter}
                  onChange={(e) => setColOfficerFilter(e.target.value)}
                  className="h-8 text-xs w-full sm:w-44"
                >
                  <option value="">{t("allOfficers")}</option>
                  {(contextOfficers && contextOfficers.length > 0 ? contextOfficers : salesOfficers).map((so) => (
                    <option key={so.id} value={so.id}>
                      {so.full_name || so.email}
                    </option>
                  ))}
                </Select>
                <Button variant="outline" size="sm" onClick={handleExportCollections} className="w-full sm:w-auto"><Download className="h-4 w-4" /> {t("exportExcel")}</Button>
              </div>
            </CardHeader>
            <CardContent className="p-0 relative max-w-full">
              {loading ? (
                <div className="flex h-64 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
              ) : filteredCollections.length === 0 ? (
                <EmptyState icon={<DollarSign className="h-10 w-10" />} title={t("noData")} description={colStartDate || colEndDate ? "No collections found in selected date range" : undefined} />
              ) : (
                <div>
                  {/* Mobile & Tablet Collections Cards (< 1024px) — Nagad-style stacked transaction rows */}
                  <div data-mobile-card-stack="" className="block lg:hidden">
                    {filteredCollections.map((c) => {
                      const displayColNo = c.collection_number || `COL-${String(c.id).slice(0, 8)}`;
                      return (
                        <div key={c.id} data-apk-tx-row="" className="p-3.5 space-y-2.5 bg-transparent hover:bg-white/40 dark:hover:bg-white/[0.04] transition-colors">
                          <div className="flex items-start justify-between gap-2.5">
                            <div className="flex items-start gap-2.5 min-w-0 flex-1">
                              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-emerald-50 text-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200/70 dark:border-emerald-800/60 mt-0.5">
                                <ArrowDownLeft className="h-4 w-4" />
                              </div>
                              <div className="min-w-0 flex-1">
                                <p className="text-[13.5px] font-semibold text-foreground leading-snug break-words">
                                  {(c.customer?.outlet_name || c.customer?.name) ?? "—"}
                                </p>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedCollection(c);
                                    setCollectionDetailsOpen(true);
                                  }}
                                  className="font-mono text-xs font-bold text-sky-700 dark:text-sky-300 hover:underline transition-colors text-left break-all mt-0.5"
                                >
                                  {displayColNo}
                                </button>
                              </div>
                            </div>
                            <div className="text-right shrink-0">
                              <span className="text-[15px] font-bold text-emerald-600 dark:text-emerald-400 tabular-nums block">
                                + {formatBDT(c.amount, lang)}
                              </span>
                              <span className="text-[11px] text-muted-foreground block mt-0.5">
                                {formatDate(c.collection_date)}
                              </span>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs text-muted-foreground pt-1">
                            <span className="inline-flex items-center gap-1 bg-muted/60 px-2 py-0.5 rounded-full text-[11px] max-w-full truncate">
                              <User className="h-3 w-3 shrink-0" />
                              <span className="truncate">
                                {getUserName(
                                  c.collected_by,
                                  c.collector?.full_name || (c as any).collector_name || (c as any).collected_by_name || (c as any).sales_rep_name
                                )}
                              </span>
                            </span>
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <Badge variant="secondary" className="text-[10px] shrink-0 rounded-full">{c.payment_method}</Badge>
                              {(c.cheque_number || c.bank_name) && (
                                <span className="text-[10px] text-muted-foreground font-mono break-all">
                                  {c.bank_name ? `${c.bank_name}` : ""}{c.cheque_number ? ` #${c.cheque_number}` : ""}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center justify-end gap-1.5 pt-2 border-t border-border/40 text-xs">
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-8 px-3 text-xs gap-1 shrink-0 rounded-full"
                              onClick={() => {
                                setSelectedCollection(c);
                                setCollectionDetailsOpen(true);
                              }}
                            >
                              <BookOpen className="h-3.5 w-3.5 text-primary" />
                              <span>{lang === "bn" ? "রিসিট" : "Receipt"}</span>
                            </Button>
                            {canModifyCollection(c) && (
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8 shrink-0 rounded-full text-destructive hover:bg-destructive/10"
                                onClick={() => handleDeleteCollection(c.id)}
                                title={t("delete")}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Desktop Table (screens lg+ >= 1024px) */}
                  <div className="hidden lg:block">
                    <Table className="min-w-[740px]" containerClassName="max-h-[calc(100vh-310px)]">
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead>{t("collectionNumber")}</TableHead>
                          <TableHead>{t("customer")}</TableHead>
                          <TableHead>{t("salesOfficer")}</TableHead>
                          <TableHead>{t("date")}</TableHead>
                          <TableHead className="text-right">{t("amount")}</TableHead>
                          <TableHead>{t("paymentMethod")}</TableHead>
                          <TableHead className="text-right sticky right-0 top-0 z-30 bg-card/95 dark:bg-slate-900/95 backdrop-blur-md shadow-[-6px_0_10px_-3px_rgba(15,23,42,0.1)]">{t("actions")}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredCollections.map((c) => {
                          const displayColNo = c.collection_number || `COL-${String(c.id).slice(0, 8)}`;

                          return (
                            <TableRow key={c.id}>
                              <TableCell className="font-mono text-xs">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedCollection(c);
                                    setCollectionDetailsOpen(true);
                                  }}
                                  className="text-blue-600 hover:text-blue-800 hover:underline font-semibold cursor-pointer text-left transition-colors"
                                  title={`View Collection Receipt for ${displayColNo}`}
                                >
                                  {displayColNo}
                                </button>
                              </TableCell>
                              <TableCell className="font-medium">
                                <p>{(c.customer?.outlet_name || c.customer?.name) ?? "—"}</p>
                              </TableCell>
                              <TableCell className="text-sm">
                                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium bg-muted/80 text-foreground border border-border/60 whitespace-nowrap">
                                  <User className="h-3 w-3 text-muted-foreground" />
                                  {getUserName(
                                    c.collected_by,
                                    c.collector?.full_name || (c as any).collector_name || (c as any).collected_by_name || (c as any).sales_rep_name
                                  )}
                                </span>
                              </TableCell>
                              <TableCell className="text-sm">{formatDate(c.collection_date)}</TableCell>
                              <TableCell className="text-right font-semibold text-emerald-600">{formatBDT(c.amount)}</TableCell>
                              <TableCell>
                                <div className="flex flex-col gap-0.5">
                                  <Badge variant="secondary" className="text-[10px] w-fit">{c.payment_method}</Badge>
                                  {(c.cheque_number || c.bank_name) && (
                                    <span className="text-[10px] text-muted-foreground font-mono">
                                      {c.bank_name ? `${c.bank_name}` : ""}{c.cheque_number ? ` #${c.cheque_number}` : ""}
                                    </span>
                                  )}
                                </div>
                              </TableCell>
                              <TableCell className="text-right sticky right-0 z-10 bg-card/95 dark:bg-slate-900/95 backdrop-blur-md shadow-[-6px_0_10px_-3px_rgba(15,23,42,0.1)]">
                                <div className="whitespace-nowrap flex items-center justify-end gap-1">
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    onClick={() => {
                                      setSelectedCollection(c);
                                      setCollectionDetailsOpen(true);
                                    }}
                                    title="View Collection Receipt & Details"
                                  >
                                    <BookOpen className="h-3.5 w-3.5 text-primary" />
                                  </Button>
                                  {canModifyCollection(c) ? (
                                    <Button variant="ghost" size="icon" onClick={() => handleDeleteCollection(c.id)} title={t("delete")}>
                                      <Trash2 className="h-3.5 w-3.5 text-destructive" />
                                    </Button>
                                  ) : (
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      disabled
                                      className="opacity-30 cursor-not-allowed"
                                      title="Only the collector or finance team can delete this collection"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </Button>
                                  )}
                                </div>
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {isManagerOrAdmin && (
          <TabsContent value="expenses">
            <Card className="min-w-0 overflow-hidden">
              <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2">
                <CardTitle className="text-base">{t("expenseReport")}</CardTitle>
                <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto min-w-0">
                  <TableDateRangePicker
                    startDate={expStartDate}
                    endDate={expEndDate}
                    onStartDateChange={setExpStartDate}
                    onEndDateChange={setExpEndDate}
                    onClear={() => { setExpStartDate(""); setExpEndDate(""); }}
                  />
                  <Button variant="outline" size="sm" onClick={handleExportExpenses} className="w-full sm:w-auto"><Download className="h-4 w-4" /> {t("exportExcel")}</Button>
                </div>
              </CardHeader>
              <CardContent className="p-0 relative max-w-full">
                {filteredExpenses.length === 0 ? (
                  <EmptyState icon={<TrendingDown className="h-10 w-10" />} title={t("noData")} description={expStartDate || expEndDate ? "No expenses found in selected date range" : undefined} />
                ) : (
                  <div>
                    {/* Mobile & Tablet Expenses Cards (< 1024px) — Nagad-style outgoing rows */}
                    <div data-mobile-card-stack="" className="block lg:hidden">
                      {filteredExpenses.map((e) => (
                        <div key={e.id} data-apk-tx-row="" className="p-3.5 space-y-2.5 bg-card/50 hover:bg-muted/30 transition-colors">
                          <div className="flex items-start justify-between gap-2.5">
                            <div className="flex items-start gap-2.5 min-w-0 flex-1">
                              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-rose-50 text-rose-600 dark:bg-rose-950/60 dark:text-rose-400 border border-rose-200/70 dark:border-rose-800/60 mt-0.5">
                                <ArrowUpRight className="h-4 w-4" />
                              </div>
                              <div className="space-y-0.5 min-w-0 flex-1">
                                <p className="text-[13.5px] font-semibold text-foreground leading-snug break-words">
                                  {e.category}
                                </p>
                                <p className="text-xs text-muted-foreground leading-snug line-clamp-2 break-words">
                                  {e.description ?? "—"}
                                </p>
                              </div>
                            </div>
                            <div className="text-right shrink-0">
                              <span className="text-[15px] font-bold text-rose-600 dark:text-rose-400 tabular-nums block">
                                - {formatBDT(e.amount, lang)}
                              </span>
                              <span className="text-[11px] text-muted-foreground block mt-0.5">
                                {formatDate(e.expense_date)}
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center justify-between pt-2 border-t border-border/40 text-xs">
                            <span className="inline-flex items-center gap-1 text-muted-foreground bg-muted/60 px-2 py-0.5 rounded-full text-[11px]">
                              <User className="h-3 w-3 shrink-0" />
                              <span className="truncate">{getUserName(e.recorded_by, (e as any).recorded_by_name || "Admin")}</span>
                            </span>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 rounded-full text-destructive hover:bg-destructive/10"
                              onClick={() => handleDeleteExpense(e.id)}
                              title={t("delete")}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>

                    {/* Desktop Table (screens lg+ >= 1024px) */}
                    <div className="hidden lg:block">
                      <Table className="min-w-[740px]" containerClassName="max-h-[calc(100vh-310px)]">
                        <TableHeader>
                          <TableRow className="hover:bg-transparent">
                            <TableHead>{t("expenseCategory")}</TableHead>
                            <TableHead>{t("description")}</TableHead>
                            <TableHead>Recorded By</TableHead>
                            <TableHead>{t("date")}</TableHead>
                            <TableHead className="text-right">{t("amount")}</TableHead>
                            <TableHead className="text-right sticky right-0 top-0 z-30 bg-card/95 dark:bg-slate-900/95 backdrop-blur-md shadow-[-6px_0_10px_-3px_rgba(15,23,42,0.1)]">{t("actions")}</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {filteredExpenses.map((e) => (
                            <TableRow key={e.id}>
                              <TableCell><Badge variant="secondary" className="text-[10px]">{e.category}</Badge></TableCell>
                              <TableCell className="text-sm">{e.description ?? "—"}</TableCell>
                              <TableCell className="text-sm">
                                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium bg-muted/80 text-foreground border border-border/60 whitespace-nowrap">
                                  <User className="h-3 w-3 text-muted-foreground" />
                                  {getUserName(e.recorded_by, (e as any).recorded_by_name || "Admin")}
                                </span>
                              </TableCell>
                              <TableCell className="text-sm">{formatDate(e.expense_date)}</TableCell>
                              <TableCell className="text-right font-semibold text-rose-600">{formatBDT(e.amount)}</TableCell>
                              <TableCell className="text-right sticky right-0 z-10 bg-card/95 dark:bg-slate-900/95 backdrop-blur-md shadow-[-6px_0_10px_-3px_rgba(15,23,42,0.1)]">
                                <div className="whitespace-nowrap flex items-center justify-end gap-1">
                                  <Button variant="ghost" size="icon" onClick={() => handleDeleteExpense(e.id)} title={t("delete")}>
                                    <Trash2 className="h-3.5 w-3.5 text-destructive" />
                                  </Button>
                                </div>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>
        )}

        <TabsContent value="cashbook">
          <Card className="min-w-0 overflow-hidden">
            <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2">
              <CardTitle className="text-base">{t("cashBook")}</CardTitle>
              <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto min-w-0">
                <TableDateRangePicker
                  startDate={cashbookStartDate}
                  endDate={cashbookEndDate}
                  onStartDateChange={setCashbookStartDate}
                  onEndDateChange={setCashbookEndDate}
                  onClear={() => { setCashbookStartDate(""); setCashbookEndDate(""); }}
                />
                <Button variant="outline" size="sm" onClick={handleExportCashbook} className="w-full sm:w-auto"><Download className="h-4 w-4" /> {t("exportExcel")}</Button>
              </div>
            </CardHeader>
            <CardContent className="p-0 relative max-w-full">
              {filteredCashbookEntries.length === 0 ? (
                <EmptyState icon={<BookOpen className="h-10 w-10" />} title={t("noData")} description={cashbookStartDate || cashbookEndDate ? "No cash book entries found in selected date range" : undefined} />
              ) : (
                <div>
                  {/* Mobile & Tablet Cash Book (< 1024px): Nagad-style ALL / IN / OUT Segmented Filter + Transaction Rows */}
                  <div className="block lg:hidden space-y-2.5 p-3">
                    <div data-apk-segmented-filter="" className="grid grid-cols-3 gap-2">
                      {(
                        [
                          { id: "all", label: lang === "bn" ? "সব" : "ALL" },
                          { id: "in", label: lang === "bn" ? "আয় (IN)" : "IN" },
                          { id: "out", label: lang === "bn" ? "ব্যয় (OUT)" : "OUT" },
                        ] as const
                      ).map((seg) => {
                        const active = cashbookFlowFilter === seg.id;
                        return (
                          <button
                            key={seg.id}
                            type="button"
                            onClick={() => setCashbookFlowFilter(seg.id)}
                            className={`min-h-[40px] rounded-xl text-xs font-bold tracking-wide transition-all border ${
                              active
                                ? "bg-sky-600 text-white border-sky-600 dark:bg-sky-400 dark:text-slate-950 dark:border-sky-400 shadow-xs"
                                : "bg-white dark:bg-[#0F1829] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-sky-400/50"
                            }`}
                          >
                            {seg.label}
                          </button>
                        );
                      })}
                    </div>

                    {mobileCashbookEntries.length === 0 ? (
                      <div className="py-8 text-center text-xs text-muted-foreground rounded-2xl border border-dashed border-border">
                        {t("noData")}
                      </div>
                    ) : (
                      <div data-mobile-card-stack="" className="!p-0 !bg-transparent">
                        {mobileCashbookEntries.map((e, i) => {
                          const isIn = e.in > 0;
                          return (
                            <div key={i} data-apk-tx-row="" className="p-3.5 space-y-2 bg-card/50 hover:bg-muted/30 transition-colors">
                              <div className="flex items-start justify-between gap-2.5">
                                <div className="flex items-start gap-2.5 min-w-0 flex-1">
                                  <div
                                    className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full border mt-0.5 ${
                                      isIn
                                        ? "bg-emerald-50 text-emerald-600 border-emerald-200/70 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800/60"
                                        : "bg-rose-50 text-rose-600 border-rose-200/70 dark:bg-rose-950/60 dark:text-rose-400 dark:border-rose-800/60"
                                    }`}
                                  >
                                    {isIn ? <ArrowDownLeft className="h-4 w-4" /> : <ArrowUpRight className="h-4 w-4" />}
                                  </div>
                                  <div className="min-w-0 flex-1">
                                    <p className="text-[13.5px] font-semibold text-foreground leading-snug break-words">
                                      {e.type}
                                    </p>
                                    <div className="text-xs font-mono mt-0.5 break-all">
                                      {e.collection ? (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setSelectedCollection(e.collection);
                                            setCollectionDetailsOpen(true);
                                          }}
                                          className="text-sky-700 dark:text-sky-300 hover:underline font-semibold cursor-pointer text-left transition-colors"
                                          title={`View Collection Receipt for ${e.ref}`}
                                        >
                                          {e.ref}
                                        </button>
                                      ) : (
                                        <span className="text-muted-foreground">{e.ref || "—"}</span>
                                      )}
                                    </div>
                                  </div>
                                </div>

                                <div className="text-right shrink-0">
                                  {isIn ? (
                                    <div className="text-[14.5px] font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">
                                      + {formatBDT(e.in, lang)}
                                    </div>
                                  ) : (
                                    <div className="text-[14.5px] font-bold text-rose-600 dark:text-rose-400 tabular-nums">
                                      - {formatBDT(e.out, lang)}
                                    </div>
                                  )}
                                  <span className="text-[11px] text-muted-foreground block mt-0.5">
                                    {formatDate(e.date)}
                                  </span>
                                </div>
                              </div>

                              <div className="flex items-center justify-between pt-2 border-t border-border/40 text-[11.5px]">
                                <span className="text-muted-foreground">
                                  {lang === "bn" ? "চলমান ব্যালেন্স" : "Running Balance"}
                                </span>
                                <span className="font-bold tabular-nums text-foreground">
                                  {formatBDT(e.balance, lang)}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Desktop Table (screens lg+ >= 1024px) */}
                  <div className="hidden lg:block">
                    <Table className="min-w-[740px]" containerClassName="max-h-[calc(100vh-310px)]">
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead>{t("date")}</TableHead>
                          <TableHead>{t("description" as string) || "Type"}</TableHead>
                          <TableHead>{t("reference" as string) || "Reference"}</TableHead>
                          <TableHead className="text-right">{t("cash" as string) || "In"}</TableHead>
                          <TableHead className="text-right">{t("expenseEntry" as string) || "Out"}</TableHead>
                          <TableHead className="text-right">{t("total" as string) || "Balance"}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredCashbookEntries.map((e, i) => (
                          <TableRow key={i}>
                            <TableCell className="text-sm">{formatDate(e.date)}</TableCell>
                            <TableCell className="text-sm">{e.type}</TableCell>
                            <TableCell className="text-xs">
                              {e.collection ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedCollection(e.collection);
                                    setCollectionDetailsOpen(true);
                                  }}
                                  className="text-blue-600 hover:text-blue-800 hover:underline font-mono font-semibold cursor-pointer text-left transition-colors"
                                  title={`View Collection Receipt for ${e.ref}`}
                                >
                                  {e.ref}
                                </button>
                              ) : (
                                <span className="text-muted-foreground">{e.ref}</span>
                              )}
                            </TableCell>
                            <TableCell className="text-right text-emerald-600">{e.in > 0 ? formatBDT(e.in) : "—"}</TableCell>
                            <TableCell className="text-right text-rose-600">{e.out > 0 ? formatBDT(e.out) : "—"}</TableCell>
                            <TableCell className="text-right font-medium">{formatBDT(e.balance)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="dues">
          <Card className="min-w-0 overflow-hidden">
            <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2">
              <CardTitle className="text-base">{t("customerDue")}</CardTitle>
              <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto min-w-0">
                <TableDateRangePicker
                  startDate={dueStartDate}
                  endDate={dueEndDate}
                  onStartDateChange={setDueStartDate}
                  onEndDateChange={setDueEndDate}
                  onClear={() => { setDueStartDate(""); setDueEndDate(""); }}
                />
                <Button variant="outline" size="sm" onClick={handleExportCustomerDues} className="w-full sm:w-auto"><Download className="h-4 w-4" /> {t("exportExcel")}</Button>
              </div>
            </CardHeader>
            <CardContent className="p-0 relative max-w-full">
              {filteredCustomersWithDue.length === 0 ? (
                <EmptyState icon={<Wallet className="h-10 w-10" />} title={t("noData")} description={dueStartDate || dueEndDate ? "No customer dues found in selected date range" : "No outstanding dues"} />
              ) : (
                <div>
                  {/* Mobile & Tablet Customer Due Cards (< 1024px) */}
                  <div data-mobile-card-stack="" className="block lg:hidden">
                    {filteredCustomersWithDue.map(({ customer: c, due, status, opening }) => (
                      <div key={c.id} className="p-3.5 space-y-2.5 bg-card/50 hover:bg-muted/30 transition-colors">
                        <div className="flex items-start justify-between gap-2">
                          <div className="space-y-1 min-w-0 flex-1">
                            <p className="font-semibold text-[13.5px] text-foreground leading-snug break-words">{c.outlet_name || c.name}</p>
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <Badge variant="secondary" className="text-[10px] rounded-full">{t(c.customer_type.toLowerCase())}</Badge>
                              <Badge variant={status === "Overdue" ? "destructive" : "warning"} className="text-[10px] rounded-full">
                                {t(status.toLowerCase())}
                              </Badge>
                            </div>
                            {c.phone && (
                              <a
                                href={`tel:${c.phone}`}
                                className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-primary transition-colors"
                              >
                                <Phone className="h-3 w-3 text-emerald-500" />
                                {c.phone}
                              </a>
                            )}
                          </div>
                          <div className="text-right shrink-0">
                            <span className="text-[11px] text-muted-foreground block">{t("currentDue" as string) || "Due"}</span>
                            <span className="text-[15px] font-bold text-amber-600 dark:text-amber-400 tabular-nums">{formatBDT(due, lang)}</span>
                          </div>
                        </div>

                        <div className="flex items-center justify-end pt-1.5 border-t border-border/40">
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-8 text-xs gap-1.5 rounded-full w-full sm:w-auto"
                            onClick={() => {
                              setSelectedLedgerCustomer({
                                ...c,
                                current_due: due,
                                due_status: status,
                                opening_balance: opening,
                              });
                              setLedgerOpen(true);
                            }}
                          >
                            <BookOpen className="h-3.5 w-3.5 text-primary" />
                            <span>{lang === "bn" ? "লেজার দেখুন" : "View Ledger"}</span>
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Desktop Table (screens lg+ >= 1024px) */}
                  <div className="hidden lg:block">
                    <Table className="min-w-[740px]" containerClassName="max-h-[calc(100vh-310px)]">
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead>{t("customer")}</TableHead>
                          <TableHead>{t("customerType")}</TableHead>
                          <TableHead>{t("phone")}</TableHead>
                          <TableHead className="text-right">{t("currentDue" as string) || "Due"}</TableHead>
                          <TableHead>{t("dueStatus")}</TableHead>
                          <TableHead className="text-right sticky right-0 top-0 z-30 bg-card/95 dark:bg-slate-900/95 backdrop-blur-md shadow-[-6px_0_10px_-3px_rgba(15,23,42,0.1)]">{t("actions")}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredCustomersWithDue.map(({ customer: c, due, status, opening }) => (
                          <TableRow key={c.id}>
                            <TableCell className="font-medium">
                              <p>{c.outlet_name || c.name}</p>
                            </TableCell>
                            <TableCell><Badge variant="secondary" className="text-[10px]">{t(c.customer_type.toLowerCase())}</Badge></TableCell>
                            <TableCell className="text-sm">{c.phone ?? "—"}</TableCell>
                            <TableCell className="text-right font-semibold text-amber-600">{formatBDT(due)}</TableCell>
                            <TableCell><Badge variant={status === "Overdue" ? "destructive" : "warning"} className="text-[10px]">{t(status.toLowerCase())}</Badge></TableCell>
                            <TableCell className="text-right sticky right-0 z-10 bg-card/95 dark:bg-slate-900/95 backdrop-blur-md shadow-[-6px_0_10px_-3px_rgba(15,23,42,0.1)]">
                              <div className="whitespace-nowrap flex items-center justify-end gap-1">
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className="h-7 text-xs gap-1.5"
                                  onClick={() => {
                                    setSelectedLedgerCustomer({
                                      ...c,
                                      current_due: due,
                                      due_status: status,
                                      opening_balance: opening,
                                    });
                                    setLedgerOpen(true);
                                  }}
                                >
                                  <BookOpen className="h-3.5 w-3.5 text-primary" />
                                  <span>View Ledger</span>
                                </Button>
                              </div>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog open={dialogOpen} onClose={() => setDialogOpen(false)} title={dialogType === "collection" ? t("cashCollection") : t("expenseEntry")} size="md">
        <div className="space-y-4">
          {dialogType === "collection" ? (
            <>
              <div className="space-y-1.5">
                <Label>{t("selectCustomer")}</Label>
                <Select value={form.customer_id} onChange={(e) => setForm({ ...form, customer_id: e.target.value })}>
                  <option value="">— Select Outlet / Customer —</option>
                  {customers.map((c) => {
                    const partyCode = (c.party_code || (c as any).partyCode || (c as any).code || "").trim();
                    const outletName = (c.outlet_name || (c as any).outletName || c.name || "").trim();
                    const area = (c.area || c.city || (c.territory as any)?.name || "").trim();
                    const phone = (c.phone || "").trim();
                    const details = [partyCode, area || phone].filter(Boolean).join(" - ");
                    const label = details ? `${outletName} (${details})` : outletName;
                    return (
                      <option key={c.id} value={c.id}>
                        {label}
                      </option>
                    );
                  })}
                </Select>
                {(() => {
                  const selectedCustomer = customers.find((c) => c.id === form.customer_id);
                  if (!selectedCustomer) return null;
                  const bal = getCustomerCurrentBalance(form.customer_id, { orders, collections });
                  const enteredAmt = Number(form.amount) || 0;
                  const projected = r2(bal.balance - enteredAmt);
                  return (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between rounded-md border border-border/60 bg-muted/40 px-3 py-1.5 text-xs">
                        <span className="text-muted-foreground font-medium">
                          {bal.balance < 0 ? "Current Advance Deposit" : (t("currentDue" as string) || "Current Due")}
                        </span>
                        <Badge
                          variant={bal.balance > 0 ? "destructive" : bal.balance < 0 ? "success" : "secondary"}
                          className="font-semibold text-xs px-2 py-0.5"
                        >
                          {bal.balance < 0 ? `Advance: ${formatBDT(bal.advanceDeposit)}` : formatBDT(bal.currentDue)}
                        </Badge>
                      </div>
                      {enteredAmt > 0 && (
                        <div className="flex items-center justify-between rounded-md border border-dashed border-border/60 bg-background px-3 py-1 text-[11px]">
                          <span className="text-muted-foreground">Balance After Collection</span>
                          <span
                            className={`font-semibold ${
                              projected < 0
                                ? "text-emerald-600 dark:text-emerald-400"
                                : projected > 0
                                ? "text-amber-600 dark:text-amber-400"
                                : "text-foreground"
                            }`}
                          >
                            {projected < 0
                              ? `Advance Deposit: ${formatBDT(Math.abs(projected))}`
                              : projected > 0
                              ? `Remaining Due: ${formatBDT(projected)}`
                              : "Clear / ৳0"}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
              <div className="space-y-1.5">
                <Label>{t("orderNumber" as string) || "Order (optional)"}</Label>
                <Select value={form.order_id} onChange={(e) => setForm({ ...form, order_id: e.target.value })}>
                  <option value="">— Link to specific order (optional) —</option>
                  {orders
                    .filter((o: Order) => o.customer_id === form.customer_id && !isExcludedOrderStatus(o.status))
                    .map((o: Order) => (
                      <option key={o.id} value={o.id}>
                        {o.order_number} (Due: ৳ {Number(o.due_amount ?? 0).toLocaleString()})
                      </option>
                    ))}
                </Select>
                {(() => {
                  if (!form.order_id) return null;
                  const lo = orders.find((o: Order) => String(o.id) === String(form.order_id));
                  if (!lo) return null;
                  const remDue = Math.max(
                    0,
                    r2(Number(lo.due_amount ?? Math.max(0, Number(lo.total_amount || 0) - Number(lo.paid_amount || 0))))
                  );
                  const totalCredit = r2((Number(form.amount) || 0) + (isManagerOrAdmin ? Number(form.settlement_discount || 0) : 0));
                  if (totalCredit <= remDue + 0.01) return null;
                  return (
                    <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive space-y-1.5">
                      <p className="font-medium">
                        Entered total ({formatBDT(totalCredit)}) exceeds invoice {lo.order_number} remaining due ({formatBDT(remDue)}).
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs border-destructive/40 text-destructive"
                        onClick={() => setForm({ ...form, order_id: "" })}
                      >
                        Unlink Order & Record as Customer Advance
                      </Button>
                    </div>
                  );
                })()}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5"><Label>{t("amount")}</Label><Input type="number" value={form.amount} onChange={(e) => setForm({ ...form, amount: Number(e.target.value) })} /></div>
                <div className="space-y-1.5">
                  <Label>{t("paymentMethod")}</Label>
                  <Select value={form.payment_method || "Cash"} onChange={(e) => setForm({ ...form, payment_method: e.target.value })}>
                    {paymentMethods.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>

              {/* PAY-04: Admin/Manager Authorized Settlement Discount */}
              {isManagerOrAdmin && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 space-y-2">
                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <Label className="text-xs font-medium">Settlement Discount (৳)</Label>
                      <Input
                        type="number"
                        min="0"
                        value={form.settlement_discount || ""}
                        onChange={(e) => setForm({ ...form, settlement_discount: Math.max(0, Number(e.target.value) || 0) })}
                        placeholder="0"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs font-medium">Discount Reason</Label>
                      <Input
                        value={form.settlement_reason || ""}
                        onChange={(e) => setForm({ ...form, settlement_reason: e.target.value })}
                        placeholder="Required if discount > 0"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Dynamic Cheque Details Section */}
              {(form.payment_method === "Cheque / Check" || form.payment_method === "Cheque") && (
                <div className="rounded-lg border border-primary/20 bg-primary/5 p-3 space-y-3">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-primary">
                    <CreditCard className="h-3.5 w-3.5" />
                    <span>Cheque / Check Details</span>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label className="text-xs">Bank Name *</Label>
                      <Input
                        list="accounts-bank-options"
                        value={form.bank_name || ""}
                        onChange={(e) => setForm({ ...form, bank_name: e.target.value })}
                        placeholder="Select or enter Bank"
                      />
                      <datalist id="accounts-bank-options">
                        {BANGLADESH_BANKS.map((b) => (
                          <option key={b} value={b} />
                        ))}
                      </datalist>
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Branch Name</Label>
                      <Input
                        value={form.branch_name || ""}
                        onChange={(e) => setForm({ ...form, branch_name: e.target.value })}
                        placeholder="e.g. Mathbaria Branch"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Cheque Number *</Label>
                      <Input
                        value={form.cheque_number || ""}
                        onChange={(e) => setForm({ ...form, cheque_number: e.target.value })}
                        placeholder="e.g. 1234567"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Cheque Date</Label>
                      <Input
                        type="date"
                        value={form.cheque_date || ""}
                        onChange={(e) => setForm({ ...form, cheque_date: e.target.value })}
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className="space-y-1.5"><Label>{t("date")}</Label><Input type="datetime-local" value={form.collection_date} onChange={(e) => setForm({ ...form, collection_date: e.target.value })} /></div>
              <div className="space-y-1.5"><Label>{t("notes")}</Label><Textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={2} /></div>
            </>
          ) : (
            <>
              <div className="space-y-1.5"><Label>{t("expenseCategory")}</Label><Select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>{expenseCategories.map((c) => <option key={c} value={c}>{t(c.toLowerCase())}</option>)}</Select></div>
              <div className="space-y-1.5"><Label>{t("description")}</Label><Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5"><Label>{t("amount")}</Label><Input type="number" value={form.amount} onChange={(e) => setForm({ ...form, amount: Number(e.target.value) })} /></div>
                <div className="space-y-1.5"><Label>{t("date")}</Label><Input type="date" value={form.expense_date} onChange={(e) => setForm({ ...form, expense_date: e.target.value })} /></div>
              </div>
              <div className="space-y-1.5"><Label>{t("notes")}</Label><Textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} rows={2} /></div>
            </>
          )}
        </div>
        <div className="flex justify-end gap-2 mt-6">
          <Button variant="outline" onClick={() => setDialogOpen(false)}>{t("cancel")}</Button>
          <Button onClick={save} disabled={saving}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}{t("save")}</Button>
        </div>
      </Dialog>

      {/* Customer Ledger Statement Modal */}
      <CustomerLedgerModal
        open={ledgerOpen}
        onClose={() => setLedgerOpen(false)}
        customer={selectedLedgerCustomer}
      />

      {/* Order Details & Print Invoice Modal */}
      <OrderDetailsModal
        open={orderDetailsOpen}
        onClose={() => {
          setOrderDetailsOpen(false);
          setSelectedOrder(null);
        }}
        order={selectedOrder}
      />

      {/* Collection Details & Print Receipt Modal */}
      <CollectionDetailsModal
        open={collectionDetailsOpen}
        onClose={() => {
          setCollectionDetailsOpen(false);
          setSelectedCollection(null);
        }}
        collection={selectedCollection}
      />
    </div>
  );
}


