import { useEffect, useState, useMemo, useRef } from "react";
import { supabase, SUPABASE_TABLE_SELECTS, type Customer, type Territory, type Order, type Collection } from "@/lib/supabase";
import { fetchAllPaginated } from "@/lib/supabaseQuery";
import { useI18n } from "@/lib/i18n";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui/empty";
import { formatBDT, formatDate, toBnDigit } from "@/lib/utils";
import { exportToExcel } from "@/lib/export";
import { Plus, Search, Pencil, Trash2, Download, Users, Phone, Loader2, BookOpen, ShieldCheck, Sparkles, User, X, RefreshCw, Wallet, Building2, AlertTriangle } from "lucide-react";
import { useUsers } from "@/context/UsersContext";
import { toast } from "sonner";
import { useAutoSync } from "@/hooks/useAutoSync";
import { useRouter } from "@/router";
import { CustomerLedgerModal } from "@/components/CustomerLedgerModal";
import { AddCustomerModal, parseCustomerNotes } from "@/components/AddCustomerModal";
import { PaymentReminderModal } from "@/components/PaymentReminderModal";
import { encodeCustomerNotes, triggerGlobalLiveSync, clearCloudPullThrottle } from "@/utils/cloudSync";

const customerTypes = ["Dealer", "Retailer", "Wholesale"] as const;
const dueStatuses = ["Clear", "Overdue", "Partial"] as const;

import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  deleteCustomer,
  updateCustomer,
  saveCustomer,
  getOrders,
  getCollections,
  getDeletedIds,
  getCustomers,
  getAreas,
  type Area,
  mergeAndEnrichCustomers,
  reconcileOrdersWithRemote,
  reconcileCollectionsWithRemote,
  calculateCustomerDues,
  r2,
  deduplicateCollections,
  isPendingOfflineRecord,
  dispatchGlobalStateUpdate,
} from "@/utils/localStore";

export function CustomersPage() {
  const { t, lang } = useI18n();
  const { profile, user } = useAuth();
  const { query, navigate } = useRouter();

  const { isManagerOrAdmin, isFinancialAuditor } = resolveVerifiedRole(profile, user);

  const currentUserId = profile?.id || user?.id;
  const currentTerritoryId = profile?.territory_id || null;

  // [AUTH-04] Strict Territory & Assigned-Officer Isolation Rule:
  // - Managers, Admins, and Financial Auditors can view all customers.
  // - Sales Officers cannot view or modify another officer's explicitly assigned customers or territories.
  // - Unassigned pool customers remain accessible when territory matches or is unassigned.
  const canViewCustomer = (c?: Customer | null): boolean => {
    if (isManagerOrAdmin || isFinancialAuditor) return true;
    if (!c) return false;
    const ownerId = c.assigned_to || (c as any).sales_rep_id || null;
    if (ownerId && currentUserId && String(ownerId) !== String(currentUserId)) {
      return false;
    }
    if (currentTerritoryId && c.territory_id && String(c.territory_id) !== String(currentTerritoryId)) {
      return false;
    }
    return true;
  };

  const canModifyCustomer = (c?: Customer | null): boolean => {
    if (isManagerOrAdmin) return true;
    if (!c) return false;
    if (currentTerritoryId && c.territory_id && String(c.territory_id) !== String(currentTerritoryId)) {
      return false;
    }
    const ownerId = c.assigned_to || (c as any).created_by || (c as any).sales_rep_id;
    return Boolean(currentUserId && ownerId && String(ownerId) === String(currentUserId));
  };
  const [loading, setLoading] = useState(true);
  const [customers, setCustomers] = useState<Customer[]>(() => getCustomers());
  const [orders, setOrders] = useState<Order[]>(() => getOrders());
  const [collections, setCollections] = useState<Collection[]>(() => getCollections());
  const [territories, setTerritories] = useState<Territory[]>([]);
  const [isOfflineMode, setIsOfflineMode] = useState<boolean>(() => typeof navigator !== "undefined" && !navigator.onLine);
  const [search, setSearch] = useState(() => query.search || "");
  const [typeFilter, setTypeFilter] = useState("");
  const [dueFilter, setDueFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [selectedLedgerCustomer, setSelectedLedgerCustomer] = useState<Customer | null>(null);
  const [reminderModalOpen, setReminderModalOpen] = useState(false);
  const [selectedReminderCustomer, setSelectedReminderCustomer] = useState<Customer | null>(null);
  const [selectedReminderDue, setSelectedReminderDue] = useState(0);
  const [editing, setEditing] = useState<Customer | null>(null);
  const { getUserName, salesOfficers } = useUsers();
  const [areas, setAreas] = useState<Area[]>(() => getAreas());
  const [areaFilter, setAreaFilter] = useState("");
  const [officerFilter, setOfficerFilter] = useState("");
  const [updatingStatusId, setUpdatingStatusId] = useState<string | null>(null);
  const [deletingCustomerId, setDeletingCustomerId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const loadVersionRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    void loadData();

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

    let realtimeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReload = () => {
      if (realtimeTimer) clearTimeout(realtimeTimer);
      realtimeTimer = setTimeout(() => {
        if (mountedRef.current) void loadData();
      }, 450);
    };

    // PERF-02: Reuse the single global RealtimeSyncManager stream instead of a duplicate page channel
    const CUSTOMERS_TABLES = new Set(["customers", "orders", "collections"]);
    const handleScopedRealtime = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const eventType = String(detail?.type || "");
      if (eventType !== "realtime_cdc" && eventType !== "scoped_pull_completed") return;
      const changed: string[] = [];
      if (typeof detail?.table === "string") changed.push(detail.table);
      if (Array.isArray(detail?.tables)) changed.push(...detail.tables);
      if (Array.isArray(detail?.updatedTables)) changed.push(...detail.updatedTables);
      if (changed.some((t) => CUSTOMERS_TABLES.has(t))) {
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

  // Anti-stale data: auto re-fetch on window focus, visibility change, and mobile app resume
  useAutoSync(
    () => {
      void loadData(false);
    },
    true,
    5000,
    0,
    ["customers", "orders", "collections"],
  );

  async function loadData(isManual = false) {
    const myVersion = ++loadVersionRef.current;
    if (isManual) {
      setLoading(true);
    }
    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Customers fetch timeout")), 15000)
      );
      // CALC-14: Paginated fetches beyond PostgREST's 1,000-row cap so lifetime customer dues never truncate
      const [cRes, tRes, oRes, colRes] = await Promise.race([
        Promise.all([
          fetchAllPaginated<any>(
            (from, to) =>
              supabase.from("customers").select("*, territory:territories(*)").order("name", { ascending: true }).range(from, to),
            { label: "Customers list" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("territories").select("*").order("name").range(from, to),
            { label: "Customers territories" },
          ),
          fetchAllPaginated<any>(
            (from, to) =>
              supabase.from("orders").select(SUPABASE_TABLE_SELECTS.ordersWithItemsAndCustomer).order("order_date", { ascending: false }).range(from, to),
            { label: "Customers orders" },
          ),
          fetchAllPaginated<any>(
            (from, to) =>
              supabase.from("collections").select(SUPABASE_TABLE_SELECTS.collections).order("collection_date", { ascending: false }).range(from, to),
            { label: "Customers collections" },
          ),
        ]),
        timeoutPromise,
      ]);
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;

      let custData: Customer[] | null = !cRes.error && Array.isArray(cRes.data) ? (cRes.data as Customer[]) : null;
      if (cRes.error) {
        console.warn("Customers joined select notice, attempting fallback query:", cRes?.error?.message);
        const fbRes = await fetchAllPaginated<any>(
          (from, to) => supabase.from("customers").select("*").order("name", { ascending: true }).range(from, to),
          { label: "Customers flat fallback" },
        );
        if (!mountedRef.current || myVersion !== loadVersionRef.current) return;
        if (!fbRes.error && Array.isArray(fbRes.data)) {
          custData = fbRes.data as Customer[];
        }
      }

      if (custData && mountedRef.current) {
        // Silent cache persistence on reads (never broadcast cross-device mutation storms!)
        const enriched = mergeAndEnrichCustomers(custData, { persist: true, silent: true });
        setCustomers(enriched);
        if (isManual) {
          toast.success(`Live sync: ${enriched.length} customers/outlets synchronized`);
        }
      } else if (!custData && mountedRef.current) {
        setCustomers((prev) => (prev.length > 0 ? prev : getCustomers()));
        setIsOfflineMode(true);
        if (isManual) {
          toast.error("Unable to load latest customers from cloud. Showing cached records.");
        }
      }
      if (tRes.data && mountedRef.current) {
        setTerritories(tRes.data);
      }
      if (!oRes.error && Array.isArray(oRes.data)) {
        const reconciledOrders = reconcileOrdersWithRemote(oRes.data as unknown as Order[], { persist: true, silent: true });
        if (mountedRef.current) setOrders(reconciledOrders);
      }
      if (!colRes.error && Array.isArray(colRes.data)) {
        const reconciledCols = reconcileCollectionsWithRemote(colRes.data as unknown as Collection[], { persist: true, silent: true });
        if (mountedRef.current) setCollections(reconciledCols);
      }
      setIsOfflineMode(false);
    } catch (err: any) {
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;
      console.warn("Using local customer cache due to fetch error:", err);
      setCustomers((prev) => (prev.length > 0 ? prev : getCustomers()));
      setOrders((prev) => (prev.length > 0 ? prev : getOrders()));
      setCollections((prev) => (prev.length > 0 ? prev : getCollections()));
      setIsOfflineMode(true);
      if (isManual) {
        toast.error(err?.message || "Network error synchronizing customers. Showing cached records.");
      }
    } finally {
      if (mountedRef.current && myVersion === loadVersionRef.current) setLoading(false);
    }
  }

  // Dynamic ledger calculation matching unified calculateCustomerDues
  const { dueMap: customerDueMap } = useMemo(() => {
    return calculateCustomerDues(customers, orders, deduplicateCollections(collections));
  }, [customers, orders, collections]);

  const filtered = useMemo(() => {
    return [...customers]
      .filter((c) => {
        if (!canViewCustomer(c)) return false;
        const s = search.trim().toLowerCase();
        const sNorm = s.replace(/[-_\s]/g, "");
        const dueInfo = customerDueMap.get(c.id);
        const dueStatus = dueInfo?.status || c.due_status || "Clear";

        // Party code matching (handles "SAD-0001", "sad0001", "SAD", etc.)
        const rawPartyCode = c.party_code || (c as any).partyCode || (c as any).code || "";
        const partyCode = rawPartyCode.toLowerCase();
        const partyCodeNorm = partyCode.replace(/[-_\s]/g, "");

        const outletName = (c.outlet_name || "").toLowerCase();
        const name = (c.name || "").toLowerCase();
        const contactPerson = (c.contact_person || "").toLowerCase();
        const phone = (c.phone ?? "").toLowerCase();
        const altPhone = (c.alt_phone ?? "").toLowerCase();
        const phoneNorm = phone.replace(/[-_\s]/g, "");
        const altPhoneNorm = altPhone.replace(/[-_\s]/g, "");
        const license = (c.trade_license_number ?? "").toLowerCase();

        const matchSearch =
          !s ||
          outletName.includes(s) ||
          name.includes(s) ||
          contactPerson.includes(s) ||
          phone.includes(s) ||
          altPhone.includes(s) ||
          (sNorm.length > 0 && phoneNorm.includes(sNorm)) ||
          (sNorm.length > 0 && altPhoneNorm.includes(sNorm)) ||
          license.includes(s) ||
          partyCode.includes(s) ||
          (sNorm.length > 0 && partyCodeNorm.includes(sNorm));

        const matchType = !typeFilter || c.customer_type === typeFilter;
        const matchDue = !dueFilter || dueStatus === dueFilter;
        const matchArea =
          !areaFilter ||
          (c.area && c.area.trim().toLowerCase() === areaFilter.trim().toLowerCase()) ||
          (c.city && c.city.trim().toLowerCase() === areaFilter.trim().toLowerCase());
        const matchStatus =
          !statusFilter ||
          (statusFilter === "Inactive"
            ? c.status === "Inactive" || c.is_active === false
            : c.status !== "Inactive" && c.is_active !== false);
        const matchOfficer =
          !officerFilter ||
          String(c.assigned_to || (c as any).sales_rep_id || (c as any).created_by) === String(officerFilter);
        return matchSearch && matchType && matchDue && matchArea && matchStatus && matchOfficer;
      })
      .sort((a, b) => (a.outlet_name || a.name || "").localeCompare(b.outlet_name || b.name || ""));
  }, [customers, search, typeFilter, dueFilter, areaFilter, statusFilter, officerFilter, customerDueMap, isManagerOrAdmin, isFinancialAuditor, currentUserId, currentTerritoryId]);

  useEffect(() => {
    if (query.search && query.search !== search) {
      setSearch(query.search);
    }
    if (query.ledger && (query.id || query.customer || query.search)) {
      let target: Customer | undefined;
      if (query.id) {
        target = customers.find((c) => String(c.id).trim() === String(query.id).trim());
      }
      if (!target) {
        const targetQuery = (query.customer || query.search || "").trim().toLowerCase();
        const targetQueryNorm = targetQuery.replace(/[-_\s]/g, "");
        target = customers.find((c) => {
          const rawPartyCode = c.party_code || (c as any).partyCode || (c as any).code || "";
          const partyCode = rawPartyCode.toLowerCase();
          const partyCodeNorm = partyCode.replace(/[-_\s]/g, "");
          return (
            c.id === targetQuery ||
            (partyCode && (partyCode === targetQuery || partyCode.includes(targetQuery))) ||
            (targetQueryNorm.length > 0 && partyCodeNorm.includes(targetQueryNorm)) ||
            (c.outlet_name && c.outlet_name.toLowerCase().includes(targetQuery)) ||
            (c.name && c.name.toLowerCase().includes(targetQuery))
          );
        });
      }
      if (target) {
        const dueInfo = customerDueMap.get(target.id);
        setSelectedLedgerCustomer({
          ...target,
          current_due: dueInfo ? dueInfo.due : Number(target.current_due || 0),
          due_status: dueInfo ? dueInfo.status : (target.due_status || "Clear"),
          opening_balance: target.opening_balance ?? 0,
        });
        setLedgerOpen(true);
      }
    }
  }, [query.search, query.ledger, query.id, query.customer, customers, customerDueMap]);

  function openNew() {
    setEditing(null);
    setDialogOpen(true);
  }

  function openEdit(c: Customer) {
    if (!canModifyCustomer(c)) {
      toast.error("Permission denied: You can only edit customers created by or assigned to yourself.");
      return;
    }
    const localMatch = getCustomers().find((lc) => String(lc.id) === String(c.id));
    const latest = localMatch && Number(localMatch._modifiedAt || 0) >= Number(c._modifiedAt || 0)
      ? { ...c, ...localMatch }
      : c;
    const dueInfo = customerDueMap.get(c.id);
    setEditing({
      ...latest,
      current_due: dueInfo ? dueInfo.due : Number(latest.current_due || 0),
      due_status: dueInfo ? dueInfo.status : (latest.due_status || "Clear"),
    });
    setDialogOpen(true);
  }

  async function handleStatusChange(c: Customer, newStatus: "Active" | "Inactive") {
    if (updatingStatusId) return;
    if (!canModifyCustomer(c)) {
      toast.error("Permission denied: You can only edit customers created by or assigned to yourself.");
      return;
    }
    const is_active = newStatus === "Active";
    const nowIso = new Date().toISOString();
    const updatedNotes = encodeCustomerNotes({
      ...c,
      status: newStatus,
      is_active,
    });

    setUpdatingStatusId(c.id);
    try {
      // 1. Await authoritative Supabase confirmation FIRST (with .select("id") to detect 0-row RLS denials)
      const { data: updatedRows, error } = await supabase
        .from("customers")
        .update({
          is_active,
          notes: updatedNotes,
          updated_at: nowIso,
        })
        .eq("id", c.id)
        .select("id");

      if (error) {
        console.error("Supabase customer status update error:", error);
        toast.error(`Database sync error: ${error.message}`);
        return;
      }
      if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
        toast.error("Database rejected the customer status update (permission denied or outlet no longer exists).");
        return;
      }

      // 2. Confirmed in Supabase: commit to local store & UI state
      const updatedCustomer: Customer = {
        ...c,
        status: newStatus,
        is_active,
        notes: updatedNotes,
        updated_at: nowIso,
        _unsynced: false,
        is_offline: false,
        _modifiedAt: Date.now(),
      };
      updateCustomer(updatedCustomer, { skipCloudSync: true });
      setCustomers((prev) =>
        prev.map((item) => (item.id === c.id ? updatedCustomer : item))
      );
      dispatchGlobalStateUpdate({ customerId: c.id, type: "customer_updated" });
      toast.success(`Customer "${c.outlet_name || c.name}" marked as ${newStatus}`);
    } catch (err: any) {
      console.warn("Supabase customer status sync exception:", err);
      toast.error(`Sync error: ${err?.message || "Failed to update status on server"}`);
    } finally {
      setUpdatingStatusId(null);
    }
  }

  async function handleDeleteCustomer(c: Customer) {
    if (deletingCustomerId) return;
    if (!canModifyCustomer(c)) {
      toast.error("Permission denied: You can only delete customers created by or assigned to yourself.");
      return;
    }
    if (!confirm(t("confirmDelete"))) return;

    // 1. Check local state & localStorage for linked records in orders or collections
    const activeOrders = orders.length > 0 ? orders : getOrders();
    const activeCollections = collections.length > 0 ? collections : getCollections();

    const hasLinkedLocalOrders = activeOrders.some(
      (o) => String(o?.customer_id) === String(c.id) || String((o as any)?.customer?.id) === String(c.id)
    );
    const hasLinkedLocalCollections = activeCollections.some(
      (col) => String(col?.customer_id) === String(c.id) || String((col as any)?.customer?.id) === String(c.id)
    );

    if (hasLinkedLocalOrders || hasLinkedLocalCollections) {
      toast.error("Cannot delete customer with existing orders or financial history. Mark as Inactive instead.");
      return;
    }

    setDeletingCustomerId(c.id);
    try {
      // 2. Verify whether the customer has linked records in Supabase (orders, collections)
      const [remoteOrdersRes, remoteColsRes] = await Promise.all([
        supabase.from("orders").select("id").eq("customer_id", c.id).limit(1),
        supabase.from("collections").select("id").eq("customer_id", c.id).limit(1),
      ]);

      if (remoteOrdersRes.error || remoteColsRes.error) {
        toast.error(
          `Could not verify linked financial history: ${remoteOrdersRes.error?.message || remoteColsRes.error?.message}`
        );
        return;
      }

      const hasLinkedRemoteOrders = Boolean(remoteOrdersRes.data && remoteOrdersRes.data.length > 0);
      const hasLinkedRemoteCols = Boolean(remoteColsRes.data && remoteColsRes.data.length > 0);

      if (hasLinkedRemoteOrders || hasLinkedRemoteCols) {
        toast.error("Cannot delete customer with existing orders or financial history. Mark as Inactive instead.");
        return;
      }

      // 3. Await authoritative DB deletion FIRST before mutating React state (never overwrite concurrent changes on rollback!)
      const res = await deleteCustomer(c.id);
      if (!res.success) {
        const isFkError =
          res.error &&
          (res.error.includes("foreign key") ||
            res.error.includes("violates") ||
            res.error.includes("23503") ||
            res.error.includes("orders") ||
            res.error.includes("collections") ||
            res.error.includes("financial history"));

        if (isFkError) {
          toast.error("Cannot delete customer with existing orders or financial history. Mark as Inactive instead.");
        } else {
          toast.error(`Delete failed: ${res.error || "Failed to delete customer"}`);
        }
        return;
      }

      setCustomers((prev) => prev.filter((item) => item.id !== c.id));
      toast.success(t("deleted"));
    } catch (err: any) {
      console.error("deleteCustomer exception caught:", err);
      const isFkError =
        err?.code === "23503" ||
        (err?.message &&
          (err.message.includes("foreign key") ||
            err.message.includes("violates") ||
            err.message.includes("orders") ||
            err.message.includes("collections")));

      if (isFkError) {
        toast.error("Cannot delete customer with existing orders or financial history. Mark as Inactive instead.");
      } else {
        toast.error(`Delete failed: ${err?.message || "Failed to delete customer"}`);
      }
    } finally {
      setDeletingCustomerId(null);
    }
  }

  // Alias for backward compatibility
  const remove = handleDeleteCustomer;

  function handleExport() {
    exportToExcel("customers", filtered.map((c) => {
      const dueInfo = customerDueMap.get(c.id);
      return {
        PartyCode: c.party_code ?? "",
        OutletName: c.outlet_name || c.name,
        AreaMarket: c.area ?? c.city ?? c.territory?.name ?? "",
        Type: c.customer_type,
        Contact: c.contact_person ?? "",
        Phone: c.phone ?? "",
        AltPhone: c.alt_phone ?? "",
        Address: c.address ?? "",
        TradeLicense: c.trade_license_number ?? "",
        OpeningBalance: c.opening_balance,
        CurrentDue: dueInfo ? dueInfo.due : Number(c.current_due || 0),
        DueStatus: dueInfo ? dueInfo.status : (c.due_status || "Clear"),
        SecurityChequeNo: c.securityChequeNo || (c as any).security_cheque_no || "",
        SecurityBank: c.securityBankName || (c as any).security_bank_name || "",
        SecurityBranch: c.securityBranchName || (c as any).security_branch_name || "",
        SecurityChequeDate: c.securityChequeDate || (c as any).security_cheque_date || "",
        SecurityNotes: c.securityNotes || (c as any).security_notes || "",
      };
    }));
  }

  const totalDue = useMemo(() => {
    return r2(filtered.reduce((s, c) => {
      const dueInfo = customerDueMap.get(c.id);
      return s + Number(dueInfo ? dueInfo.due : (c.current_due || 0));
    }, 0));
  }, [filtered, customerDueMap]);

  const totalCustomersCount = useMemo(() => {
    const source = (search || statusFilter || typeFilter || dueFilter || areaFilter) ? filtered : customers;
    return source.length;
  }, [filtered, customers, search, statusFilter, typeFilter, dueFilter, areaFilter]);

  const activeCustomersCount = useMemo(() => {
    const source = (search || statusFilter || typeFilter || dueFilter || areaFilter) ? filtered : customers;
    return source.filter(
      (c) => (c.status === "Active" || !c.status) && c.status !== "Inactive" && c.is_active !== false
    ).length;
  }, [filtered, customers, search, statusFilter, typeFilter, dueFilter, areaFilter]);

  const inactiveCustomersCount = useMemo(() => {
    const source = (search || statusFilter || typeFilter || dueFilter || areaFilter) ? filtered : customers;
    return source.filter(
      (c) => c.status === "Inactive" || c.is_active === false
    ).length;
  }, [filtered, customers, search, statusFilter, typeFilter, dueFilter, areaFilter]);

  const dealersCount = useMemo(() => {
    return filtered.filter((c) => c.customer_type === "Dealer").length;
  }, [filtered]);

  const overdueCount = useMemo(() => {
    return filtered.filter(
      (c) => (customerDueMap.get(c.id)?.status || c.due_status || "Clear") === "Overdue"
    ).length;
  }, [filtered, customerDueMap]);

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-1 flex-wrap gap-2 items-center min-w-0">
          <div className="relative flex-1 min-w-[200px] sm:max-w-xs">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder="Search by Outlet, Party Code, Phone..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9 pr-9 h-9"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground p-0.5 rounded-full hover:bg-muted transition-colors"
                title="Clear search"
                aria-label="Clear search"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
          <Select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="w-full sm:w-32 h-9">
            <option value="">{t("allTypes")}</option>
            {customerTypes.map((ty) => <option key={ty} value={ty}>{t(ty.toLowerCase())}</option>)}
          </Select>
          <Select value={dueFilter} onChange={(e) => setDueFilter(e.target.value)} className="w-full sm:w-32 h-9">
            <option value="">{t("selectStatus")}</option>
            {dueStatuses.map((d) => <option key={d} value={d}>{t(d.toLowerCase())}</option>)}
          </Select>
          <Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="w-full sm:w-28 h-9">
            <option value="">All Status</option>
            <option value="Active">Active</option>
            <option value="Inactive">Inactive</option>
          </Select>
          <Select value={areaFilter} onChange={(e) => setAreaFilter(e.target.value)} className="w-full sm:w-36 h-9">
            <option value="">All Areas</option>
            {areas.map((ar) => (
              <option key={ar.id} value={ar.name}>
                {ar.name}
              </option>
            ))}
          </Select>
          <Select value={officerFilter} onChange={(e) => setOfficerFilter(e.target.value)} className="w-full sm:w-36 h-9">
            <option value="">All Officers</option>
            {salesOfficers.map((so) => (
              <option key={so.id} value={so.id}>
                {so.full_name || so.email}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex flex-wrap gap-2 w-full sm:w-auto justify-end items-center shrink-0">
          {isOfflineMode && (
            <Badge variant="outline" className="gap-1 border-amber-500/40 bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-400">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
              Offline Mode
            </Badge>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={async () => {
              setLoading(true);
              try {
                clearCloudPullThrottle();
                await triggerGlobalLiveSync({ silent: true });
                await loadData(true);
              } finally {
                if (mountedRef.current) setLoading(false);
              }
            }}
            disabled={loading}
            title="Live cloud sync"
            className="gap-1.5"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin text-primary' : ''}`} />
            <span className="hidden sm:inline">{loading ? "Syncing..." : "Live Sync"}</span>
          </Button>
          <Button variant="outline" size="sm" onClick={handleExport}>
            <Download className="h-4 w-4" /> {t("exportExcel")}
          </Button>
          <Button size="sm" onClick={openNew}>
            <Plus className="h-4 w-4" /> Add Outlet
          </Button>
        </div>
      </div>

      {/* Summary */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Card interactive>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{t("totalCustomers") || "Total Customers"}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-500/12 text-sky-600 dark:bg-sky-500/15 dark:text-sky-400 ring-1 ring-inset ring-sky-500/20">
                <Users className="h-4 w-4" />
              </div>
            </div>
            <p className="text-xl font-bold tabular-nums tracking-tight mt-2 text-foreground">{lang === "bn" ? toBnDigit(totalCustomersCount) : totalCustomersCount}</p>
            <div className="flex items-center gap-1.5 mt-2 pt-1.5 border-t border-border/40 text-[11px] font-medium flex-wrap">
              <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 bg-emerald-50/80 dark:bg-emerald-950/50 px-1.5 py-0.5 rounded-md border border-emerald-200/80 dark:border-emerald-800">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500"></span>
                {lang === "bn" ? `সক্রিয়: ${toBnDigit(activeCustomersCount)}` : `Active: ${activeCustomersCount}`}
              </span>
              <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400 bg-amber-50/80 dark:bg-amber-950/50 px-1.5 py-0.5 rounded-md border border-amber-200/80 dark:border-amber-800">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-500"></span>
                {lang === "bn" ? `নিষ্ক্রিয়: ${toBnDigit(inactiveCustomersCount)}` : `Inactive: ${inactiveCustomersCount}`}
              </span>
            </div>
          </CardContent>
        </Card>

        <Card interactive>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{t("totalDue")}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/12 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400 ring-1 ring-inset ring-amber-500/20">
                <Wallet className="h-4 w-4" />
              </div>
            </div>
            <p className="text-xl font-bold tabular-nums tracking-tight mt-2 text-amber-600 dark:text-amber-400">{formatBDT(totalDue)}</p>
          </CardContent>
        </Card>

        <Card interactive>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{t("dealer")}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-500/12 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400 ring-1 ring-inset ring-indigo-500/20">
                <Building2 className="h-4 w-4" />
              </div>
            </div>
            <p className="text-xl font-bold tabular-nums tracking-tight mt-2 text-foreground">{lang === "bn" ? toBnDigit(dealersCount) : dealersCount}</p>
          </CardContent>
        </Card>

        <Card interactive>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground truncate">{t("overdue")}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/12 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400 ring-1 ring-inset ring-rose-500/20">
                <AlertTriangle className="h-4 w-4" />
              </div>
            </div>
            <p className="text-xl font-bold tabular-nums tracking-tight mt-2 text-rose-600 dark:text-rose-400">{lang === "bn" ? toBnDigit(overdueCount) : overdueCount}</p>
          </CardContent>
        </Card>
      </div>

      {/* Customers List: Mobile Cards + Desktop Table */}
      <Card>
        <CardContent className="p-0 relative max-w-full">
          {loading ? (
            <div className="flex h-64 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
          ) : filtered.length === 0 ? (
            <EmptyState icon={<Users className="h-10 w-10" />} title={t("noData")} description={t("noResults")} />
          ) : (
            <div>
              {/* Mobile Card List (shown on small screens < 768px) */}
              <div className="block md:hidden divide-y divide-border/60">
                {filtered.map((c) => {
                  const dueInfo = customerDueMap.get(c.id);
                  const currentDue = dueInfo ? dueInfo.due : Number(c.current_due || 0);
                  const advanceDeposit = dueInfo?.advanceDeposit ?? 0;
                  const dueStatus = dueInfo ? dueInfo.status : (c.due_status || "Clear");

                  const secStatus = ((c as any).security_cheque_status || (c as any).securityChequeStatus || "").toLowerCase();
                  const isPendingOrUnpaid = secStatus === "pending" || secStatus === "unpaid" || secStatus === "missing" || (c as any).hasSecurityCheque === false;
                  const hasSecCheque = !isPendingOrUnpaid && Boolean(
                    (c as any).hasSecurityCheque === true ||
                    secStatus === "received" ||
                    secStatus === "active" ||
                    secStatus === "valid" ||
                    c.securityChequeNo ||
                    (c as any).security_cheque_no ||
                    c.securityBankName ||
                    (c as any).security_bank_name
                  );

                  return (
                    <div key={c.id} className="p-4 space-y-3 bg-transparent hover:bg-white/40 dark:hover:bg-white/[0.04] transition-colors">
                      {/* Card Header: Outlet Name + Status + Security Cheque */}
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-semibold text-base text-foreground">{c.outlet_name || c.name}</span>
                            <span
                              className={`rounded-md px-1.5 py-0.5 text-[10px] inline-flex items-center gap-1 font-semibold border ${
                                hasSecCheque
                                  ? "bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950/40 dark:text-emerald-400 dark:border-emerald-800"
                                  : "bg-red-50 text-red-700 border-red-300 dark:bg-red-950/40 dark:text-red-400 dark:border-red-800"
                              }`}
                            >
                              <span>🛡️ Sec. Cheque</span>
                            </span>
                          </div>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            {c.contact_person ? `${c.contact_person} • ` : ""}{c.party_code || "No Party Code"}
                          </p>
                        </div>

                        <select
                          value={c.status === "Inactive" || c.is_active === false ? "Inactive" : "Active"}
                          onChange={(e) => handleStatusChange(c, e.target.value as "Active" | "Inactive")}
                          disabled={!canModifyCustomer(c)}
                          className={`text-xs font-semibold rounded-md border px-2 py-1 outline-none transition-colors ${
                            (c.status === "Inactive" || c.is_active === false)
                              ? "bg-amber-50 text-amber-700 border-amber-300 dark:bg-amber-950/40 dark:text-amber-400 dark:border-amber-800"
                              : "bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950/40 dark:text-emerald-400 dark:border-emerald-800"
                          } ${!canModifyCustomer(c) ? "opacity-60 cursor-not-allowed" : "cursor-pointer"}`}
                        >
                          <option value="Active">Active</option>
                          <option value="Inactive">Inactive</option>
                        </select>
                      </div>

                      {/* Meta Tags: Type, Area, Assigned Officer */}
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <Badge variant="secondary" className="text-[10px]">
                          {t(c.customer_type.toLowerCase())}
                        </Badge>
                        <span className="text-muted-foreground bg-muted/60 px-2 py-0.5 rounded text-[11px]">
                          📍 {c.area || c.city || c.territory?.name || "No Area"}
                        </span>
                        <span className="inline-flex items-center gap-1 bg-muted/60 px-2 py-0.5 rounded text-[11px] text-muted-foreground">
                          <User className="h-3 w-3" />
                          {getUserName(
                            c.assigned_to || (c as any).sales_rep_id,
                            c.assigned_to_name || (c as any).created_by_name || "Sales Officer"
                          )}
                        </span>
                      </div>

                      {/* Due / Advance Info & Quick Phone Call */}
                      <div className="flex items-center justify-between pt-1 border-t border-border/40">
                        <div className="flex items-center gap-2">
                          <div>
                            <p className="text-[10px] text-muted-foreground uppercase tracking-wide">
                              {advanceDeposit > 0 ? "Advance Deposit" : "Current Due"}
                            </p>
                            <p className={`text-sm font-bold ${advanceDeposit > 0 ? "text-emerald-600 dark:text-emerald-400" : "text-foreground"}`}>
                              {advanceDeposit > 0 ? formatBDT(advanceDeposit) : formatBDT(currentDue)}
                            </p>
                          </div>
                          <Badge variant={advanceDeposit > 0 ? "success" : dueStatus === "Overdue" ? "destructive" : dueStatus === "Partial" ? "warning" : "success"} className="text-[10px] h-5">
                            {advanceDeposit > 0 ? "Advance" : t(dueStatus.toLowerCase())}
                          </Badge>
                        </div>

                        {c.phone && (
                          <a
                            href={`tel:${c.phone}`}
                            className="inline-flex items-center gap-1.5 text-xs font-medium text-primary bg-primary/10 hover:bg-primary/20 px-3 py-1.5 rounded-lg transition-colors"
                          >
                            <Phone className="h-3.5 w-3.5" />
                            <span>{c.phone}</span>
                          </a>
                        )}
                      </div>

                      {/* Card Action Buttons */}
                      <div className="flex items-center justify-between gap-2 pt-2 border-t border-border/40">
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-8 text-xs flex-1 gap-1.5"
                          onClick={() => {
                            const freshCust: Customer = {
                              ...c,
                              current_due: currentDue,
                              due_status: dueStatus,
                              opening_balance: c.opening_balance ?? 0,
                            };
                            setSelectedLedgerCustomer(freshCust);
                            setLedgerOpen(true);
                          }}
                        >
                          <BookOpen className="h-3.5 w-3.5 text-primary" />
                          <span>Ledger</span>
                        </Button>

                        {currentDue > 0 && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-8 text-xs gap-1 text-amber-600 border-amber-300 hover:bg-amber-50 dark:border-amber-800 dark:hover:bg-amber-950/40"
                            onClick={() => {
                              setSelectedReminderCustomer({ ...c, current_due: currentDue, currentDue } as any);
                              setSelectedReminderDue(currentDue);
                              setReminderModalOpen(true);
                            }}
                            title="Send Reminder"
                          >
                            <Sparkles className="h-3.5 w-3.5" />
                            <span>Reminder</span>
                          </Button>
                        )}

                        {canModifyCustomer(c) && (
                          <div className="flex items-center gap-1">
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8"
                              onClick={() => openEdit(c)}
                              title="Edit"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-destructive hover:bg-destructive/10"
                              onClick={() => handleDeleteCustomer(c)}
                              title="Delete"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Desktop Table (shown on screens md+ >= 768px) */}
              <div className="hidden md:block">
                <Table containerClassName="max-h-[calc(100vh-300px)]">
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead>Outlet Name</TableHead>
                      <TableHead className="w-28">Status</TableHead>
                      <TableHead>{t("customerType")}</TableHead>
                      <TableHead>Area / Market</TableHead>
                      <TableHead>Sales Officer</TableHead>
                      <TableHead>{t("phone")}</TableHead>
                      <TableHead className="text-right">{t("currentDue" as string) || "Due"}</TableHead>
                      <TableHead>{t("dueStatus")}</TableHead>
                      <TableHead className="text-right sticky right-0 top-0 z-30 bg-white/85 dark:bg-slate-900/90 backdrop-blur-md shadow-[-4px_0_8px_-2px_rgba(15,23,42,0.06)]">{t("actions")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filtered.map((c) => {
                      const dueInfo = customerDueMap.get(c.id);
                      const currentDue = dueInfo ? dueInfo.due : Number(c.current_due || 0);
                      const advanceDeposit = dueInfo?.advanceDeposit ?? 0;
                      const dueStatus = dueInfo ? dueInfo.status : (c.due_status || "Clear");

                      const secStatus = ((c as any).security_cheque_status || (c as any).securityChequeStatus || "").toLowerCase();
                      const isPendingOrUnpaid = secStatus === "pending" || secStatus === "unpaid" || secStatus === "missing" || (c as any).hasSecurityCheque === false;
                      const hasSecCheque = !isPendingOrUnpaid && Boolean(
                        (c as any).hasSecurityCheque === true ||
                        secStatus === "received" ||
                        secStatus === "active" ||
                        secStatus === "valid" ||
                        c.securityChequeNo ||
                        (c as any).security_cheque_no ||
                        c.securityBankName ||
                        (c as any).security_bank_name
                      );

                      const secChequeBank = c.securityBankName || (c as any).security_bank_name || "";
                      const secChequeNo = c.securityChequeNo || (c as any).security_cheque_no || "";
                      const secChequeBranch = c.securityBranchName || (c as any).security_branch_name || "";
                      const secChequeDate = c.securityChequeDate || (c as any).security_cheque_date || "";
                      const secChequeNotes = c.securityNotes || (c as any).security_notes || "";

                      const secChequeTitle = hasSecCheque
                        ? `Security Cheque: ${secChequeBank ? `${secChequeBank} ` : ""}#${secChequeNo || "—"}${secChequeBranch ? ` (${secChequeBranch})` : ""}${secChequeDate ? ` | Received: ${secChequeDate}` : ""}${secChequeNotes ? ` | Note: ${secChequeNotes}` : ""}`.trim()
                        : "No Security Cheque / Pending";

                      return (
                        <TableRow key={c.id}>
                          <TableCell className="py-2.5">
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-foreground whitespace-nowrap">{c.outlet_name || c.name}</span>
                              <span
                                className={`rounded-md px-1.5 py-0.5 text-[11px] inline-flex items-center gap-1 font-semibold whitespace-nowrap border cursor-help ${
                                  hasSecCheque
                                    ? "bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950/40 dark:text-emerald-400 dark:border-emerald-800"
                                    : "bg-red-50 text-red-700 border-red-300 dark:bg-red-950/40 dark:text-red-400 dark:border-red-800"
                                }`}
                                title={secChequeTitle}
                              >
                                <span>🛡️ Sec. Cheque</span>
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="py-2.5 whitespace-nowrap">
                            <select
                              value={c.status === "Inactive" || c.is_active === false ? "Inactive" : "Active"}
                              onChange={(e) => handleStatusChange(c, e.target.value as "Active" | "Inactive")}
                              disabled={!canModifyCustomer(c)}
                              className={`text-xs font-semibold rounded-md border px-2 py-0.5 outline-none transition-colors ${
                                (c.status === "Inactive" || c.is_active === false)
                                  ? "bg-amber-50 text-amber-700 border-amber-300 dark:bg-amber-950/40 dark:text-amber-400 dark:border-amber-800"
                                  : "bg-emerald-50 text-emerald-700 border-emerald-300 dark:bg-emerald-950/40 dark:text-emerald-400 dark:border-emerald-800"
                              } ${!canModifyCustomer(c) ? "opacity-60 cursor-not-allowed" : "cursor-pointer"}`}
                              title={canModifyCustomer(c) ? "Change customer status" : "Only assigned officer/admin can change status"}
                            >
                              <option value="Active">Active</option>
                              <option value="Inactive">Inactive</option>
                            </select>
                          </TableCell>
                          <TableCell className="py-2.5 whitespace-nowrap"><Badge variant="secondary" className="text-[10px]">{t(c.customer_type.toLowerCase())}</Badge></TableCell>
                          <TableCell className="text-sm font-medium py-2.5 whitespace-nowrap">
                            {c.area || c.city || c.territory?.name || "—"}
                          </TableCell>
                          <TableCell className="text-sm py-2.5 whitespace-nowrap">
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium bg-muted/80 text-foreground border border-border/60 whitespace-nowrap">
                              <User className="h-3 w-3 text-muted-foreground" />
                              {getUserName(
                                c.assigned_to || (c as any).sales_rep_id,
                                c.assigned_to_name || (c as any).created_by_name || "Sales Officer"
                              )}
                            </span>
                          </TableCell>
                          <TableCell className="text-sm py-2.5 whitespace-nowrap">
                            <span>{c.phone ?? "—"}</span>
                          </TableCell>
                          <TableCell className="text-right font-medium py-2.5 whitespace-nowrap">
                            {advanceDeposit > 0 ? (
                              <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                                Advance: {formatBDT(advanceDeposit)}
                              </span>
                            ) : (
                              formatBDT(currentDue)
                            )}
                          </TableCell>
                          <TableCell className="py-2.5 whitespace-nowrap">
                            <Badge variant={advanceDeposit > 0 ? "success" : dueStatus === "Overdue" ? "destructive" : dueStatus === "Partial" ? "warning" : "success"} className="text-[10px]">
                              {advanceDeposit > 0 ? "Advance" : t(dueStatus.toLowerCase())}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right py-2.5 whitespace-nowrap sticky right-0 z-10 bg-white/85 dark:bg-slate-900/90 backdrop-blur-md shadow-[-4px_0_8px_-2px_rgba(15,23,42,0.06)]">
                            <div className="whitespace-nowrap flex items-center justify-end gap-1">
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => {
                                  const freshCust: Customer = {
                                    ...c,
                                    current_due: currentDue,
                                    due_status: dueStatus,
                                    opening_balance: c.opening_balance ?? 0,
                                  };
                                  setSelectedLedgerCustomer(freshCust);
                                  setLedgerOpen(true);
                                }}
                                title="View Ledger Statement"
                              >
                                <BookOpen className="h-3.5 w-3.5 text-primary" />
                              </Button>
                              {currentDue > 0 && (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  onClick={() => {
                                    const freshCust: Customer = {
                                      ...c,
                                      current_due: currentDue,
                                      currentDue: currentDue,
                                    } as any;
                                    setSelectedReminderCustomer(freshCust);
                                    setSelectedReminderDue(currentDue);
                                    setReminderModalOpen(true);
                                  }}
                                  title="Generate AI Payment Reminder (SMS/WhatsApp)"
                                  className="text-amber-600 hover:text-amber-700 hover:bg-amber-50 dark:hover:bg-amber-950/40"
                                >
                                  <Sparkles className="h-3.5 w-3.5" />
                                </Button>
                              )}
                              {canModifyCustomer(c) ? (
                                <>
                                  <Button variant="ghost" size="icon" onClick={() => openEdit(c)} title="Edit Outlet"><Pencil className="h-3.5 w-3.5" /></Button>
                                  <Button variant="ghost" size="icon" onClick={() => handleDeleteCustomer(c)} title="Delete"><Trash2 className="h-3.5 w-3.5 text-destructive" /></Button>
                                </>
                              ) : (
                                <>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    disabled
                                    className="opacity-30 cursor-not-allowed"
                                    title="Only the assigned Sales Officer or Manager can edit this customer"
                                  >
                                    <Pencil className="h-3.5 w-3.5" />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    disabled
                                    className="opacity-30 cursor-not-allowed"
                                    title="Only the assigned Sales Officer or Manager can delete this customer"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                  </Button>
                                </>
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

      {/* Add / Edit Customer Modal */}
      <AddCustomerModal
        open={dialogOpen}
        onClose={() => {
          setDialogOpen(false);
          setEditing(null);
        }}
        customer={editing}
        existingCustomers={customers}
        onSaved={(savedCustomer) => {
          if (savedCustomer) {
            setCustomers((prev) => {
              const idx = prev.findIndex((c) => c.id === savedCustomer.id);
              if (idx >= 0) {
                const next = [...prev];
                next[idx] = { ...next[idx], ...savedCustomer };
                return next;
              }
              return [savedCustomer, ...prev];
            });
          }
          // Only pull cloud refresh when saved record is already synced remotely
          if (!savedCustomer?._unsynced) {
            void loadData(false);
          }
        }}
      />

      {/* Customer Ledger Statement Modal */}
      <CustomerLedgerModal
        open={ledgerOpen}
        onClose={() => setLedgerOpen(false)}
        customer={selectedLedgerCustomer}
      />

      {/* AI Payment Reminder Modal */}
      <PaymentReminderModal
        open={reminderModalOpen}
        onClose={() => setReminderModalOpen(false)}
        customer={selectedReminderCustomer}
        dueAmount={selectedReminderDue}
      />
    </div>
  );
}
