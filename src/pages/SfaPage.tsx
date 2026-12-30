import { useEffect, useState, useMemo, useRef } from "react";
import { supabase, type Visit, type Customer, type SalesTarget, type UserProfile, type Order } from "@/lib/supabase";
import { fetchAllPaginated } from "@/lib/supabaseQuery";
import { useAutoSync } from "@/hooks/useAutoSync";
import { useI18n } from "@/lib/i18n";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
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
import { formatBDT, formatDateTime, timeAgo, toBnDigit, isBengaliMode, cn, getDhakaDateKey, getDhakaTodayDateKey, getDhakaDayOfWeek } from "@/lib/utils";
import {
  Plus,
  MapPin,
  Loader2,
  CheckCircle2,
  Circle,
  Target,
  TrendingUp,
  Route,
  Pencil,
  Trash2,
  ArrowUp,
  ArrowDown,
  RefreshCw,
  Search,
  Receipt,
  QrCode,
  User,
  Phone,
} from "lucide-react";
import { toast } from "sonner";
import { SalesTargetModal } from "@/components/SalesTargetModal";
import { LogVisitModal, isValidVisitCoordinates } from "@/components/LogVisitModal";
import { EveningHandoverModal } from "@/components/EveningHandoverModal";
import { useUsers } from "@/context/UsersContext";
import {
  sanitizeVisitPayload,
  sanitizeSalesTargetPayload,
  executeWithSchemaResilience,
} from "@/lib/payloadSanitizer";

import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  saveVisits,
  saveRoutePlan,
  optimisticAdd,
  optimisticUpdate,
  optimisticDelete,
  getOrders,
  getCustomers,
  getDeletedIds,
  saveDeletedId,
  mergeAndEnrichCustomers,
  reconcileVisitsWithRemote,
  reconcileOrdersWithRemote,
  reconcileSalesTargetsWithRemote,
  reconcileRoutePlanWithRemote,
  reconcileUsersWithRemote,
  isOfflineOnlyRecord,
  isValidUUID,
  getVisits,
  getAreas,
  type Area,
  r2,
  getOrderReturnedAmount,
  markDeleteInFlight,
  clearDeleteInFlight,
  isDeleteInFlight,
} from "@/utils/localStore";
import { AreaManagementModal } from "@/components/AreaManagementModal";
export { LogVisitModal } from "@/components/LogVisitModal";

const periods = ["Daily", "Weekly", "Monthly", "Quarterly", "Yearly"] as const;
const daysOfWeek = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export interface RouteItem {
  id: string;
  customer_id: string;
  name: string;
  address?: string | null;
  city?: string | null;
  territory?: string | null;
  customer_type?: string;
  phone?: string | null;
  notes?: string;
  day_of_week?: string;
}

export function SfaPage() {
  const { t, lang } = useI18n();
  const { profile, user } = useAuth();
  const { isManagerOrAdmin } = resolveVerifiedRole(profile, user);
  const currentUserId = String(profile?.id || user?.id || "").trim();
  const { getUserName } = useUsers();
  const [tab, setTab] = useState("visits");
  const [loading, setLoading] = useState<boolean>(true);
  const [visits, setVisits] = useState<Visit[]>(() => getVisits());
  const [customers, setCustomers] = useState<Customer[]>(() => getCustomers());
  const [targets, setTargets] = useState<SalesTarget[]>(() => getLocalData<SalesTarget[]>(STORAGE_KEYS.TARGETS, []));
  const [orders, setOrders] = useState<Order[]>(() => getOrders());
  const [users, setUsers] = useState<UserProfile[]>(() => getLocalData<UserProfile[]>(STORAGE_KEYS.USERS, []));
  const [isOfflineMode, setIsOfflineMode] = useState<boolean>(() => typeof navigator !== "undefined" && !navigator.onLine);

  // Route Plan State
  const [routes, setRoutes] = useState<RouteItem[]>(() => {
    const saved = getLocalData<RouteItem[]>(STORAGE_KEYS.ROUTE_PLAN, []);
    if (Array.isArray(saved) && saved.length > 0) return saved;
    const custs = getCustomers();
    const safeCusts: Customer[] = Array.isArray(custs) ? custs : [];
    return safeCusts
      .filter((c: Customer) => c.is_active !== false)
      .sort((a: Customer, b: Customer) => (a.name || "").localeCompare(b.name || ""))
      .map((c: Customer, i: number): RouteItem => ({
        id: `route-${c.id}`,
        customer_id: c.id,
        name: c.name,
        address: c.address,
        city: c.city,
        territory: c.area || c.territory?.name || null,
        customer_type: c.customer_type,
        phone: c.phone,
        notes: "",
        day_of_week: ["Monday", "Tuesday", "Wednesday", "Thursday", "Saturday"][i % 5],
      }));
  });
  const [routeSearch, setRouteSearch] = useState("");
  const todayDhakaDay = getDhakaDayOfWeek();
  const [routeDayFilter, setRouteDayFilter] = useState<string>("");
  const [routeAreaFilter, setRouteAreaFilter] = useState("");
  const [areas, setAreas] = useState<Area[]>(() => getAreas());
  const [areaModalOpen, setAreaModalOpen] = useState(false);
  const [deletingTargetId, setDeletingTargetId] = useState<string | null>(null);
  const [routeModalOpen, setRouteModalOpen] = useState(false);
  const [editingRoute, setEditingRoute] = useState<RouteItem | null>(null);
  const [routeForm, setRouteForm] = useState<{ day_of_week: string; notes: string; customer_id?: string }>({
    day_of_week: todayDhakaDay,
    notes: "",
  });
  const [addRouteOpen, setAddRouteOpen] = useState(false);
  const [routeSaving, setRouteSaving] = useState(false);
  const mountedRef = useRef(true);
  const loadVersionRef = useRef(0);
  const savingVisitRef = useRef(false);

  // Target Editing State
  const [editingTarget, setEditingTarget] = useState<SalesTarget | null>(null);
  const [targetModalOpen, setTargetModalOpen] = useState(false);
  const [savingTarget, setSavingTarget] = useState(false);

  // Visit Modal State
  const [dialogOpen, setDialogOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingVisit, setDeletingVisit] = useState<Visit | null>(null);
  const [deletingVisitLoading, setDeletingVisitLoading] = useState(false);

  // Evening Handover Modal
  const [handoverModalOpen, setHandoverModalOpen] = useState(false);

  useAutoSync(() => {
    void loadData(false);
  });

  useEffect(() => {
    mountedRef.current = true;
    void loadData();

    // Watchdog timer: automatically release loading spinner within 3.5s
    const watchdog = setTimeout(() => {
      if (mountedRef.current) setLoading(false);
    }, 3500);

    const handleOnline = () => setIsOfflineMode(false);
    const handleOffline = () => setIsOfflineMode(true);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    // Debounced Supabase Realtime Channel (prevents burst re-fetch storms)
    let realtimeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReload = () => {
      if (realtimeTimer) clearTimeout(realtimeTimer);
      realtimeTimer = setTimeout(() => {
        if (mountedRef.current) void loadData();
      }, 450);
    };

    // PERF-02: Reuse the single global RealtimeSyncManager stream instead of a duplicate page channel
    const SFA_TABLES = new Set(["visits", "sales_targets", "customers", "route_plan", "handovers"]);
    const handleScopedRealtime = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const eventType = String(detail?.type || "");
      if (eventType !== "realtime_cdc" && eventType !== "scoped_pull_completed") return;
      const changed: string[] = [];
      if (typeof detail?.table === "string") changed.push(detail.table);
      if (Array.isArray(detail?.tables)) changed.push(...detail.tables);
      if (Array.isArray(detail?.updatedTables)) changed.push(...detail.updatedTables);
      if (changed.some((t) => SFA_TABLES.has(t))) {
        scheduleReload();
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
  }, []);

  async function loadData(isManual = false) {
    const myVersion = ++loadVersionRef.current;
    if (isManual) setLoading(true);
    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("SFA fetch timeout")), 15000)
      );
      // CALC-14: Paginated fetches beyond PostgREST's 1,000-row cap
      const [vRes, cRes, tRes, uRes, oRes, routeRes] = await Promise.race([
        Promise.all([
          fetchAllPaginated<any>(
            (from, to) =>
              supabase.from("visits").select("*, customer:customers(name, address)").order("visit_date", { ascending: false }).range(from, to),
            { label: "SFA visits" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("customers").select("*").order("name").range(from, to),
            { label: "SFA customers" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("sales_targets").select("*").order("period_start", { ascending: false }).range(from, to),
            { label: "SFA targets" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("users").select("*").order("full_name").range(from, to),
            { label: "SFA users" },
          ),
          fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("orders")
                .select("*, customer:customers(name, current_due), sales_rep:users(full_name), order_items(*, product:products(name, sku_code, unit_price))")
                .order("order_date", { ascending: false })
                .range(from, to),
            { label: "SFA orders" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("route_plan").select("*").range(from, to),
            { label: "SFA route_plan" },
          ),
        ]),
        timeoutPromise,
      ]);
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;

      if (!vRes.error && Array.isArray(vRes.data)) {
        const reconciledVisits = reconcileVisitsWithRemote(
          (vRes.data as Visit[]).filter((v) => !isDeleteInFlight("visits", v.id)),
          { persist: true, silent: true }
        );
        setVisits(reconciledVisits);
      }
      const deletedCustIds = getDeletedIds(STORAGE_KEYS.DELETED_CUSTOMERS);
      const activeCustomers = !cRes.error && Array.isArray(cRes.data)
        ? (cRes.data as Customer[]).filter(
            (c) => c.is_active !== false && c.status !== "Inactive" && !deletedCustIds.has(String(c.id))
          )
        : [];
      if (!cRes.error && Array.isArray(cRes.data)) {
        setCustomers(activeCustomers);
      }
      if (!tRes.error && Array.isArray(tRes.data)) {
        const reconciledTargets = reconcileSalesTargetsWithRemote(
          (tRes.data as SalesTarget[]).filter((tg) => !isDeleteInFlight("sales_targets", tg.id)),
          { persist: true, silent: true }
        );
        setTargets(reconciledTargets);
      }
      if (uRes.data && Array.isArray(uRes.data)) {
        const reconciledUsers = reconcileUsersWithRemote(uRes.data as any[], { persist: true, silent: true });
        setUsers(reconciledUsers as UserProfile[]);
      } else {
        setUsers(getLocalData<UserProfile[]>(STORAGE_KEYS.USERS, []));
      }

      if (!oRes.error && Array.isArray(oRes.data)) {
        const reconciledOrders = reconcileOrdersWithRemote(oRes.data as Order[], { persist: true, silent: true });
        setOrders(reconciledOrders);
      }

      if (!routeRes.error && Array.isArray(routeRes.data)) {
        const custList = activeCustomers.length > 0 ? activeCustomers : customers;
        const custMap = new Map(custList.map((c) => [c.id, c]));
        const hydratedRoutes: RouteItem[] = (routeRes.data as any[])
          .filter((r) => !isDeleteInFlight("route_plan", r.customer_id || r.id))
          .map((r, i) => {
            const cust = custMap.get(r.customer_id);
            return {
              id: r.id || `route-${r.customer_id || i}`,
              customer_id: r.customer_id,
              name: cust?.name || r.name || "Customer",
              address: cust?.address || r.address || "",
              city: cust?.city || r.city || "",
              territory: cust?.area || cust?.territory?.name || r.territory || null,
              customer_type: cust?.customer_type || r.customer_type || "Retailer",
              phone: cust?.phone || r.phone || "",
              notes: r.notes || "",
              day_of_week: r.day_of_week || "Monday",
            };
          });
        const reconciledRoutes = reconcileRoutePlanWithRemote(hydratedRoutes, { persist: true, silent: true });
        setRoutes(reconciledRoutes);
      }

      setIsOfflineMode(false);
      if (isManual) toast.success("SFA data synchronized");
    } catch (err: any) {
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;
      console.warn("SFA fetch notice:", err);
      setIsOfflineMode(true);
      if (isManual) {
        toast.error(err?.message || "Failed to load SFA records from server.");
      }
    } finally {
      if (mountedRef.current && myVersion === loadVersionRef.current) setLoading(false);
    }
  }

  // Calculate dynamic achievement from delivered orders in getOrders() and remote state
  function computeTargetMetrics(tg: SalesTarget) {
    const deletedOrderIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
    const orderPool = (orders && orders.length > 0) ? orders : getOrders();
    const validOrders = (Array.isArray(orderPool) ? orderPool : []).filter(
      (o: any) => !deletedOrderIds.has(o.id)
    );

    const startDate = tg.period_start ? getDhakaDateKey(tg.period_start) : "";
    const endDate = tg.period_end ? getDhakaDateKey(tg.period_end) : "";

    const matchingOrders = validOrders.filter((o: any) => {
      // Must be delivered orders
      const status = String(o.status || "").trim().toLowerCase();
      if (status !== "delivered") return false;

      // Asia/Dhaka date matching (CALC-18)
      const orderDate = getDhakaDateKey(o.order_date || o.created_at);
      if (startDate && orderDate && orderDate < startDate) return false;
      if (endDate && orderDate && orderDate > endDate) return false;

      // CALC-19: When target belongs to a specific officer, NEVER credit unassigned (sales_rep_id = null) orders to them
      if (tg.user_id && tg.user_id !== "all") {
        const repId = o.sales_rep_id || o.user_id;
        if (!repId || String(repId) !== String(tg.user_id)) return false;
      }

      return true;
    });

    // BUG-020: Net Sales = Gross Delivered Sales - Product Returns (Sales Returns) - Cancelled Invoices
    const grossDelivered = matchingOrders.reduce((sum: number, o: any) => sum + Number(o.total_amount || 0), 0);
    const totalReturns = matchingOrders.reduce((sum: number, o: any) => sum + getOrderReturnedAmount(o), 0);
    const achieved = Math.max(0, r2(grossDelivered - totalReturns));
    const targetAmt = Number(tg.target_amount) || 0;
    // BUG-018: Allow target achievement percentage to exceed 100%
    const targetPercentage = targetAmt > 0 ? Math.round((achieved / targetAmt) * 100) : 0;
    const progressPct = targetPercentage;

    return { achieved, progressPct, targetPercentage };
  }

  function openVisit() {
    setDialogOpen(true);
  }

  function openNewTarget() {
    if (!isManagerOrAdmin) {
      toast.error("Access Denied: Only Administrators or Sales Managers can create sales targets.");
      return;
    }
    setEditingTarget(null);
    setTargetModalOpen(true);
  }

  function handleEditTarget(tg: SalesTarget) {
    if (!isManagerOrAdmin) {
      toast.error("Access Denied: Only Administrators or Sales Managers can edit sales targets.");
      return;
    }
    setEditingTarget(tg);
    setTargetModalOpen(true);
  }

  const openEditTarget = handleEditTarget;

  async function handleDeleteTarget(target: string | SalesTarget) {
    if (deletingTargetId) return;
    if (!isManagerOrAdmin) {
      toast.error("Access Denied: Only Administrators or Sales Managers can delete sales targets.");
      return;
    }
    const targetId = typeof target === "string" ? target : target.id;
    const targetObj =
      typeof target === "string"
        ? targets.find((tg) => String(tg.id).trim() === String(targetId).trim())
        : target;
    if (!window.confirm(t("confirmDelete") || "Are you sure you want to delete this sales target?")) return;

    setDeletingTargetId(targetId);
    markDeleteInFlight("sales_targets", targetId);
    try {
      const isOfflineOnly = !isValidUUID(targetId) || Boolean(targetObj && isOfflineOnlyRecord(targetObj));
      if (!isOfflineOnly) {
        const { data: deletedRows, error } = await supabase
          .from("sales_targets")
          .delete()
          .eq("id", targetId)
          .select("id");
        if (error) {
          toast.error(`Failed to delete sales target: ${error.message}`);
          return;
        }
        if (!deletedRows || deletedRows.length === 0) {
          const { data: stillExists } = await supabase
            .from("sales_targets")
            .select("id")
            .eq("id", targetId)
            .maybeSingle();
          if (stillExists) {
            toast.error("Permission denied: Database blocked deletion of this sales target.");
            return;
          }
        }
      }

      // Confirmed in DB: persist tombstone & update local state
      saveDeletedId(STORAGE_KEYS.DELETED_TARGETS, targetId);
      const updated = targets.filter((item) => String(item.id).trim() !== String(targetId).trim());
      setTargets(updated);
      setLocalData(STORAGE_KEYS.TARGETS, updated);

      toast.success(t("deleted"));
    } catch (err: any) {
      toast.error(`Failed to delete sales target: ${err?.message || "Server error"}`);
    } finally {
      clearDeleteInFlight("sales_targets", targetId);
      setDeletingTargetId(null);
    }
  }

  const removeTarget = handleDeleteTarget;

  async function handleSaveTarget(payload: {
    period: "Daily" | "Weekly" | "Monthly" | "Quarterly" | "Yearly";
    period_start: string;
    period_end: string;
    start_date?: string;
    end_date?: string;
    target_amount: number;
    user_id: string | null;
  }) {
    if (savingTarget) return;
    if (!isManagerOrAdmin) {
      toast.error("Access Denied: Only Administrators or Sales Managers can manage sales targets.");
      return;
    }
    const amt = r2(Number(payload.target_amount) || 0);
    const sDate = payload.period_start || payload.start_date || new Date().toISOString().slice(0, 10);
    const eDate = payload.period_end || payload.end_date || new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    if (!Number.isFinite(amt) || amt <= 0) {
      toast.error("Target amount must be greater than 0");
      return;
    }
    if (isNaN(Date.parse(sDate)) || isNaN(Date.parse(eDate)) || eDate < sDate) {
      toast.error("End date must be on or after start date");
      return;
    }
    setSavingTarget(true);
    try {
      if (editingTarget?.id) {
        const targetId = String(editingTarget.id).trim();
        const dbPayload = {
          period: payload.period || "Monthly",
          period_start: sDate,
          period_end: eDate,
          target_amount: amt,
          user_id: payload.user_id || null,
        };

        // 1. Await authoritative Supabase update FIRST (catches RLS/validation/0-row failures before UI mutates)
        const cleanTarget = sanitizeSalesTargetPayload(dbPayload);
        const { data, error } = await executeWithSchemaResilience("sales_targets", cleanTarget, (p) =>
          supabase
            .from("sales_targets")
            .update(p)
            .eq("id", targetId)
            .select(),
        );

        if (error) {
          toast.error(`Failed to update sales target: ${error.message}`);
          return;
        }
        if (!Array.isArray(data) || data.length === 0) {
          toast.error("Database rejected the sales target update (permission denied or record no longer exists).");
          return;
        }

        // 2. Confirmed in DB: commit synced record to state & localStorage
        const serverUpdated: SalesTarget = {
          ...editingTarget,
          ...(data[0] as SalesTarget),
          updated_at: new Date().toISOString(),
          _unsynced: false,
          is_offline: false,
          _modifiedAt: Date.now(),
        } as any;
        const reconciled = targets.map((item) =>
          String(item.id).trim() === targetId ? serverUpdated : item
        );
        setTargets(reconciled);
        setLocalData(STORAGE_KEYS.TARGETS, reconciled);

        toast.success(t("updated") || "Sales target updated");
        setTargetModalOpen(false);
        setEditingTarget(null);
      } else {
        // 1. Await authoritative Supabase insert FIRST
        const cleanTargetInsert = sanitizeSalesTargetPayload({
          user_id: payload.user_id || null,
          period: payload.period || "Monthly",
          period_start: sDate,
          period_end: eDate,
          target_amount: amt,
        }, true);

        const { data, error } = await executeWithSchemaResilience("sales_targets", cleanTargetInsert, (p) =>
          supabase
            .from("sales_targets")
            .insert(p)
            .select()
            .single(),
        );

        if (error || !data) {
          toast.error(`Failed to create sales target: ${error?.message || "No database confirmation returned"}`);
          return;
        }

        const confirmedTarget: SalesTarget = {
          ...(data as SalesTarget),
          _unsynced: false,
          is_offline: false,
          _modifiedAt: Date.now(),
        } as any;

        const updated = [confirmedTarget, ...targets.filter((tg) => tg.id !== confirmedTarget.id)];
        setTargets(updated);
        setLocalData(STORAGE_KEYS.TARGETS, updated);

        toast.success(t("created") || "Sales target created");
        setTargetModalOpen(false);
      }
    } catch (err: any) {
      toast.error(err?.message || "Failed to save sales target");
    } finally {
      setSavingTarget(false);
    }
  }

  async function handleSaveVisit(payload: {
    customer_id: string;
    visit_date: string;
    purpose?: string;
    outcome?: string;
    notes?: string;
    latitude?: number | null;
    longitude?: number | null;
  }) {
    // [SFA-02] Synchronous double-submit guard
    if (savingVisitRef.current || saving) return;
    savingVisitRef.current = true;
    setSaving(true);
    try {
      const parsedDate = new Date(payload.visit_date);
      const visitDayKey = getDhakaDateKey(payload.visit_date);
      const todayDhakaKey = getDhakaTodayDateKey();
      const maxFutureMs = Date.now() + 5 * 60 * 1000;

      if (isNaN(parsedDate.getTime()) || !visitDayKey) {
        toast.error("Please enter a valid visit date and time.");
        return;
      }
      if (visitDayKey < todayDhakaKey) {
        toast.error("Backdated visit logs are strictly prohibited. Visits must be recorded in real-time.");
        return;
      }
      if (parsedDate.getTime() > maxFutureMs) {
        toast.error("Future check-in timestamps are not allowed. Please check your device clock.");
        return;
      }

      // [SFA-02] Validate optional GPS coordinates (must be paired valid WGS-84 non-zero or both null)
      const hasAnyGps = payload.latitude != null || payload.longitude != null;
      if (hasAnyGps && !isValidVisitCoordinates(payload.latitude, payload.longitude)) {
        toast.error("Invalid GPS coordinates detected. Please recapture location or submit without GPS.");
        return;
      }
      const cleanLat = hasAnyGps ? payload.latitude ?? null : null;
      const cleanLng = hasAnyGps ? payload.longitude ?? null : null;

      // [SFA-02] Duplicate check-in guard: prevent logging the same customer twice within 15 minutes
      const DUPLICATE_WINDOW_MS = 15 * 60 * 1000;
      const visitPool = [...visits, ...getVisits()];
      const duplicateCheckIn = visitPool.find((v) => {
        if (!v || String(v.customer_id) !== String(payload.customer_id)) return false;
        const vActor = String(v.visited_by || "").trim();
        if (currentUserId && vActor && vActor !== currentUserId) return false;
        const existingMs = new Date(v.check_in || v.visit_date || v.created_at || "").getTime();
        if (!Number.isFinite(existingMs)) return false;
        return Math.abs(parsedDate.getTime() - existingMs) <= DUPLICATE_WINDOW_MS;
      });
      if (duplicateCheckIn) {
        toast.warning("Duplicate check-in blocked: you already logged a visit for this customer within the last 15 minutes.");
        return;
      }

      // 1. Await authoritative Supabase persistence FIRST before mutating state/cache or closing modal
      const cleanVisit = sanitizeVisitPayload({
        customer_id: payload.customer_id,
        visited_by: profile?.id,
        visit_date: payload.visit_date,
        check_in: payload.visit_date,
        latitude: cleanLat,
        longitude: cleanLng,
        purpose: payload.purpose,
        outcome: payload.outcome,
        notes: payload.notes,
      }, true);

      const { data, error } = await executeWithSchemaResilience("visits", cleanVisit, (p) =>
        supabase.from("visits").insert(p).select().single(),
      );

      if (error || !data) {
        toast.error(`Failed to record visit in database: ${error?.message || "Database confirmation failed"}`);
        return;
      }

      const targetCustomer = customers.find((c) => c.id === payload.customer_id);
      const confirmedVisit: Visit = {
        ...(data as Visit),
        visited_by_name: profile?.full_name || null,
        officer_name: profile?.full_name || null,
        customer: targetCustomer,
        is_offline: false,
        _unsynced: false,
        _modifiedAt: Date.now(),
      };

      const nextVisits = [confirmedVisit, ...visits.filter((v) => v.id !== confirmedVisit.id)];
      setVisits(nextVisits);
      saveVisits(nextVisits);
      toast.success(t("created"));
      setDialogOpen(false);
    } catch (e: any) {
      toast.error(e.message || "Failed to log visit");
    } finally {
      savingVisitRef.current = false;
      setSaving(false);
    }
  }

  async function handleDeleteVisit(target?: string | Visit | null) {
    if (deletingVisitLoading) return;
    const itemToDelete = target || deletingVisit;
    if (!itemToDelete) return;
    const visitObj =
      typeof itemToDelete === "string"
        ? visits.find((v) => String(v.id).trim() === String(itemToDelete).trim())
        : itemToDelete;
    const visitOwnerId = String(visitObj?.visited_by || "").trim();
    if (!isManagerOrAdmin && (!visitOwnerId || visitOwnerId !== currentUserId)) {
      toast.error("Access Denied: You can only delete your own visit logs.");
      return;
    }
    const visitId = typeof itemToDelete === "string" ? itemToDelete : itemToDelete.id;
    if (!visitId) return;

    setDeletingVisitLoading(true);
    markDeleteInFlight("visits", visitId);
    try {
      const isOfflineOnly = !isValidUUID(visitId) || Boolean(visitObj && isOfflineOnlyRecord(visitObj));
      if (!isOfflineOnly) {
        const { data: deletedRows, error } = await supabase
          .from("visits")
          .delete()
          .eq("id", visitId)
          .select("id");
        if (error) {
          toast.error(`Failed to delete visit log: ${error.message}`);
          return;
        }
        if (!deletedRows || deletedRows.length === 0) {
          const { data: stillExists } = await supabase
            .from("visits")
            .select("id")
            .eq("id", visitId)
            .maybeSingle();
          if (stillExists) {
            toast.error("Permission denied: Database blocked deletion of this visit log.");
            return;
          }
        }
      }

      // Confirmed in DB: save tombstone and remove locally (pure state update)
      saveDeletedId(STORAGE_KEYS.DELETED_VISITS, visitId);
      const nextVisits = visits.filter((item) => String(item.id).trim() !== String(visitId).trim());
      setVisits(nextVisits);
      saveVisits(nextVisits);

      toast.success(t("deleted") || "Visit log deleted successfully");
      setDeletingVisit(null);
    } catch (err: any) {
      toast.error(`Failed to delete visit log: ${err?.message || "Server error"}`);
    } finally {
      clearDeleteInFlight("visits", visitId);
      setDeletingVisitLoading(false);
    }
  }

  // Route Plan operations — await authoritative Supabase persistence FIRST
  async function persistRoutePlanVerified(
    next: RouteItem[],
    upsertSubset?: RouteItem[]
  ): Promise<{ ok: boolean; error?: string }> {
    const rowsToSync = (upsertSubset ?? next)
      .filter((r) => r.customer_id && isValidUUID(r.customer_id))
      .map((r) => ({
        customer_id: r.customer_id,
        day_of_week: r.day_of_week || "Monday",
        notes: r.notes || "",
      }));

    if (rowsToSync.length > 0) {
      const { error } = await supabase.from("route_plan").upsert(rowsToSync, { onConflict: "customer_id" });
      if (error) {
        return { ok: false, error: error.message };
      }
    }

    saveRoutePlan(next);
    return { ok: true };
  }

  function moveRouteUp(index: number) {
    if (!isManagerOrAdmin) {
      toast.error("Access Denied: Only Administrators or Sales Managers can modify route plans.");
      return;
    }
    if (index <= 0 || index >= routes.length) return;
    const next = [...routes];
    const temp = next[index];
    next[index] = next[index - 1];
    next[index - 1] = temp;
    setRoutes(next);
    saveRoutePlan(next);
  }

  function moveRouteDown(index: number) {
    if (!isManagerOrAdmin) {
      toast.error("Access Denied: Only Administrators or Sales Managers can modify route plans.");
      return;
    }
    if (index < 0 || index >= routes.length - 1) return;
    const next = [...routes];
    const temp = next[index];
    next[index] = next[index + 1];
    next[index + 1] = temp;
    setRoutes(next);
    saveRoutePlan(next);
  }

  async function removeRoute(id: string) {
    if (routeSaving) return;
    if (!isManagerOrAdmin) {
      toast.error("Access Denied: Only Administrators or Sales Managers can modify route plans.");
      return;
    }
    if (!confirm("Remove this customer stop from the route plan?")) return;
    const target = routes.find((r) => r.id === id || r.customer_id === id);
    const lockKey = target?.customer_id || id;

    setRouteSaving(true);
    markDeleteInFlight("route_plan", lockKey);
    try {
      if (target?.customer_id && isValidUUID(target.customer_id)) {
        const { data: delRows, error } = await supabase
          .from("route_plan")
          .delete()
          .eq("customer_id", target.customer_id)
          .select("customer_id");
        if (error) {
          toast.error(`Failed to remove route stop: ${error.message}`);
          return;
        }
        if (!Array.isArray(delRows) || delRows.length === 0) {
          const { data: stillExists } = await supabase
            .from("route_plan")
            .select("customer_id")
            .eq("customer_id", target.customer_id)
            .maybeSingle();
          if (stillExists) {
            toast.error("Permission denied: Database blocked removing this route stop.");
            return;
          }
        }
      }

      if (target?.id) saveDeletedId(STORAGE_KEYS.DELETED_ROUTE_PLAN, target.id);
      if (target?.customer_id) saveDeletedId(STORAGE_KEYS.DELETED_ROUTE_PLAN, target.customer_id);
      saveDeletedId(STORAGE_KEYS.DELETED_ROUTE_PLAN, id);

      const next = routes.filter((r) => r.id !== id && (!target?.customer_id || r.customer_id !== target.customer_id));
      setRoutes(next);
      saveRoutePlan(next);
      toast.success("Route stop removed");
    } catch (err: any) {
      toast.error(`Failed to remove route stop: ${err?.message || "Server error"}`);
    } finally {
      clearDeleteInFlight("route_plan", lockKey);
      setRouteSaving(false);
    }
  }

  function clearRouteTombstones(customerIds: string[]) {
    if (customerIds.length === 0) return;
    const dropSet = new Set(customerIds.map((c) => String(c).trim()));
    const existing = getLocalData<string[]>(STORAGE_KEYS.DELETED_ROUTE_PLAN, []);
    if (Array.isArray(existing) && existing.length > 0) {
      const filtered = existing.filter((tid) => {
        const s = String(tid).trim();
        return !dropSet.has(s) && !dropSet.has(s.replace(/^route-/, ""));
      });
      setLocalData(STORAGE_KEYS.DELETED_ROUTE_PLAN, filtered, null, true, false);
    }
  }

  async function saveRouteEdit() {
    if (routeSaving) return;
    if (!isManagerOrAdmin) {
      toast.error("Access Denied: Only Administrators or Sales Managers can modify route plans.");
      return;
    }
    if (!editingRoute) return;
    const updatedStop: RouteItem = {
      ...editingRoute,
      day_of_week: routeForm.day_of_week,
      notes: routeForm.notes.trim(),
    };
    const next = routes.map((r) => (r.id === editingRoute.id ? updatedStop : r));

    setRouteSaving(true);
    try {
      const syncRes = await persistRoutePlanVerified(next, [updatedStop]);
      if (!syncRes.ok) {
        toast.error(`Failed to update route stop: ${syncRes.error}`);
        return;
      }
      setRoutes(next);
      setRouteModalOpen(false);
      toast.success("Route stop updated");
    } catch (err: any) {
      toast.error(`Failed to update route stop: ${err?.message || "Server error"}`);
    } finally {
      setRouteSaving(false);
    }
  }

  async function addCustomerToRoute(customerId: string) {
    if (routeSaving) return;
    if (!isManagerOrAdmin) {
      toast.error("Access Denied: Only Administrators or Sales Managers can modify route plans.");
      return;
    }
    const cust = customers.find((c) => c.id === customerId);
    if (!cust) return;

    const newRoute: RouteItem = {
      id: `route-${cust.id}-${Date.now()}`,
      customer_id: cust.id,
      name: cust.name,
      address: cust.address,
      city: cust.city,
      territory: cust.territory?.name || null,
      customer_type: cust.customer_type,
      phone: cust.phone,
      notes: routeForm.notes.trim(),
      day_of_week: routeForm.day_of_week || "Monday",
    };
    const next = [...routes.filter((r) => r.customer_id !== cust.id), newRoute];

    setRouteSaving(true);
    try {
      const syncRes = await persistRoutePlanVerified(next, [newRoute]);
      if (!syncRes.ok) {
        toast.error(`Failed to add customer to route plan: ${syncRes.error}`);
        return;
      }
      clearRouteTombstones([cust.id]);
      setRoutes(next);
      setAddRouteOpen(false);
      toast.success("Customer added to route plan");
    } catch (err: any) {
      toast.error(`Failed to add customer to route plan: ${err?.message || "Server error"}`);
    } finally {
      setRouteSaving(false);
    }
  }

  async function syncRoutesWithCrm() {
    if (routeSaving) return;
    if (!isManagerOrAdmin) {
      toast.error("Access Denied: Only Administrators or Sales Managers can modify route plans.");
      return;
    }
    const activeCusts = Array.isArray(customers) && customers.length > 0 ? customers : (getCustomers() || []);
    const sortedCusts = [...activeCusts]
      .filter((c: Customer) => c.is_active !== false)
      .sort((a: Customer, b: Customer) => (a.name || "").localeCompare(b.name || ""));

    const existingCustIds = new Set((Array.isArray(routes) ? routes : []).map((r: RouteItem) => r.customer_id));
    const newStops: RouteItem[] = [];

    sortedCusts.forEach((c: Customer, idx: number) => {
      if (!existingCustIds.has(c.id)) {
        newStops.push({
          id: `route-${c.id}`,
          customer_id: c.id,
          name: c.name,
          address: c.address,
          city: c.city,
          territory: c.area || c.territory?.name || null,
          customer_type: c.customer_type,
          phone: c.phone,
          notes: "",
          day_of_week: ["Monday", "Tuesday", "Wednesday", "Thursday", "Saturday"][(routes.length + idx) % 5],
        });
      }
    });

    if (newStops.length === 0) {
      toast.info(`All ${routes.length} active outlets are already in the route plan.`);
      return;
    }

    const merged: RouteItem[] = [...routes, ...newStops];
    setRouteSaving(true);
    try {
      const syncRes = await persistRoutePlanVerified(merged, newStops);
      if (!syncRes.ok) {
        toast.error(`Failed to sync route plan with database: ${syncRes.error}`);
        return;
      }
      clearRouteTombstones(newStops.map((s) => s.customer_id));
      setRoutes(merged);
      toast.success(`Synced with CRM (${newStops.length} new stops added, total ${merged.length})`);
    } catch (err: any) {
      toast.error(`Failed to sync route plan: ${err?.message || "Server error"}`);
    } finally {
      setRouteSaving(false);
    }
  }

  const syncRoutesWithCustomers = syncRoutesWithCrm;

  const filteredRoutes = useMemo(() => {
    return routes.filter((r) => {
      const q = routeSearch.toLowerCase();
      const matchSearch =
        !q ||
        r.name.toLowerCase().includes(q) ||
        (r.city ?? "").toLowerCase().includes(q) ||
        (r.address ?? "").toLowerCase().includes(q) ||
        (r.phone ?? "").includes(q);
      const matchDay = !routeDayFilter || r.day_of_week === routeDayFilter;
      const matchArea =
        !routeAreaFilter ||
        (r.territory && r.territory.trim().toLowerCase() === routeAreaFilter.trim().toLowerCase()) ||
        (r.city && r.city.trim().toLowerCase() === routeAreaFilter.trim().toLowerCase());
      return matchSearch && matchDay && matchArea;
    });
  }, [routes, routeSearch, routeDayFilter, routeAreaFilter]);

  const todayKey = getDhakaTodayDateKey();
  const todayVisits = visits.filter((v) => getDhakaDateKey(v.visit_date) === todayKey);

  return (
    <div className="space-y-4">
      {/* Summary Stats */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Card interactive>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{t("today")} {t("visitLog" as string) || "Visits"}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-500/12 text-sky-600 dark:bg-sky-500/15 dark:text-sky-400 ring-1 ring-inset ring-sky-500/20">
                <MapPin className="h-4 w-4" />
              </div>
            </div>
            <p className="text-2xl font-bold tabular-nums tracking-tight mt-2 text-foreground">{todayVisits.length}</p>
          </CardContent>
        </Card>
        <Card interactive>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{t("routePlan") || "Planned Routes"}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-blue-500/12 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400 ring-1 ring-inset ring-blue-500/20">
                <Route className="h-4 w-4" />
              </div>
            </div>
            <p className="text-2xl font-bold tabular-nums tracking-tight mt-2 text-foreground">{routes.length}</p>
          </CardContent>
        </Card>
        <Card interactive>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{t("salesTarget")}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/12 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400 ring-1 ring-inset ring-amber-500/20">
                <Target className="h-4 w-4" />
              </div>
            </div>
            <p className="text-2xl font-bold tabular-nums tracking-tight mt-2 text-foreground">{targets.length}</p>
          </CardContent>
        </Card>
        <Card interactive>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{t("activeCustomers")}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400 ring-1 ring-inset ring-emerald-500/20">
                <TrendingUp className="h-4 w-4" />
              </div>
            </div>
            <p className="text-2xl font-bold tabular-nums tracking-tight mt-2 text-foreground">
              {customers.filter((c: any) => (c.status === "Active" || !c.status) && c.status !== "Inactive" && c.is_active !== false).length}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Action Buttons */}
      <div className="flex flex-wrap items-center justify-end gap-2">
          {isOfflineMode && (
            <Badge variant="outline" className="gap-1 border-amber-500/40 bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-400">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
              Offline Mode
            </Badge>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => loadData(true)}
            disabled={loading}
            title="Live cloud sync"
            className="gap-1.5"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin text-primary' : ''}`} />
            <span className="hidden sm:inline">{loading ? "Syncing..." : "Live Sync"}</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setHandoverModalOpen(true)}
            className="gap-1.5 border-emerald-300 text-emerald-700 hover:bg-emerald-50 dark:border-emerald-800 dark:text-emerald-400 dark:hover:bg-emerald-950/40 font-medium"
          >
            <Receipt className="h-4 w-4" /> Day-End Handover & Cash Slip
          </Button>
          {isManagerOrAdmin && (
            <Button size="sm" variant="outline" onClick={openNewTarget} className="gap-1.5">
              <Plus className="h-4 w-4" /> {t("salesTarget")}
            </Button>
          )}
          <Button size="sm" onClick={openVisit} className="gap-1.5">
            <Plus className="h-4 w-4" /> {t("newVisit")}
          </Button>
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="visits">{t("visitLog")}</TabsTrigger>
          <TabsTrigger value="targets">{t("salesTarget")}</TabsTrigger>
          <TabsTrigger value="route">{t("routePlan")}</TabsTrigger>
        </TabsList>

        {/* Tab 1: Visits */}
        <TabsContent value="visits">
          <Card>
            <CardContent className="p-0">
              {loading ? (
                <div className="flex h-64 items-center justify-center">
                  <Loader2 className="h-6 w-6 animate-spin text-primary" />
                </div>
              ) : visits.length === 0 ? (
                <EmptyState icon={<MapPin className="h-10 w-10" />} title={t("noData")} />
              ) : (
                <div>
                  {/* Mobile & Tablet Cards (< 1024px) */}
                  <div data-mobile-card-stack="" className="block lg:hidden">
                    {visits.map((v: Visit) => (
                      <div key={v.id} className="p-3.5 space-y-2.5 bg-card/50 hover:bg-muted/30 transition-colors">
                        <div className="flex items-start justify-between gap-2">
                          <div className="space-y-1 min-w-0">
                            <p className="font-semibold text-sm text-foreground leading-tight truncate">{v.customer?.name ?? "—"}</p>
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium bg-muted/80 text-foreground border border-border/60">
                              <User className="h-3 w-3 text-muted-foreground" />
                              {getUserName(v.visited_by, v.visited_by_name || (v as any).officer_name)}
                            </span>
                          </div>
                          <div className="text-right shrink-0">
                            <span className="text-xs text-muted-foreground block">{formatDateTime(v.visit_date)}</span>
                            <span className="text-xs font-medium text-primary">{timeAgo(v.visit_date)}</span>
                          </div>
                        </div>

                        {(v.purpose || v.outcome) && (
                          <div className="text-xs space-y-1 bg-muted/30 p-2 rounded-md border border-border/40">
                            {v.purpose && <div><span className="font-semibold text-muted-foreground">Purpose:</span> {v.purpose}</div>}
                            {v.outcome && <div><span className="font-semibold text-muted-foreground">Outcome:</span> {v.outcome}</div>}
                          </div>
                        )}

                        <div className="flex items-center justify-between pt-1 border-t border-border/40">
                          <div>
                            {v.latitude && v.longitude ? (
                              <a
                                href={`https://www.google.com/maps?q=${v.latitude},${v.longitude}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center hover:opacity-80 transition-opacity"
                              >
                                <Badge variant="secondary" className="text-[10px] gap-1 cursor-pointer">
                                  <MapPin className="h-2.5 w-2.5 text-sky-600" /> {v.latitude.toFixed(3)}, {v.longitude.toFixed(3)}
                                </Badge>
                              </a>
                            ) : (
                              <span className="text-xs text-muted-foreground">No GPS</span>
                            )}
                          </div>
                          {(isManagerOrAdmin || (Boolean(v.visited_by) && String(v.visited_by).trim() === currentUserId)) && (
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => setDeletingVisit(v)}
                              title={t("delete") || "Delete Visit"}
                              className="h-8 w-8 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Desktop Table (screens lg+ >= 1024px) */}
                  <div className="hidden lg:block rounded-md border">
                    <Table containerClassName="max-h-[calc(100vh-310px)] rounded-md">
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead>{t("customer")}</TableHead>
                          <TableHead>Sales Officer</TableHead>
                          <TableHead>{t("date")}</TableHead>
                          <TableHead>{t("purpose" as string) || "Purpose"}</TableHead>
                          <TableHead>{t("outcome" as string) || "Outcome"}</TableHead>
                          <TableHead>{t("warehouse" as string) || "Location"}</TableHead>
                          <TableHead className="text-right sticky right-0 top-0 z-30 bg-white/85 dark:bg-slate-900/90 backdrop-blur-md shadow-[-4px_0_8px_-2px_rgba(15,23,42,0.06)]">{t("actions")}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {visits.map((v: Visit) => (
                          <TableRow key={v.id}>
                            <TableCell className="font-medium">{v.customer?.name ?? "—"}</TableCell>
                            <TableCell className="text-sm">
                              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium bg-muted/80 text-foreground border border-border/60 whitespace-nowrap">
                                <User className="h-3 w-3 text-muted-foreground" />
                                {getUserName(v.visited_by, v.visited_by_name || (v as any).officer_name)}
                              </span>
                            </TableCell>
                            <TableCell className="text-sm">{formatDateTime(v.visit_date)}</TableCell>
                            <TableCell className="text-sm">{v.purpose ?? "—"}</TableCell>
                            <TableCell className="text-sm">{v.outcome ?? "—"}</TableCell>
                            <TableCell>
                              {v.latitude && v.longitude ? (
                                <a
                                  href={`https://www.google.com/maps?q=${v.latitude},${v.longitude}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center hover:opacity-80 transition-opacity"
                                  title="Open location in Google Maps"
                                >
                                  <Badge variant="secondary" className="text-[10px] gap-1 cursor-pointer">
                                    <MapPin className="h-2.5 w-2.5" /> {v.latitude.toFixed(3)}, {v.longitude.toFixed(3)}
                                  </Badge>
                                </a>
                              ) : (
                                <span className="text-xs text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <TableCell className="text-right sticky right-0 z-10 bg-white/85 dark:bg-slate-900/90 backdrop-blur-md shadow-[-4px_0_8px_-2px_rgba(15,23,42,0.06)]">
                              {(isManagerOrAdmin || (Boolean(v.visited_by) && String(v.visited_by).trim() === currentUserId)) ? (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  onClick={() => setDeletingVisit(v)}
                                  title={t("delete") || "Delete Visit"}
                                  className="h-8 w-8 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              ) : (
                                <span className="text-xs text-muted-foreground">—</span>
                              )}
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

        {/* Tab 2: Sales Targets */}
        <TabsContent value="targets">
          <Card>
            <CardContent className="p-0">
              {targets.length === 0 ? (
                <EmptyState
                  icon={<Target className="h-10 w-10" />}
                  title={t("noData")}
                  description="No sales targets set. Click 'Sales Target' above to add one."
                />
              ) : (
                <div>
                  {/* Mobile & Tablet Cards (< 1024px) */}
                  <div data-mobile-card-stack="" className="block lg:hidden">
                    {targets.map((tg: SalesTarget) => {
                      const { achieved, targetPercentage } = computeTargetMetrics(tg);
                      return (
                        <div key={tg.id} className="p-3.5 space-y-2.5 bg-card/50 hover:bg-muted/30 transition-colors">
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <Badge variant="secondary" className="text-[10px] mb-1 font-semibold">
                                {t(tg.period.toLowerCase())}
                              </Badge>
                              <p className="text-xs text-muted-foreground">{tg.period_start} → {tg.period_end}</p>
                            </div>
                            <div className="text-right">
                              <span className="text-xs text-muted-foreground block">Target</span>
                              <span className="text-sm font-bold text-foreground">{formatBDT(tg.target_amount)}</span>
                            </div>
                          </div>

                          <div className="space-y-1.5">
                            <div className="flex items-center justify-between text-xs">
                              <span className="text-muted-foreground">Achieved: <strong className="text-emerald-600 font-semibold">{formatBDT(achieved)}</strong></span>
                              <span className="font-bold text-foreground">{targetPercentage}%</span>
                            </div>
                            <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
                              <div
                                className={cn(
                                  "h-full transition-all",
                                  targetPercentage >= 100 ? "bg-emerald-500" : "bg-primary"
                                )}
                                style={{ width: `${Math.min(100, Math.max(0, targetPercentage))}%` }}
                              />
                            </div>
                          </div>

                          {isManagerOrAdmin && (
                            <div className="flex items-center justify-end gap-1 pt-1 border-t border-border/40">
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 text-xs gap-1"
                                onClick={() => handleEditTarget(tg)}
                              >
                                <Pencil className="h-3.5 w-3.5" />
                                <span>Edit</span>
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 text-xs gap-1 text-destructive hover:bg-destructive/10"
                                onClick={() => handleDeleteTarget(tg)}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>Delete</span>
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* Desktop Table (screens lg+ >= 1024px) */}
                  <div className="hidden lg:block rounded-md border">
                    <Table containerClassName="max-h-[calc(100vh-310px)] rounded-md">
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead>{t("period")}</TableHead>
                          <TableHead>{t("startDate")}</TableHead>
                          <TableHead>{t("endDate")}</TableHead>
                          <TableHead className="text-right">{t("targetAmount")}</TableHead>
                          <TableHead className="text-right">{t("achieved")}</TableHead>
                          <TableHead>{t("progress")}</TableHead>
                          <TableHead className="text-right sticky right-0 top-0 z-30 bg-white/85 dark:bg-slate-900/90 backdrop-blur-md shadow-[-4px_0_8px_-2px_rgba(15,23,42,0.06)]">{t("actions")}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {targets.map((tg: SalesTarget) => {
                          const { achieved, targetPercentage } = computeTargetMetrics(tg);
                          return (
                            <TableRow key={tg.id}>
                              <TableCell>
                                <Badge variant="secondary" className="text-[10px]">
                                  {t(tg.period.toLowerCase())}
                                </Badge>
                              </TableCell>
                              <TableCell className="text-sm">{tg.period_start}</TableCell>
                              <TableCell className="text-sm">{tg.period_end}</TableCell>
                              <TableCell className="text-right font-medium">
                                {formatBDT(tg.target_amount)}
                              </TableCell>
                              <TableCell className="text-right text-emerald-600 font-medium">
                                {formatBDT(achieved)}
                              </TableCell>
                              <TableCell>
                                <div className="flex items-center gap-2">
                                  <div className="h-2 w-20 rounded-full bg-muted overflow-hidden">
                                    <div
                                      className={cn(
                                        "h-full transition-all",
                                        targetPercentage >= 100 ? "bg-emerald-500" : "bg-primary"
                                      )}
                                      style={{ width: `${Math.min(100, Math.max(0, targetPercentage))}%` }}
                                    />
                                  </div>
                                  {targetPercentage >= 100 ? (
                                    <Badge
                                      variant="outline"
                                      className="text-[10px] px-1.5 py-0.5 border-emerald-500 text-emerald-600 bg-emerald-50 dark:bg-emerald-950/30 whitespace-nowrap font-semibold"
                                    >
                                      {isBengaliMode()
                                        ? `${toBnDigit(targetPercentage)}% অর্জিত`
                                        : `${targetPercentage}% Target Achieved`}
                                    </Badge>
                                  ) : (
                                    <span className="text-xs font-medium">
                                      {isBengaliMode() ? `${toBnDigit(targetPercentage)}%` : `${targetPercentage}%`}
                                    </span>
                                  )}
                                </div>
                              </TableCell>
                              <TableCell className="text-right sticky right-0 z-10 bg-white/85 dark:bg-slate-900/90 backdrop-blur-md shadow-[-4px_0_8px_-2px_rgba(15,23,42,0.06)]">
                                {isManagerOrAdmin ? (
                                  <div className="flex justify-end gap-1">
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      onClick={() => handleEditTarget(tg)}
                                      title={t("edit") || "Edit Target"}
                                    >
                                      <Pencil className="h-3.5 w-3.5" />
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      onClick={() => handleDeleteTarget(tg)}
                                      title={t("delete") || "Delete Target"}
                                    >
                                      <Trash2 className="h-3.5 w-3.5 text-destructive" />
                                    </Button>
                                  </div>
                                ) : (
                                  <span className="text-xs text-muted-foreground">—</span>
                                )}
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

        {/* Tab 3: Route Plan */}
        <TabsContent value="route">
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <CardTitle className="text-base">{t("routePlan")}</CardTitle>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Sequence and manage sales visit stops, re-order sequence, or sync dynamically with CRM customers.
                  </p>
                </div>
                {isManagerOrAdmin && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setAreaModalOpen(true)}
                      className="gap-1.5"
                    >
                      <MapPin className="h-3.5 w-3.5" />
                      <span>Manage Areas</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={syncRoutesWithCustomers}
                      className="gap-1.5"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>Sync with CRM</span>
                    </Button>
                    <Button
                      size="sm"
                      onClick={() => {
                        setRouteForm({
                          day_of_week: todayDhakaDay,
                          notes: "",
                          customer_id: customers[0]?.id || "",
                        });
                        setAddRouteOpen(true);
                      }}
                      className="gap-1.5"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add Stop</span>
                    </Button>
                  </div>
                )}
              </div>

              {/* Filters */}
              <div className="flex flex-wrap items-center gap-2 pt-3 border-t mt-3">
                <div className="relative flex-1 min-w-[200px] max-w-sm">
                  <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                  <Input
                    placeholder="Search route stops..."
                    value={routeSearch}
                    onChange={(e) => setRouteSearch(e.target.value)}
                    className="pl-8 h-8 text-xs"
                  />
                </div>
                <Button
                  type="button"
                  variant={routeDayFilter === todayDhakaDay ? "default" : "outline"}
                  size="sm"
                  onClick={() =>
                    setRouteDayFilter((prev) => (prev === todayDhakaDay ? "" : todayDhakaDay))
                  }
                  className="h-8 text-xs px-2.5 shrink-0"
                  title={`Filter route plan for today (${todayDhakaDay}, Asia/Dhaka)`}
                >
                  Today ({todayDhakaDay})
                </Button>
                <Select
                  value={routeDayFilter}
                  onChange={(e) => setRouteDayFilter(e.target.value)}
                  className="h-8 text-xs w-36"
                >
                  <option value="">All Days</option>
                  {daysOfWeek.map((d) => (
                    <option key={d} value={d}>
                      {d}{d === todayDhakaDay ? " (Today)" : ""}
                    </option>
                  ))}
                </Select>
                <Select
                  value={routeAreaFilter}
                  onChange={(e) => setRouteAreaFilter(e.target.value)}
                  className="h-8 text-xs w-40"
                >
                  <option value="">All Areas</option>
                  {areas.map((ar) => (
                    <option key={ar.id} value={ar.name}>
                      {ar.name}
                    </option>
                  ))}
                </Select>
                {(routeSearch || routeDayFilter || routeAreaFilter) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setRouteSearch("");
                      setRouteDayFilter("");
                      setRouteAreaFilter("");
                    }}
                    className="h-8 text-xs px-2"
                  >
                    Clear Filter
                  </Button>
                )}
                <span className="text-xs text-muted-foreground ml-auto">
                  {lang === "bn"
                    ? `${toBnDigit(routes.length)} টি স্টপের মধ্যে ${toBnDigit(filteredRoutes.length)} টি প্রদর্শিত`
                    : `${filteredRoutes.length} of ${routes.length} stops`}
                </span>
              </div>
            </CardHeader>

            <CardContent>
              {filteredRoutes.length === 0 ? (
                <EmptyState
                  icon={<Route className="h-10 w-10" />}
                  title="No route stops found"
                  description={
                    routeSearch || routeDayFilter
                      ? "Try adjusting your search filters."
                      : "Click 'Sync with CRM' or 'Add Stop' to populate the route plan."
                  }
                />
              ) : (
                <div>
                  {/* Mobile & Tablet Cards (< 1024px) */}
                  <div data-mobile-card-stack="" className="block lg:hidden">
                    {filteredRoutes.map((r: RouteItem) => {
                      const originalIndex = routes.findIndex((item: RouteItem) => item.id === r.id);
                      return (
                        <div key={r.id} className="p-3.5 space-y-2.5 bg-card/50 hover:bg-muted/30 transition-colors">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex items-start gap-2.5 min-w-0">
                              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary mt-0.5">
                                {originalIndex + 1}
                              </span>
                              <div className="space-y-0.5 min-w-0">
                                <p className="font-semibold text-sm text-foreground leading-tight truncate">{r.name}</p>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  {r.customer_type && (
                                    <Badge variant="secondary" className="text-[10px]">{r.customer_type}</Badge>
                                  )}
                                  {r.day_of_week && (
                                    <Badge variant="outline" className="text-[10px] text-blue-600 border-blue-200 dark:border-blue-800">
                                      {r.day_of_week}
                                    </Badge>
                                  )}
                                </div>
                              </div>
                            </div>

                            {/* Move Up/Down Buttons (Managers/Admins only) */}
                            {isManagerOrAdmin && (
                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  type="button"
                                  disabled={originalIndex <= 0}
                                  onClick={() => moveRouteUp(originalIndex)}
                                  className="p-1 rounded text-muted-foreground hover:bg-muted disabled:opacity-20"
                                  title="Move Stop Up"
                                >
                                  <ArrowUp className="h-4 w-4" />
                                </button>
                                <button
                                  type="button"
                                  disabled={originalIndex >= routes.length - 1}
                                  onClick={() => moveRouteDown(originalIndex)}
                                  className="p-1 rounded text-muted-foreground hover:bg-muted disabled:opacity-20"
                                  title="Move Stop Down"
                                >
                                  <ArrowDown className="h-4 w-4" />
                                </button>
                              </div>
                            )}
                          </div>

                          <div className="text-xs text-muted-foreground space-y-1">
                            {[r.address, r.city, r.territory].filter(Boolean).length > 0 && (
                              <p className="truncate flex items-center gap-1">
                                <MapPin className="h-3 w-3 shrink-0 text-sky-500" />
                                <span>{[r.address, r.city, r.territory].filter(Boolean).join(", ")}</span>
                              </p>
                            )}
                            {r.phone && (
                              <p>
                                <a href={`tel:${r.phone}`} className="inline-flex items-center gap-1 hover:text-primary transition-colors">
                                  <Phone className="h-3 w-3 text-emerald-500" />
                                  <span>{r.phone}</span>
                                </a>
                              </p>
                            )}
                            {r.notes && (
                              <p className="text-amber-600 dark:text-amber-400 italic text-[11px] truncate">
                                Note: {r.notes}
                              </p>
                            )}
                          </div>

                          {isManagerOrAdmin && (
                            <div className="flex items-center justify-end gap-1 pt-1 border-t border-border/40">
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 text-xs gap-1"
                                onClick={() => {
                                  setEditingRoute(r);
                                  setRouteForm({
                                    day_of_week: r.day_of_week || "Monday",
                                    notes: r.notes || "",
                                  });
                                  setRouteModalOpen(true);
                                }}
                              >
                                <Pencil className="h-3.5 w-3.5" />
                                <span>Edit</span>
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 text-xs gap-1 text-destructive hover:bg-destructive/10"
                                onClick={() => removeRoute(r.id)}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>Remove</span>
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* Desktop Table (screens lg+ >= 1024px) */}
                  <div className="hidden lg:block rounded-md border">
                    <Table containerClassName="max-h-[calc(100vh-310px)] rounded-md">
                      <TableHeader>
                        <TableRow className="hover:bg-transparent">
                          <TableHead className="w-12 text-center">#</TableHead>
                          <TableHead className="w-16 text-center">Order</TableHead>
                          <TableHead>{t("customer")}</TableHead>
                          <TableHead>Day</TableHead>
                          <TableHead>Location</TableHead>
                          <TableHead>Contact</TableHead>
                          <TableHead>Notes</TableHead>
                          <TableHead className="text-right sticky right-0 top-0 z-30 bg-white/85 dark:bg-slate-900/90 backdrop-blur-md shadow-[-4px_0_8px_-2px_rgba(15,23,42,0.06)]">{t("actions")}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredRoutes.map((r: RouteItem) => {
                          const originalIndex = routes.findIndex((item: RouteItem) => item.id === r.id);
                          return (
                            <TableRow key={r.id}>
                              <TableCell className="text-center font-bold text-primary">
                                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-primary/10 text-xs mx-auto">
                                  {originalIndex + 1}
                                </span>
                              </TableCell>
                              <TableCell className="text-center">
                                {isManagerOrAdmin ? (
                                  <div className="flex items-center justify-center gap-0.5">
                                    <button
                                      type="button"
                                      disabled={originalIndex <= 0}
                                      onClick={() => moveRouteUp(originalIndex)}
                                      className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-20 disabled:hover:text-muted-foreground transition-opacity"
                                      title="Move Stop Up"
                                    >
                                      <ArrowUp className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={originalIndex >= routes.length - 1}
                                      onClick={() => moveRouteDown(originalIndex)}
                                      className="p-1 text-muted-foreground hover:text-foreground disabled:opacity-20 disabled:hover:text-muted-foreground transition-opacity"
                                      title="Move Stop Down"
                                    >
                                      <ArrowDown className="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                ) : (
                                  <span className="text-xs text-muted-foreground">—</span>
                                )}
                              </TableCell>
                              <TableCell>
                                <div className="flex items-center gap-2">
                                  <span className="text-sm font-semibold whitespace-nowrap">{r.name}</span>
                                  {r.customer_type && (
                                    <Badge variant="secondary" className="text-[10px]">
                                      {r.customer_type}
                                    </Badge>
                                  )}
                                </div>
                              </TableCell>
                              <TableCell>
                                {r.day_of_week ? (
                                  <Badge variant="outline" className="text-[10px] text-blue-600 border-blue-200 dark:border-blue-800 whitespace-nowrap">
                                    {r.day_of_week}
                                  </Badge>
                                ) : "—"}
                              </TableCell>
                              <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                                {[r.address, r.city, r.territory].filter(Boolean).join(", ") || "—"}
                              </TableCell>
                              <TableCell className="text-xs whitespace-nowrap">
                                {r.phone || "—"}
                              </TableCell>
                              <TableCell className="text-xs text-amber-600 dark:text-amber-400 max-w-xs truncate">
                                {r.notes || "—"}
                              </TableCell>
                              <TableCell className="text-right sticky right-0 z-10 bg-white/85 dark:bg-slate-900/90 backdrop-blur-md shadow-[-4px_0_8px_-2px_rgba(15,23,42,0.06)]">
                                {isManagerOrAdmin ? (
                                  <div className="flex items-center justify-end gap-1">
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      onClick={() => {
                                        setEditingRoute(r);
                                        setRouteForm({
                                          day_of_week: r.day_of_week || "Monday",
                                          notes: r.notes || "",
                                        });
                                        setRouteModalOpen(true);
                                      }}
                                      title="Edit Stop Details"
                                      className="h-8 w-8"
                                    >
                                      <Pencil className="h-3.5 w-3.5" />
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      onClick={() => removeRoute(r.id)}
                                      title="Remove Stop"
                                      className="h-8 w-8 text-destructive hover:bg-destructive/10"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </Button>
                                  </div>
                                ) : (
                                  <span className="text-xs text-muted-foreground">—</span>
                                )}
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
      </Tabs>

      {/* Visit Modal */}
      <LogVisitModal
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        customers={customers}
        onSave={handleSaveVisit}
        saving={saving}
      />

      {/* Evening Handover & Reconciliation Modal */}
      <EveningHandoverModal
        open={handoverModalOpen}
        onClose={() => setHandoverModalOpen(false)}
      />

      {/* Delete Visit Confirmation Dialog */}
      <Dialog
        open={!!deletingVisit}
        onClose={() => !deletingVisitLoading && setDeletingVisit(null)}
        title={t("confirmDelete") || "Delete Visit Log"}
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-sm text-foreground">
            Are you sure you want to delete this visit log entry?
          </p>
          {deletingVisit && (
            <div className="rounded-lg bg-muted/60 border p-3 text-xs space-y-1">
              <p><span className="font-semibold text-foreground">Customer:</span> {deletingVisit.customer?.name ?? "—"}</p>
              <p><span className="font-semibold text-foreground">Date:</span> {formatDateTime(deletingVisit.visit_date)}</p>
              {deletingVisit.purpose && (
                <p><span className="font-semibold text-foreground">Purpose:</span> {deletingVisit.purpose}</p>
              )}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setDeletingVisit(null)}
              disabled={deletingVisitLoading}
            >
              {t("cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => handleDeleteVisit(deletingVisit)}
              disabled={deletingVisitLoading}
              className="gap-1.5"
            >
              {deletingVisitLoading && <Loader2 className="h-4 w-4 animate-spin" />}
              {t("delete")}
            </Button>
          </div>
        </div>
      </Dialog>

      {/* Sales Target Modal (Create & Edit) */}
      <SalesTargetModal
        open={targetModalOpen}
        onClose={() => {
          setTargetModalOpen(false);
          setEditingTarget(null);
        }}
        target={editingTarget}
        users={users}
        onSave={handleSaveTarget}
        saving={savingTarget}
      />

      {/* Edit Route Stop Modal */}
      <Dialog
        open={routeModalOpen}
        onClose={() => setRouteModalOpen(false)}
        title={`Edit Route Stop — ${editingRoute?.name ?? ""}`}
        size="sm"
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>Scheduled Day</Label>
            <Select
              value={routeForm.day_of_week}
              onChange={(e) => setRouteForm({ ...routeForm, day_of_week: e.target.value })}
            >
              {daysOfWeek.map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Notes / Route Instructions</Label>
            <Textarea
              value={routeForm.notes}
              onChange={(e) => setRouteForm({ ...routeForm, notes: e.target.value })}
              placeholder="e.g. Morning delivery, collect payment, etc."
              rows={3}
            />
          </div>
        </div>
        <div className="flex justify-end gap-2 mt-6">
          <Button variant="outline" onClick={() => setRouteModalOpen(false)}>{t("cancel")}</Button>
          <Button onClick={saveRouteEdit}>{t("save")}</Button>
        </div>
      </Dialog>

      {/* Add Customer to Route Modal */}
      <Dialog
        open={addRouteOpen}
        onClose={() => setAddRouteOpen(false)}
        title="Add Customer Stop to Route Plan"
        size="sm"
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>{t("selectCustomer")}</Label>
            <Select
              value={routeForm.customer_id}
              onChange={(e) => setRouteForm({ ...routeForm, customer_id: e.target.value })}
            >
              <option value="">— Select Customer —</option>
              {customers.map((c: Customer) => {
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
          </div>
          <div className="space-y-1.5">
            <Label>Scheduled Day</Label>
            <Select
              value={routeForm.day_of_week}
              onChange={(e) => setRouteForm({ ...routeForm, day_of_week: e.target.value })}
            >
              {daysOfWeek.map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Notes / Route Instructions</Label>
            <Textarea
              value={routeForm.notes}
              onChange={(e) => setRouteForm({ ...routeForm, notes: e.target.value })}
              placeholder="e.g. Morning delivery, collect payment, etc."
              rows={2}
            />
          </div>
        </div>
        <div className="flex justify-end gap-2 mt-6">
          <Button variant="outline" onClick={() => setAddRouteOpen(false)}>{t("cancel")}</Button>
          <Button
            onClick={() => {
              if (!routeForm.customer_id) {
                toast.error(t("selectCustomer"));
                return;
              }
              addCustomerToRoute(routeForm.customer_id);
            }}
          >
            {t("addCustomer") || "Add Stop"}
          </Button>
        </div>
      </Dialog>

      {/* Dynamic Area Management Modal */}
      <AreaManagementModal
        open={areaModalOpen}
        onClose={() => setAreaModalOpen(false)}
      />
    </div>
  );
}
