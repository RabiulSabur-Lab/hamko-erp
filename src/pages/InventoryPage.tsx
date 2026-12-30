import { useEffect, useState, useMemo, useRef } from "react";
import { supabase, SUPABASE_TABLE_SELECTS, type Product } from "@/lib/supabase";
import { fetchAllPaginated } from "@/lib/supabaseQuery";
import { useI18n } from "@/lib/i18n";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { SearchableSelect, type SearchableOption } from "@/components/SearchableSelect";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui/empty";
import { formatBDT, toBnDigit, getDhakaTodayDateKey } from "@/lib/utils";
import { exportToExcel } from "@/lib/export";
import { Search, Download, Warehouse, Loader2, RefreshCw, AlertTriangle, PackageX, DollarSign, PackageCheck, Plus, ArrowUpDown, Clock, X } from "lucide-react";
import { useRouter } from "@/router";
import { toast } from "sonner";
import { useAutoSync } from "@/hooks/useAutoSync";
import { triggerGlobalLiveSync, clearCloudPullThrottle } from "@/utils/cloudSync";

import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  getDeletedIds,
  r2,
  getProductPurchasePrice,
  calculateInventoryStockValue,
  isPendingOfflineRecord,
  adjustProductStock,
  getProducts,
  reconcileProductsWithRemote,
  reconcileCategoriesWithRemote,
  dispatchGlobalStateUpdate,
  isRpcMissingError,
  isDeleteInFlight,
} from "@/utils/localStore";
import {
  filterActiveProducts,
  getEffectiveStockQuantity,
  getEffectiveReorderLevel,
  classifyProductStock,
} from "@/utils/productUtils";
import { sanitizeStockTxPayload, generateUuid } from "@/lib/payloadSanitizer";

export type StockType = "Stock In" | "Stock Out" | "Adjustment" | "Damage";
const txTypes: readonly StockType[] = ["Stock In", "Stock Out", "Adjustment", "Damage"] as const;

interface PendingQtyBreakdown {
  pendingIn: number;
  reservedOut: number;
  totalPending: number;
}

const UNFULFILLED_ORDER_STATUSES = new Set(["pending", "approved"]);
// Note: Saved purchase chalans in Hamko ERP immediately add stock and carry payment statuses
// ("Received", "Paid", "Partial", "Partially Paid"). Only explicit unreceived PO/requisition
// statuses represent genuinely incoming pending stock.
const UNRECEIVED_PO_STATUSES = new Set([
  "pending",
  "ordered",
  "in transit",
  "in_transit",
  "draft",
  "approved",
  "open",
  "awaiting receipt",
  "awaiting_receipt",
  "requisition",
]);

function computePendingStockMap(
  orders: any[] | null | undefined,
  purchaseInvoices: any[] | null | undefined,
  deletedOrderIds?: Set<string> | null,
): Map<string, PendingQtyBreakdown> {
  const pendingByProduct = new Map<string, PendingQtyBreakdown>();

  const addPending = (pidRaw: unknown, field: "pendingIn" | "reservedOut", qtyRaw: unknown) => {
    const pid = pidRaw ? String(pidRaw) : "";
    const qty = Math.max(0, Math.round(Number(qtyRaw) || 0));
    if (!pid || qty <= 0) return;
    const cur = pendingByProduct.get(pid) || { pendingIn: 0, reservedOut: 0, totalPending: 0 };
    cur[field] += qty;
    cur.totalPending = cur.pendingIn + cur.reservedOut;
    pendingByProduct.set(pid, cur);
  };

  if (Array.isArray(orders)) {
    for (const ord of orders) {
      if (!ord) continue;
      if (ord.id && deletedOrderIds?.has(String(ord.id))) continue;
      const st = String(ord.status || "").trim().toLowerCase();
      if (!UNFULFILLED_ORDER_STATUSES.has(st)) continue;
      const itemsArr = Array.isArray(ord.order_items)
        ? ord.order_items
        : Array.isArray(ord.items)
        ? ord.items
        : [];
      for (const it of itemsArr) {
        addPending(it?.product_id ?? it?.productId, "reservedOut", it?.quantity ?? it?.qty);
      }
    }
  }

  if (Array.isArray(purchaseInvoices)) {
    for (const po of purchaseInvoices) {
      if (!po) continue;
      const st = String(po.status || "").trim().toLowerCase();
      if (!UNRECEIVED_PO_STATUSES.has(st)) continue;
      const itemsArr = Array.isArray(po.items) ? po.items : [];
      for (const it of itemsArr) {
        addPending(it?.product_id ?? it?.productId, "pendingIn", it?.quantity ?? it?.qty);
      }
    }
  }

  return pendingByProduct;
}

function attachPendingQuantities<T extends Record<string, any>>(
  list: T[],
  pendingMap: Map<string, PendingQtyBreakdown>,
): T[] {
  return list.map((p: any) => {
    const pb = pendingMap.get(String(p.id));
    return {
      ...p,
      pending_in_qty: pb ? pb.pendingIn : 0,
      reserved_out_qty: pb ? pb.reservedOut : 0,
      pending_stock: pb ? pb.totalPending : 0,
    };
  });
}

function parseInventoryStatusParam(raw?: string | null): "all" | "low" | "out" | "pending" {
  const normalized = String(raw || "").trim().toLowerCase();
  if (normalized === "low" || normalized === "low_stock") return "low";
  if (normalized === "out" || normalized === "out_of_stock") return "out";
  if (normalized === "pending" || normalized === "pending_stock") return "pending";
  return "all";
}

function hasPendingStockStatus(p: any): boolean {
  if (!p) return false;
  return classifyProductStock(p) === "pending_stock" || Number(p.pending_stock || 0) > 0;
}

export function InventoryPage() {
  const { t, lang } = useI18n();
  const { profile, user } = useAuth();
  const { query, navigate } = useRouter();

  // Strict centralized RBAC bound to DB-verified profile
  const { isSuperAdmin } = resolveVerifiedRole(profile, user);

  const [loading, setLoading] = useState(true);
  const [isOfflineMode, setIsOfflineMode] = useState<boolean>(() => typeof navigator !== "undefined" && !navigator.onLine);
  const initialPendingMap = useMemo(
    () =>
      computePendingStockMap(
        getLocalData<any[]>(STORAGE_KEYS.ORDERS, []),
        getLocalData<any[]>(STORAGE_KEYS.PURCHASE_INVOICES, []),
        getDeletedIds(STORAGE_KEYS.DELETED_ORDERS),
      ),
    [],
  );
  const [products, setProducts] = useState<Product[]>(() =>
    attachPendingQuantities(
      filterActiveProducts(getProducts(), getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS)),
      initialPendingMap,
    ),
  );
  const [search, setSearch] = useState(() => query.search || "");
  const [statusFilter, setStatusFilter] = useState<"all" | "low" | "out" | "pending">(() =>
    parseInventoryStatusParam(query.status || query.filter),
  );
  const [dialogOpen, setDialogOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const isSubmittingRef = useRef(false);
  const [form, setForm] = useState<{
    transaction_type?: typeof txTypes[number];
    product_id?: string;
    quantity?: number;
    reference?: string;
    notes?: string;
  }>({});

  useEffect(() => {
    if (query.search && query.search !== search) {
      setSearch(query.search);
    }
  }, [query.search]);

  useEffect(() => {
    const incomingStatus = query.status || query.filter;
    if (incomingStatus) {
      setStatusFilter(parseInventoryStatusParam(incomingStatus));
    }
  }, [query.status, query.filter]);

  const mountedRef = useRef(true);
  const loadVersionRef = useRef(0);
  const pendingQtyMapRef = useRef<Map<string, PendingQtyBreakdown>>(initialPendingMap);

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
    let localSyncTimer: ReturnType<typeof setTimeout> | null = null;
    const handleLocalStorageSync = () => {
      if (localSyncTimer) clearTimeout(localSyncTimer);
      localSyncTimer = setTimeout(() => {
        if (!mountedRef.current) return;
        const freshPendingMap = computePendingStockMap(
          getLocalData<any[]>(STORAGE_KEYS.ORDERS, []),
          getLocalData<any[]>(STORAGE_KEYS.PURCHASE_INVOICES, []),
          getDeletedIds(STORAGE_KEYS.DELETED_ORDERS),
        );
        pendingQtyMapRef.current = freshPendingMap;
        const syncedLocal = attachPendingQuantities(
          filterActiveProducts(getProducts(), getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS)).filter(
            (p) => !isDeleteInFlight("products", p.id)
          ),
          freshPendingMap,
        ).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
        setProducts(syncedLocal);
      }, 450);
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    window.addEventListener("sales_erp_storage_update", handleLocalStorageSync);

    let realtimeReloadTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRealtimeLoad = () => {
      if (realtimeReloadTimer) clearTimeout(realtimeReloadTimer);
      realtimeReloadTimer = setTimeout(() => {
        if (mountedRef.current) void loadData(false);
      }, 450);
    };

    // PERF-02: Reuse the single global RealtimeSyncManager stream instead of a duplicate page channel
    const INV_TABLES = new Set(["products", "inventory", "stock_transactions", "orders", "order_items", "purchase_invoices"]);
    const handleScopedRealtime = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const eventType = String(detail?.type || "");
      if (eventType !== "realtime_cdc" && eventType !== "scoped_pull_completed") return;
      const changed: string[] = [];
      if (typeof detail?.table === "string") changed.push(detail.table);
      if (Array.isArray(detail?.tables)) changed.push(...detail.tables);
      if (Array.isArray(detail?.updatedTables)) changed.push(...detail.updatedTables);
      if (changed.some((t) => INV_TABLES.has(t))) {
        scheduleRealtimeLoad();
      }
    };
    window.addEventListener("sales_erp_storage_update", handleScopedRealtime);

    return () => {
      mountedRef.current = false;
      clearTimeout(watchdog);
      if (localSyncTimer) clearTimeout(localSyncTimer);
      if (realtimeReloadTimer) clearTimeout(realtimeReloadTimer);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("sales_erp_storage_update", handleLocalStorageSync);
      window.removeEventListener("sales_erp_storage_update", handleScopedRealtime);
    };
  }, []);

  // Cloud-First re-validation on window focus, visibility change, and mobile app resume
  useAutoSync(
    () => {
      void loadData(false);
    },
    true,
    5000,
    0,
    ["products", "inventory", "stock_transactions", "orders", "order_items", "purchase_invoices"],
  );

  async function loadData(isManual = false) {
    const myVersion = ++loadVersionRef.current;
    if (isManual) {
      setLoading(true);
    }
    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Inventory fetch timeout")), 12000)
      );
      const [pRes, cRes, invRes, pendingOrdersRes, pendingPoRes] = await Promise.race([
        Promise.all([
          fetchAllPaginated<any>(
            (from, to) => supabase.from("products").select("*, category:categories(*)").order("name", { ascending: true }).range(from, to),
            { label: "Inventory products" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("categories").select("*").order("name").range(from, to),
            { label: "Inventory categories" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("inventory").select(SUPABASE_TABLE_SELECTS.inventory).range(from, to),
            { label: "Inventory warehouse rows" },
          ),
          fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("orders")
                .select("id, status, order_items(product_id, quantity)")
                .in("status", ["Pending", "Approved"])
                .range(from, to),
            { label: "Inventory pending orders" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("purchase_invoices").select("id, status, items").range(from, to),
            { label: "Inventory purchase invoices" },
          ),
        ]),
        timeoutPromise,
      ]);
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;

      const catList: any[] = !cRes.error && Array.isArray(cRes.data) ? cRes.data : [];
      if (catList.length > 0) {
        reconcileCategoriesWithRemote(catList as any, { persist: true, silent: true });
      }
      const catMap = new Map(catList.map((c) => [c.id, c]));

      // Map warehouse inventory rows by product_id as fallback if product.stock_quantity is absent
      const invByProduct = new Map<string, number>();
      if (!invRes.error && Array.isArray(invRes.data)) {
        for (const row of invRes.data as any[]) {
          if (row?.product_id) {
            const pid = String(row.product_id);
            invByProduct.set(pid, (invByProduct.get(pid) || 0) + Math.max(0, Number(row.quantity || 0)));
          }
        }
      }

      const effectiveOrders =
        !pendingOrdersRes?.error && Array.isArray(pendingOrdersRes?.data)
          ? pendingOrdersRes.data
          : getLocalData<any[]>(STORAGE_KEYS.ORDERS, []);
      const effectivePurchaseInvoices =
        !pendingPoRes?.error && Array.isArray(pendingPoRes?.data)
          ? pendingPoRes.data
          : getLocalData<any[]>(STORAGE_KEYS.PURCHASE_INVOICES, []);

      const pendingByProduct = computePendingStockMap(
        effectiveOrders,
        effectivePurchaseInvoices,
        getDeletedIds(STORAGE_KEYS.DELETED_ORDERS),
      );
      pendingQtyMapRef.current = pendingByProduct;

      let rawProductList: any[] | null = !pRes.error && Array.isArray(pRes.data) ? pRes.data : null;
      if (pRes.error) {
        console.warn("Inventory products joined select notice, attempting flat query fallback:", pRes?.error?.message);
        const fbRes = await fetchAllPaginated<any>(
          (from, to) => supabase.from("products").select("*").order("name", { ascending: true }).range(from, to),
          { label: "Inventory products flat fallback" },
        );
        if (!mountedRef.current || myVersion !== loadVersionRef.current) return;
        if (!fbRes.error && Array.isArray(fbRes.data)) {
          rawProductList = fbRes.data;
        }
      }

      if (rawProductList) {
        const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
        const activeList = filterActiveProducts(rawProductList as Product[], deletedIds).filter(
          (p) => !isDeleteInFlight("products", p.id)
        );

        const enriched = activeList.map((p: any) => {
          // CALC-02: Trust explicit products.stock_quantity (including legitimate sold-out 0) so stale warehouse rows never resurrect sold-out stock
          const hasExplicitDirectStock =
            p.stock_quantity !== null && p.stock_quantity !== undefined && p.stock_quantity !== "";
          const remoteStock = hasExplicitDirectStock
            ? getEffectiveStockQuantity(p)
            : (invByProduct.get(String(p.id)) ?? 0);
          const resolvedCost = getProductPurchasePrice(p);
          const effectiveReorder = getEffectiveReorderLevel(p);
          const pendingInfo = pendingByProduct.get(String(p.id)) || { pendingIn: 0, reservedOut: 0, totalPending: 0 };

          return {
            ...p,
            purchase_cost: resolvedCost > 0 ? resolvedCost : null,
            distributor_price: resolvedCost > 0 ? resolvedCost : (Number(p.distributor_price) || 0),
            purchase_price: resolvedCost > 0 ? resolvedCost : null,
            cost_price: resolvedCost > 0 ? resolvedCost : null,
            stock_quantity: remoteStock,
            stock: remoteStock,
            net_available_stock: Math.max(0, remoteStock - pendingInfo.reservedOut),
            reorder_level: effectiveReorder,
            pending_in_qty: pendingInfo.pendingIn,
            reserved_out_qty: pendingInfo.reservedOut,
            pending_stock: pendingInfo.totalPending,
            category: (p.category_id && catMap.has(p.category_id)) ? catMap.get(p.category_id) : (p.category || null),
          };
        });
        const sorted = enriched.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
        reconcileProductsWithRemote(sorted as any, { persist: true, silent: true });
        if (mountedRef.current) setProducts(sorted);
        setIsOfflineMode(false);
        if (isManual) {
          toast.success(lang === "bn" ? `লাইভ সিন্ক: ${sorted.length}টি পণ্য লোড হয়েছে` : `Live sync: ${sorted.length} products loaded from cloud`);
        }
      }
    } catch (err) {
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;
      console.warn("Inventory fetch notice:", err);
      setIsOfflineMode(true);
    } finally {
      if (mountedRef.current && myVersion === loadVersionRef.current) setLoading(false);
    }
  }

  const filteredProducts = useMemo(() => {
    const s = search.trim().toLowerCase();
    return [...products]
      .filter((p: any) => {
        const categoryStr =
          typeof p.category === 'object'
            ? (p.category?.name || '—')
            : (p.category || p.category_name || '—');
        const matchesSearch =
          !s ||
          (p.name || "").toLowerCase().includes(s) ||
          (p.sku_code || "").toLowerCase().includes(s) ||
          categoryStr.toLowerCase().includes(s);
        if (!matchesSearch) return false;
        const stockStatus = classifyProductStock(p);
        if (statusFilter === "low") return stockStatus === "low_stock";
        if (statusFilter === "out") return stockStatus === "out_of_stock";
        if (statusFilter === "pending") return hasPendingStockStatus(p);
        return true;
      })
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  }, [products, search, statusFilter]);

  const lowStock = useMemo(() => {
    return products
      .filter((p) => classifyProductStock(p) === "low_stock")
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  }, [products]);

  const outOfStock = useMemo(() => {
    return products
      .filter((p) => classifyProductStock(p) === "out_of_stock")
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  }, [products]);

  const pendingOpeningStock = useMemo(() => {
    return products
      .filter((p) => hasPendingStockStatus(p))
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  }, [products]);

  const pendingBreakdownCounts = useMemo(() => {
    let awaitingOpening = 0;
    let activeOrderOrPo = 0;
    for (const p of pendingOpeningStock) {
      if (classifyProductStock(p) === "pending_stock") awaitingOpening++;
      if (Number((p as any).pending_stock || 0) > 0) activeOrderOrPo++;
    }
    return { awaitingOpening, activeOrderOrPo };
  }, [pendingOpeningStock]);

  function clearFilters() {
    setStatusFilter("all");
    setSearch("");
  }

  const stockedMissingCostCount = useMemo(() => {
    return products.filter((p) => getEffectiveStockQuantity(p) > 0 && getProductPurchasePrice(p) <= 0).length;
  }, [products]);

  const availableSkusCount = useMemo(() => {
    return products.filter((p) => getEffectiveStockQuantity(p) > 0).length;
  }, [products]);

  function openTx(type: typeof txTypes[number], productId?: string) {
    if (!isSuperAdmin) {
      toast.error("Permission denied: Only administrators can record manual stock adjustments.");
      return;
    }
    setForm({
      transaction_type: type,
      product_id: productId || (products[0]?.id ?? ""),
      quantity: 1,
      reference: "",
      notes: "",
    });
    setDialogOpen(true);
  }

  async function save() {
    if (isSubmittingRef.current || saving) return;
    if (!isSuperAdmin) {
      toast.error("Permission denied: Only administrators can record manual stock adjustments.");
      return;
    }
    const rawQty = Number(form.quantity);
    if (!form.product_id || !Number.isFinite(rawQty)) {
      toast.error("Product and valid quantity required");
      return;
    }
    const txType = form.transaction_type || "Stock Out";
    if (String(txType) === "Adjustment" ? rawQty < 0 : rawQty <= 0) {
      toast.error(String(txType) === "Adjustment" ? "Adjusted stock cannot be negative" : "Quantity must be greater than 0");
      return;
    }
    // INV-01: Require explicit audit reason for every manual stock adjustment
    const cleanReason = String(form.notes || "").trim();
    if (!cleanReason) {
      toast.error("Audit reason / notes are required for every manual stock adjustment");
      return;
    }

    const qty = Math.round(rawQty);
    const targetProduct = products.find((p) => p.id === form.product_id);
    if (!targetProduct) return;

    const curStockBefore = Math.max(0, Math.round(Number(targetProduct.stock_quantity ?? 0)));
    if ((txType === "Stock Out" || txType === "Damage") && qty > curStockBefore) {
      toast.error(`Insufficient stock available for ${targetProduct.name} (current ${curStockBefore}, requested ${qty})`);
      return;
    }

    const expectedAfter =
      txType === "Adjustment"
        ? Math.max(0, qty)
        : txType === "Stock In"
        ? curStockBefore + qty
        : Math.max(0, curStockBefore - qty);
    const actorName = profile?.full_name || user?.email || "Admin";
    const auditNotes = `${cleanReason} [Before: ${curStockBefore} -> After: ${expectedAfter} | By: ${actorName}]`;
    const txDateKey = getDhakaTodayDateKey();

    isSubmittingRef.current = true;
    setSaving(true);
    try {
      const delta = expectedAfter - curStockBefore;
      const nowIso = new Date().toISOString();
      const txId = generateUuid();

      // 1. Persist atomically in Supabase FIRST (RPC with FOR UPDATE lock + single fallback)
      const { data: rpcData, error: rpcErr } = await supabase.rpc("record_stock_transaction", {
        p_tx: {
          id: txId,
          product_id: form.product_id,
          transaction_type: txType,
          quantity: qty,
          from_warehouse: "Main",
          to_warehouse: "Main",
          reference: form.reference?.trim() ?? "",
          notes: cleanReason,
          performed_by: profile?.id ?? "",
          transaction_date: txDateKey,
        },
      });

      let serverStockQuantity: number | null =
        !rpcErr && rpcData && typeof rpcData.stock_quantity === "number"
          ? Number(rpcData.stock_quantity)
          : null;
      const serverBefore =
        !rpcErr && rpcData && typeof rpcData.before_quantity === "number"
          ? Number(rpcData.before_quantity)
          : curStockBefore;
      const serverAfter =
        !rpcErr && rpcData && typeof rpcData.after_quantity === "number"
          ? Number(rpcData.after_quantity)
          : (serverStockQuantity ?? expectedAfter);

      if (rpcErr) {
        // NEVER fall back on network/timeout/RBAC/business errors (prevents double stock deduction/addition!)
        if (!isRpcMissingError(rpcErr)) {
          toast.error(rpcErr.message || "Stock adjustment rejected by server");
          return;
        }

        // Only fall back to direct table writes if RPC function is missing on this DB
        const nextStock = expectedAfter;
        const cleanTx = sanitizeStockTxPayload({
          id: txId,
          product_id: form.product_id,
          transaction_type: txType,
          quantity: qty,
          from_warehouse: "Main",
          to_warehouse: "Main",
          reference: form.reference?.trim() || null,
          notes: auditNotes,
          performed_by: profile?.id ?? null,
          transaction_date: txDateKey,
        }, true);

        const { error: insErr } = await supabase.from("stock_transactions").insert(cleanTx);
        if (insErr) {
          toast.error(`Stock transaction failed: ${insErr.message}`);
          return;
        }
        const { error: prodErr } = await supabase
          .from("products")
          .update({ stock_quantity: nextStock, updated_at: nowIso })
          .eq("id", form.product_id);
        if (prodErr) {
          toast.error(`Product stock update failed: ${prodErr.message}`);
          return;
        }
        const { error: invErr } = await supabase
          .from("inventory")
          .upsert({ product_id: form.product_id, warehouse: "Main", quantity: nextStock, updated_at: nowIso }, { onConflict: "product_id,warehouse" });
        if (invErr) {
          console.warn("Fallback inventory upsert notice:", invErr.message);
        }
        serverStockQuantity = nextStock;
      }

      // 2. Confirmed in Supabase: mirror authoritative stock quantity into localStorage & React state (skipping duplicate remote write)
      const effectiveDelta = serverStockQuantity !== null ? serverStockQuantity - curStockBefore : delta;
      adjustProductStock(form.product_id, effectiveDelta, "Main", { skipRemoteProductUpdate: true });
      const sorted = attachPendingQuantities(
        filterActiveProducts(
          getProducts(),
          getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS),
        ),
        pendingQtyMapRef.current,
      ).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
      setProducts(sorted);

      const confirmedAuditNotes = `${cleanReason} [Before: ${serverBefore} -> After: ${serverAfter} | By: ${actorName}]`;
      const newTxRecord = {
        id: txId,
        product_id: form.product_id,
        transaction_type: txType,
        quantity: qty,
        from_warehouse: "Main",
        to_warehouse: "Main",
        reference: form.reference?.trim() || null,
        notes: confirmedAuditNotes,
        performed_by: profile?.id ?? null,
        performed_by_name: actorName,
        before_quantity: serverBefore,
        after_quantity: serverAfter,
        transaction_date: txDateKey,
        created_at: nowIso,
        product: targetProduct,
        _unsynced: false,
        _modifiedAt: Date.now(),
        is_offline: false,
      };
      const existingTx = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
      setLocalData(STORAGE_KEYS.TRANSACTIONS, [newTxRecord, ...(Array.isArray(existingTx) ? existingTx.filter((t) => t?.id !== txId) : [])]);

      toast.success(`${txType} saved (${serverBefore} → ${serverAfter})`);
      setDialogOpen(false);
      window.dispatchEvent(new Event("sales_erp_storage_update"));
      dispatchGlobalStateUpdate({ type: "inventory_adjusted", recordId: form.product_id });
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      isSubmittingRef.current = false;
      setSaving(false);
    }
  }

  function handleExport() {
    exportToExcel("current_inventory", filteredProducts.map((p: any) => {
      const unitPrice = getProductPurchasePrice(p);
      const categoryStr =
        typeof p.category === 'object'
          ? (p.category?.name || '—')
          : (p.category || p.category_name || '—');
      const baseRow: Record<string, any> = {
        SKU: p.sku_code,
        "Product Name": p.name,
        Category: categoryStr,
        "Stock Quantity": p.stock_quantity,
        "Pending Stock": Number(p.pending_stock || 0),
        "Reorder Level": p.reorder_level,
      };

      if (isSuperAdmin) {
        baseRow["Purchase Cost (৳)"] = unitPrice;
        baseRow["Total Stock Value (৳)"] = r2(p.stock_quantity * unitPrice);
      }

      baseRow["Status"] = (() => {
        const st = classifyProductStock(p);
        if (st === "pending_stock") return "Pending Opening Stock";
        if (st === "out_of_stock") return "Out of Stock";
        if (st === "low_stock") return "Low Stock";
        return "In Stock";
      })();
      return baseRow;
    }));
  }

  return (
    <div className="space-y-4">
      {/* Metric Summary Cards */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Card
          interactive
          className={`cursor-pointer ${statusFilter === "all" ? "ring-2 ring-primary/45 bg-sky-100/45 dark:bg-sky-500/20" : ""}`}
          onClick={() => setStatusFilter("all")}
        >
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground font-medium truncate">{t("products")}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-500/12 text-sky-600 dark:bg-sky-500/15 dark:text-sky-400 ring-1 ring-inset ring-sky-500/20">
                <Warehouse className="h-4 w-4" />
              </div>
            </div>
            <p className="text-2xl font-bold tabular-nums tracking-tight mt-2 text-foreground">{lang === "bn" ? toBnDigit(products.length) : products.length}</p>
          </CardContent>
        </Card>

        <Card
          interactive
          className={`cursor-pointer ${statusFilter === "low" ? "ring-2 ring-amber-500/45 bg-amber-100/45 dark:bg-amber-500/20" : ""}`}
          onClick={() => setStatusFilter(statusFilter === "low" ? "all" : "low")}
        >
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground font-medium truncate">{t("lowStockAlert")}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/12 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400 ring-1 ring-inset ring-amber-500/20">
                <AlertTriangle className="h-4 w-4" />
              </div>
            </div>
            <p className="text-2xl font-bold tabular-nums tracking-tight mt-2 text-amber-600 dark:text-amber-400">{lang === "bn" ? toBnDigit(lowStock.length) : lowStock.length}</p>
          </CardContent>
        </Card>

        <Card
          interactive
          className={`cursor-pointer ${statusFilter === "out" ? "ring-2 ring-rose-500/45 bg-rose-100/45 dark:bg-rose-500/20" : ""}`}
          onClick={() => setStatusFilter(statusFilter === "out" ? "all" : "out")}
        >
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground font-medium truncate">{t("outOfStock")}</p>
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/12 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400 ring-1 ring-inset ring-rose-500/20">
                <PackageX className="h-4 w-4" />
              </div>
            </div>
            <p className="text-2xl font-bold tabular-nums tracking-tight mt-2 text-rose-600 dark:text-rose-400">{lang === "bn" ? toBnDigit(outOfStock.length) : outOfStock.length}</p>
          </CardContent>
        </Card>

        {isSuperAdmin ? (
          <Card interactive>
            <CardContent className="p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground font-medium truncate">{t("totalStockValue")}</p>
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400 ring-1 ring-inset ring-emerald-500/20">
                  <DollarSign className="h-4 w-4" />
                </div>
              </div>
              <p className="text-2xl font-bold tabular-nums tracking-tight mt-2 text-foreground">{formatBDT(calculateInventoryStockValue(products))}</p>
              {stockedMissingCostCount > 0 && (
                <p className="text-[10px] text-amber-600 dark:text-amber-400 mt-1 truncate">
                  {lang === "bn"
                    ? `${toBnDigit(stockedMissingCostCount)}টি পণ্যের ক্রয়মূল্য সেট করা হয়নি`
                    : `${stockedMissingCostCount} stocked SKU(s) missing purchase cost`}
                </p>
              )}
            </CardContent>
          </Card>
        ) : (
          <Card interactive>
            <CardContent className="p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground font-medium truncate">{t("availableSkus")}</p>
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400 ring-1 ring-inset ring-emerald-500/20">
                  <PackageCheck className="h-4 w-4" />
                </div>
              </div>
              <p className="text-2xl font-bold tabular-nums tracking-tight mt-2 text-primary">{lang === "bn" ? toBnDigit(availableSkusCount) : availableSkusCount}</p>
            </CardContent>
          </Card>
        )}
      </div>

      {/* Action Toolbar & Search */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        {/* Search bar on the left */}
        <div className="relative flex-1 max-w-md">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder={t("searchProductPlaceholder")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9 pr-9 h-9 text-sm"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
              title="Clear search"
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Action Buttons on the right: Pending Stock Pill, Stock In, Live Sync & Export */}
        <div className="flex flex-wrap items-center gap-2">
          {(pendingOpeningStock.length > 0 || statusFilter === "pending") && (
            <button
              type="button"
              aria-pressed={statusFilter === "pending"}
              onClick={() => setStatusFilter((prev) => (prev === "pending" ? "all" : "pending"))}
              title={
                statusFilter === "pending"
                  ? "Click to clear Pending Stock filter"
                  : "Filter products awaiting opening stock or with pending order/PO stock"
              }
              className={`inline-flex items-center gap-1.5 h-9 px-3 rounded-full text-xs font-semibold border transition-all cursor-pointer active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                statusFilter === "pending"
                  ? "bg-blue-600 text-white border-blue-600 ring-2 ring-blue-500/35 shadow-sm hover:bg-blue-700 dark:bg-sky-500 dark:text-slate-950 dark:border-sky-400 dark:ring-sky-400/35 dark:hover:bg-sky-400"
                  : "bg-blue-50/70 text-blue-700 border-blue-300 hover:bg-blue-100/80 hover:border-blue-400 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-700/80 dark:hover:bg-sky-900/50 dark:hover:border-sky-500"
              }`}
            >
              <Clock className="h-3.5 w-3.5 shrink-0" />
              <span>
                {lang === "bn"
                  ? `পেন্ডিং স্টক: ${toBnDigit(pendingOpeningStock.length)}`
                  : `Pending Stock: ${pendingOpeningStock.length}`}
              </span>
              {statusFilter === "pending" && <X className="h-3.5 w-3.5 ml-0.5 shrink-0" />}
            </button>
          )}
          {isOfflineMode && (
            <Badge variant="outline" className="gap-1 border-amber-500/40 bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-400">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
              Offline Mode
            </Badge>
          )}
          {isSuperAdmin && (
            <Button
              size="sm"
              onClick={() => openTx("Stock In")}
              className="h-9 gap-1.5"
            >
              <Plus className="h-4 w-4" />
              <span>{lang === "bn" ? "স্টক ইন / এডজাস্ট" : "Stock In / Adjust"}</span>
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => loadData(true)}
            disabled={loading}
            title="Live cloud sync"
            className="h-9 gap-1.5"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin text-primary' : ''}`} />
            <span className="hidden sm:inline">{loading ? "Syncing..." : "Live Sync"}</span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={handleExport}
            className="h-9"
          >
            <Download className="h-4 w-4 mr-1.5" /> {t("exportExcel")}
          </Button>
        </div>
      </div>

      {/* Active Filter Status Strip with One-Click Reset */}
      {(statusFilter !== "all" || search.trim() !== "") && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-200/80 bg-blue-50/60 px-3 py-2 text-xs dark:border-sky-800/60 dark:bg-sky-950/25">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">
              {lang === "bn"
                ? `${toBnDigit(products.length)}টি পণ্যের মধ্যে ${toBnDigit(filteredProducts.length)}টি দেখানো হচ্ছে`
                : `Showing ${filteredProducts.length} of ${products.length} products`}
            </span>
            {statusFilter !== "all" && (
              <Badge
                variant="default"
                className={`gap-1 text-[11px] font-medium ${
                  statusFilter === "pending"
                    ? "bg-blue-600 text-white dark:bg-sky-500 dark:text-slate-950"
                    : statusFilter === "low"
                    ? "bg-amber-600 text-white"
                    : "bg-rose-600 text-white"
                }`}
              >
                <span>
                  {statusFilter === "low"
                    ? t("lowStockAlert")
                    : statusFilter === "out"
                    ? t("outOfStock")
                    : lang === "bn"
                    ? "পেন্ডিং স্টক"
                    : "Pending Stock"}
                </span>
              </Badge>
            )}
            {statusFilter === "pending" &&
              (pendingBreakdownCounts.awaitingOpening > 0 || pendingBreakdownCounts.activeOrderOrPo > 0) && (
                <span className="text-[11px] text-muted-foreground">
                  {[
                    pendingBreakdownCounts.awaitingOpening > 0
                      ? lang === "bn"
                        ? `${toBnDigit(pendingBreakdownCounts.awaitingOpening)}টি ওপেনিং স্টক বাকি`
                        : `${pendingBreakdownCounts.awaitingOpening} awaiting opening stock`
                      : null,
                    pendingBreakdownCounts.activeOrderOrPo > 0
                      ? lang === "bn"
                        ? `${toBnDigit(pendingBreakdownCounts.activeOrderOrPo)}টিতে অর্ডার/PO পেন্ডিং`
                        : `${pendingBreakdownCounts.activeOrderOrPo} with pending order/PO qty`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={clearFilters}
            className="h-7 px-2 text-xs font-semibold text-blue-700 hover:bg-blue-100 hover:text-blue-900 dark:text-sky-300 dark:hover:bg-sky-900/50 gap-1"
          >
            <X className="h-3.5 w-3.5" />
            <span>{lang === "bn" ? "ফিল্টার মুছুন" : "Clear Filters"}</span>
          </Button>
        </div>
      )}

      {/* Main Single Inventory Table (Product Name, Category, Stock Quantity, Unit Price, Total Value, Stock Status) */}
      <Card className="overflow-hidden">
        <CardContent className="p-0">
          {loading ? (
            <div className="flex h-64 items-center justify-center">
              <Loader2 className="h-6 w-6 animate-spin text-primary" />
            </div>
          ) : filteredProducts.length === 0 ? (
            <EmptyState
              icon={<Warehouse className="h-10 w-10" />}
              title={t("noData")}
              description={
                statusFilter !== "all" || search.trim() !== ""
                  ? lang === "bn"
                    ? "বর্তমান ফিল্টারের সাথে কোনো পণ্য মেলেনি।"
                    : "No products match your current filter or search criteria."
                  : undefined
              }
              action={
                statusFilter !== "all" || search.trim() !== "" ? (
                  <Button type="button" variant="outline" size="sm" onClick={clearFilters} className="gap-1.5">
                    <X className="h-3.5 w-3.5" />
                    <span>{lang === "bn" ? "ফিল্টার মুছুন" : "Clear Filters"}</span>
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div>
              {/* Mobile & Tablet Inventory Cards (< 1024px) */}
              <div data-mobile-card-stack="" className="block lg:hidden">
                {filteredProducts.map((p) => {
                  const stockStatus = classifyProductStock(p);
                  const pending = stockStatus === "pending_stock";
                  const low = stockStatus === "low_stock";
                  const out = stockStatus === "out_of_stock";
                  const pendingQty = Number((p as any).pending_stock || 0);
                  const qty = getEffectiveStockQuantity(p);
                  const unitPrice = getProductPurchasePrice(p);
                  const totalVal = r2(qty * unitPrice);
                  const categoryName = typeof p.category === 'object'
                    ? (p.category?.name || '—')
                    : (p.category || (p as any).category_name || '—');

                  return (
                    <div key={p.id} className="p-4 space-y-2.5 bg-transparent hover:bg-white/40 dark:hover:bg-white/[0.04] transition-colors">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <button
                            type="button"
                            onClick={() => navigate(`/products?search=${encodeURIComponent(p.name)}`)}
                            className="font-semibold text-base text-left text-foreground hover:text-primary hover:underline transition-colors leading-snug"
                            title="Click to view in Products catalog"
                          >
                            {p.name}
                          </button>
                          <div className="flex items-center gap-2 mt-1">
                            <span className="font-mono text-xs text-muted-foreground">{p.sku_code}</span>
                            <Badge variant="secondary" className="text-[10px]">
                              {categoryName}
                            </Badge>
                          </div>
                        </div>

                        {/* Status Badge */}
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          {pending ? (
                            <Badge variant="outline" className="text-[10px] bg-blue-50/80 text-blue-700 border-blue-300 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-700/80">
                              {lang === "bn" ? "স্টক বাকি" : "Pending Stock"}
                            </Badge>
                          ) : out ? (
                            <Badge variant="destructive" className="text-[10px]">{t("outOfStock")}</Badge>
                          ) : low ? (
                            <Badge variant="warning" className="text-[10px]">{t("lowStockAlert")}</Badge>
                          ) : (
                            <Badge variant="success" className="text-[10px]">{t("inStock")}</Badge>
                          )}
                          {pendingQty > 0 && (
                            <Badge variant="outline" className="text-[10px] bg-blue-50/80 text-blue-700 border-blue-300 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-700/80">
                              {lang === "bn" ? `${toBnDigit(pendingQty)} পেন্ডিং` : `${pendingQty} Pending`}
                            </Badge>
                          )}
                        </div>
                      </div>

                      {/* Stock Quantity & Financial Info */}
                      <div className="flex items-center justify-between pt-1 border-t border-border/40 text-xs">
                        <div>
                          <span className="text-[10px] text-muted-foreground uppercase tracking-wide block">Stock Quantity</span>
                          <span className={`text-base font-bold font-mono ${pending ? "text-muted-foreground" : out ? "text-destructive" : low ? "text-amber-600" : "text-foreground"}`}>
                            {lang === "bn" ? toBnDigit(qty) : qty} <span className="text-xs font-normal text-muted-foreground">{p.unit || "pcs"}</span>
                          </span>
                          {(Number((p as any).pending_in_qty || 0) > 0 || Number((p as any).reserved_out_qty || 0) > 0) && (
                            <div className="flex flex-wrap gap-1.5 mt-0.5 text-[10px] font-medium">
                              {Number((p as any).pending_in_qty || 0) > 0 && (
                                <span className="text-blue-600 dark:text-sky-400">
                                  +{lang === "bn" ? toBnDigit((p as any).pending_in_qty) : (p as any).pending_in_qty} Incoming
                                </span>
                              )}
                              {Number((p as any).reserved_out_qty || 0) > 0 && (
                                <span className="text-amber-600 dark:text-amber-400">
                                  {lang === "bn" ? toBnDigit((p as any).reserved_out_qty) : (p as any).reserved_out_qty} Reserved
                                </span>
                              )}
                            </div>
                          )}
                        </div>

                        {isSuperAdmin && (
                          <div className="flex items-center gap-3">
                            <div className="text-right">
                              <span className="text-[10px] text-muted-foreground uppercase tracking-wide block">Total Stock Value</span>
                              <span className="font-mono text-sm font-bold text-foreground">{formatBDT(totalVal)}</span>
                              <span className="text-[10px] text-muted-foreground block">
                                Rate: {unitPrice > 0 ? formatBDT(unitPrice) : (lang === "bn" ? "সেট নেই" : "Not set")}
                              </span>
                            </div>
                            <Button
                              variant="outline"
                              size="icon"
                              className="h-8 w-8 shrink-0"
                              onClick={() => openTx("Stock In", p.id)}
                              title="Update / Stock In"
                            >
                              <ArrowUpDown className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Desktop Table (screens lg+ >= 1024px) */}
              <div className="hidden lg:block border rounded-lg">
                <Table containerClassName="max-h-[calc(100vh-280px)] rounded-lg">
                  <TableHeader className="sticky top-0 z-20 bg-white/90 dark:bg-slate-900/90 backdrop-blur-md shadow-xs">
                    <TableRow className="border-b hover:bg-transparent">
                      <TableHead>{t("productName")}</TableHead>
                      <TableHead>{t("category")}</TableHead>
                      <TableHead className="text-right">{t("stockQty")}</TableHead>
                      {isSuperAdmin && (
                        <>
                          <TableHead className="text-right">{t("purchaseCost")}</TableHead>
                          <TableHead className="text-right">{t("totalValue")}</TableHead>
                        </>
                      )}
                      <TableHead>{t("status")}</TableHead>
                      {isSuperAdmin && <TableHead className="text-right w-20">{t("actions")}</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredProducts.map((p) => {
                      const stockStatus = classifyProductStock(p);
                      const pending = stockStatus === "pending_stock";
                      const low = stockStatus === "low_stock";
                      const out = stockStatus === "out_of_stock";
                      const pendingQty = Number((p as any).pending_stock || 0);
                      const qty = getEffectiveStockQuantity(p);
                      const unitPrice = getProductPurchasePrice(p);
                      const totalVal = r2(qty * unitPrice);

                      return (
                        <TableRow key={p.id}>
                          {/* Product Name */}
                          <TableCell>
                            <div className="flex flex-col">
                              <button
                                type="button"
                                onClick={() => navigate(`/products?search=${encodeURIComponent(p.name)}`)}
                                className="font-medium text-left text-foreground hover:text-primary hover:underline transition-colors"
                                title="Click to view in Products catalog"
                              >
                                {p.name}
                              </button>
                              <span className="font-mono text-[11px] text-muted-foreground">{p.sku_code}</span>
                            </div>
                          </TableCell>

                          {/* Category */}
                          <TableCell className="text-sm text-muted-foreground">
                            {typeof p.category === 'object'
                              ? (p.category?.name || '—')
                              : (p.category || (p as any).category_name || '—')}
                          </TableCell>

                          {/* Stock Quantity */}
                          <TableCell className="text-right font-semibold">
                            <div className="flex flex-col items-end">
                              <span className={pending ? "text-muted-foreground" : out ? "text-destructive" : low ? "text-amber-600" : "text-foreground"}>
                                {lang === "bn" ? toBnDigit(qty) : qty}
                              </span>
                              {Number((p as any).pending_in_qty || 0) > 0 && (
                                <span className="text-[10px] font-medium text-blue-600 dark:text-sky-400">
                                  +{lang === "bn" ? toBnDigit((p as any).pending_in_qty) : (p as any).pending_in_qty} Incoming
                                </span>
                              )}
                              {Number((p as any).reserved_out_qty || 0) > 0 && (
                                <span className="text-[10px] font-medium text-amber-600 dark:text-amber-400">
                                  {lang === "bn" ? toBnDigit((p as any).reserved_out_qty) : (p as any).reserved_out_qty} Reserved
                                </span>
                              )}
                            </div>
                          </TableCell>

                          {/* Financial Columns: Only visible for Super Admin */}
                          {isSuperAdmin && (
                            <>
                              <TableCell className="text-right text-sm">
                                {unitPrice > 0 ? (
                                  formatBDT(unitPrice)
                                ) : (
                                  <span className="text-xs text-muted-foreground italic">
                                    {lang === "bn" ? "সেট নেই" : "Not set"}
                                  </span>
                                )}
                              </TableCell>

                              <TableCell className="text-right text-sm font-semibold">
                                {formatBDT(totalVal)}
                              </TableCell>
                            </>
                          )}

                          {/* Stock Status */}
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-1">
                              {pending ? (
                                <Badge variant="outline" className="text-[10px] bg-blue-50/80 text-blue-700 border-blue-300 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-700/80">
                                  {lang === "bn" ? "ওপেনিং স্টক বাকি" : "Pending Stock"}
                                </Badge>
                              ) : out ? (
                                <Badge variant="destructive" className="text-[10px]">{t("outOfStock")}</Badge>
                              ) : low ? (
                                <Badge variant="warning" className="text-[10px]">{t("lowStockAlert")}</Badge>
                              ) : (
                                <Badge variant="success" className="text-[10px]">{t("inStock")}</Badge>
                              )}
                              {pendingQty > 0 && (
                                <Badge variant="outline" className="text-[10px] bg-blue-50/80 text-blue-700 border-blue-300 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-700/80">
                                  {lang === "bn" ? `${toBnDigit(pendingQty)} পেন্ডিং` : `${pendingQty} Pending`}
                                </Badge>
                              )}
                            </div>
                          </TableCell>

                          {isSuperAdmin && (
                            <TableCell className="text-right">
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8"
                                onClick={() => openTx("Stock In", p.id)}
                                title={lang === "bn" ? "স্টক ইন / এডজাস্ট" : "Stock In / Adjust"}
                              >
                                <ArrowUpDown className="h-3.5 w-3.5" />
                              </Button>
                            </TableCell>
                          )}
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

      {/* Stock Transaction Modal (Single Warehouse Stock Update) */}
      <Dialog open={dialogOpen} onClose={() => setDialogOpen(false)} title={form.transaction_type || t("transactionType")} size="md">
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>{t("transactionType")}</Label>
            <Select
              value={form.transaction_type || "Stock In"}
              onChange={(e) => setForm({ ...form, transaction_type: e.target.value as StockType })}
            >
              {txTypes.map((typeOption) => (
                <option key={typeOption} value={typeOption}>
                  {typeOption}
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>{t("product")}</Label>
            <SearchableSelect
              value={form.product_id || ""}
              onChange={(val) => setForm({ ...form, product_id: val })}
              placeholder="Select product..."
              searchPlaceholder="Search product by name or SKU..."
              options={products.map(
                (p): SearchableOption => ({
                  value: p.id,
                  label: p.name,
                  sublabel: p.sku_code ? `SKU: ${p.sku_code}` : undefined,
                  badge: `Stock: ${p.stock_quantity}`,
                  keywords: [p.name, p.sku_code || "", p.brand || ""],
                }),
              )}
            />
          </div>
          <div className="space-y-1.5">
            <Label>{form.transaction_type === "Adjustment" ? "Target Stock Quantity (Set Exact)" : t("quantity")}</Label>
            <Input
              type="number"
              min={form.transaction_type === "Adjustment" ? "0" : "1"}
              value={form.quantity}
              onChange={(e) => setForm({ ...form, quantity: Number(e.target.value) })}
            />
            {(() => {
              const selProd = products.find((p) => p.id === form.product_id);
              if (!selProd) return null;
              const beforeQty = Math.max(0, Math.round(Number(selProd.stock_quantity ?? 0)));
              const qVal = Math.max(0, Math.round(Number(form.quantity) || 0));
              const txT = form.transaction_type || "Stock In";
              const afterQty =
                txT === "Adjustment"
                  ? qVal
                  : txT === "Stock In"
                  ? beforeQty + qVal
                  : Math.max(0, beforeQty - qVal);
              return (
                <div className="flex items-center justify-between rounded-md border border-border/60 bg-muted/40 px-3 py-1.5 text-xs font-mono">
                  <span className="text-muted-foreground">Audit Preview:</span>
                  <span>
                    Before: <strong>{beforeQty}</strong> → After:{" "}
                    <strong className={afterQty < beforeQty ? "text-amber-600" : "text-emerald-600"}>{afterQty}</strong>
                  </span>
                </div>
              );
            })()}
          </div>
          <div className="space-y-1.5">
            <Label>{t("reference")}</Label>
            <Input
              value={form.reference ?? ""}
              onChange={(e) => setForm({ ...form, reference: e.target.value })}
              placeholder="PO / Invoice / Ref no."
            />
          </div>
          <div className="space-y-1.5">
            <Label>{t("notes")} / Reason *</Label>
            <Textarea
              value={form.notes ?? ""}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
              rows={2}
              placeholder="Required: explain reason for stock adjustment (e.g. physical audit recount, warehouse damage)..."
              required
            />
          </div>
        </div>
        <div className="flex justify-end gap-2 mt-6">
          <Button variant="outline" onClick={() => setDialogOpen(false)}>{t("cancel")}</Button>
          <Button onClick={save} disabled={saving}>
            {saving && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
            {t("save")}
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
