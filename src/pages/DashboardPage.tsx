import { useState, useEffect, useMemo, useCallback } from "react";
import { useI18n } from "@/lib/i18n";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatBDT, toBnDigit, getDhakaDateKey, getDhakaTodayDateKey, shiftDateKey } from "@/lib/utils";
import {
  TrendingUp, TrendingDown, DollarSign, AlertTriangle,
  Users, ArrowUpRight, ArrowDownLeft, RefreshCw, ShoppingCart, Wallet,
  Truck, Warehouse, MapPin, BookOpen, ClipboardList, BarChart3, UserCog, Bell,
  Package, Calendar, Clock, CheckCircle2, Eye, EyeOff, Plus, ChevronDown, ChevronUp,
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
  const { isFinancialAuditor, isSuperAdmin } = resolveVerifiedRole(profile, user);
  const { navigate } = useRouter();
  const [mobileTab, setMobileTab] = useState<"dashboard" | "timeline">("dashboard");
  const [hideBalances, setHideBalances] = useState<boolean>(true);
  const [showMoreModules, setShowMoreModules] = useState<boolean>(false);
  const [mobileTimelineFilter, setMobileTimelineFilter] = useState<"all" | "in" | "out">("all");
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

  // ── 4-Column Core Service Tiles & Secondary Operations Tiles (bKash/Nagad Pattern — Strictly < 1024px Only) ──
  const mobileCoreModules = useMemo(
    () => [
      {
        key: "order-entry",
        label: lang === "bn" ? "অর্ডার এন্ট্রি" : "Order Entry",
        icon: ShoppingCart,
        iconStyle: "bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300 border-sky-200/80 dark:border-sky-500/25",
        onClick: () => navigate("orders/create"),
      },
      {
        key: "cash-collection",
        label: lang === "bn" ? "কালেকশন" : "Collection",
        icon: Wallet,
        iconStyle: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300 border-emerald-200/80 dark:border-emerald-500/25",
        onClick: () => navigate("accounts"),
      },
      {
        key: "products-stock",
        label: lang === "bn" ? "পণ্য ও দর" : "Products",
        icon: Package,
        iconStyle: "bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300 border-blue-200/80 dark:border-blue-500/25",
        onClick: () => navigate("products"),
      },
      {
        key: "crm-dealers",
        label: lang === "bn" ? "ডিলার তালিকা" : "CRM Dealers",
        icon: Users,
        iconStyle: "bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300 border-indigo-200/80 dark:border-indigo-500/25",
        onClick: () => navigate("customers"),
      },
      {
        key: "warehouse-inv",
        label: lang === "bn" ? "গোডাউন স্টক" : "Warehouse",
        icon: Warehouse,
        iconStyle: "bg-cyan-50 text-cyan-700 dark:bg-cyan-500/15 dark:text-cyan-300 border-cyan-200/80 dark:border-cyan-500/25",
        onClick: () => navigate("inventory"),
      },
      {
        key: "field-visit",
        label: lang === "bn" ? "ফিল্ড ভিজিট" : "Field Visit",
        icon: MapPin,
        iconStyle: "bg-teal-50 text-teal-700 dark:bg-teal-500/15 dark:text-teal-300 border-teal-200/80 dark:border-teal-500/25",
        onClick: () => navigate("sfa"),
      },
      {
        key: "time-table",
        label: lang === "bn" ? "রুট প্ল্যান" : "Route Plan",
        icon: Calendar,
        iconStyle: "bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300 border-amber-200/80 dark:border-amber-500/25",
        onClick: () => navigate("sfa"),
      },
      {
        key: "all-orders",
        label: lang === "bn" ? "অর্ডার লিস্ট" : "All Orders",
        icon: ClipboardList,
        iconStyle: "bg-slate-100 text-slate-700 dark:bg-slate-500/15 dark:text-slate-300 border-slate-200 dark:border-slate-500/25",
        onClick: () => navigate("orders"),
      },
    ],
    [lang, navigate],
  );

  const mobileMoreModules = useMemo(
    () => [
      ...(isFinancialAuditor
        ? [
            {
              key: "purchase-chalan",
              label: lang === "bn" ? "পারচেজ চালান" : "Procurement",
              icon: Truck,
              iconStyle: "bg-cyan-50 text-cyan-700 dark:bg-cyan-500/15 dark:text-cyan-300 border-cyan-200/80 dark:border-cyan-500/25",
              onClick: () => navigate("procurement"),
            },
          ]
        : []),
      ...(isSuperAdmin
        ? [
            {
              key: "reports",
              label: lang === "bn" ? "আর্থিক রিপোর্ট" : "Reports",
              icon: BarChart3,
              iconStyle: "bg-violet-50 text-violet-700 dark:bg-violet-500/15 dark:text-violet-300 border-violet-200/80 dark:border-violet-500/25",
              onClick: () => navigate("reports"),
            },
            {
              key: "users",
              label: lang === "bn" ? "ইউজার লিস্ট" : "Staff Users",
              icon: UserCog,
              iconStyle: "bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300 border-sky-200/80 dark:border-sky-500/25",
              onClick: () => navigate("users"),
            },
          ]
        : []),
      {
        key: "notifications",
        label: lang === "bn" ? "অ্যালার্ট" : "Inbox Alerts",
        icon: Bell,
        iconStyle: "bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300 border-rose-200/80 dark:border-rose-500/25",
        onClick: () => navigate("notifications"),
      },
      {
        key: "info-desk",
        label: lang === "bn" ? "Info Desk গাইড" : "Info Desk",
        icon: BookOpen,
        iconStyle: "bg-blue-50 text-blue-800 dark:bg-blue-400/15 dark:text-blue-300 border-blue-200/80 dark:border-blue-400/25",
        onClick: () => navigate("manual"),
      },
    ],
    [lang, navigate, isFinancialAuditor, isSuperAdmin],
  );

  // Unified Recent Activity Feed for Mobile Timeline (`ALL / IN / OUT` style)
  const mobileTimelineItems = useMemo(() => {
    const orderEntries = recentOrders.map((o: any, idx: number) => ({
      id: `ord-${o?.id || o?.order_number || idx}`,
      direction: "out" as const,
      title: o?.customer?.outlet_name || o?.customer?.name || "Retail Outlet",
      subtitle: o?.order_number || "Order",
      dateRaw: o?.order_date || o?.created_at || "",
      amount: Number(o?.total_amount || 0),
      status: String(o?.status || "Pending"),
      route: "orders",
    }));

    const uniqueCols = deduplicateCollections(collections);
    const colEntries = [...uniqueCols]
      .sort(
        (a: any, b: any) =>
          (new Date(b.collection_date || b.created_at || 0).getTime() || 0) -
          (new Date(a.collection_date || a.created_at || 0).getTime() || 0),
      )
      .slice(0, 6)
      .map((c: any, idx: number) => ({
        id: `col-${c?.id || c?.collection_number || idx}`,
        direction: "in" as const,
        title: c?.customer?.outlet_name || c?.customer?.name || (lang === "bn" ? "নগদ কালেকশন" : "Cash Collection"),
        subtitle: c?.collection_number || `COL-${String(c?.id || "").slice(0, 6)}`,
        dateRaw: c?.collection_date || c?.created_at || "",
        amount: Number(c?.amount || 0),
        status: c?.payment_method || "Cash",
        route: "accounts",
      }));

    return [...colEntries, ...orderEntries]
      .sort(
        (a, b) =>
          (new Date(b.dateRaw || 0).getTime() || 0) - (new Date(a.dateRaw || 0).getTime() || 0),
      )
      .slice(0, 12);
  }, [recentOrders, collections, lang]);

  const filteredMobileTimeline = useMemo(() => {
    if (mobileTimelineFilter === "all") return mobileTimelineItems;
    return mobileTimelineItems.filter((item) => item.direction === mobileTimelineFilter);
  }, [mobileTimelineItems, mobileTimelineFilter]);

  // ── Render ─────────────────────────────────────────────────────────────────
  // Strict Responsive Separation: Mobile/Tablet (<1024px) renders ONLY the cohesive Card-View shell;
  // Desktop (>=1024px) renders ONLY the wide enterprise dashboard (KPIs, AI Insights, Full Charts & Wide Lists).
  if (isMobileViewport) {
    return (
      <div className="mobile-only-dashboard-shell lg:hidden max-w-2xl mx-auto space-y-3.5">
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

        {/* 1. bKash/Nagad-Inspired Hero Balance Card with Interactive "Tap for Balance" Pill (Hamko Sky-Cobalt) */}
        <Card className="overflow-hidden border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1829] shadow-sm">
          {/* Branded Top Band: Live Status + Interactive Tap-for-Balance Pill + Sync Icon */}
          <div className="bg-gradient-to-br from-sky-600 via-sky-700 to-blue-700 dark:from-sky-900/90 dark:via-slate-900 dark:to-slate-900 px-3.5 pt-3.5 pb-4 text-white space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-2.5 py-1 text-[11px] font-semibold backdrop-blur-xs">
                <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                <span>{lang === "bn" ? "লাইভ ইআরপি" : "Enterprise Live"}</span>
                {lastSynced && (
                  <span className="text-white/75 font-normal">
                    •{" "}
                    {lastSynced.toLocaleTimeString(lang === "bn" ? "bn-BD" : "en", {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={() => void refresh(true)}
                disabled={refreshing}
                aria-label={lang === "bn" ? "ডাটা সিঙ্ক করুন" : "Sync data"}
                className="inline-flex h-9 items-center gap-1.5 rounded-full bg-white/15 hover:bg-white/25 border border-white/25 px-3 text-xs font-semibold text-white active:scale-95 transition-all disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
                <span>{refreshing ? (lang === "bn" ? "সিঙ্ক..." : "Sync...") : (lang === "bn" ? "সিঙ্ক" : "Sync")}</span>
              </button>
            </div>

            {/* Signature Compact "Tap for Balance" Masked KPI Pill */}
            <button
              type="button"
              data-apk-balance-pill=""
              onClick={() => setHideBalances((prev) => !prev)}
              aria-pressed={!hideBalances}
              className="flex w-full min-h-[46px] items-center justify-between gap-2.5 rounded-full bg-white dark:bg-[#0F1829] px-2 py-1.5 pr-3.5 text-slate-900 dark:text-slate-100 shadow-sm border border-white/80 dark:border-sky-500/30 active:scale-[0.99] transition-all"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-sky-600 dark:bg-sky-400 text-white dark:text-slate-950 font-bold text-base shadow-2xs">
                  ৳
                </span>
                {hideBalances ? (
                  <span className="text-[13.5px] font-bold text-slate-700 dark:text-slate-200 truncate">
                    {lang === "bn" ? "ব্যালেন্স দেখতে ট্যাপ করুন" : "Tap for Balance"}
                  </span>
                ) : (
                  <div className="flex items-baseline gap-2 min-w-0">
                    <span className="text-[15px] font-extrabold tabular-nums text-sky-700 dark:text-sky-300 truncate">
                      {formatBDT(kpi.todayCollection, lang)}
                    </span>
                    <span className="text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-400 shrink-0">
                      {lang === "bn" ? "আজকের আদায়" : "Today's In"}
                    </span>
                  </div>
                )}
              </div>
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                {hideBalances ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              </span>
            </button>
          </div>

          {/* 3-Column Tabular BDT KPI Strip + 2 Primary 48dp Action Pills */}
          <div className="p-3.5 space-y-3">
            <div className="grid grid-cols-3 pb-2.5 border-b border-slate-200/90 dark:border-slate-800">
              <button
                type="button"
                onClick={() => navigate("orders")}
                className="flex flex-col text-left pr-2 min-w-0 active:opacity-80 transition-opacity"
              >
                <span className="text-[11px] font-medium text-muted-foreground leading-tight">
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
                <span className="text-[11px] font-medium text-muted-foreground leading-tight">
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
                <span className="text-[11px] font-medium text-muted-foreground leading-tight">
                  {lang === "bn" ? "মার্কেট বকেয়া" : "Market Due"}
                </span>
                <span className="text-[13px] sm:text-sm font-bold tabular-nums text-amber-700 dark:text-amber-400 mt-1 truncate">
                  {hideBalances ? "৳ ••••••" : formatBDT(kpi.outstandingDue, lang)}
                </span>
              </button>
            </div>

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
            {lang === "bn" ? "সার্ভিস ও মডিউল" : "Services"}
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
            {lang === "bn" ? "লেনদেন ও টাইমলাইন" : "Activity"}
          </button>
        </div>

        {/* 2A. Mobile Tab 1: Clean 4-Column Service/Module Grid + Collapsible More + Balanced 2-Col KPI Cards */}
        {mobileTab === "dashboard" ? (
          <>
            <Card className="p-3 space-y-3 border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1829]">
              <div className="flex items-center justify-between px-0.5">
                <span className="text-xs font-bold text-foreground tracking-wide">
                  {lang === "bn" ? "মূল মডিউলসমূহ" : "Core Services"}
                </span>
                <span className="text-[11px] font-medium text-muted-foreground">
                  {lang === "bn" ? "ট্যাপ করে খুলুন" : "Tap to open"}
                </span>
              </div>

              {/* 4-Column Soft-Bordered Tile Grid with Crisp 2-Line Labels (NO line-clamp-1 clipping) */}
              <div data-apk-tile-grid-4="" className="grid grid-cols-4 gap-2">
                {mobileCoreModules.map((mod) => {
                  const ModIcon = mod.icon;
                  return (
                    <button
                      key={mod.key}
                      type="button"
                      data-apk-module-tile=""
                      onClick={mod.onClick}
                      className="group flex flex-col items-center justify-start rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-[#0F1829] hover:border-sky-400/60 px-1 py-2.5 text-center shadow-2xs transition-all active:scale-95 focus:outline-none min-w-0"
                    >
                      <div
                        className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${mod.iconStyle}`}
                      >
                        <ModIcon className="h-[19px] w-[19px]" />
                      </div>
                      <span className="mt-1.5 text-[10.5px] sm:text-[11px] font-semibold text-foreground leading-[1.24] text-center break-words line-clamp-2 w-full">
                        {mod.label}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Secondary "More Services" 4-Column Section (Nagad Services/Others + bKash See More/Close Pill) */}
              {mobileMoreModules.length > 0 && (
                <div className="pt-1 border-t border-slate-100 dark:border-slate-800/80 space-y-2.5">
                  {showMoreModules && (
                    <div data-apk-tile-grid-4="" className="grid grid-cols-4 gap-2 pt-1.5">
                      {mobileMoreModules.map((mod) => {
                        const ModIcon = mod.icon;
                        return (
                          <button
                            key={mod.key}
                            type="button"
                            data-apk-module-tile=""
                            onClick={mod.onClick}
                            className="group flex flex-col items-center justify-start rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-[#0F1829] hover:border-sky-400/60 px-1 py-2.5 text-center shadow-2xs transition-all active:scale-95 focus:outline-none min-w-0"
                          >
                            <div
                              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${mod.iconStyle}`}
                            >
                              <ModIcon className="h-[19px] w-[19px]" />
                            </div>
                            <span className="mt-1.5 text-[10.5px] sm:text-[11px] font-semibold text-foreground leading-[1.24] text-center break-words line-clamp-2 w-full">
                              {mod.label}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="flex justify-center">
                    <button
                      type="button"
                      onClick={() => setShowMoreModules((prev) => !prev)}
                      className="inline-flex min-h-[34px] items-center gap-1 rounded-full border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-4 py-1 text-[11.5px] font-semibold text-sky-700 dark:text-sky-300 hover:bg-sky-50 dark:hover:bg-sky-950/60 active:scale-95 transition-all"
                    >
                      <span>
                        {showMoreModules
                          ? lang === "bn"
                            ? "কম দেখুন"
                            : "Close"
                          : lang === "bn"
                            ? `আরও সেবা (${toBnDigit(mobileMoreModules.length)})`
                            : `More Services (${mobileMoreModules.length})`}
                      </span>
                      {showMoreModules ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
              )}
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
                    <p className="text-[11px] font-medium text-muted-foreground mt-2.5 leading-snug line-clamp-2">{card.label}</p>
                    <p className="text-sm sm:text-base font-bold tabular-nums text-foreground mt-1 truncate">
                      {hideBalances && String(card.value).includes("৳") ? "৳ ••••••" : card.value}
                    </p>
                  </Card>
                );
              })}
            </div>
          </>
        ) : (
          /* 2B. Mobile Tab 2: Nagad-Style Segmented Filter (ALL / IN / ORDERS) + Stacked Activity Rows */
          <div className="space-y-3">
            {/* 3-Way Segmented Pill Filter Bar */}
            <div data-apk-segmented-filter="" className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: "all", label: lang === "bn" ? "সব" : "ALL" },
                  { id: "in", label: lang === "bn" ? "আদায় (IN)" : "IN" },
                  { id: "out", label: lang === "bn" ? "অর্ডার" : "ORDERS" },
                ] as const
              ).map((seg) => {
                const active = mobileTimelineFilter === seg.id;
                return (
                  <button
                    key={seg.id}
                    type="button"
                    onClick={() => setMobileTimelineFilter(seg.id)}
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

            <Card className="p-3.5 space-y-2.5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1829]">
              <div className="flex items-center justify-between border-b border-border/60 pb-2">
                <div className="flex items-center gap-1.5">
                  <Clock className="h-4 w-4 text-sky-600 dark:text-sky-400" />
                  <span className="text-xs font-bold text-foreground">
                    {lang === "bn" ? "সাম্প্রতিক লেনদেন ও অর্ডার" : "Recent Transactions & Orders"}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => navigate(mobileTimelineFilter === "in" ? "accounts" : "orders")}
                  className="text-[11px] font-semibold text-sky-700 dark:text-sky-300 hover:underline"
                >
                  {t("viewAll")} →
                </button>
              </div>

              {filteredMobileTimeline.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">{t("noData")}</div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800/80">
                  {filteredMobileTimeline.map((item) => {
                    const isIncoming = item.direction === "in";
                    const formattedDate = item.dateRaw
                      ? new Date(item.dateRaw).toLocaleDateString(lang === "bn" ? "bn-BD" : "en-US", {
                          month: "short",
                          day: "numeric",
                        })
                      : lang === "bn"
                        ? "আজ"
                        : "Today";
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-apk-tx-row=""
                        onClick={() => navigate(item.route)}
                        className="flex w-full items-center justify-between gap-3 py-3 text-left hover:bg-slate-50/80 dark:hover:bg-slate-800/40 rounded-xl px-1.5 transition-colors"
                      >
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <div
                            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${
                              isIncoming
                                ? "bg-emerald-50 text-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-400"
                                : "bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300"
                            }`}
                          >
                            {isIncoming ? (
                              <ArrowDownLeft className="h-4 w-4" />
                            ) : (
                              <ArrowUpRight className="h-4 w-4" />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="text-[13px] font-semibold text-foreground leading-snug line-clamp-2">
                              {item.title}
                            </p>
                            <p className="text-[11px] font-mono text-muted-foreground truncate mt-0.5">
                              {item.subtitle} • {item.status}
                            </p>
                          </div>
                        </div>

                        <div className="text-right shrink-0">
                          <p
                            className={`text-[13.5px] font-bold tabular-nums ${
                              isIncoming
                                ? "text-emerald-600 dark:text-emerald-400"
                                : "text-foreground"
                            }`}
                          >
                            {hideBalances
                              ? "৳ •••••"
                              : `${isIncoming ? "+ " : ""}${formatBDT(item.amount, lang)}`}
                          </p>
                          <p className="text-[10.5px] text-muted-foreground mt-0.5">{formattedDate}</p>
                        </div>
                      </button>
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
