import { useState, useEffect, useMemo, useCallback } from "react";
import { useI18n } from "@/lib/i18n";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatBDT, toBnDigit, getDhakaDateKey, getDhakaTodayDateKey, shiftDateKey } from "@/lib/utils";
import {
  TrendingUp, TrendingDown, DollarSign, AlertTriangle,
  Users, ArrowUpRight, RefreshCw, ShoppingCart, Wallet,
  Truck, Warehouse, MapPin, BookOpen,
  Package, Calendar, Clock, CheckCircle2, Eye, EyeOff, Plus,
} from "lucide-react";
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, PieChart, Pie, Cell, Legend,
} from "recharts";
import { useRouter } from "@/router";
import { AIInsightsWidget } from "@/components/AIInsightsWidget";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { useDashboardData } from "@/hooks/useDashboardData";
import {
  r2,
  deduplicateCollections,
  deduplicateOrders,
  deduplicateOrderItems,
  calculateCustomerDues,
  getDeletedIds,
  STORAGE_KEYS,
  isExcludedOrderStatus,
} from "@/utils/localStore";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
import { filterActiveProducts, needsStockReplenishment } from "@/utils/productUtils";

interface KpiData {
  todaySales: number;
  todayCollection: number;
  todayCollectionCount: number;
  monthSales: number;
  totalRevenue: number;
  collection: number;
  totalCollections: number;
  outstandingDue: number;
  totalCustomers: number;
  activeCustomers: number;
  inactiveCustomers: number;
  lowStockCount: number;
}

interface KpiTrends {
  todaySales: number | null;
  todayCollection: number | null;
  monthSales: number | null;
  collection: number | null;
  outstandingDue: number | null;
  totalCustomers: number | null;
  activeCustomers: number | null;
}

const EMPTY_KPI: KpiData = {
  todaySales: 0,
  todayCollection: 0,
  todayCollectionCount: 0,
  monthSales: 0,
  totalRevenue: 0,
  collection: 0,
  totalCollections: 0,
  outstandingDue: 0,
  totalCustomers: 0,
  activeCustomers: 0,
  inactiveCustomers: 0,
  lowStockCount: 0,
};

const EMPTY_TRENDS: KpiTrends = {
  todaySales: null,
  todayCollection: null,
  monthSales: null,
  collection: null,
  outstandingDue: null,
  totalCustomers: null,
  activeCustomers: null,
};

const STATUS_COLORS: Record<string, string> = {
  Draft: "#94a3b8",
  Pending: "#f59e0b",
  Approved: "#3b82f6",
  Delivered: "#10b981",
  Cancelled: "#ef4444",
};

const CHART_TOOLTIP_STYLE = {
  background: "hsl(var(--card))",
  border: "1px solid hsl(var(--border))",
  borderRadius: 8,
  fontSize: 12,
} as const;

function calcGrowth(current: number, previous: number): number | null {
  if (!Number.isFinite(previous) || previous === 0) {
    return Number.isFinite(current) && current > 0 ? 100 : null;
  }
  if (!Number.isFinite(current)) return null;
  return ((current - previous) / Math.abs(previous)) * 100;
}

function formatTrend(val: number | null): string {
  if (val === null) return "—";
  const sign = val >= 0 ? "+" : "";
  return `${sign}${val.toFixed(1)}%`;
}

function WidgetErrorCard({
  title,
  onRetry,
  lang,
}: {
  title: string;
  onRetry: () => void;
  lang: string;
}) {
  return (
    <Card className="border-amber-200/80 dark:border-amber-800/60">
      <CardContent className="flex flex-col items-center justify-center gap-2.5 py-8 text-center">
        <AlertTriangle className="h-6 w-6 text-amber-500" />
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="text-xs text-muted-foreground max-w-xs">
          {lang === "bn"
            ? "এই অংশটি লোড করতে সমস্যা হয়েছে। পুনরায় চেষ্টা করুন।"
            : "Unable to display this widget right now. Please try refreshing."}
        </p>
        <Button variant="outline" size="sm" onClick={onRetry} className="h-7 text-xs gap-1.5 mt-1">
          <RefreshCw className="h-3 w-3" />
          {lang === "bn" ? "পুনরায় চেষ্টা" : "Retry"}
        </Button>
      </CardContent>
    </Card>
  );
}

// ─── Skeleton loader for KPI cards ───────────────────────────────────────────
function KpiSkeleton() {
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7">
      {Array.from({ length: 7 }).map((_, i) => (
        <Card key={i} className="overflow-hidden min-w-0">
          <CardContent className="p-3.5 space-y-2.5">
            <div className="flex items-start justify-between">
              <div className="h-8 w-8 rounded-xl bg-muted/70 animate-pulse" />
              <div className="h-5 w-11 rounded-full bg-muted/70 animate-pulse" />
            </div>
            <div className="h-3 w-20 rounded bg-muted/70 animate-pulse mt-2" />
            <div className="h-5 w-20 rounded bg-muted/70 animate-pulse" />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

export function DashboardPage() {
  const { t, lang } = useI18n();
  const { profile, user } = useAuth();
  const { isFinancialAuditor } = resolveVerifiedRole(profile, user);
  const { navigate } = useRouter();
  const [mobileTab, setMobileTab] = useState<"dashboard" | "timeline">("dashboard");
  const [hideBalances, setHideBalances] = useState<boolean>(false);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 1024 : false,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mql = window.matchMedia("(max-width: 1023px)");
    const updateViewport = () => setIsMobileViewport(mql.matches || window.innerWidth < 1024);
    updateViewport();
    mql.addEventListener?.("change", updateViewport);
    window.addEventListener("resize", updateViewport);
    return () => {
      mql.removeEventListener?.("change", updateViewport);
      window.removeEventListener("resize", updateViewport);
    };
  }, []);

  const {
    orders,
    collections,
    customers,
    products,
    prevMetrics,
    loading,
    refreshing,
    lastSynced,
    connectionIssue,
    isFallbackData,
    refresh,
  } = useDashboardData(lang === "bn" ? "bn" : "en");

  // Single-pass memoized order deduplication shared across KPIs, 7-day trend, top products, recent orders & status pie
  const dedupedAllOrders = useMemo(
    () => deduplicateOrders(orders, { excludeDrafts: false, excludeCancelled: false }),
    [orders],
  );
  const dedupedValidOrders = useMemo(
    () => dedupedAllOrders.filter((o) => !isExcludedOrderStatus(o.status)),
    [dedupedAllOrders],
  );

  // ── High-Performance KPI & Growth calculations (Single-Pass, Safe Fallback) ──
  const { kpi, trends } = useMemo(() => {
    try {
      // CALC-18: Canonical Asia/Dhaka (+06:00) date boundaries so midnight–6 AM entries never shift days
      const todayStr = getDhakaTodayDateKey();
      const yesterdayStr = shiftDateKey(todayStr, -1);
      const [todayYr, todayMo] = todayStr.split("-").map(Number);
      const currentMonthPrefix = `${todayYr}-${String(todayMo).padStart(2, "0")}`;
      const prevMoYr = todayMo === 1 ? todayYr - 1 : todayYr;
      const prevMoNum = todayMo === 1 ? 12 : todayMo - 1;
      const prevMonthPrefix = `${prevMoYr}-${String(prevMoNum).padStart(2, "0")}`;

      const validOrders = dedupedValidOrders;

      let todaySales = 0;
      let yesterdaySales = 0;
      let monthSales = 0;
      let prevMonthSales = 0;
      let totalRevenue = 0;

      for (let i = 0; i < validOrders.length; i++) {
        const o = validOrders[i];
        const amt = Number(o.total_amount || 0);
        totalRevenue += amt;
        const dStr = getDhakaDateKey(o.order_date || o.created_at);
        if (dStr === todayStr) todaySales += amt;
        else if (dStr === yesterdayStr) yesterdaySales += amt;
        if (dStr.startsWith(currentMonthPrefix)) monthSales += amt;
        else if (dStr.startsWith(prevMonthPrefix)) prevMonthSales += amt;
      }
      todaySales = r2(todaySales);
      yesterdaySales = r2(yesterdaySales);
      monthSales = r2(monthSales);
      prevMonthSales = r2(prevMonthSales);
      totalRevenue = r2(totalRevenue);

      const uniqueCollections = deduplicateCollections(collections);
      let todayCollection = 0;
      let todayCollectionCount = 0;
      let yesterdayCollection = 0;
      let monthCollections = 0;
      let totalCollections = 0;
      let calculatedPrevMonthCollections = 0;

      for (let i = 0; i < uniqueCollections.length; i++) {
        const c = uniqueCollections[i];
        const amt = Number(c.amount || 0);
        totalCollections += amt;
        const cDate = getDhakaDateKey(c.collection_date || (c as any).date || c.created_at || (c as any).timestamp);
        if (cDate === todayStr) {
          todayCollection += amt;
          todayCollectionCount++;
        } else if (cDate === yesterdayStr) {
          yesterdayCollection += amt;
        }
        if (cDate.startsWith(currentMonthPrefix)) monthCollections += amt;
        else if (cDate.startsWith(prevMonthPrefix)) calculatedPrevMonthCollections += amt;
      }
      todayCollection = r2(todayCollection);
      yesterdayCollection = r2(yesterdayCollection);
      monthCollections = r2(monthCollections);
      totalCollections = r2(totalCollections);
      const collection = monthCollections;

      const prevMonthCollections =
        prevMetrics.prevCollection || r2(calculatedPrevMonthCollections);

      const { totalDue: outstandingDue } = calculateCustomerDues(customers, orders, uniqueCollections);

      let activeCount = 0;
      let inactiveCount = 0;
      const custList = Array.isArray(customers) ? customers : [];
      for (let i = 0; i < custList.length; i++) {
        const c = custList[i];
        if (!c) continue;
        if ((c.status === "Active" || !c.status) && c.status !== "Inactive" && c.is_active !== false) {
          activeCount++;
        } else {
          inactiveCount++;
        }
      }
      const totalCustomers = custList.length;

      // Include BOTH low-stock and out-of-stock active products in replenishment alert KPI
      let lowStockCount = 0;
      const activeProducts = filterActiveProducts(products, getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS));
      for (let i = 0; i < activeProducts.length; i++) {
        if (needsStockReplenishment(activeProducts[i])) {
          lowStockCount++;
        }
      }

      const k: KpiData = {
        todaySales, todayCollection, todayCollectionCount, monthSales, totalRevenue, collection, totalCollections,
        outstandingDue, totalCustomers, activeCustomers: activeCount,
        inactiveCustomers: inactiveCount, lowStockCount,
      };

      const tr: KpiTrends = {
        todaySales: calcGrowth(todaySales, yesterdaySales),
        todayCollection: calcGrowth(todayCollection, yesterdayCollection),
        monthSales: calcGrowth(monthSales, prevMonthSales),
        collection: calcGrowth(collection, prevMonthCollections),
        outstandingDue: calcGrowth(outstandingDue, prevMetrics.prevDue),
        totalCustomers: calcGrowth(totalCustomers, prevMetrics.prevCustCount),
        activeCustomers: calcGrowth(activeCount, prevMetrics.prevCustCount),
      };

      return { kpi: k, trends: tr };
    } catch (err) {
      console.warn("[Dashboard] KPI calculation fallback triggered:", err);
      return { kpi: EMPTY_KPI, trends: EMPTY_TRENDS };
    }
  }, [orders, dedupedValidOrders, collections, customers, products, prevMetrics]);

  // ── 7-day Sales Trend (Asia/Dhaka +06:00 calendar days, deduplicated orders - CALC-18 & CALC-19) ──
  const trend = useMemo(() => {
    const todayKey = getDhakaTodayDateKey();
    const dayKeys: string[] = [];
    const days: { date: string; sales: number }[] = [];
    for (let i = 6; i >= 0; i--) {
      const key = shiftDateKey(todayKey, -i);
      dayKeys.push(key);
      const d = new Date(`${key}T12:00:00+06:00`);
      const label = d.toLocaleDateString(lang === "bn" ? "bn-BD" : "en", {
        timeZone: "Asia/Dhaka",
        weekday: "short",
      });
      days.push({ date: label, sales: 0 });
    }

    const dedupedValid = dedupedValidOrders;
    if (dedupedValid.length === 0) return days;

    try {
      const idxByKey = new Map(dayKeys.map((k, idx) => [k, idx]));
      for (let i = 0; i < dedupedValid.length; i++) {
        const o = dedupedValid[i];
        const dKey = getDhakaDateKey(o.order_date || o.created_at);
        const idx = idxByKey.get(dKey);
        if (idx !== undefined) {
          days[idx].sales = r2(days[idx].sales + Number(o.total_amount || 0));
        }
      }
    } catch (err) {
      console.warn("[Dashboard] Sales trend calculation fallback triggered:", err);
    }

    return days;
  }, [dedupedValidOrders, lang]);

  // ── Top 5 Products (Deduplicated Orders, O(1) Catalog Map - CALC-19) ───────
  const topProducts = useMemo(() => {
    const dedupedValid = dedupedValidOrders;
    if (dedupedValid.length === 0) return [];

    try {
      const productMap = new Map<string, any>();
      if (Array.isArray(products)) {
        for (let i = 0; i < products.length; i++) {
          const p = products[i];
          if (p?.id) productMap.set(String(p.id), p);
        }
      }
      const deletedProdIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
      const salesMap = new Map<string, { id: string; name: string; category: string; soldQty: number; totalSales: number }>();

      for (let i = 0; i < dedupedValid.length; i++) {
        const o = dedupedValid[i];
        const rawItems = o.order_items || o.items;
        if (!Array.isArray(rawItems)) continue;
        const items = deduplicateOrderItems(rawItems);

        for (let j = 0; j < items.length; j++) {
          const it = items[j];
          if (!it) continue;
          const prodId = it.product_id ? String(it.product_id) : "";
          if (prodId && deletedProdIds.has(prodId)) continue;

          const matchedProd = prodId ? productMap.get(prodId) : null;
          const name = it.product_name || it.product?.name || matchedProd?.name || (prodId ? "Product" : "[Deleted Product]");
          const key = prodId || name;
          const qty = Number(it.quantity || 0);
          const unitPrice = Number(it.unit_price || matchedProd?.unit_price || 0);
          const revenue = Number(it.subtotal ?? it.total_price ?? qty * unitPrice) || 0;
          const rawCategory = matchedProd?.category || it.product?.category;
          const category =
            typeof rawCategory === "object"
              ? rawCategory?.name || "General"
              : rawCategory || matchedProd?.category_name || "General";

          const existing = salesMap.get(key);
          if (existing) {
            existing.soldQty += qty;
            existing.totalSales = r2(existing.totalSales + revenue);
          } else {
            salesMap.set(key, { id: key, name, category, soldQty: qty, totalSales: r2(revenue) });
          }
        }
      }

      return Array.from(salesMap.values())
        .filter((p) => p.soldQty > 0 || p.totalSales > 0)
        .sort((a, b) => b.totalSales - a.totalSales)
        .slice(0, 5);
    } catch (err) {
      console.warn("[Dashboard] Top products fallback triggered:", err);
      return [];
    }
  }, [dedupedValidOrders, products]);

  // ── Recent Orders (Deduplicated, excluding Cancelled / Rejected) ──────────
  const recentOrders = useMemo(() => {
    const deduped = dedupedAllOrders.filter((o) => {
      const st = String(o.status || "").trim().toLowerCase();
      return st !== "cancelled" && st !== "canceled" && st !== "rejected" && st !== "void" && st !== "voided";
    });
    if (deduped.length === 0) return [];
    try {
      return [...deduped]
        .sort(
          (a: any, b: any) =>
            (new Date(b.order_date || b.created_at || 0).getTime() || 0) -
            (new Date(a.order_date || a.created_at || 0).getTime() || 0),
        )
        .slice(0, 5);
    } catch {
      return [];
    }
  }, [dedupedAllOrders]);

  // ── Sales by Status (Deduplicated, excluding Cancelled / Rejected / Draft) ─
  const salesByStatus = useMemo(() => {
    const deduped = dedupedValidOrders;
    if (deduped.length === 0) return [];
    try {
      const statusMap: Record<string, number> = {};
      for (let i = 0; i < deduped.length; i++) {
        const o = deduped[i];
        if (!o || !o.status) continue;
        const amt = Number(o.total_amount || 0);
        if (amt <= 0) continue;
        statusMap[o.status] = r2((statusMap[o.status] ?? 0) + amt);
      }
      return Object.entries(statusMap).map(([name, value]) => ({ name, value }));
    } catch {
      return [];
    }
  }, [dedupedValidOrders]);

  // ── KPI Card definitions ────────────────────────────────────────────────────
  const kpiCards = useMemo(
    () => [
      {
        label: t("todaysSales"), value: formatBDT(kpi.todaySales, lang),
        icon: DollarSign, color: "text-sky-600", bg: "bg-sky-50 dark:bg-sky-950/30",
        trend: formatTrend(trends.todaySales), up: (trends.todaySales ?? 0) >= 0, route: "orders",
      },
      {
        label: t("todaysCollection") || (lang === "bn" ? "আজকের কালেকশন" : "Today's Collection"),
        subtitle:
          lang === "bn"
            ? `আজ ${toBnDigit(kpi.todayCollectionCount)}টি রিসিট`
            : `${kpi.todayCollectionCount} ${kpi.todayCollectionCount === 1 ? "receipt" : "receipts"} today`,
        value: formatBDT(kpi.todayCollection, lang),
        icon: Wallet, color: "text-teal-600", bg: "bg-teal-50 dark:bg-teal-950/30",
        trend: formatTrend(trends.todayCollection), up: (trends.todayCollection ?? 0) >= 0, route: "accounts",
      },
      {
        label: t("monthlySales"), value: formatBDT(kpi.monthSales, lang),
        icon: TrendingUp, color: "text-blue-600", bg: "bg-blue-50 dark:bg-blue-950/30",
        trend: formatTrend(trends.monthSales), up: (trends.monthSales ?? 0) >= 0, route: "orders",
      },
      {
        label: t("monthlyCollection") || (lang === "bn" ? "চলতি মাসের কালেকশন" : "Current Month Collection"),
        subtitle: lang === "bn" ? `সর্বমোট: ${formatBDT(kpi.totalCollections)}` : `Lifetime: ${formatBDT(kpi.totalCollections)}`,
        value: formatBDT(kpi.collection),
        icon: DollarSign, color: "text-emerald-600", bg: "bg-emerald-50 dark:bg-emerald-950/30",
        trend: formatTrend(trends.collection), up: (trends.collection ?? 0) >= 0, route: "accounts",
      },
      {
        label: t("outstandingDue"), value: formatBDT(kpi.outstandingDue),
        icon: TrendingDown, color: "text-amber-600", bg: "bg-amber-50 dark:bg-amber-950/30",
        trend: formatTrend(trends.outstandingDue), up: (trends.outstandingDue ?? 0) < 0, route: "accounts",
      },
      {
        label: t("totalCustomers") || "Total Customers",
        value: String(kpi.totalCustomers),
        icon: Users, color: "text-violet-600", bg: "bg-violet-50 dark:bg-violet-950/30",
        trend: formatTrend(trends.totalCustomers), up: (trends.totalCustomers ?? 0) >= 0, route: "customers",
        breakdown: { active: kpi.activeCustomers, inactive: kpi.inactiveCustomers },
      },
      {
        label: t("lowStockProducts"), value: String(kpi.lowStockCount),
        icon: AlertTriangle, color: "text-rose-600", bg: "bg-rose-50 dark:bg-rose-950/30",
        trend: kpi.lowStockCount > 0 ? "Alert" : "OK", up: false, route: "inventory",
      },
    ],
    [kpi, trends, t, lang]
  );

  const formatXAxisTick = useCallback(
    (v: unknown) => (lang === "bn" ? toBnDigit(String(v ?? "")) : String(v ?? "")),
    [lang],
  );

  const formatYAxisTick = useCallback(
    (v: unknown) => {
      const rawK = `${(Number(v || 0) / 1000).toFixed(0)}k`;
      return lang === "bn" ? toBnDigit(rawK) : rawK;
    },
    [lang],
  );

  const formatAreaTooltip = useCallback(
    (v: number | string | ReadonlyArray<number | string> | undefined): [string, string] => [
      formatBDT(Number(Array.isArray(v) ? v[0] : (v ?? 0)) || 0, lang),
      t("totalSales"),
    ],
    [lang, t],
  );

  const formatPieTooltip = useCallback(
    (v: number | string | ReadonlyArray<number | string> | undefined) =>
      formatBDT(Number(Array.isArray(v) ? v[0] : (v ?? 0)) || 0, lang),
    [lang],
  );

  // ── 9-Tile Mobile/Tablet Corporate 3-Column Utility Grid (3x3 — Strictly < 1024px Only) ──
  const mobileUtilityModules = useMemo(
    () => [
      {
        key: "order-entry",
        label: lang === "bn" ? "অর্ডার এন্ট্রি" : "Order Entry",
        sub: lang === "bn" ? "+ নতুন ইনভয়েস" : "+ New Invoice",
        icon: ShoppingCart,
        iconStyle: "bg-sky-500/12 text-sky-600 dark:bg-sky-500/15 dark:text-sky-300 border-sky-500/20",
        onClick: () => navigate("orders/create"),
      },
      {
        key: "cash-collection",
        label: lang === "bn" ? "কালেকশন" : "Collections",
        sub: lang === "bn" ? "নগদ ও বকেয়া" : "Receive Due",
        icon: Wallet,
        iconStyle: "bg-teal-700/10 text-teal-800 dark:bg-teal-500/15 dark:text-teal-300 border-teal-700/20",
        onClick: () => navigate("accounts"),
      },
      {
        key: "products-stock",
        label: lang === "bn" ? "পণ্য ও স্টক" : "Products",
        sub: lang === "bn" ? "দর ও ক্যাটালগ" : "SKU & Prices",
        icon: Package,
        iconStyle: "bg-blue-700/10 text-blue-800 dark:bg-blue-500/15 dark:text-blue-300 border-blue-700/20",
        onClick: () => navigate("products"),
      },
      {
        key: "crm-dealers",
        label: lang === "bn" ? "CRM ডিলার" : "CRM Dealers",
        sub: lang === "bn" ? "দোকান তালিকা" : "Outlets & Due",
        icon: Users,
        iconStyle: "bg-indigo-700/10 text-indigo-800 dark:bg-indigo-500/15 dark:text-indigo-300 border-indigo-700/20",
        onClick: () => navigate("customers"),
      },
      {
        key: "warehouse-inv",
        label: lang === "bn" ? "গোডাউন মজুদ" : "Warehouse",
        sub: lang === "bn" ? "লাইভ ইনভেন্টরি" : "Stock Status",
        icon: Warehouse,
        iconStyle: "bg-sky-700/10 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300 border-sky-700/20",
        onClick: () => navigate("inventory"),
      },
      {
        key: "field-visit",
        label: lang === "bn" ? "ফিল্ড ভিজিট" : "Field Visit",
        sub: lang === "bn" ? "ভিজিট ও পিন" : "SFA & PIN",
        icon: MapPin,
        iconStyle: "bg-emerald-700/10 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300 border-emerald-700/20",
        onClick: () => navigate("sfa"),
      },
      {
        key: "time-table",
        label: lang === "bn" ? "রুট টাইমটেবিল" : "Time Table",
        sub: lang === "bn" ? "সাপ্তাহিক রুট" : "Route Plan",
        icon: Calendar,
        iconStyle: "bg-slate-700/10 text-slate-800 dark:bg-slate-500/15 dark:text-slate-300 border-slate-700/20",
        onClick: () => navigate("sfa"),
      },
      ...(isFinancialAuditor
        ? [
            {
              key: "purchase-chalan",
              label: lang === "bn" ? "পারচেজ চালান" : "Procurement",
              sub: lang === "bn" ? "ফ্যাক্টরি চালান" : "Chalan & Ledger",
              icon: Truck,
              iconStyle: "bg-cyan-700/10 text-cyan-800 dark:bg-cyan-500/15 dark:text-cyan-300 border-cyan-700/20",
              onClick: () => navigate("procurement"),
            },
          ]
        : []),
      {
        key: "info-desk",
        label: lang === "bn" ? "Info Desk গাইড" : "Info Desk",
        sub: lang === "bn" ? "সচিত্র ম্যানুয়াল" : "User Manual",
        icon: BookOpen,
        iconStyle: "bg-blue-900/10 text-blue-900 dark:bg-blue-400/15 dark:text-blue-300 border-blue-900/20",
        onClick: () => navigate("manual"),
      },
    ],
    [lang, navigate, isFinancialAuditor],
  );

  // ── Render ─────────────────────────────────────────────────────────────────
  // Strict Responsive Separation: Mobile/Tablet (<1024px) renders ONLY the cohesive Card-View shell;
  // Desktop (>=1024px) renders ONLY the wide enterprise dashboard (KPIs, AI Insights, Full Charts & Wide Lists).
  if (isMobileViewport) {
    return (
      <div className="mobile-only-dashboard-shell lg:hidden max-w-2xl mx-auto space-y-4">
        {/* 1. Unified Apple Liquid Glass Overview Card & Segmented Toggle Tabs (matches PC dashboard) */}
        {(connectionIssue || isFallbackData) && (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-300/80 dark:border-amber-700/70 bg-amber-50/90 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span className="truncate">
                {connectionIssue
                  ? lang === "bn"
                    ? connectionIssue.messageBn || connectionIssue.message
                    : connectionIssue.message
                  : lang === "bn"
                    ? "ক্লাউড সিন্ক সাময়িকভাবে অপ্রাপ্য — ক্যাশড ডাটা দেখানো হচ্ছে"
                    : "Cloud sync temporarily unavailable — showing cached snapshot"}
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshing}
              onClick={() => void refresh(true)}
              className="h-7 px-2.5 text-[11px] shrink-0 border-amber-400/70 bg-white/80 dark:bg-slate-900/60"
            >
              {lang === "bn" ? "পুনরায় চেষ্টা" : "Retry"}
            </Button>
          </div>
        )}
        {/* 1. Fintech Hero Balance & Operations Summary Card (Stitch MobileDashboard + bKash/Nagad F-pattern) */}
        <Card className="p-4 space-y-3.5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm">
          {/* Top Row: Live Status Pill + Privacy Eye Toggle + Sync Pill */}
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <Badge
                variant="outline"
                className="text-[11px] font-semibold border-emerald-500/25 text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 rounded-full px-2.5 py-1"
              >
                <span className="h-2 w-2 rounded-full bg-emerald-500 mr-1.5 animate-pulse" />
                {lang === "bn" ? "লাইভ ইআরপি" : "Enterprise Live"}
              </Badge>
              {lastSynced && (
                <p className="text-[11px] text-muted-foreground mt-1">
                  {lang === "bn" ? "আপডেট: " : "Synced: "}
                  {lastSynced.toLocaleTimeString(lang === "bn" ? "bn-BD" : "en", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </p>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setHideBalances((prev) => !prev)}
                aria-label={hideBalances ? "Show balances" : "Hide balances"}
                title={hideBalances ? (lang === "bn" ? "টাকার পরিমাণ দেখুন" : "Show amounts") : (lang === "bn" ? "টাকার পরিমাণ লুকান" : "Hide amounts")}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-full bg-slate-50 dark:bg-slate-800/90 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-sky-50 hover:text-sky-700 dark:hover:bg-sky-950/60 dark:hover:text-sky-300 active:scale-95 transition-all"
              >
                {hideBalances ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>

              <button
                type="button"
                onClick={() => void refresh(true)}
                disabled={refreshing}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 rounded-full bg-sky-50 dark:bg-sky-950/60 text-sky-800 dark:text-sky-200 border border-sky-200/80 dark:border-sky-800/70 text-xs font-semibold active:scale-95 transition-all disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
                <span>{refreshing ? (lang === "bn" ? "সিঙ্ক..." : "Sync...") : (lang === "bn" ? "সিঙ্ক" : "Sync")}</span>
              </button>
            </div>
          </div>

          {/* 3-Column Tabular BDT KPI Strip with Hairline Dividers */}
          <div className="grid grid-cols-3 py-2.5 border-y border-slate-200/90 dark:border-slate-800">
            <button
              type="button"
              onClick={() => navigate("orders")}
              className="flex flex-col text-left pr-2 min-w-0 active:opacity-80 transition-opacity"
            >
              <span className="text-[11px] font-medium text-muted-foreground truncate">
                {lang === "bn" ? "আজকের বিক্রি" : "Today's Sales"}
              </span>
              <span className="text-[13px] sm:text-sm font-bold tabular-nums text-foreground mt-1 truncate">
                {hideBalances ? "৳ ••••••" : formatBDT(kpi.todaySales, lang)}
              </span>
            </button>
            <button
              type="button"
              onClick={() => navigate("accounts")}
              className="flex flex-col text-left border-x border-slate-200/90 dark:border-slate-800 px-2.5 min-w-0 active:opacity-80 transition-opacity"
            >
              <span className="text-[11px] font-medium text-muted-foreground truncate">
                {lang === "bn" ? "মাসের আদায়" : "Collection"}
              </span>
              <span className="text-[13px] sm:text-sm font-bold tabular-nums text-emerald-700 dark:text-emerald-400 mt-1 truncate">
                {hideBalances ? "৳ ••••••" : formatBDT(kpi.collection, lang)}
              </span>
            </button>
            <button
              type="button"
              onClick={() => navigate("customers")}
              className="flex flex-col text-left pl-2.5 min-w-0 active:opacity-80 transition-opacity"
            >
              <span className="text-[11px] font-medium text-muted-foreground truncate">
                {lang === "bn" ? "মার্কেট বকেয়া" : "Market Due"}
              </span>
              <span className="text-[13px] sm:text-sm font-bold tabular-nums text-amber-700 dark:text-amber-400 mt-1 truncate">
                {hideBalances ? "৳ ••••••" : formatBDT(kpi.outstandingDue, lang)}
              </span>
            </button>
          </div>

          {/* 2 Thumb-Friendly 48dp Primary Action CTA Pills (bKash/Nagad Core Flow Pattern) */}
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => navigate("orders/create")}
              className="min-h-12 inline-flex items-center justify-center gap-1.5 px-3 rounded-full bg-sky-600 hover:bg-sky-700 dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 text-xs sm:text-sm font-semibold shadow-sm shadow-sky-600/25 active:scale-[0.98] transition-all"
            >
              <Plus className="h-4 w-4 shrink-0" />
              <span className="truncate">{lang === "bn" ? "নতুন অর্ডার" : "New Order"}</span>
            </button>

            <button
              type="button"
              onClick={() => navigate("accounts")}
              className="min-h-12 inline-flex items-center justify-center gap-1.5 px-3 rounded-full bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/50 dark:hover:bg-emerald-950/70 text-emerald-800 dark:text-emerald-300 border border-emerald-500/30 text-xs sm:text-sm font-semibold active:scale-[0.98] transition-all"
            >
              <Wallet className="h-4 w-4 shrink-0" />
              <span className="truncate">{lang === "bn" ? "নগদ কালেকশন" : "Cash Collection"}</span>
            </button>
          </div>
        </Card>

        {/* Segmented Modules / Timeline Pill Switch (44dp touch targets) */}
        <div className="grid grid-cols-2 rounded-full bg-slate-200/75 dark:bg-slate-900/90 p-1 border border-slate-200 dark:border-slate-800">
          <button
            type="button"
            onClick={() => setMobileTab("dashboard")}
            className={`min-h-[40px] rounded-full text-xs font-semibold transition-all ${
              mobileTab === "dashboard"
                ? "bg-sky-600 text-white dark:bg-sky-400 dark:text-slate-950 shadow-xs"
                : "text-slate-600 dark:text-slate-400 hover:text-foreground"
            }`}
          >
            {lang === "bn" ? "মডিউলসমূহ" : "Modules"}
          </button>
          <button
            type="button"
            onClick={() => setMobileTab("timeline")}
            className={`min-h-[40px] rounded-full text-xs font-semibold transition-all ${
              mobileTab === "timeline"
                ? "bg-sky-600 text-white dark:bg-sky-400 dark:text-slate-950 shadow-xs"
                : "text-slate-600 dark:text-slate-400 hover:text-foreground"
            }`}
          >
            {lang === "bn" ? "টাইমলাইন" : "Timeline"}
          </button>
        </div>

        {/* 2A. Mobile Tab 1: 3-Column Rounded Icon Card Grid + Balanced 2-Col KPI Cards */}
        {mobileTab === "dashboard" ? (
          <>
            <Card className="p-3.5 space-y-3 border border-slate-200 dark:border-slate-800">
              <div className="flex items-center justify-between px-0.5">
                <span className="text-xs font-bold text-foreground tracking-wide">
                  {lang === "bn" ? "কর্পোরেট মডিউলসমূহ" : "Enterprise Modules"}
                </span>
                <span className="text-[11px] font-medium text-muted-foreground">
                  {lang === "bn" ? "ট্যাপ করে খুলুন" : "Tap to open"}
                </span>
              </div>

              {/* 3-Column Rounded Icon Grid (grid-cols-3 gap-2.5 sm:gap-3) */}
              <div className="grid grid-cols-3 gap-2.5 sm:gap-3">
                {mobileUtilityModules.map((mod) => {
                  const ModIcon = mod.icon;
                  return (
                    <button
                      key={mod.key}
                      type="button"
                      data-apk-module-tile=""
                      onClick={mod.onClick}
                      className="group flex flex-col items-center justify-center rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-sky-400/50 px-2 py-3 text-center shadow-xs transition-all active:scale-95 focus:outline-none min-w-0"
                    >
                      <div
                        className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border shadow-2xs ${mod.iconStyle}`}
                      >
                        <ModIcon className="h-5 w-5" />
                      </div>
                      <span className="mt-2 text-[11.5px] sm:text-xs font-semibold text-foreground leading-tight text-center break-words line-clamp-2 w-full">
                        {mod.label}
                      </span>
                      <span className="mt-0.5 text-[10px] text-muted-foreground leading-tight text-center break-words line-clamp-2 w-full">
                        {mod.sub}
                      </span>
                    </button>
                  );
                })}
              </div>
            </Card>

            {/* Secondary Balanced 2-Column Mobile KPI Cards */}
            <div className="grid grid-cols-2 gap-2.5">
              {kpiCards.map((card: any, idx: number) => {
                const Icon = card.icon;
                const isLastOdd = kpiCards.length % 2 === 1 && idx === kpiCards.length - 1;
                return (
                  <Card
                    key={card.label}
                    interactive
                    onClick={() => navigate(card.route)}
                    className={`p-3.5 cursor-pointer active:scale-[0.98] min-w-0 overflow-hidden ${isLastOdd ? "col-span-2" : ""}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${card.bg} ring-1 ring-inset ring-black/[0.04] dark:ring-white/[0.08]`}>
                        <Icon className={`h-4 w-4 ${card.color}`} />
                      </div>
                      <Badge variant={card.up ? "success" : "secondary"} className="text-[10px] px-2 py-0.5 rounded-full">
                        {card.trend}
                      </Badge>
                    </div>
                    <p className="text-[11px] font-medium text-muted-foreground mt-2.5 truncate">{card.label}</p>
                    <p className="text-sm sm:text-base font-bold tabular-nums text-foreground mt-0.5 truncate">
                      {hideBalances && String(card.value).includes("৳") ? "৳ ••••••" : card.value}
                    </p>
                  </Card>
                );
              })}
            </div>
          </>
        ) : (
          /* 2B. Mobile Tab 2: Timeline & Card-Based List Modules matching PC Recent Orders */
          <div className="space-y-3.5">
            <Card className="p-3.5 space-y-2.5">
              <div className="flex items-center justify-between border-b border-border/60 pb-2">
                <div className="flex items-center gap-1.5">
                  <Clock className="h-4 w-4 text-primary" />
                  <span className="text-xs font-bold text-foreground">
                    {lang === "bn" ? "সাম্প্রতিক অর্ডার টাইমলাইন" : "Recent Order Activity"}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => navigate("orders")}
                  className="text-[11px] font-semibold text-primary hover:underline"
                >
                  {t("viewAll")} →
                </button>
              </div>

              {recentOrders.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">{t("noData")}</div>
              ) : (
                <div data-mobile-card-stack="">
                  {recentOrders.map((o, idx) => {
                    const statusLabel = String(o?.status || "Pending");
                    const isComplete = statusLabel === "Delivered";
                    return (
                      <div
                        key={o?.id || o?.order_number || idx}
                        onClick={() => navigate("orders")}
                        className="flex items-center justify-between rounded-xl border border-border/80 bg-card hover:border-primary/40 p-3 cursor-pointer transition-colors"
                      >
                        <div className="flex items-start gap-2.5 min-w-0 flex-1">
                          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary mt-0.5">
                            <CheckCircle2 className="h-4 w-4" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="text-xs font-semibold text-foreground truncate">
                              {o?.customer?.name ?? "Retail Outlet"}
                            </p>
                            <p className="text-[10.5px] font-mono text-muted-foreground truncate">
                              {o?.order_number || "—"} • {o?.order_date ? String(o.order_date).slice(0, 10) : "Today"}
                            </p>
                          </div>
                        </div>
                        <div className="text-right ml-2 shrink-0">
                          <p className="text-xs font-bold tabular-nums text-foreground">
                            {formatBDT(Number(o?.total_amount || 0), lang)}
                          </p>
                          <Badge
                            variant={isComplete ? "success" : statusLabel === "Cancelled" ? "destructive" : "secondary"}
                            className="mt-0.5 rounded-md px-2 text-[9.5px]"
                          >
                            {isComplete ? (lang === "bn" ? "Complete" : "Complete") : statusLabel}
                          </Badge>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* =====================================================================
          DESKTOP ENTERPRISE WEB ERP INTERFACE (>= 768px)
         ===================================================================== */}
      {/* 1. Desktop Enterprise Status & Sync Bar (Page title is rendered once in AppLayout header) */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-1">
        <div className="flex flex-wrap items-center gap-2.5">
          <Badge variant="outline" className="text-[11px] font-medium border-emerald-500/40 text-emerald-700 dark:text-emerald-400 bg-emerald-500/10">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 mr-1.5" />
            {lang === "bn" ? "লাইভ ইআরপি" : "Enterprise Live"}
          </Badge>
          {lastSynced && (
            <span className="text-xs text-muted-foreground">
              {lang === "bn" ? "সর্বশেষ আপডেট: " : "Last synced: "}
              {lastSynced.toLocaleTimeString(lang === "bn" ? "bn-BD" : "en", {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={refreshing}
            onClick={() => void refresh(true)}
            className="gap-1.5 text-xs h-8 rounded-lg"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            {refreshing
              ? lang === "bn"
                ? "লোড হচ্ছে..."
                : "Syncing..."
              : lang === "bn"
                ? "রিফ্রেশ"
                : "Refresh"}
          </Button>
        </div>
      </div>

      {/* 2. Desktop Cloud Sync Warning Banner (when displaying cached/fallback snapshot) */}
      {(connectionIssue || isFallbackData) && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-300/80 dark:border-amber-700/70 bg-amber-50/90 dark:bg-amber-950/40 px-3.5 py-2 text-xs text-amber-900 dark:text-amber-200">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span className="truncate">
              {connectionIssue
                ? lang === "bn"
                  ? connectionIssue.messageBn || connectionIssue.message
                  : connectionIssue.message
                : lang === "bn"
                  ? "ক্লাউড ডাটাবেজে সংযোগ সমস্যা — সাম্প্রতিক ক্যাশড ডাটা দেখানো হচ্ছে।"
                  : "Cloud database sync issue detected — displaying cached snapshot until reconnected."}
            </span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={refreshing}
            onClick={() => void refresh(true)}
            className="h-7 px-2.5 text-xs gap-1 shrink-0 border-amber-400/70 bg-white/80 dark:bg-slate-900/60"
          >
            <RefreshCw className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`} />
            {lang === "bn" ? "পুনরায় চেষ্টা" : "Retry"}
          </Button>
        </div>
      )}

      {/* 2. Desktop Enterprise KPI Summary Cards */}
      <ErrorBoundary
        name="Widget:KpiCards"
        fallbackRender={({ resetErrorBoundary }) => (
          <WidgetErrorCard
            title="KPI Summary Unavailable"
            onRetry={() => {
              resetErrorBoundary();
              void refresh(true);
            }}
            lang={lang}
          />
        )}
      >
        {loading ? (
          <KpiSkeleton />
        ) : (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7">
            {kpiCards.map((card: any) => {
              const Icon = card.icon;
              return (
                <Card
                  key={card.label}
                  interactive
                  className="overflow-hidden min-w-0 cursor-pointer flex flex-col justify-between"
                  onClick={() => navigate(card.route)}
                >
                  <CardContent className="p-3.5 flex flex-col justify-between h-full">
                    <div className="min-w-0">
                      <div className="flex items-start justify-between gap-1.5">
                        <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${card.bg} ring-1 ring-inset ring-black/[0.04] dark:ring-white/[0.08]`}>
                          <Icon className={`h-4 w-4 ${card.color}`} />
                        </div>
                        <Badge variant={card.up ? "success" : "secondary"} className="text-[10px] px-1.5 shrink-0">
                          {card.up ? (
                            <ArrowUpRight className="h-2.5 w-2.5 mr-0.5" />
                          ) : (
                            <TrendingDown className="h-2.5 w-2.5 mr-0.5" />
                          )}
                          {card.trend}
                        </Badge>
                      </div>
                      <p className="text-xs font-medium text-muted-foreground mt-2.5 truncate" title={card.label}>{card.label}</p>
                      <p className="text-base font-bold tabular-nums tracking-tight mt-0.5 truncate" title={card.value}>{card.value}</p>
                      {card.subtitle && (
                        <p className="text-[10px] text-muted-foreground/85 mt-0.5 font-medium truncate" title={card.subtitle}>
                          {card.subtitle}
                        </p>
                      )}
                    </div>
                    {card.breakdown && (
                      <div className="flex flex-wrap items-center gap-1 mt-2 pt-1.5 border-t border-border/40 text-[10px] font-semibold">
                        <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 bg-emerald-50/80 dark:bg-emerald-950/50 px-1.5 py-0.5 rounded border border-emerald-200 dark:border-emerald-800">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                          Active: {card.breakdown.active}
                        </span>
                        <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400 bg-amber-50/80 dark:bg-amber-950/50 px-1.5 py-0.5 rounded border border-amber-200 dark:border-amber-800">
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                          Inactive: {card.breakdown.inactive}
                        </span>
                      </div>
                    )}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </ErrorBoundary>

      {/* AI Executive Insights Widget */}
      <ErrorBoundary
        name="Widget:AIInsights"
        fallbackRender={({ resetErrorBoundary }) => (
          <WidgetErrorCard
            title="AI Insights Unavailable"
            onRetry={() => {
              resetErrorBoundary();
              void refresh(true);
            }}
            lang={lang}
          />
        )}
      >
        <AIInsightsWidget
          orders={orders}
          products={products}
          collections={collections}
          customers={customers}
          onSyncCloud={() => refresh(false)}
        />
      </ErrorBoundary>

      {/* Charts row */}
      <div className="grid gap-4 lg:grid-cols-3">
        {/* Sales trend */}
        <ErrorBoundary
          name="Widget:SalesTrendChart"
          fallbackRender={({ resetErrorBoundary }) => (
            <div className="lg:col-span-2">
              <WidgetErrorCard
                title={t("salesTrend") || "Sales Trend"}
                onRetry={() => {
                  resetErrorBoundary();
                  void refresh(true);
                }}
                lang={lang}
              />
            </div>
          )}
        >
          <Card className="lg:col-span-2 min-w-0 min-h-[320px] overflow-hidden">
            <CardHeader className="pb-2">
              <CardTitle className="text-base font-bold">{t("salesTrend")}</CardTitle>
            </CardHeader>
            <CardContent className="min-w-0">
              {loading ? (
                <div className="flex h-[260px] items-center justify-center">
                  <div className="h-40 w-full rounded-lg bg-muted/40 animate-pulse" />
                </div>
              ) : (
                <ResponsiveContainer width="100%" height={260} minWidth={0} debounce={100}>
                  <AreaChart data={trend}>
                    <defs>
                      <linearGradient id="salesGradient" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#0ea5e9" stopOpacity={0.3} />
                        <stop offset="95%" stopColor="#0ea5e9" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                    <XAxis
                      dataKey="date"
                      tick={{ fontSize: 12 }}
                      stroke="hsl(var(--muted-foreground))"
                      tickFormatter={formatXAxisTick}
                    />
                    <YAxis
                      tick={{ fontSize: 11 }}
                      stroke="hsl(var(--muted-foreground))"
                      tickFormatter={formatYAxisTick}
                    />
                    <Tooltip
                      contentStyle={CHART_TOOLTIP_STYLE}
                      formatter={formatAreaTooltip}
                    />
                    <Area type="monotone" dataKey="sales" stroke="#0ea5e9" strokeWidth={2} fill="url(#salesGradient)" isAnimationActive={false} />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </CardContent>
          </Card>
        </ErrorBoundary>

        {/* Sales by status */}
        <ErrorBoundary
          name="Widget:SalesByStatusChart"
          fallbackRender={({ resetErrorBoundary }) => (
            <WidgetErrorCard
              title={t("salesByStatus") || "Sales by Status"}
              onRetry={() => {
                resetErrorBoundary();
                void refresh(true);
              }}
              lang={lang}
            />
          )}
        >
          <Card className="min-w-0 min-h-[320px] overflow-hidden">
            <CardHeader className="pb-2">
              <CardTitle className="text-base font-bold">{t("salesByStatus")}</CardTitle>
            </CardHeader>
            <CardContent className="min-w-0">
              {loading ? (
                <div className="flex h-[260px] items-center justify-center">
                  <div className="h-40 w-40 rounded-full bg-muted/40 animate-pulse" />
                </div>
              ) : salesByStatus.length === 0 ? (
                <div className="flex h-[260px] items-center justify-center text-sm text-muted-foreground">{t("noData")}</div>
              ) : (
                <ResponsiveContainer width="100%" height={260} minWidth={0} debounce={100}>
                  <PieChart>
                    <Pie data={salesByStatus} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={50} outerRadius={80} paddingAngle={2} isAnimationActive={false}>
                      {salesByStatus.map((entry) => (
                        <Cell key={entry.name} fill={STATUS_COLORS[entry.name] ?? "#94a3b8"} />
                      ))}
                    </Pie>
                    <Tooltip formatter={formatPieTooltip} contentStyle={CHART_TOOLTIP_STYLE} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                  </PieChart>
                </ResponsiveContainer>
              )}
            </CardContent>
          </Card>
        </ErrorBoundary>
      </div>

      {/* Bottom row */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* Top products */}
        <ErrorBoundary
          name="Widget:TopProducts"
          fallbackRender={({ resetErrorBoundary }) => (
            <WidgetErrorCard
              title={t("topSellingProducts") || "Top Products"}
              onRetry={() => {
                resetErrorBoundary();
                void refresh(true);
              }}
              lang={lang}
            />
          )}
        >
          <Card className="overflow-hidden">
            <CardHeader className="pb-2 flex flex-row items-center justify-between">
              <CardTitle className="text-base font-bold">{t("topSellingProducts")}</CardTitle>
              <Badge variant="outline" className="rounded-md px-2 text-[11px] font-medium text-muted-foreground">Top 5</Badge>
            </CardHeader>
            <CardContent>
              {loading ? (
                <div className="space-y-2 py-2">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="h-12 w-full rounded-lg bg-muted/40 animate-pulse" />
                  ))}
                </div>
              ) : topProducts.length === 0 ? (
                <div className="flex h-[220px] items-center justify-center text-sm text-muted-foreground">{t("noData")}</div>
              ) : (
                <div className="space-y-2">
                  {topProducts.map((p, idx) => (
                    <div key={p.id || p.name} className="flex items-center justify-between rounded-xl border border-white/70 dark:border-white/10 bg-white/35 dark:bg-white/[0.04] p-3 hover:bg-white/60 dark:hover:bg-white/[0.08] transition-colors">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-xs font-bold text-primary">
                          {idx + 1}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-semibold truncate text-foreground" title={p.name}>{p.name}</p>
                          <p className="text-xs text-muted-foreground truncate">{p.category}</p>
                        </div>
                      </div>
                      <div className="text-right ml-3 shrink-0">
                        <p className="text-sm font-bold text-foreground">{formatBDT(p.totalSales)}</p>
                        <p className="text-xs text-muted-foreground">{p.soldQty} pcs sold</p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </ErrorBoundary>

        {/* Recent orders */}
        <ErrorBoundary
          name="Widget:RecentOrders"
          fallbackRender={({ resetErrorBoundary }) => (
            <WidgetErrorCard
              title={t("recentOrders") || "Recent Orders"}
              onRetry={() => {
                resetErrorBoundary();
                void refresh(true);
              }}
              lang={lang}
            />
          )}
        >
          <Card className="overflow-hidden">
            <CardHeader className="pb-2 flex flex-row items-center justify-between">
              <CardTitle className="text-base font-bold">{t("recentOrders")}</CardTitle>
              <Button variant="ghost" size="sm" onClick={() => navigate("orders")} className="rounded-md text-xs gap-1">
                {t("viewAll")} <ArrowUpRight className="h-3.5 w-3.5" />
              </Button>
            </CardHeader>
            <CardContent>
              {loading ? (
                <div className="space-y-2 py-2">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="h-12 w-full rounded-lg bg-muted/40 animate-pulse" />
                  ))}
                </div>
              ) : recentOrders.length === 0 ? (
                <div className="flex h-[220px] items-center justify-center text-sm text-muted-foreground">{t("noData")}</div>
              ) : (
                <div className="space-y-2">
                  {recentOrders.map((o, idx) => {
                    const statusLabel = String(o?.status || "Pending");
                    return (
                      <div key={o?.id || o?.order_number || idx} className="flex items-center justify-between rounded-xl border border-white/70 dark:border-white/10 bg-white/35 dark:bg-white/[0.04] p-3 hover:bg-white/60 dark:hover:bg-white/[0.08] transition-colors">
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-semibold truncate">{o?.order_number || "—"}</p>
                          <p className="text-xs text-muted-foreground truncate">{o?.customer?.name ?? "—"}</p>
                        </div>
                        <div className="text-right ml-2 shrink-0">
                          <p className="text-sm font-bold">{formatBDT(Number(o?.total_amount || 0))}</p>
                          <Badge
                            variant={statusLabel === "Delivered" ? "success" : statusLabel === "Cancelled" ? "destructive" : "secondary"}
                            className="rounded-md px-2 text-[10px]"
                          >
                            {t(statusLabel.toLowerCase()) || statusLabel}
                          </Badge>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </ErrorBoundary>
      </div>
    </div>
  );
}
