import React, { useEffect, useState, useMemo, useCallback, useRef } from "react";
import { supabase, SUPABASE_TABLE_SELECTS } from "@/lib/supabase";
import { withQueryTimeout, fetchAllPaginated } from "@/lib/supabaseQuery";
import { hasActiveSessionToken, ensureValidSession } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui/empty";
import { formatBDT, formatDate, toBnDigit, getDhakaDateKey, getDhakaTodayDateKey, shiftDateKey } from "@/lib/utils";
import { exportToExcel, exportToPdf, printElementOrDocument } from "@/lib/export";
import { Download, FileText, Printer, Loader2, BarChart3, RefreshCw, AlertTriangle, CheckCircle2, AlertCircle } from "lucide-react";
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  PieChart, Pie, Cell, Legend,
} from "recharts";
import { toast } from "sonner";
import { useAutoSync } from "@/hooks/useAutoSync";
import { resolveOrderProduct, filterActiveProducts } from "@/utils/productUtils";
import {
  fetchActiveSalesOfficers,
  getLocalSalesOfficers,
  type ManagedUser,
} from "@/services/userService";
import { useUsers } from "@/context/UsersContext";
import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  r2,
  getOrders,
  getCollections,
  getExpenses,
  getCustomers,
  getProducts,
  getSuppliers,
  getPurchaseInvoices,
  getSupplierPayments,
  getDeletedIds,
  calculateInventoryStockValue,
  calculateCustomerDues,
  deduplicateCollections,
  deduplicateOrders,
  deduplicateOrderItems,
  calculateOrdersCogs,
  getItemPurchaseCost,
  getProductPurchasePrice,
  getEffectiveSettlementDiscount,
  isSupplierPaymentExpense,
  isSettlementDiscountExpense,
  calculateOfficerCommissions,
  calculateSupplierPayablesUpToDate,
  mergeAndEnrichCustomers,
  reconcileOrdersWithRemote,
  reconcileCollectionsWithRemote,
  parseCustomerNotes,
  isPendingOfflineRecord,
  isDeleteInFlight,
  isExcludedOrderStatus,
  type Customer,
  type Supplier,
  type PurchaseInvoice,
  type SupplierPayment,
} from "@/utils/localStore";

type ReportType =
  | "daily"
  | "monthly"
  | "product"
  | "customer"
  | "territory"
  | "profit_loss"
  | "balance_sheet"
  | "due"
  | "commission";

function getDateOnly(val: any): string {
  // CALC-18: Canonical Asia/Dhaka (+06:00) calendar date so midnight-6 AM entries never shift backward
  return getDhakaDateKey(val);
}

export function ReportsPage() {
  const { t, lang } = useI18n();
  const [reportType, setReportType] = useState<ReportType>("daily");
  const [startDate, setStartDate] = useState(() => shiftDateKey(getDhakaTodayDateKey(), -30));
  const [endDate, setEndDate] = useState(() => getDhakaTodayDateKey());
  const { salesOfficers: contextOfficers } = useUsers();
  const [salesOfficers, setSalesOfficers] = useState<ManagedUser[]>(() => getLocalSalesOfficers());
  const [officerFilter, setOfficerFilter] = useState("");
  const [territoryFilter, setTerritoryFilter] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const mountedRef = useRef(true);
  const loadVersionRef = useRef(0);

  // Date Range Inversion Auto-Swap & Notification Validation
  const handleStartDateChange = (val: string) => {
    if (val && endDate && val > endDate) {
      toast.warning("শুরুর তারিখ শেষের তারিখের চেয়ে পরে হতে পারে না। তারিখ স্বয়ংক্রিয়ভাবে সংশোধন করা হয়েছে।");
      setStartDate(endDate);
      setEndDate(val);
    } else {
      setStartDate(val);
    }
  };

  const handleEndDateChange = (val: string) => {
    if (startDate && val && startDate > val) {
      toast.warning("শুরুর তারিখ শেষের তারিখের চেয়ে পরে হতে পারে না। তারিখ স্বয়ংক্রিয়ভাবে সংশোধন করা হয়েছে।");
      setStartDate(val);
      setEndDate(startDate);
    } else {
      setEndDate(val);
    }
  };

  useEffect(() => {
    if (startDate && endDate && startDate > endDate) {
      toast.warning("শুরুর তারিখ শেষের তারিখের চেয়ে পরে হতে পারে না। তারিখ স্বয়ংক্রিয়ভাবে সংশোধন করা হয়েছে।");
      const temp = startDate;
      setStartDate(endDate);
      setEndDate(temp);
    }
  }, [startDate, endDate]);

  // 1. Initial State (hydrated from localStore cache for instant render & offline resilience)
  const [orders, setOrders] = useState<any[]>(() => getOrders());
  const [collections, setCollections] = useState<any[]>(() => getCollections());
  const [customers, setCustomers] = useState<Customer[]>(() => getCustomers());
  const [expenses, setExpenses] = useState<any[]>(() => getExpenses());
  const [products, setProducts] = useState<any[]>(() => getProducts());
  // CALC-13: Live Supabase-backed procurement state so Balance Sheet payables never show ৳0 on a fresh browser
  const [cloudSuppliers, setCloudSuppliers] = useState<Supplier[]>(() => getSuppliers());
  const [cloudPurchaseInvoices, setCloudPurchaseInvoices] = useState<PurchaseInvoice[]>(() => getPurchaseInvoices());
  const [cloudSupplierPayments, setCloudSupplierPayments] = useState<SupplierPayment[]>(() => getSupplierPayments());

  // 2. Read-only paginated remote sync (CALC-13 & CALC-14: fetches beyond PostgREST's 1,000-row cap)
  const syncRemoteData = useCallback(async (): Promise<boolean> => {
    const myVersion = ++loadVersionRef.current;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      if (mountedRef.current) setLoading(false);
      return false;
    }

    try {
      const sessionCheck = await ensureValidSession();
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return false;
      if (sessionCheck.offline) {
        return false;
      }

      const fetchProductsSafe = async () => {
        const fullRes = await fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("products")
              .select(SUPABASE_TABLE_SELECTS.productsFull)
              .order("name", { ascending: true })
              .range(from, to),
          { label: "Reports products" },
        );
        if (!fullRes.error) return fullRes;
        return fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("products")
              .select(SUPABASE_TABLE_SELECTS.productsCoreFallback)
              .order("name", { ascending: true })
              .range(from, to),
          { label: "Reports products fallback" },
        );
      };

      const fetchOrdersSafe = async () => {
        const richSelect =
          "id, order_number, customer_id, sales_rep_id, order_date, delivery_date, status, subtotal, discount, total_amount, paid_amount, due_amount, payment_status, notes, created_at, updated_at, customer:customers(id, name, city, notes, territory:territories(id, name)), order_items(id, order_id, product_id, product_name, sku_code, purchase_cost, quantity, unit_price, discount, subtotal, product:products(id, sku_code, name, unit_price, dealer_price, distributor_price, unit, category_id))";
        const legacySelect =
          "id, order_number, customer_id, sales_rep_id, order_date, delivery_date, status, subtotal, discount, total_amount, paid_amount, due_amount, payment_status, notes, created_at, updated_at, customer:customers(id, name, city, notes, territory:territories(id, name)), order_items(id, order_id, product_id, quantity, unit_price, discount, subtotal, product:products(id, sku_code, name, unit_price, dealer_price, distributor_price, unit, category_id))";
        const res = await fetchAllPaginated<any>(
          (from, to) => supabase.from("orders").select(richSelect).order("order_date", { ascending: false }).range(from, to),
          { label: "Reports orders" },
        );
        if (!res.error) return res;
        return fetchAllPaginated<any>(
          (from, to) => supabase.from("orders").select(legacySelect).order("order_date", { ascending: false }).range(from, to),
          { label: "Reports orders legacy" },
        );
      };

      const fetchCollectionsSafe = async () => {
        const richSelect =
          "id, collection_number, customer_id, order_id, amount, settlement_discount, settlement_reason, payment_method, collection_date, collected_by, notes, created_at, customer:customers(id, name, city, notes)";
        const legacySelect =
          "id, collection_number, customer_id, order_id, amount, payment_method, collection_date, collected_by, notes, created_at, customer:customers(id, name, city, notes)";
        const res = await fetchAllPaginated<any>(
          (from, to) => supabase.from("collections").select(richSelect).order("collection_date", { ascending: false }).range(from, to),
          { label: "Reports collections" },
        );
        if (!res.error) return res;
        return fetchAllPaginated<any>(
          (from, to) => supabase.from("collections").select(legacySelect).order("collection_date", { ascending: false }).range(from, to),
          { label: "Reports collections legacy" },
        );
      };

      const [
        oSettled,
        cSettled,
        custSettled,
        eSettled,
        pSettled,
        officersSettled,
        supSettled,
        poSettled,
        spSettled,
      ] = await Promise.allSettled([
        fetchOrdersSafe(),
        fetchCollectionsSafe(),
        fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("customers")
              .select(`${SUPABASE_TABLE_SELECTS.customers}, territory:territories(id, name)`)
              .order("name", { ascending: true })
              .range(from, to),
          { label: "Reports customers" },
        ),
        fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("expenses")
              .select("id, category, description, amount, expense_date, recorded_by, notes, created_at")
              .order("expense_date", { ascending: false })
              .range(from, to),
          { label: "Reports expenses" },
        ),
        fetchProductsSafe(),
        fetchActiveSalesOfficers(),
        fetchAllPaginated<any>(
          (from, to) => supabase.from("suppliers").select("*").order("name", { ascending: true }).range(from, to),
          { label: "Reports suppliers" },
        ),
        fetchAllPaginated<any>(
          (from, to) => supabase.from("purchase_invoices").select("*").order("invoice_date", { ascending: false }).range(from, to),
          { label: "Reports purchase_invoices" },
        ),
        fetchAllPaginated<any>(
          (from, to) => supabase.from("supplier_payments").select("*").order("payment_date", { ascending: false }).range(from, to),
          { label: "Reports supplier_payments" },
        ),
      ]);
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return false;

      if (officersSettled.status === "fulfilled" && Array.isArray(officersSettled.value) && officersSettled.value.length > 0) {
        setSalesOfficers(officersSettled.value);
      }

      const enrichEmbeddedCustomer = (cust: any) => {
        if (!cust || typeof cust !== "object") return cust;
        const parsed = parseCustomerNotes(cust.notes);
        return {
          ...cust,
          outlet_name: cust.outlet_name || cust.name,
          party_code: cust.party_code || parsed.party_code || null,
          area: cust.area || parsed.area || cust.city || cust.territory?.name || null,
        };
      };

      let anyCoreSucceeded = false;

      if (oSettled.status === "fulfilled" && !oSettled.value.error && Array.isArray(oSettled.value.data)) {
        anyCoreSucceeded = true;
        const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
        const validRemote = oSettled.value.data
          .filter((o: any) => !deletedIds.has(o.id) && !isDeleteInFlight("orders", o.id))
          .map((o: any) => ({
            ...o,
            customer: enrichEmbeddedCustomer(o.customer),
          }));
        setOrders(validRemote);
      }

      if (cSettled.status === "fulfilled" && !cSettled.value.error && Array.isArray(cSettled.value.data)) {
        anyCoreSucceeded = true;
        const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_COLLECTIONS);
        const validRemote = cSettled.value.data
          .filter((c: any) => !deletedIds.has(c.id) && !isDeleteInFlight("collections", c.id))
          .map((c: any) => ({
            ...c,
            customer: enrichEmbeddedCustomer(c.customer),
          }));
        setCollections(validRemote);
      }

      if (custSettled.status === "fulfilled" && !custSettled.value.error && Array.isArray(custSettled.value.data)) {
        anyCoreSucceeded = true;
        const deletedCustIds = getDeletedIds(STORAGE_KEYS.DELETED_CUSTOMERS);
        setCustomers(
          (custSettled.value.data as unknown as Customer[]).filter(
            (c) => c && !deletedCustIds.has(String(c.id)) && !isDeleteInFlight("customers", c.id)
          )
        );
      }

      if (eSettled.status === "fulfilled" && !eSettled.value.error && Array.isArray(eSettled.value.data)) {
        const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_EXPENSES);
        const validRemote = eSettled.value.data.filter(
          (e: any) => !deletedIds.has(e.id) && !isDeleteInFlight("expenses", e.id)
        );
        setExpenses(validRemote);
      }

      if (pSettled.status === "fulfilled" && !pSettled.value.error && Array.isArray(pSettled.value.data)) {
        const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
        const validRemote = filterActiveProducts(pSettled.value.data as any[], deletedIds).filter(
          (p: any) => !isDeleteInFlight("products", p.id)
        );
        setProducts(validRemote);
      }

      if (supSettled.status === "fulfilled" && !supSettled.value.error && Array.isArray(supSettled.value.data)) {
        const deletedSupIds = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIERS);
        setCloudSuppliers((supSettled.value.data as Supplier[]).filter((s) => s && !deletedSupIds.has(String(s.id))));
      }
      if (poSettled.status === "fulfilled" && !poSettled.value.error && Array.isArray(poSettled.value.data)) {
        const deletedPoIds = getDeletedIds(STORAGE_KEYS.DELETED_PURCHASE_INVOICES);
        setCloudPurchaseInvoices(
          (poSettled.value.data as PurchaseInvoice[]).filter(
            (i) => i && !deletedPoIds.has(String(i.id)) && !isDeleteInFlight("purchase_invoices", i.id)
          )
        );
      }
      if (spSettled.status === "fulfilled" && !spSettled.value.error && Array.isArray(spSettled.value.data)) {
        const deletedSpIds = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIER_PAYMENTS);
        setCloudSupplierPayments(
          (spSettled.value.data as SupplierPayment[]).filter(
            (p) => p && !deletedSpIds.has(String(p.id)) && !isDeleteInFlight("supplier_payments", p.id)
          )
        );
      }
      return anyCoreSucceeded;
    } catch (err) {
      console.warn("Reports remote sync notice:", err);
      return false;
    } finally {
      if (mountedRef.current && myVersion === loadVersionRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  // Cloud-First re-validation on window focus, visibility change, and mobile app resume
  useAutoSync(() => {
    void syncRemoteData();
  });

  useEffect(() => {
    mountedRef.current = true;
    void syncRemoteData();

    // Watchdog timer: automatically release loading spinner within 3.5s
    const watchdog = setTimeout(() => {
      if (mountedRef.current) setLoading(false);
    }, 3500);

    let realtimeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleSync = () => {
      if (realtimeTimer) clearTimeout(realtimeTimer);
      realtimeTimer = setTimeout(() => {
        if (mountedRef.current) void syncRemoteData();
      }, 450);
    };

    const rChannel = supabase
      .channel(`reports-page-realtime-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, scheduleSync)
      .on("postgres_changes", { event: "*", schema: "public", table: "order_items" }, scheduleSync)
      .on("postgres_changes", { event: "*", schema: "public", table: "collections" }, scheduleSync)
      .on("postgres_changes", { event: "*", schema: "public", table: "expenses" }, scheduleSync)
      .on("postgres_changes", { event: "*", schema: "public", table: "customers" }, scheduleSync)
      .on("postgres_changes", { event: "*", schema: "public", table: "products" }, scheduleSync)
      .on("postgres_changes", { event: "*", schema: "public", table: "suppliers" }, scheduleSync)
      .on("postgres_changes", { event: "*", schema: "public", table: "purchase_invoices" }, scheduleSync)
      .on("postgres_changes", { event: "*", schema: "public", table: "supplier_payments" }, scheduleSync)
      .subscribe();

    return () => {
      mountedRef.current = false;
      clearTimeout(watchdog);
      if (realtimeTimer) clearTimeout(realtimeTimer);
      try {
        if (rChannel && supabase?.removeChannel) {
          supabase.removeChannel(rChannel);
        }
      } catch (e) {}
    };
  }, [syncRemoteData]);

  // RPT-04: Enriched customer lookup + canonical territory options aligned with Customer Ledger
  const { enrichedCustomers, customerById, territoryOptions } = useMemo(() => {
    const map = new Map<string, Customer>();
    const territories = new Set<string>();
    const enriched = (customers || []).map((c: any) => {
      const parsed = parseCustomerNotes(c?.notes);
      const area = String(c?.area || parsed?.area || c?.city || (c?.territory as any)?.name || "").trim();
      const item: Customer = {
        ...c,
        outlet_name: c?.outlet_name || c?.name,
        party_code: c?.party_code || parsed?.party_code || null,
        area: area || null,
      };
      if (item.id) map.set(String(item.id), item);
      if (area) territories.add(area);
      return item;
    });
    return {
      enrichedCustomers: enriched,
      customerById: map,
      territoryOptions: Array.from(territories).sort((a, b) => a.localeCompare(b)),
    };
  }, [customers]);

  // 4. Stable Memoized Calculations: Zero infinite loops, recalculates only on filter or data array change
  const { data, chartData, summaryMetrics, balanceSheetAudit } = useMemo(() => {
    const effStart = (startDate && endDate && startDate > endDate) ? endDate : startDate;
    const effEnd = (startDate && endDate && startDate > endDate) ? startDate : endDate;

    const inDateRange = (dateVal: any) => {
      const d = getDateOnly(dateVal);
      if (!d) return false;
      return d >= effStart && d <= effEnd;
    };

    const resolveTerritoryName = (custId?: string | null, embeddedCust?: any): string => {
      const lookup = custId ? customerById.get(String(custId).trim()) : undefined;
      if (lookup?.area) return String(lookup.area).trim();
      if (lookup?.city) return String(lookup.city).trim();
      if ((lookup?.territory as any)?.name) return String((lookup?.territory as any).name).trim();
      if (embeddedCust) {
        const parsed = parseCustomerNotes(embeddedCust.notes);
        const area = embeddedCust.area || parsed?.area || embeddedCust.city || embeddedCust.territory?.name;
        if (area) return String(area).trim();
      }
      return "General Area";
    };

    const matchesTerritory = (custId?: string | null, embeddedCust?: any): boolean => {
      if (!territoryFilter) return true;
      return resolveTerritoryName(custId, embeddedCust).toLowerCase() === territoryFilter.trim().toLowerCase();
    };

    const dedupedAllOrders = deduplicateOrders(orders, { excludeDrafts: false, excludeCancelled: false });
    const excludedOrderIds = new Set<string>();
    for (const o of dedupedAllOrders) {
      if (o && isExcludedOrderStatus(o.status) && o.id) {
        excludedOrderIds.add(String(o.id).trim());
      }
    }

    const effectiveOrders = dedupedAllOrders.filter((o: any) => {
      if (officerFilter && String(o.sales_rep_id) !== String(officerFilter)) return false;
      if (!matchesTerritory(o.customer_id || o.customer?.id, o.customer)) return false;
      return true;
    });

    const effectiveCollections = collections.filter((c: any) => {
      if (officerFilter && String(c.collected_by) !== String(officerFilter)) return false;
      if (!matchesTerritory(c.customer_id || c.customer?.id, c.customer)) return false;
      return true;
    });

    // RPT-04: True Customer Ledger dues up to effEnd across ALL non-excluded orders & valid collections
    const allOrdersUpToEnd = dedupedAllOrders.filter((o: any) => {
      if (!o || isExcludedOrderStatus(o.status)) return false;
      const d = getDateOnly(o.order_date || o.created_at);
      return !effEnd || !d || d <= effEnd;
    });
    const allColsUpToEnd = deduplicateCollections(collections).filter((c: any) => {
      if (c?.order_id && excludedOrderIds.has(String(c.order_id).trim())) return false;
      const d = getDateOnly(c.collection_date || c.created_at);
      return !effEnd || !d || d <= effEnd;
    });
    const { dueMap: authoritativeDueMap } = calculateCustomerDues(
      enrichedCustomers,
      allOrdersUpToEnd,
      allColsUpToEnd
    );

    let tableRows: any[] = [];
    let chartRows: any[] = [];
    let metrics = {
      title1: "Total Records", val1: "0",
      title2: "Total Amount", val2: formatBDT(0),
      title3: "Average Metric", val3: formatBDT(0),
    };
    let bsAudit = {
      isBalanced: true,
      mismatch: 0,
      totalAssets: 0,
      totalLiabilitiesAndEquity: 0,
      totalEquity: 0,
      totalLiabilities: 0,
      isOverdrawn: false,
      netCashAndBank: 0,
      bankOverdraft: 0,
    };

    if (reportType === "daily") {
      const filtered = effectiveOrders.filter(
        (o: any) => !isExcludedOrderStatus(o.status) && inDateRange(o.order_date || o.created_at)
      );

      const map = new Map<string, { date: string; rawDate: string; sales: number; orders: number; avgTicket: number }>();
      filtered.forEach((o: any) => {
        const raw = getDateOnly(o.order_date || o.created_at);
        const amt = Number(o.total_amount || 0);
        const curr = map.get(raw) || {
          date: formatDate(raw),
          rawDate: raw,
          sales: 0,
          orders: 0,
          avgTicket: 0,
        };
        curr.sales = r2(curr.sales + amt);
        curr.orders += 1;
        curr.avgTicket = r2(curr.sales / curr.orders);
        map.set(raw, curr);
      });

      const sorted = Array.from(map.values()).sort((a, b) => a.rawDate.localeCompare(b.rawDate));
      const totalSales = r2(sorted.reduce((s, r) => s + r.sales, 0));
      const totalCount = sorted.reduce((s, r) => s + r.orders, 0);

      tableRows = sorted.map(({ rawDate, ...rest }) => rest);
      chartRows = sorted.map((r) => ({ date: r.date, sales: r.sales, orders: r.orders }));
      metrics = {
        title1: "Total Invoices", val1: String(totalCount),
        title2: "Total Daily Sales", val2: formatBDT(totalSales),
        title3: "Average / Day", val3: formatBDT(sorted.length > 0 ? r2(totalSales / sorted.length) : 0),
      };

    } else if (reportType === "monthly") {
      const filtered = effectiveOrders.filter(
        (o: any) => !isExcludedOrderStatus(o.status) && inDateRange(o.order_date || o.created_at)
      );

      const map = new Map<string, { month: string; rawMonth: string; sales: number; orders: number; avgOrder: number }>();
      filtered.forEach((o: any) => {
        const raw = getDateOnly(o.order_date || o.created_at).slice(0, 7);
        if (!raw) return;
        const [y, m] = raw.split("-");
        const monthLabel = new Date(Number(y), Number(m) - 1, 1).toLocaleString("en-US", { month: "short", year: "numeric" });
        const amt = Number(o.total_amount || 0);
        const curr = map.get(raw) || { month: monthLabel, rawMonth: raw, sales: 0, orders: 0, avgOrder: 0 };
        curr.sales = r2(curr.sales + amt);
        curr.orders += 1;
        curr.avgOrder = r2(curr.sales / curr.orders);
        map.set(raw, curr);
      });

      const sorted = Array.from(map.values()).sort((a, b) => a.rawMonth.localeCompare(b.rawMonth));
      const totalSales = r2(sorted.reduce((s, r) => s + r.sales, 0));
      const totalCount = sorted.reduce((s, r) => s + r.orders, 0);

      tableRows = sorted.map(({ rawMonth, ...rest }) => rest);
      chartRows = sorted.map((r) => ({ month: r.month, sales: r.sales, orders: r.orders }));
      metrics = {
        title1: "Total Invoices", val1: String(totalCount),
        title2: "Total Sales", val2: formatBDT(totalSales),
        title3: "Average / Month", val3: formatBDT(sorted.length > 0 ? r2(totalSales / sorted.length) : 0),
      };

    } else if (reportType === "product") {
      const filtered = effectiveOrders.filter(
        (o: any) => !isExcludedOrderStatus(o.status) && inDateRange(o.order_date || o.created_at)
      );

      // CALC-19: Group by product_id (not name) and proportionally allocate order.discount so Product Sales matches Net Sales
      const map = new Map<string, { product: string; qty: number; revenue: number; avgPrice: number }>();
      filtered.forEach((o: any) => {
        const items = deduplicateOrderItems(o.order_items || (o as any).items || []);
        const grossItemsSum = items.reduce(
          (s: number, it: any) => s + Number(it.subtotal || (Math.max(1, Number(it.quantity || 1)) * Number(it.unit_price || 0))),
          0
        );
        const orderDisc = Math.max(0, Number(o.discount || 0));
        items.forEach((it: any) => {
          const prodInfo = resolveOrderProduct(it.product, it.product_id, products, {
            product_name: it.product_name,
            sku_code: it.sku_code,
          });
          const pName = prodInfo.name;
          const groupKey = it.product_id ? String(it.product_id) : pName;
          const qty = Math.max(1, Number(it.quantity || 1));
          const rawSub = Number(it.subtotal || (qty * Number(it.unit_price || 0)));
          const allocatedDisc = grossItemsSum > 0 && orderDisc > 0 ? r2((rawSub / grossItemsSum) * orderDisc) : 0;
          const netSub = Math.max(0, r2(rawSub - allocatedDisc));
          const curr = map.get(groupKey) || { product: pName, qty: 0, revenue: 0, avgPrice: 0 };
          curr.qty += qty;
          curr.revenue = r2(curr.revenue + netSub);
          curr.avgPrice = r2(curr.revenue / curr.qty);
          map.set(groupKey, curr);
        });
      });

      const sorted = Array.from(map.values()).sort((a, b) => b.revenue - a.revenue);
      const totalRevenue = r2(sorted.reduce((s, r) => s + r.revenue, 0));
      const totalQuantity = sorted.reduce((s, r) => s + r.qty, 0);

      tableRows = sorted;
      chartRows = sorted.slice(0, 10);
      metrics = {
        title1: "Products Sold", val1: String(sorted.length),
        title2: "Total Revenue", val2: formatBDT(totalRevenue),
        title3: "Total Units Sold", val3: `${totalQuantity} pcs`,
      };

    } else if (reportType === "customer") {
      const filtered = effectiveOrders.filter(
        (o: any) => !isExcludedOrderStatus(o.status) && inDateRange(o.order_date || o.created_at)
      );
      const filteredRangeCols = deduplicateCollections(effectiveCollections).filter(
        (c: any) => (!c?.order_id || !excludedOrderIds.has(String(c.order_id).trim())) && inDateRange(c.collection_date || c.created_at)
      );

      const map = new Map<string, { customer: string; area: string; revenue: number; collected: number; currentDue: number; orders: number; avgOrder: number }>();
      const ensureCustomerEntry = (cId: string, embeddedCust?: any, fallbackName?: string) => {
        const masterCust = cId ? customerById.get(cId) : undefined;
        const partyCode = (masterCust?.party_code || embeddedCust?.party_code || (embeddedCust as any)?.code || "").trim();
        const rawName = masterCust?.outlet_name || masterCust?.name || embeddedCust?.outlet_name || embeddedCust?.name || fallbackName || "Outlet";
        const cDisplayName = partyCode ? `${rawName} (${partyCode})` : rawName;
        const key = cId || cDisplayName;
        if (!map.has(key)) {
          const area = resolveTerritoryName(cId, embeddedCust);
          const ledgerDue = cId ? (authoritativeDueMap.get(cId)?.due ?? 0) : 0;
          map.set(key, {
            customer: cDisplayName,
            area,
            revenue: 0,
            collected: 0,
            currentDue: ledgerDue,
            orders: 0,
            avgOrder: 0,
          });
        }
        return map.get(key)!;
      };

      filtered.forEach((o: any) => {
        const cId = String(o.customer_id || o.customer?.id || "").trim();
        const curr = ensureCustomerEntry(cId, o.customer, o.customer_name);
        const amt = Number(o.total_amount || 0);
        curr.revenue = r2(curr.revenue + amt);
        curr.orders += 1;
        curr.avgOrder = r2(curr.revenue / curr.orders);
      });

      filteredRangeCols.forEach((c: any) => {
        const cId = String(c.customer_id || c.customer?.id || "").trim();
        const curr = ensureCustomerEntry(cId, c.customer, c.customer_name);
        curr.collected = r2(curr.collected + Number(c.amount || 0));
      });

      const sorted = Array.from(map.values()).sort((a, b) => b.revenue - a.revenue || b.collected - a.collected);
      const totalSales = r2(sorted.reduce((s, r) => s + r.revenue, 0));
      const totalColPeriod = r2(sorted.reduce((s, r) => s + r.collected, 0));

      tableRows = sorted;
      chartRows = sorted.slice(0, 10);
      metrics = {
        title1: "Active Outlets", val1: String(sorted.length),
        title2: "Total Sales", val2: formatBDT(totalSales),
        title3: "Period Collected", val3: formatBDT(totalColPeriod),
      };

    } else if (reportType === "territory") {
      const filtered = effectiveOrders.filter(
        (o: any) => !isExcludedOrderStatus(o.status) && inDateRange(o.order_date || o.created_at)
      );
      const filteredRangeCols = deduplicateCollections(effectiveCollections).filter(
        (c: any) => (!c?.order_id || !excludedOrderIds.has(String(c.order_id).trim())) && inDateRange(c.collection_date || c.created_at)
      );

      const map = new Map<string, { territory: string; revenue: number; collected: number; currentDue: number; orders: number }>();
      const ensureTerr = (tName: string) => {
        if (!map.has(tName)) {
          map.set(tName, { territory: tName, revenue: 0, collected: 0, currentDue: 0, orders: 0 });
        }
        return map.get(tName)!;
      };

      filtered.forEach((o: any) => {
        const tName = resolveTerritoryName(o.customer_id || o.customer?.id, o.customer);
        const curr = ensureTerr(tName);
        curr.revenue = r2(curr.revenue + Number(o.total_amount || 0));
        curr.orders += 1;
      });

      filteredRangeCols.forEach((c: any) => {
        const tName = resolveTerritoryName(c.customer_id || c.customer?.id, c.customer);
        const curr = ensureTerr(tName);
        curr.collected = r2(curr.collected + Number(c.amount || 0));
      });

      // RPT-04: Roll up authoritative Customer Ledger dues per territory so territory due totals match Customer Ledger
      const officerCustomerIds = officerFilter
        ? new Set<string>([
            ...effectiveOrders.map((o: any) => String(o.customer_id || o.customer?.id || "").trim()).filter(Boolean),
            ...effectiveCollections.map((c: any) => String(c.customer_id || c.customer?.id || "").trim()).filter(Boolean),
          ])
        : null;

      enrichedCustomers.forEach((c) => {
        if (officerCustomerIds && !officerCustomerIds.has(String(c.id))) return;
        const tName = resolveTerritoryName(c.id, c);
        if (territoryFilter && tName.toLowerCase() !== territoryFilter.trim().toLowerCase()) return;
        const due = authoritativeDueMap.get(c.id)?.due ?? 0;
        if (due > 0 || map.has(tName)) {
          const curr = ensureTerr(tName);
          curr.currentDue = r2(curr.currentDue + due);
        }
      });

      const sorted = Array.from(map.values()).sort((a, b) => b.revenue - a.revenue || b.currentDue - a.currentDue);
      const totalSales = r2(sorted.reduce((s, r) => s + r.revenue, 0));
      const totalTerrDue = r2(sorted.reduce((s, r) => s + r.currentDue, 0));

      tableRows = sorted;
      chartRows = sorted;
      metrics = {
        title1: "Active Markets / Areas", val1: String(sorted.length),
        title2: "Total Market Sales", val2: formatBDT(totalSales),
        title3: "Market Ledger Due", val3: formatBDT(totalTerrDue),
      };

    } else if (reportType === "due") {
      // RPT-04: True Customer Ledger due balances as of effEnd + accurate FIFO due aging buckets (0-30d, 31-60d, 61-90d, 90+d)
      const officerCustomerIds = officerFilter
        ? new Set<string>([
            ...dedupedAllOrders
              .filter((o: any) => !isExcludedOrderStatus(o.status) && String(o.sales_rep_id) === String(officerFilter))
              .map((o: any) => String(o.customer_id || o.customer?.id || "").trim())
              .filter(Boolean),
            ...collections
              .filter((c: any) => String(c.collected_by) === String(officerFilter))
              .map((c: any) => String(c.customer_id || c.customer?.id || "").trim())
              .filter(Boolean),
          ])
        : null;

      const ordersByCustomer = new Map<string, any[]>();
      allOrdersUpToEnd.forEach((o: any) => {
        const cid = String(o.customer_id || o.customer?.id || "").trim();
        if (!cid) return;
        const arr = ordersByCustomer.get(cid) || [];
        arr.push(o);
        ordersByCustomer.set(cid, arr);
      });

      const asOfKey = effEnd || getDhakaTodayDateKey();
      const asOfMs = new Date(`${asOfKey}T12:00:00+06:00`).getTime();
      const MS_PER_DAY = 86_400_000;

      tableRows = enrichedCustomers
        .filter((c: Customer) => {
          if (territoryFilter && !matchesTerritory(c.id, c)) return false;
          if (officerCustomerIds && !officerCustomerIds.has(String(c.id))) return false;
          return true;
        })
        .map((c: Customer) => {
          const info = authoritativeDueMap.get(c.id) || {
            due: r2(Number(c.current_due !== undefined ? c.current_due : (c.opening_balance || 0))),
            status: (c.due_status as any) || "Clear",
            opening: r2(Number(c.opening_balance || 0)),
            billed: 0,
            collected: 0,
          };

          // Allocate currentDue across newest invoices backward (FIFO payment matching)
          let remainingToAge = info.due;
          let age0_30 = 0;
          let age31_60 = 0;
          let age61_90 = 0;
          let age90Plus = 0;

          if (remainingToAge > 0) {
            const custOrds = [...(ordersByCustomer.get(String(c.id)) || [])].sort((a, b) =>
              getDateOnly(b.order_date || b.created_at).localeCompare(getDateOnly(a.order_date || a.created_at))
            );
            for (const o of custOrds) {
              if (remainingToAge <= 0.005) break;
              const ordAmt = Math.max(0, r2(Number(o.total_amount || 0)));
              if (ordAmt <= 0) continue;
              const alloc = r2(Math.min(remainingToAge, ordAmt));
              const oDay = getDateOnly(o.order_date || o.created_at) || asOfKey;
              const oMs = new Date(`${oDay}T12:00:00+06:00`).getTime();
              const ageDays = Math.max(0, Math.floor((asOfMs - oMs) / MS_PER_DAY));
              if (ageDays <= 30) age0_30 = r2(age0_30 + alloc);
              else if (ageDays <= 60) age31_60 = r2(age31_60 + alloc);
              else if (ageDays <= 90) age61_90 = r2(age61_90 + alloc);
              else age90Plus = r2(age90Plus + alloc);
              remainingToAge = r2(remainingToAge - alloc);
            }
            if (remainingToAge > 0.005) {
              age90Plus = r2(age90Plus + remainingToAge);
            }
          }

          return {
            partyCode: c.party_code || "—",
            customer: c.outlet_name || c.name,
            area: resolveTerritoryName(c.id, c),
            phone: c.phone || "—",
            openingBalance: info.opening,
            totalBilled: info.billed,
            totalCollected: info.collected,
            age0_30,
            age31_60,
            age61_90,
            age90Plus,
            currentDue: info.due,
            status: info.status,
          };
        })
        .filter((r) => r.currentDue > 0)
        .sort((a, b) => b.currentDue - a.currentDue);

      const filteredTotalDue = r2(tableRows.reduce((s, r) => s + r.currentDue, 0));
      chartRows = tableRows.slice(0, 10).map((r) => ({ customer: r.customer, due: r.currentDue }));
      metrics = {
        title1: "Outlets with Due", val1: String(tableRows.length),
        title2: "Total Outstanding Due", val2: formatBDT(filteredTotalDue),
        title3: "Average Due / Outlet", val3: formatBDT(tableRows.length > 0 ? r2(filteredTotalDue / tableRows.length) : 0),
      };

    } else if (reportType === "profit_loss") {
      const filteredOrders = effectiveOrders.filter(
        (o: any) => !isExcludedOrderStatus(o.status) && inDateRange(o.order_date || o.created_at)
      );
      const filteredCols = deduplicateCollections(effectiveCollections).filter(
        (c: any) => (!c?.order_id || !excludedOrderIds.has(String(c.order_id).trim())) && inDateRange(c.collection_date || c.created_at)
      );
      // CALC-19: Respect officerFilter on expenses when filtered by Sales Officer
      const filteredExps = expenses.filter((e: any) => {
        if (!inDateRange(e.expense_date || e.created_at)) return false;
        if (officerFilter && String(e.recorded_by || "") !== String(officerFilter)) return false;
        return true;
      });

      const netSalesRevenue = r2(filteredOrders.reduce((s: number, o: any) => s + Number(o.total_amount || 0), 0));
      // RPT-03: Account for BOTH line-item discounts and order-level discounts accurately
      const lineItemDiscounts = r2(
        filteredOrders.reduce((sum: number, o: any) => {
          const items = deduplicateOrderItems(o.order_items || (o as any).items || []);
          const orderLineDisc = items.reduce((ls: number, it: any) => {
            const qty = Math.max(0, Number(it?.quantity || 0));
            const disc = Math.max(0, Number(it?.discount || 0));
            return ls + disc * qty;
          }, 0);
          return sum + orderLineDisc;
        }, 0)
      );
      const orderLevelDiscounts = r2(filteredOrders.reduce((s: number, o: any) => s + Math.max(0, Number(o.discount || 0)), 0));
      const totalDiscounts = r2(lineItemDiscounts + orderLevelDiscounts);
      const settlementDiscounts = r2(
        filteredCols.reduce((s: number, c: any) => s + getEffectiveSettlementDiscount(c), 0)
      );
      const grossRevenue = r2(netSalesRevenue + totalDiscounts);

      // Dynamic COGS: prefers immutable order_items.purchase_cost snapshot (CALC-17 / RPT-03)
      const { totalCogs: dynamicCogs, totalItemsSold } = calculateOrdersCogs(filteredOrders, products);
      const grossProfit = r2(netSalesRevenue - dynamicCogs);
      // CALC-07: Segregate cash Operating Expenses (OPEX) from Supplier Payments AND non-cash Settlement Discount expenses
      const operationalExps = filteredExps.filter(
        (e: any) => !isSupplierPaymentExpense(e) && !isSettlementDiscountExpense(e)
      );
      const supplierPaymentExps = filteredExps.filter((e: any) => isSupplierPaymentExpense(e));

      const operatingExpenses = r2(operationalExps.reduce((s: number, e: any) => s + Number(e.amount || 0), 0));
      const supplierPaymentsTotal = r2(supplierPaymentExps.reduce((s: number, e: any) => s + Number(e.amount || 0), 0));
      const netOperatingProfit = r2(grossProfit - operatingExpenses - settlementDiscounts);

      tableRows = [
        { metric: "1. Gross Sales Revenue", amount: grossRevenue, ratio: "100.0%", notes: `${filteredOrders.length} active orders recorded (Cancelled/Rejected/Draft excluded)` },
        { metric: "2. Trade Discounts Given (Line + Order)", amount: totalDiscounts, ratio: grossRevenue > 0 ? `${r2((totalDiscounts / grossRevenue) * 100)}%` : "0.0%", notes: `Line discounts: ${formatBDT(lineItemDiscounts)} · Order discounts: ${formatBDT(orderLevelDiscounts)}` },
        { metric: "3. Net Recognized Sales", amount: netSalesRevenue, ratio: grossRevenue > 0 ? `${r2((netSalesRevenue / grossRevenue) * 100)}%` : "0.0%", notes: "Actual invoiced revenue" },
        { metric: "4. Cost of Goods Sold (COGS)", amount: dynamicCogs, ratio: netSalesRevenue > 0 ? `${r2((dynamicCogs / netSalesRevenue) * 100)}%` : "0.0%", notes: totalItemsSold > 0 ? `Dynamic purchase cost (${totalItemsSold} items)` : "Item purchase costs" },
        { metric: "5. Gross Operating Margin", amount: grossProfit, ratio: netSalesRevenue > 0 ? `${r2((grossProfit / netSalesRevenue) * 100)}%` : "0.0%", notes: "Revenue minus dynamic production/purchase cost" },
        { metric: "6. Operating Expenses (OPEX)", amount: operatingExpenses, ratio: netSalesRevenue > 0 ? `${r2((operatingExpenses / netSalesRevenue) * 100)}%` : "0.0%", notes: `${operationalExps.length} operational overhead vouchers (Rent, Salaries, Utilities, Transport, etc.)` },
        ...(settlementDiscounts > 0
          ? [{ metric: "6b. Settlement Discounts / Waivers (Non-Cash)", amount: settlementDiscounts, ratio: netSalesRevenue > 0 ? `${r2((settlementDiscounts / netSalesRevenue) * 100)}%` : "0.0%", notes: "Authorized customer settlement waivers recorded on collections" }]
          : []),
        { metric: "7. Net Operating Profit / (Loss)", amount: netOperatingProfit, ratio: netSalesRevenue > 0 ? `${r2((netOperatingProfit / netSalesRevenue) * 100)}%` : "0.0%", notes: netOperatingProfit >= 0 ? "Operating Surplus" : "Operating Deficit" },
      ];

      if (supplierPaymentsTotal > 0) {
        tableRows.push({
          metric: "— Memo: Supplier Payments (Settlement)",
          amount: supplierPaymentsTotal,
          ratio: "N/A",
          notes: `${supplierPaymentExps.length} supplier payments (cash outflows reducing payables; inventory cost already recognized in COGS)`,
        });
      }

      chartRows = [
        { name: "Net Sales", amount: netSalesRevenue },
        { name: "COGS", amount: dynamicCogs },
        { name: "Gross Profit", amount: grossProfit },
        { name: "OPEX", amount: operatingExpenses },
        { name: "Net Profit", amount: Math.max(0, netOperatingProfit) },
      ];
      metrics = {
        title1: "Net Revenue", val1: formatBDT(netSalesRevenue),
        title2: "Operating Expenses (OPEX)", val2: formatBDT(operatingExpenses),
        title3: "Net Operating Profit", val3: formatBDT(netOperatingProfit),
      };

    } else if (reportType === "balance_sheet") {
      const uniqueCols = deduplicateCollections(effectiveCollections);

      // CALC-13 / RPT-01: Consistently use swapped `effEnd` and exclude Draft/Cancelled/Rejected orders & linked collections symmetrically
      const colsUpToDate = uniqueCols.filter((c: any) => {
        if (c.order_id && excludedOrderIds.has(String(c.order_id).trim())) return false;
        const d = getDateOnly(c.collection_date || c.created_at);
        return !effEnd || !d || d <= effEnd;
      });
      // Exclude non-cash Settlement Discount expenses from Cash outflows (CALC-07 & CALC-13)
      const expsUpToDate = expenses.filter((e: any) => {
        if (isSettlementDiscountExpense(e)) return false;
        const d = getDateOnly(e.expense_date || e.created_at);
        return !effEnd || !d || d <= effEnd;
      });
      const ordersUpToDate = effectiveOrders.filter((o: any) => {
        const d = getDateOnly(o.order_date || o.created_at);
        return (!effEnd || !d || d <= effEnd) && !isExcludedOrderStatus(o.status);
      });

      // 1. Assets Calculation (as of swapped effEnd)
      const totalCol = r2(colsUpToDate.reduce((s: number, c: any) => s + Number(c.amount || 0), 0));
      const totalExp = r2(expsUpToDate.reduce((s: number, e: any) => s + Number(e.amount || 0), 0));
      const netCashAndBank = r2(totalCol - totalExp);

      const isOverdrawn = netCashAndBank < 0;
      const bankOverdraft = isOverdrawn ? Math.abs(netCashAndBank) : 0;
      const cashAndBankAsset = isOverdrawn ? 0 : netCashAndBank;

      // Separate positive Customer Receivables (Asset) from negative Customer Advance Deposits (Current Liability - CALC-13)
      const { dueMap: bsDueMap, totalDue: accountsReceivable } = calculateCustomerDues(enrichedCustomers, ordersUpToDate, colsUpToDate);
      let customerAdvanceLiabilities = 0;
      bsDueMap.forEach((info) => {
        if (info.advanceDeposit > 0) {
          customerAdvanceLiabilities = r2(customerAdvanceLiabilities + info.advanceDeposit);
        }
      });

      // Live Supabase-fetched Supplier Payables & Supplier Advance Prepayments as of effEnd (CALC-13)
      const {
        totalPayable: supplierPayablesUpToDate,
        totalSupplierAdvance,
      } = calculateSupplierPayablesUpToDate(effEnd, {
        suppliers: cloudSuppliers,
        purchaseInvoices: cloudPurchaseInvoices,
        supplierPayments: cloudSupplierPayments,
      });

      const inventoryValuation = calculateInventoryStockValue(products);
      const totalAssets = r2(cashAndBankAsset + accountsReceivable + totalSupplierAdvance + inventoryValuation);

      // 2. Liabilities Calculation (Supplier Payables + Customer Advance Deposits + Bank Overdraft)
      const currentLiabilities = r2(supplierPayablesUpToDate + customerAdvanceLiabilities + bankOverdraft);
      const longTermLiabilities = 0;
      const totalLiabilities = r2(currentLiabilities + longTermLiabilities);

      // 3. Equity & Retained Earnings Calculation (including Customer/Supplier Opening Balance Net Worth - CALC-13)
      const manualOpeningCapital = r2(Number(getLocalData("sales_erp_opening_capital", 0)) || 0);
      const openingCustomerReceivables = r2(
        enrichedCustomers.reduce((s, c) => s + Number((c as any)?.opening_due ?? c?.opening_balance ?? 0), 0)
      );
      const openingSupplierPayables = r2(
        cloudSuppliers.reduce((s, sup) => s + Number(sup?.opening_balance || 0), 0)
      );
      const openingCapital = r2(manualOpeningCapital + openingCustomerReceivables - openingSupplierPayables);

      // Cumulative Prior Retained Earnings (strictly prior to effStart):
      const priorOrders = effectiveOrders.filter((o: any) => {
        const d = getDateOnly(o.order_date || o.created_at);
        return d && d < effStart && !isExcludedOrderStatus(o.status);
      });
      const priorCols = colsUpToDate.filter((c: any) => {
        const d = getDateOnly(c.collection_date || c.created_at);
        return d && d < effStart;
      });
      const priorNetSales = r2(priorOrders.reduce((s: number, o: any) => s + Number(o.total_amount || 0), 0));
      const priorCogs = calculateOrdersCogs(priorOrders, products).totalCogs;
      const priorGrossProfit = r2(priorNetSales - priorCogs);
      const priorSettlementWaivers = r2(priorCols.reduce((s: number, c: any) => s + getEffectiveSettlementDiscount(c), 0));
      const priorExps = expenses.filter((e: any) => {
        const d = getDateOnly(e.expense_date || e.created_at);
        return d && d < effStart && !isSupplierPaymentExpense(e) && !isSettlementDiscountExpense(e);
      });
      const priorOperatingExpenses = r2(priorExps.reduce((s: number, e: any) => s + Number(e.amount || 0), 0));
      const cumulativeRetainedEarnings = r2(priorGrossProfit - priorOperatingExpenses - priorSettlementWaivers);

      // Current Period Net Profit [effStart, effEnd]:
      const plOrders = effectiveOrders.filter(
        (o: any) => !isExcludedOrderStatus(o.status) && inDateRange(o.order_date || o.created_at)
      );
      const plCols = colsUpToDate.filter((c: any) => inDateRange(c.collection_date || c.created_at));
      const plExps = expenses.filter(
        (e: any) => inDateRange(e.expense_date || e.created_at) && !isSupplierPaymentExpense(e) && !isSettlementDiscountExpense(e)
      );
      const plNetSalesRevenue = r2(plOrders.reduce((s: number, o: any) => s + Number(o.total_amount || 0), 0));
      const { totalCogs: plDynamicCogs } = calculateOrdersCogs(plOrders, products);
      const plGrossProfit = r2(plNetSalesRevenue - plDynamicCogs);
      const plSettlementWaivers = r2(plCols.reduce((s: number, c: any) => s + getEffectiveSettlementDiscount(c), 0));
      const plOperatingExpenses = r2(plExps.reduce((s: number, e: any) => s + Number(e.amount || 0), 0));
      const currentPeriodNetProfit = r2(plGrossProfit - plOperatingExpenses - plSettlementWaivers);

      const totalEquity = r2(openingCapital + cumulativeRetainedEarnings + currentPeriodNetProfit);
      const totalLiabilitiesAndEquity = r2(totalLiabilities + totalEquity);

      // Expose any remaining opening-inventory / stock-adjustment reconciliation variance transparently
      const reconciliationMismatch = r2(totalAssets - totalLiabilitiesAndEquity);
      const isBalanced = Math.abs(reconciliationMismatch) < 0.01;

      bsAudit = {
        isBalanced,
        mismatch: reconciliationMismatch,
        totalAssets,
        totalLiabilitiesAndEquity,
        totalEquity,
        totalLiabilities,
        isOverdrawn,
        netCashAndBank,
        bankOverdraft,
      };

      tableRows = [
        { classification: "1. Assets (সম্পদ)", item: "Cash & Bank Balance (নগদ ও ব্যাংক উদ্বৃত্ত)", balance: cashAndBankAsset, share: totalAssets > 0 ? `${r2((cashAndBankAsset / totalAssets) * 100)}%` : "0.0%" },
        { classification: "1. Assets (সম্পদ)", item: "Customer Receivables / Dues (কাস্টমার বাকি / দেনাদার)", balance: accountsReceivable, share: totalAssets > 0 ? `${r2((accountsReceivable / totalAssets) * 100)}%` : "0.0%" },
        ...(totalSupplierAdvance > 0 ? [{ classification: "1. Assets (সম্পদ)", item: "Supplier Advance Deposits (সাপ্লায়ার অগ্রিম জমা)", balance: totalSupplierAdvance, share: totalAssets > 0 ? `${r2((totalSupplierAdvance / totalAssets) * 100)}%` : "0.0%" }] : []),
        { classification: "1. Assets (সম্পদ)", item: "Warehouse Inventory Stock Value (স্টক মজুদ মূল্য)", balance: inventoryValuation, share: totalAssets > 0 ? `${r2((inventoryValuation / totalAssets) * 100)}%` : "0.0%" },
        { classification: "1. Assets (সম্পদ)", item: "TOTAL ASSETS (মোট সম্পদ)", balance: totalAssets, share: "100.0%" },
        { classification: "2. Liabilities (মোট দেনা)", item: "Supplier Payables (সাপ্লায়ার পাওনাদার)", balance: supplierPayablesUpToDate, share: totalAssets > 0 ? `${r2((supplierPayablesUpToDate / totalAssets) * 100)}%` : "0.0%" },
        ...(customerAdvanceLiabilities > 0 ? [{ classification: "2. Liabilities (মোট দেনা)", item: "Customer Advance Deposits (কাস্টমার অগ্রিম জমা / দায়)", balance: customerAdvanceLiabilities, share: totalAssets > 0 ? `${r2((customerAdvanceLiabilities / totalAssets) * 100)}%` : "0.0%" }] : []),
        ...(bankOverdraft > 0 ? [{ classification: "2. Liabilities (মোট দেনা)", item: "Bank Overdraft / Cash Deficit (ব্যাংক ওভারড্রাফট / নগদ ঘাটতি)", balance: bankOverdraft, share: totalAssets > 0 ? `${r2((bankOverdraft / totalAssets) * 100)}%` : "0.0%" }] : []),
        ...(longTermLiabilities > 0 ? [{ classification: "2. Liabilities (মোট দেনা)", item: "Long-Term Debt / Liabilities", balance: longTermLiabilities, share: `${r2((longTermLiabilities / totalAssets) * 100)}%` }] : []),
        { classification: "2. Liabilities (মোট দেনা)", item: "TOTAL LIABILITIES (মোট দেনা)", balance: totalLiabilities, share: totalAssets > 0 ? `${r2((totalLiabilities / totalAssets) * 100)}%` : "0.0%" },
        { classification: "3. Equity / Capital (মালিকের নিট পুঁজি)", item: "Opening Capital & Ledger Net Worth (প্রারম্ভিক মূলধন)", balance: openingCapital, share: totalAssets > 0 ? `${r2((openingCapital / totalAssets) * 100)}%` : "0.0%" },
        { classification: "3. Equity / Capital (মালিকের নিট পুঁজি)", item: "Prior Cumulative Retained Earnings (পূর্ববর্তী পুঞ্জীভূত মুনাফা)", balance: cumulativeRetainedEarnings, share: totalAssets > 0 ? `${r2((cumulativeRetainedEarnings / totalAssets) * 100)}%` : "0.0%" },
        { classification: "3. Equity / Capital (মালিকের নিট পুঁজি)", item: "Current Period Net Profit / P&L (চলতি মেয়াদের নিট লাভ)", balance: currentPeriodNetProfit, share: totalAssets > 0 ? `${r2((currentPeriodNetProfit / totalAssets) * 100)}%` : "0.0%" },
        { classification: "3. Equity / Capital (মালিকের নিট পুঁজি)", item: "TOTAL EQUITY (মোট মালিকানা স্বত্ব)", balance: totalEquity, share: totalAssets > 0 ? `${r2((totalEquity / totalAssets) * 100)}%` : "0.0%" },
        { classification: "4. Total Liabilities & Equity", item: "TOTAL LIABILITIES & EQUITY (মোট দেনা ও নিট পুঁজি)", balance: totalLiabilitiesAndEquity, share: "100.0%" },
      ];

      if (!isBalanced) {
        tableRows.push({
          classification: "5. Audit Reconciliation (হিসাব নিরীক্ষা)",
          item: "Opening Inventory / Stock Adjustment Variance (মজুদ সমন্বয় পার্থক্য)",
          balance: reconciliationMismatch,
          share: "Audit Note",
        });
      }

      chartRows = [
        { name: "Cash & Bank", amount: cashAndBankAsset },
        { name: "Receivables", amount: accountsReceivable },
        { name: "Inventory", amount: inventoryValuation },
        { name: "Supplier Payables", amount: supplierPayablesUpToDate },
        ...(customerAdvanceLiabilities > 0 ? [{ name: "Customer Advances", amount: customerAdvanceLiabilities }] : []),
        ...(bankOverdraft > 0 ? [{ name: "Bank Overdraft", amount: bankOverdraft }] : []),
        { name: "Prior Retained Earnings", amount: Math.max(0, cumulativeRetainedEarnings) },
        { name: "Current Net Profit", amount: Math.max(0, currentPeriodNetProfit) },
        { name: "Total Equity", amount: Math.max(0, totalEquity) },
      ];

      metrics = {
        title1: "Total Assets (মোট সম্পদ)", val1: formatBDT(totalAssets),
        title2: "Total Liabilities & Equity", val2: formatBDT(totalLiabilitiesAndEquity),
        title3: isBalanced ? "Reconciliation Status" : "Reconciliation Variance",
        val3: isBalanced ? "Balanced ✓" : formatBDT(reconciliationMismatch),
      };
    } else if (reportType === "commission") {
      // BUG-020 / RPT-02: Net Sales = Gross Delivered Sales - Product Returns - Cancelled/Rejected Invoices (using canonical Dhaka effStart/effEnd)
      const rawCommissions = calculateOfficerCommissions(effectiveOrders, salesOfficers, {
        startDate: effStart,
        endDate: effEnd,
      });
      const filteredCommissions = officerFilter
        ? rawCommissions.filter((c) => String(c.officerId) === String(officerFilter))
        : rawCommissions;

      tableRows = filteredCommissions.map((c) => ({
        salesOfficer: c.officerName,
        deliveredInvoices: c.deliveredOrdersCount,
        grossDelivered: c.grossDeliveredSales,
        returned: c.returnedSales,
        cancelledOrders: c.cancelledInvoicesCount,
        netSales: c.netSales,
        commissionRate: `${(c.commissionRate * 100).toFixed(1)}%`,
        commissionAmount: c.commissionAmount,
      }));

      chartRows = filteredCommissions.map((c) => ({
        officer: c.officerName,
        netSales: c.netSales,
        commission: c.commissionAmount,
      }));

      const totalNet = r2(filteredCommissions.reduce((sum, c) => sum + c.netSales, 0));
      const totalRet = r2(filteredCommissions.reduce((sum, c) => sum + c.returnedSales, 0));
      const totalComm = r2(filteredCommissions.reduce((sum, c) => sum + c.commissionAmount, 0));

      metrics = {
        title1: "Net Commissionable Sales", val1: formatBDT(totalNet),
        title2: "Total Returns Deducted", val2: formatBDT(totalRet),
        title3: "Total Commission Payable", val3: formatBDT(totalComm),
      };
    }

    return { data: tableRows, chartData: chartRows, summaryMetrics: metrics, balanceSheetAudit: bsAudit };
  }, [reportType, startDate, endDate, orders, collections, enrichedCustomers, customerById, expenses, products, officerFilter, territoryFilter, cloudSuppliers, cloudPurchaseInvoices, cloudSupplierPayments]);

  // Handle Manual Click on Generate Button
  const handleGenerate = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const ok = await syncRemoteData();
      if (ok) {
        toast.success("Report updated with latest live records");
      } else {
        toast.warning("Unable to reach cloud database. Displaying latest cached report data.");
      }
    } catch (err: any) {
      toast.error(err?.message || "Failed to refresh report data");
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  };

  const handleExcel = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const filename = `Sales_ERP_${reportType}_${startDate}_to_${endDate}`;
      await exportToExcel(filename, data);
      toast.success(`Exported ${data.length} records to Excel`);
    } catch (err: any) {
      toast.error(err?.message || "Failed to export Excel report");
    } finally {
      if (mountedRef.current) setExporting(false);
    }
  };

  const handlePdf = async () => {
    if (exporting) return;
    const el = document.getElementById("report-content");
    if (!el) return;
    setExporting(true);
    try {
      await exportToPdf("report-content", `Sales_ERP_${reportType}_${startDate}_to_${endDate}`);
      toast.success("PDF generated successfully");
    } catch (err: any) {
      toast.error(err?.message || "Failed to generate PDF report");
    } finally {
      if (mountedRef.current) setExporting(false);
    }
  };

  const handlePrintReport = () => {
    void printElementOrDocument({
      elementId: "report-content",
      filename: `Sales_ERP_${reportType}_${startDate}_to_${endDate}`,
      orientation: "landscape",
      title: `Sales ERP Report (${reportType})`,
    }).catch((err: any) => toast.error(err?.message || "Failed to print report"));
  };

  const reportTypes: { value: ReportType; label: string }[] = [
    { value: "daily", label: t("dailySalesReport") || "Daily Sales Report" },
    { value: "monthly", label: t("monthlySalesReport") || "Monthly Sales Report" },
    { value: "product", label: t("productWiseSales") || "Product Wise Sales" },
    { value: "customer", label: t("customerWiseSales") || "Customer Wise Sales" },
    { value: "territory", label: t("territoryWiseSales") || "Territory / Market Sales" },
    { value: "profit_loss", label: t("profitLoss") || "Profit & Loss Statement" },
    { value: "balance_sheet", label: t("balanceSheet") || "Balance Sheet" },
    { value: "due", label: t("dueReport") || "Customer Due Report" },
    { value: "commission", label: t("commissionReport" as string) || "Sales Officer Commission & Incentive" },
  ];

  const pieColors = ["#0ea5e9", "#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#14b8a6"];

  if (loading && orders.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[350px] space-y-3">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">Loading report data from cloud...</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Filters Toolbar */}
      <Card>
        <CardContent className="p-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
            <div className="space-y-1.5">
              <Label>{t("filter" as string) || "Report Type"}</Label>
              <Select value={reportType} onChange={(e) => setReportType(e.target.value as ReportType)}>
                {reportTypes.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>{t("salesOfficer" as string) || "Sales Officer"}</Label>
              <Select value={officerFilter} onChange={(e) => setOfficerFilter(e.target.value)}>
                <option value="">All Officers</option>
                {(contextOfficers && contextOfficers.length > 0 ? contextOfficers : salesOfficers).map((so) => (
                  <option key={so.id} value={so.id}>
                    {so.full_name || so.email}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>{t("territory" as string) || "Territory / Area"}</Label>
              <Select value={territoryFilter} onChange={(e) => setTerritoryFilter(e.target.value)}>
                <option value="">All Territories</option>
                {territoryOptions.map((terr) => (
                  <option key={terr} value={terr}>
                    {terr}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>{t("startDate") || "Start Date"}</Label>
              <Input type="date" value={startDate} onChange={(e) => handleStartDateChange(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label>{t("endDate") || "End Date"}</Label>
              <Input type="date" value={endDate} onChange={(e) => handleEndDateChange(e.target.value)} />
            </div>
            <div className="flex items-end gap-2">
              <Button size="sm" onClick={handleGenerate} disabled={refreshing} className="flex-1">
                {refreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <BarChart3 className="h-4 w-4" />}
                {t("generate") || "Generate"}
              </Button>
            </div>
          </div>
          {startDate && endDate && startDate > endDate && (
            <div className="mt-3 flex items-center gap-2 p-2.5 rounded-lg text-xs bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20">
              <AlertCircle className="h-4 w-4 shrink-0 text-amber-600" />
              <span>শুরুর তারিখ শেষের তারিখের চেয়ে পরে হতে পারে না। তারিখ স্বয়ংক্রিয়ভাবে সংশোধন করা হয়েছে।</span>
            </div>
          )}
          <div className="flex items-center justify-between mt-3 pt-3 border-t border-border">
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => void handleExcel()} disabled={data.length === 0}>
                <Download className="h-4 w-4" /> {t("exportExcel") || "Export Excel"}
              </Button>
              <Button variant="outline" size="sm" onClick={() => void handlePdf()} disabled={data.length === 0}>
                <FileText className="h-4 w-4" /> {t("exportPdf") || "Export PDF"}
              </Button>
              <Button variant="outline" size="sm" onClick={handlePrintReport} disabled={data.length === 0}>
                <Printer className="h-4 w-4" /> {t("print" as string) || "Print"}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground hidden sm:block">
              Date Filter: {formatDate(startDate)} – {formatDate(endDate)}
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Summary KPI Cards Bar */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Card interactive>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{summaryMetrics.title1}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-500/12 text-sky-600 dark:bg-sky-500/15 dark:text-sky-400 ring-1 ring-inset ring-sky-500/20">
                <BarChart3 className="h-4 w-4" />
              </div>
            </div>
            <p className="text-xl font-bold tabular-nums tracking-tight mt-2 text-sky-600 dark:text-sky-400">{summaryMetrics.val1}</p>
          </CardContent>
        </Card>
        <Card interactive>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{summaryMetrics.title2}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400 ring-1 ring-inset ring-emerald-500/20">
                <CheckCircle2 className="h-4 w-4" />
              </div>
            </div>
            <p className="text-xl font-bold tabular-nums tracking-tight mt-2 text-emerald-600 dark:text-emerald-400">{summaryMetrics.val2}</p>
          </CardContent>
        </Card>
        <Card interactive>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{summaryMetrics.title3}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/12 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400 ring-1 ring-inset ring-amber-500/20">
                <AlertCircle className="h-4 w-4" />
              </div>
            </div>
            <p className="text-xl font-bold tabular-nums tracking-tight mt-2 text-amber-600 dark:text-amber-400">{summaryMetrics.val3}</p>
          </CardContent>
        </Card>
      </div>

      <div id="report-content" className="space-y-4">
        {/* Balance Sheet Overdraft / Cash Deficit Notice Banner (MED-001) */}
        {reportType === "balance_sheet" && balanceSheetAudit.isOverdrawn && (
          <div className="flex items-start gap-3 p-4 rounded-lg border border-red-300 bg-red-50 dark:bg-red-950/40 dark:border-red-800 text-red-900 dark:text-red-200 shadow-xs">
            <AlertCircle className="h-5 w-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
            <div className="flex-1 text-sm">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                <p className="font-semibold text-base text-red-900 dark:text-red-100">
                  Bank Overdraft / Cash Deficit Detected: {formatBDT(balanceSheetAudit.bankOverdraft)}
                </p>
                <span className="text-xs px-2 py-0.5 rounded font-mono font-medium bg-red-200/80 dark:bg-red-900/60 text-red-900 dark:text-red-200 self-start sm:self-auto">
                  Overdrawn: {formatBDT(balanceSheetAudit.bankOverdraft)}
                </span>
              </div>
              <p className="mt-1 text-xs text-red-800/90 dark:text-red-300/90 leading-relaxed">
                Total liquid cash outflows exceed collections resulting in a net negative balance ({formatBDT(balanceSheetAudit.netCashAndBank)}).
                In accordance with enterprise accounting standards, this overdrawn balance is reported as <strong>{formatBDT(0)}</strong> under Current Assets and reclassified as a <strong>Current Liability (Bank Overdraft / Cash Deficit)</strong> to prevent asset distortion and accurately reflect short-term obligations.
              </p>
            </div>
          </div>
        )}

        {/* Balance Sheet Reconciliation Audit Alert Banner */}
        {reportType === "balance_sheet" && !balanceSheetAudit.isBalanced && (
          <div className="flex items-start gap-3 p-4 rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 text-amber-900 dark:text-amber-200 shadow-xs">
            <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
            <div className="flex-1 text-sm">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                <p className="font-semibold text-base text-amber-900 dark:text-amber-100">
                  Unreconciled Balance Sheet Discrepancy: {formatBDT(balanceSheetAudit.mismatch)}
                </p>
                <span className="text-xs px-2 py-0.5 rounded font-mono font-medium bg-amber-200/80 dark:bg-amber-900/60 text-amber-900 dark:text-amber-200 self-start sm:self-auto">
                  Variance: {formatBDT(balanceSheetAudit.mismatch)}
                </span>
              </div>
              <p className="mt-1 text-xs text-amber-800/90 dark:text-amber-300/90 leading-relaxed">
                Total Assets ({formatBDT(balanceSheetAudit.totalAssets)}) does not equal Total Liabilities & Equity ({formatBDT(balanceSheetAudit.totalLiabilitiesAndEquity)}).
                This discrepancy occurs because Retained Equity is calculated authentically from cumulative ledger transactions rather than forced by an artificial balancing plug.
                A variance indicates unrecorded opening balances (such as initial owner capital or bank cash balance) or timing differences in historical ledger journals.
              </p>
            </div>
          </div>
        )}

        {reportType === "balance_sheet" && balanceSheetAudit.isBalanced && (
          <div className="flex items-center gap-2.5 p-3 rounded-lg border border-emerald-200 bg-emerald-50 dark:bg-emerald-950/30 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-xs font-medium">
            <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>Balance Sheet fully reconciled: Total Assets ({formatBDT(balanceSheetAudit.totalAssets)}) perfectly balances with Total Liabilities & Equity ({formatBDT(balanceSheetAudit.totalLiabilitiesAndEquity)}).</span>
          </div>
        )}

        {/* Dynamic Stable Chart Display */}
        {chartData.length > 0 && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base flex items-center justify-between">
                <span>{reportTypes.find((r) => r.value === reportType)?.label}</span>
                <span className="text-xs font-normal text-muted-foreground">Live Data Analytics</span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div style={{ width: "100%", height: 300 }}>
                <ResponsiveContainer width="100%" height={300}>
                  {reportType === "territory" ? (
                    <PieChart>
                      <Pie
                        data={chartData}
                        dataKey={chartData[0]?.amount ? "amount" : chartData[0]?.revenue ? "revenue" : "value"}
                        nameKey={Object.keys(chartData[0])[0]}
                        cx="50%"
                        cy="50%"
                        outerRadius={100}
                        label
                      >
                        {chartData.map((_, i) => (
                          <Cell key={i} fill={pieColors[i % pieColors.length]} />
                        ))}
                      </Pie>
                      <Tooltip
                        formatter={(v) => formatBDT(Number(Array.isArray(v) ? v[0] : (v ?? 0)) || 0, lang)}
                        contentStyle={{
                          background: "hsl(var(--card))",
                          border: "1px solid hsl(var(--border))",
                          borderRadius: 8,
                          fontSize: 12,
                        }}
                      />
                      <Legend wrapperStyle={{ fontSize: 11 }} />
                    </PieChart>
                  ) : (
                    <BarChart data={chartData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                      <XAxis
                        dataKey={Object.keys(chartData[0])[0]}
                        tick={{ fontSize: 11 }}
                        stroke="hsl(var(--muted-foreground))"
                        tickFormatter={(v) => (lang === "bn" ? toBnDigit(String(v)) : String(v))}
                      />
                      <YAxis
                        tick={{ fontSize: 11 }}
                        stroke="hsl(var(--muted-foreground))"
                        tickFormatter={(v) => {
                          const rawK = `${(v / 1000).toFixed(0)}k`;
                          return lang === "bn" ? toBnDigit(rawK) : rawK;
                        }}
                      />
                      <Tooltip
                        formatter={(v) => formatBDT(Number(Array.isArray(v) ? v[0] : (v ?? 0)) || 0, lang)}
                        contentStyle={{
                          background: "hsl(var(--card))",
                          border: "1px solid hsl(var(--border))",
                          borderRadius: 8,
                          fontSize: 12,
                        }}
                      />
                      <Bar
                        dataKey={
                          chartData[0]?.netSales !== undefined
                            ? "netSales"
                            : chartData[0]?.sales !== undefined
                            ? "sales"
                            : chartData[0]?.revenue !== undefined
                            ? "revenue"
                            : chartData[0]?.due !== undefined
                            ? "due"
                            : chartData[0]?.value !== undefined
                            ? "value"
                            : "amount"
                        }
                        fill="#0ea5e9"
                        radius={[4, 4, 0, 0]}
                      />
                    </BarChart>
                  )}
                </ResponsiveContainer>
              </div>
            </CardContent>
          </Card>
        )}

        {/* Dynamic Table / Mobile-Tablet Card Display */}
        <Card className="max-w-full overflow-hidden">
          <CardContent className="p-0 max-w-full overflow-hidden">
            {data.length === 0 ? (
              <EmptyState icon={<FileText className="h-10 w-10" />} title={t("noData")} description={t("noResults")} />
            ) : (
              <>
                {/* Mobile & Tablet Stacked High-Contrast Report Cards (< 1024px) */}
                <div data-mobile-card-stack="" className="block lg:hidden print:hidden">
                  {data.map((row, i) => {
                    const prettyLabels: Record<string, string> = {
                      age0_30: "0–30 Days",
                      age31_60: "31–60 Days",
                      age61_90: "61–90 Days",
                      age90Plus: "90+ Days",
                      collected: "Collected",
                      currentDue: "Current Due",
                    };
                    const currencyKeys = new Set([
                      "sales", "revenue", "amount", "due", "currentDue", "collected",
                      "age0_30", "age31_60", "age61_90", "age90Plus", "value", "totalValue",
                      "unitPrice", "openingBalance", "totalBilled", "totalCollected",
                      "avgOrder", "avgTicket", "avgPrice", "balance", "grossDelivered",
                      "returned", "cancelledSales", "netSales", "commissionAmount",
                    ]);
                    const entries = Object.entries(row);
                    const [primaryKey, primaryVal] = entries[0] ?? ["item", "—"];
                    const restEntries = entries.slice(1);
                    const formatCell = (k: string, v: any) =>
                      typeof v === "number" && currencyKeys.has(k) ? formatBDT(v) : String(v ?? "—");
                    return (
                      <div key={i} className="space-y-2.5">
                        <div className="flex items-start justify-between gap-2 pb-2 border-b border-border/50">
                          <div className="min-w-0 flex-1">
                            <span className="text-[10px] uppercase tracking-wide text-muted-foreground block">
                              {prettyLabels[primaryKey] || primaryKey.replace(/([A-Z])/g, " $1")}
                            </span>
                            <p className="text-sm font-bold text-foreground break-words">
                              {formatCell(primaryKey, primaryVal)}
                            </p>
                          </div>
                          <span className="text-[10px] font-mono text-muted-foreground bg-muted/70 px-2 py-0.5 rounded-md shrink-0">
                            #{i + 1}
                          </span>
                        </div>
                        <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                          {restEntries.map(([k, v]: any) => {
                            const isMoney = typeof v === "number" && currencyKeys.has(k);
                            return (
                              <div key={k} className="min-w-0">
                                <span className="text-[10px] capitalize text-muted-foreground block truncate">
                                  {prettyLabels[k] || k.replace(/([A-Z])/g, " $1")}
                                </span>
                                <span
                                  className={`block break-words mt-0.5 ${
                                    isMoney ? "font-mono font-bold text-foreground" : "font-medium text-foreground"
                                  }`}
                                >
                                  {formatCell(k, v)}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Desktop Table (>= 1024px & print) */}
                <div className="hidden lg:block print:block">
                  <Table className="min-w-[640px]" containerClassName="max-h-[calc(100vh-300px)]">
                    <TableHeader>
                      <TableRow className="hover:bg-transparent">
                        {Object.keys(data[0]).map((k, colIdx) => {
                          const prettyLabels: Record<string, string> = {
                            age0_30: "0–30 Days",
                            age31_60: "31–60 Days",
                            age61_90: "61–90 Days",
                            age90Plus: "90+ Days",
                            collected: "Collected",
                            currentDue: "Current Due",
                          };
                          return (
                            <TableHead
                              key={k}
                              className={`capitalize whitespace-nowrap ${
                                colIdx === 0
                                  ? "sticky left-0 top-0 z-30 bg-card/95 dark:bg-slate-900/95 shadow-[4px_0_8px_-3px_rgba(15,23,42,0.08)]"
                                  : ""
                              }`}
                            >
                              {prettyLabels[k] || k.replace(/([A-Z])/g, " $1")}
                            </TableHead>
                          );
                        })}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.map((row, i) => (
                        <TableRow key={i}>
                          {Object.entries(row).map(([k, v]: any, colIdx) => (
                            <TableCell
                              key={k}
                              className={`text-sm whitespace-nowrap ${
                                colIdx === 0
                                  ? "sticky left-0 z-10 bg-card/95 dark:bg-slate-900/95 font-medium shadow-[4px_0_8px_-3px_rgba(15,23,42,0.06)]"
                                  : ""
                              }`}
                            >
                              {typeof v === "number" &&
                              (k === "sales" ||
                                k === "revenue" ||
                                k === "amount" ||
                                k === "due" ||
                                k === "currentDue" ||
                                k === "collected" ||
                                k === "age0_30" ||
                                k === "age31_60" ||
                                k === "age61_90" ||
                                k === "age90Plus" ||
                                k === "value" ||
                                k === "totalValue" ||
                                k === "unitPrice" ||
                                k === "openingBalance" ||
                                k === "totalBilled" ||
                                k === "totalCollected" ||
                                k === "avgOrder" ||
                                k === "avgTicket" ||
                                k === "avgPrice" ||
                                k === "balance" ||
                                k === "grossDelivered" ||
                                k === "returned" ||
                                k === "cancelledSales" ||
                                k === "netSales" ||
                                k === "commissionAmount")
                                ? formatBDT(v)
                                : String(v ?? "—")}
                            </TableCell>
                          ))}
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
