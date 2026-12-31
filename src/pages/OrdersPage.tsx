import { useEffect, useState, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { supabase, type Order, type OrderItem, type Customer, type Product, type StockTransaction, type Collection } from "@/lib/supabase";
import { fetchAllPaginated } from "@/lib/supabaseQuery";
import { useI18n } from "@/lib/i18n";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Dialog, pushBackButtonModalHandler } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui/empty";
import { formatBDT, formatCurrency, formatDate, cn, getDhakaDateKey, getDhakaTodayDateKey } from "@/lib/utils";
import { exportToExcel, printElementOrDocument } from "@/lib/export";
import {
  Plus,
  Search,
  Pencil,
  Trash2,
  Download,
  ShoppingCart,
  Loader2,
  Eye,
  Printer,
  ExternalLink,
  Clock,
  CheckCircle2,
  Truck,
  XCircle,
  FileText,
  User,
  RefreshCw,
  SlidersHorizontal,
  X,
  MapPin,
} from "lucide-react";
import { useRouter } from "@/router";
import { useAutoSync } from "@/hooks/useAutoSync";
import { CustomerLedgerModal } from "@/components/CustomerLedgerModal";
import { OrderPrintInvoice } from "@/components/OrderPrintInvoice";
import { AddOrderModal, type OrderItemForm } from "@/components/AddOrderModal";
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
  sanitizeOrderPayload,
  sanitizeOrderItemPayload,
  sanitizeCollectionPayload,
  sanitizeStockTxPayload,
  sanitizeCustomerPayload,
  executeWithSchemaResilience,
  isValidUuid,
  generateUuid,
} from "@/lib/payloadSanitizer";

import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  saveOrders,
  saveCollections,
  optimisticAdd,
  optimisticUpdate,
  getOrders,
  getCustomers,
  getProducts,
  getCollections,
  deleteOrder,
  deleteOrderVerified,
  getDeletedIds,
  getAreas,
  type Area,
  mergeAndEnrichCustomers,
  getCustomerLedgerDetails,
  getCustomerCurrentBalance,
  getEffectiveSettlementDiscount,
  getOrderLedgerBalanceSnapshot,
  recalculateCustomerLedger,
  applyAuthoritativeCustomerBalance,
  upsertOrderInList,
  isCollectionLockedInLocalHandovers,
  checkCollectionLockedInHandoverLive,
  r2,
  dispatchGlobalStateUpdate,
  deduplicateCollections,
  deduplicateOrderItems as canonicalDeduplicateOrderItems,
  getProductReservedStockMap,
  adjustProductStock,
  generateOrderNumber,
  generateCollectionNumber,
  voidOrderCollections,
  voidOrderCollectionsVerified,
  isOfflineOnlyRecord,
  isRpcMissingError,
  isDeleteInFlight,
  saveDeletedId,
} from "@/utils/localStore";
import { resolveOrderProduct, sanitizeFormulaInput, formatTierLabel } from "@/utils/productUtils";
import { triggerGlobalLiveSync, clearCloudPullThrottle, normalizePaymentMethod } from "@/utils/cloudSync";

const statuses = ["Draft", "Pending", "Approved", "Delivered", "Cancelled"] as const;

export function getOrderStatusBadgeClass(status: string): string {
  switch (status) {
    case "Draft":
      return "bg-gray-100 text-gray-800 border-gray-300 dark:bg-gray-800/80 dark:text-gray-200 dark:border-gray-700";
    case "Pending":
      return "bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-700";
    case "Approved":
      return "bg-blue-100 text-blue-800 border-blue-300 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-700";
    case "Delivered":
      return "bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-700";
    case "Cancelled":
      return "bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-700";
    default:
      return "bg-gray-100 text-gray-800 border-gray-300 dark:bg-gray-800/80 dark:text-gray-200 dark:border-gray-700";
  }
}

export function getOrderStatusConfig(status: string) {
  switch (status) {
    case "Draft":
      return {
        badge: "bg-gray-100 text-gray-800 border-gray-300 dark:bg-gray-800/80 dark:text-gray-200 dark:border-gray-700",
        border: "border-gray-200 dark:border-gray-800",
        activeBorder: "border-gray-400 bg-gray-50/60 dark:bg-gray-900/40",
        dot: "bg-gray-500",
        icon: FileText,
        iconColor: "text-gray-600 dark:text-gray-400",
        iconBg: "bg-gray-100 dark:bg-gray-800",
      };
    case "Pending":
      return {
        badge: "bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-700",
        border: "border-amber-200/80 dark:border-amber-900/40",
        activeBorder: "border-amber-400 bg-amber-50/60 dark:bg-amber-950/30",
        dot: "bg-amber-500",
        icon: Clock,
        iconColor: "text-amber-600 dark:text-amber-400",
        iconBg: "bg-amber-100 dark:bg-amber-900/50",
      };
    case "Approved":
      return {
        badge: "bg-blue-100 text-blue-800 border-blue-300 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-700",
        border: "border-blue-200/80 dark:border-blue-900/40",
        activeBorder: "border-blue-400 bg-blue-50/60 dark:bg-blue-950/30",
        dot: "bg-blue-500",
        icon: CheckCircle2,
        iconColor: "text-blue-600 dark:text-blue-400",
        iconBg: "bg-blue-100 dark:bg-blue-900/50",
      };
    case "Delivered":
      return {
        badge: "bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-700",
        border: "border-emerald-200/80 dark:border-emerald-900/40",
        activeBorder: "border-emerald-400 bg-emerald-50/60 dark:bg-emerald-950/30",
        dot: "bg-emerald-500",
        icon: Truck,
        iconColor: "text-emerald-600 dark:text-emerald-400",
        iconBg: "bg-emerald-100 dark:bg-emerald-900/50",
      };
    case "Cancelled":
      return {
        badge: "bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-700",
        border: "border-rose-200/80 dark:border-rose-900/40",
        activeBorder: "border-rose-400 bg-rose-50/60 dark:bg-rose-950/30",
        dot: "bg-rose-500",
        icon: XCircle,
        iconColor: "text-rose-600 dark:text-rose-400",
        iconBg: "bg-rose-100 dark:bg-rose-900/50",
      };
    default:
      return {
        badge: "bg-gray-100 text-gray-800 border-gray-300 dark:bg-gray-800/80 dark:text-gray-200 dark:border-gray-700",
        border: "border-gray-200 dark:border-gray-800",
        activeBorder: "border-gray-400 bg-gray-50/60",
        dot: "bg-gray-500",
        icon: FileText,
        iconColor: "text-gray-600",
        iconBg: "bg-gray-100",
      };
  }
}

/**
 * Non-destructive order item deduplicator (CALC-16):
 * Removes ONLY duplicate rows with identical non-empty IDs, preserving legitimate multi-line entries.
 */
export function deduplicateOrderItems<T extends { product_id?: string; unit_price?: number; price_tier?: string; id?: string; quantity?: number }>(items: T[]): T[] {
  return canonicalDeduplicateOrderItems(items);
}

/**
 * Clears duplicated rows from local storage (including corrupted orders like ORD-73505232).
 */
export function cleanCorruptedStoredOrders(): Order[] {
  const current = getOrders();
  let changed = false;
  const cleaned = current.map((ord) => {
    const rawItems: any[] = ord.order_items || (ord as any).items;
    if (rawItems && Array.isArray(rawItems)) {
      let itemCleaned = false;
      const deduped: OrderItem[] = deduplicateOrderItems(rawItems).map((item: any, idx: number) => {
        const prodInfo = resolveOrderProduct(item.product, item.product_id, undefined, {
          product_name: item.product_name,
          sku_code: item.sku_code,
        });
        if (item.product?.name && /^[=+\-@]/.test(item.product.name)) {
          itemCleaned = true;
        }
        return {
          id: item.id || `item-${ord.id}-${idx}`,
          order_id: item.order_id || ord.id,
          product_id: item.product_id || "",
          product_name: item.product_name || (prodInfo.hasPreservedName ? prodInfo.name : null),
          sku_code: item.sku_code || prodInfo.sku_code || null,
          quantity: Number(item.quantity) || 1,
          unit_price: Number(item.unit_price) || 0,
          discount: Number(item.discount) || 0,
          subtotal: Number(item.subtotal) || 0,
          price_tier: item.price_tier || "Custom",
          created_at: item.created_at || ord.created_at || new Date().toISOString(),
          product: prodInfo.product || null,
        };
      });
      if (deduped.length !== rawItems.length || ord.order_number === "ORD-73505232" || itemCleaned) {
        changed = true;
        const newSubtotal = r2(deduped.reduce((sum: number, it: any) => sum + Number(it.subtotal || 0), 0));
        const disc = Number(ord.discount) || 0;
        const newTotal = r2(Math.max(0, newSubtotal - disc));
        const paid = Number(ord.paid_amount) || 0;
        const newDue = r2(Math.max(0, newTotal - paid));
        return {
          ...ord,
          order_items: deduped,
          items: deduped,
          subtotal: newSubtotal,
          total_amount: newTotal,
          due_amount: newDue,
        } as Order;
      }
    }
    return ord;
  });

  if (changed) {
    setLocalData(STORAGE_KEYS.ORDERS, cleaned);
  }
  return cleaned;
}

export function OrdersPage() {
  const isMountedRef = useRef(true);
  const { t, lang } = useI18n();
  const { profile, user } = useAuth();
  const { query, navigate } = useRouter();

  const { isSuperAdmin: isAdmin, isManagerOrAdmin } = resolveVerifiedRole(profile, user);

  const currentUserId = profile?.id || user?.id;

  // Strict Edit-Own Permission Rule:
  // - All authenticated Sales Officers can VIEW all orders across the system (Read Access).
  // - Sales Officers can ONLY edit, update, or delete entries created by themselves (sales_rep_id = auth.uid()).
  // - Admins and Managers retain full modification permissions.
  const canModifyOrder = (o?: Order | null): boolean => {
    if (isManagerOrAdmin) return true;
    if (!o) return false;
    return Boolean(currentUserId && o.sales_rep_id && o.sales_rep_id === currentUserId);
  };
  const [loading, setLoading] = useState(true);
  const [orders, setOrders] = useState<Order[]>(() => getOrders());
  const [isOfflineMode, setIsOfflineMode] = useState<boolean>(() => typeof navigator !== "undefined" && !navigator.onLine);
  const [customers, setCustomers] = useState<Customer[]>(() => getCustomers());
  const [products, setProducts] = useState<Product[]>(() => getProducts());
  const [search, setSearch] = useState(() => query.search || "");
  const [statusFilter, setStatusFilter] = useState("");
  const [areas, setAreas] = useState<Area[]>(() => getAreas());
  const [areaFilter, setAreaFilter] = useState("");
  const { getUserName, getSalesOfficerById, salesOfficers: contextOfficers } = useUsers();
  const [salesOfficers, setSalesOfficers] = useState<ManagedUser[]>([]);
  const [officerFilter, setOfficerFilter] = useState("");
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [viewOpen, setViewOpen] = useState(false);
  const [viewing, setViewing] = useState<Order | null>(null);
  const [saving, setSaving] = useState(false);
  const [editingOrder, setEditingOrder] = useState<Order | null>(null);
  const [selectedLedgerCustomer, setSelectedLedgerCustomer] = useState<Customer | null>(null);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [cancelledOrderToUnlink, setCancelledOrderToUnlink] = useState<{
    order: Order;
    paidAmount: number;
  } | null>(null);
  const [orderToDelete, setOrderToDelete] = useState<Order | null>(null);
  const [deletingOrderId, setDeletingOrderId] = useState<string | null>(null);
  const loadVersionRef = useRef(0);
  const updatingStatusIdsRef = useRef<Set<string>>(new Set());
  const isSubmittingOrderRef = useRef(false);
  const pendingCreateOrderIdRef = useRef<string | null>(null);

  // Globally accessible User Lookup Map in state, populated synchronously on mount
  const [usersMap, setUsersMap] = useState<Record<string, UserLookupInfo>>(() => buildUserLookupMap(profile));

  // Android hardware back button, Escape key & body scroll lock for mobile Orders Filters sheet (< 1024px)
  useEffect(() => {
    if (!mobileFiltersOpen) return;
    const unregister = pushBackButtonModalHandler(() => setMobileFiltersOpen(false));
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMobileFiltersOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      unregister();
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [mobileFiltersOpen]);

  const activeFilterCount =
    (statusFilter ? 1 : 0) + (areaFilter ? 1 : 0) + (officerFilter ? 1 : 0);

  const officerOptions = useMemo(
    () => (contextOfficers && contextOfficers.length > 0 ? contextOfficers : salesOfficers),
    [contextOfficers, salesOfficers],
  );

  const selectedOfficerLabel = useMemo(() => {
    if (!officerFilter) return "";
    const match = officerOptions.find((so) => String(so.id) === String(officerFilter));
    return match ? match.full_name || match.email : "";
  }, [officerFilter, officerOptions]);

  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const s of statuses) counts[s] = 0;
    for (let i = 0; i < orders.length; i++) {
      const st = orders[i]?.status;
      if (st && st in counts) counts[st] += 1;
    }
    return counts;
  }, [orders]);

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

  const openedQueryOrderRef = useRef<string | null>(null);

  // Sync order query parameter from URL (e.g. redirected from customer ledger statement)
  useEffect(() => {
    if (query.order && orders.length > 0 && openedQueryOrderRef.current !== query.order) {
      const match = orders.find((o) => o.id === query.order || o.order_number === query.order);
      if (match) {
        openedQueryOrderRef.current = query.order;
        view(match);
      }
    }
  }, [query.order, orders]);

  // Sync search query parameter from URL (e.g. redirected from customer ledger)
  useEffect(() => {
    if (query.search !== undefined && query.search !== search) {
      setSearch(query.search);
    }
  }, [query.search]);

  // Anti-stale data: auto re-fetch on window focus, visibility change, and mobile app resume
  useAutoSync(() => {
    void load(false);
  });

  async function load(isManual = false) {
    const myVersion = ++loadVersionRef.current;
    if (isManual) {
      setLoading(true);
    }
    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Orders fetch timeout")), 15000)
      );
      // CALC-14: Paginated fetches beyond PostgREST's 1,000-row cap
      const [usersQueryRes, oRes, cRes, pRes, officersData] = await Promise.race([
        Promise.all([
          fetchAllPaginated<any>(
            (from, to) => supabase.from("users").select("id, full_name, email, role_name").range(from, to),
            { label: "Orders users" },
          ),
          fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("orders")
                .select("*, order_items(*), customer:customers(name, current_due, address, city, phone, trade_license_number)")
                .order("order_date", { ascending: false })
                .range(from, to),
            { label: "Orders list" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("customers").select("*").order("name").range(from, to),
            { label: "Orders customers" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("products").select("*").order("name").range(from, to),
            { label: "Orders products" },
          ),
          fetchActiveSalesOfficers(),
        ]),
        timeoutPromise,
      ]);
      if (!isMountedRef.current || myVersion !== loadVersionRef.current) return;

      let resolvedOrderData: any[] | null = !oRes.error && Array.isArray(oRes.data) ? oRes.data : null;
      if (oRes.error) {
        console.warn("Orders primary join query notice, attempting fallback queries:", oRes?.error?.message);
        const fallbackRes = await fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("orders")
              .select("*, order_items(*), customer:customers(name, current_due, phone)")
              .order("order_date", { ascending: false })
              .range(from, to),
          { label: "Orders join fallback" },
        );
        if (!isMountedRef.current || myVersion !== loadVersionRef.current) return;
        if (!fallbackRes.error && Array.isArray(fallbackRes.data)) {
          resolvedOrderData = fallbackRes.data;
        } else {
          // Robust flat query fallbacks: eliminate PostgREST relationship dependency
          const flatRes = await fetchAllPaginated<any>(
            (from, to) =>
              supabase
                .from("orders")
                .select("*, order_items(*)")
                .order("order_date", { ascending: false })
                .range(from, to),
            { label: "Orders flat fallback" },
          );
          if (!isMountedRef.current || myVersion !== loadVersionRef.current) return;
          if (!flatRes.error && Array.isArray(flatRes.data)) {
            resolvedOrderData = flatRes.data;
          } else {
            const bareRes = await fetchAllPaginated<any>(
              (from, to) =>
                supabase
                  .from("orders")
                  .select("*")
                  .order("order_date", { ascending: false })
                  .range(from, to),
              { label: "Orders bare fallback" },
            );
            if (!isMountedRef.current || myVersion !== loadVersionRef.current) return;
            if (!bareRes.error && Array.isArray(bareRes.data)) {
              resolvedOrderData = bareRes.data;
            }
          }
        }
      }

      // Build enriched user lookup map from database query, officers list, and orders
      const updatedUsersMap: Record<string, UserLookupInfo> = { ...buildUserLookupMap(profile) };

      if (!usersQueryRes.error && Array.isArray(usersQueryRes.data)) {
        usersQueryRes.data.forEach((u: any) => {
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

      if (resolvedOrderData) {
        resolvedOrderData.forEach((ord) => {
          if (ord.sales_rep_id && ord.sales_rep?.full_name) {
            updatedUsersMap[String(ord.sales_rep_id)] = {
              id: String(ord.sales_rep_id),
              full_name: ord.sales_rep.full_name,
              email: ord.sales_rep.email || updatedUsersMap[String(ord.sales_rep_id)]?.email,
            };
          }
        });
      }

      setUsersMap(updatedUsersMap);

      if (resolvedOrderData) {
        const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_ORDERS);
        const rawOrders = (resolvedOrderData as Order[]).filter(
          (o: any) => !deletedIds.has(o.id) && !isDeleteInFlight("orders", o.id)
        );
        // Clean duplicate line items defensively and fix any inflated totals
        const remoteOrders = rawOrders.map((ord) => {
          const rawItems = ord.order_items || (ord as any).items;
          const repName =
            (ord.sales_rep_id ? getSalesOfficerById(ord.sales_rep_id)?.full_name : null) ||
            (ord.sales_rep_id ? getUserName(ord.sales_rep_id) : null) ||
            (ord.sales_rep_id ? updatedUsersMap[String(ord.sales_rep_id)]?.full_name : null) ||
            ord.sales_rep?.full_name ||
            ord.sales_rep_name ||
            (ord as any).created_by_name ||
            null;

          if (rawItems && Array.isArray(rawItems) && rawItems.length > 0) {
            const cleanItems: OrderItem[] = deduplicateOrderItems(rawItems).map((item: any, idx: number) => {
              const prodInfo = resolveOrderProduct(item.product, item.product_id, pRes.data || [], {
                product_name: item.product_name,
                sku_code: item.sku_code,
              });
              return {
                id: item.id || `item-${ord.id}-${idx}`,
                order_id: item.order_id || ord.id,
                product_id: item.product_id || "",
                product_name: item.product_name || (prodInfo.hasPreservedName ? prodInfo.name : null),
                sku_code: item.sku_code || prodInfo.sku_code || null,
                quantity: Number(item.quantity) || 1,
                unit_price: Number(item.unit_price) || 0,
                discount: Number(item.discount) || 0,
                subtotal: Number(item.subtotal) || 0,
                price_tier: item.price_tier || "Custom",
                created_at: item.created_at || ord.created_at || new Date().toISOString(),
                product: prodInfo.product || null,
              };
            });
            const itemsSubtotal = r2(cleanItems.reduce((sum: number, it: any) => sum + Number(it.subtotal || 0), 0));
            const disc = Number(ord.discount) || 0;
            const cloudTotal = Number(ord.total_amount) || 0;
            const newSubtotal = Number(ord.subtotal) > 0 ? Number(ord.subtotal) : itemsSubtotal;
            const newTotal = cloudTotal > 0 ? cloudTotal : r2(Math.max(0, newSubtotal - disc));
            const paid = Number(ord.paid_amount) || 0;
            const newDue = ord.due_amount !== undefined && ord.due_amount !== null
              ? Number(ord.due_amount)
              : r2(Math.max(0, newTotal - paid));
            const resolvedCustomer = ord.customer || (Array.isArray(cRes.data) ? cRes.data.find((c: any) => c.id === ord.customer_id) : undefined);
            return {
              ...ord,
              customer: resolvedCustomer || ord.customer,
              sales_rep_name: repName || ord.sales_rep_name || null,
              created_by_name: repName || (ord as any).created_by_name || null,
              order_items: cleanItems,
              items: cleanItems,
              subtotal: newSubtotal,
              total_amount: newTotal,
              paid_amount: paid,
              paidAmount: paid,
              due_amount: newDue,
              dueAmount: newDue,
            } as Order;
          }
          const resolvedCustomer = ord.customer || (Array.isArray(cRes.data) ? cRes.data.find((c: any) => c.id === ord.customer_id) : undefined);
          return {
            ...ord,
            customer: resolvedCustomer || ord.customer,
            sales_rep_name: repName || ord.sales_rep_name || null,
            created_by_name: repName || (ord as any).created_by_name || null,
          } as Order;
        });
        const remoteIdSet = new Set(remoteOrders.map((o) => String(o.id)));
        const remoteOrderNumSet = new Set(
          remoteOrders.map((o) => (o.order_number ? String(o.order_number).trim().toUpperCase() : "")).filter(Boolean)
        );

        const sortedOrders = remoteOrders.sort(
          (a, b) => new Date(b.order_date || b.created_at || 0).getTime() - new Date(a.order_date || a.created_at || 0).getTime()
        );

        setOrders(sortedOrders);
        setIsOfflineMode(false);
        if (isManual) {
          toast.success(`Live sync: ${sortedOrders.length} orders synchronized`);
        }
      } else {
        // Preserve in-memory state during remote fetch issues instead of wiping to empty array
        setIsOfflineMode(true);
        if (isManual) {
          toast.error("Unable to load latest orders from cloud. Displaying cached orders.");
        }
      }
      if (!cRes.error && Array.isArray(cRes.data)) {
        setCustomers(cRes.data as Customer[]);
      }
      if (!pRes.error && Array.isArray(pRes.data)) {
        setProducts(pRes.data as Product[]);
      }
    } catch (err: any) {
      if (!isMountedRef.current || myVersion !== loadVersionRef.current) return;
      console.warn("Orders fetch notice:", err);
      setIsOfflineMode(true);
      if (isManual) {
        toast.error(err?.message || "Network error loading orders. Showing cached data.");
      }
    } finally {
      if (isMountedRef.current && myVersion === loadVersionRef.current) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    isMountedRef.current = true;
    let isMounted = true;
    void load(false);

    // Watchdog timer: automatically release loading spinner within 3.5s
    const watchdog = setTimeout(() => {
      if (isMountedRef.current) {
        setLoading(false);
      }
    }, 3500);

    const handleOnline = () => setIsOfflineMode(false);
    const handleOffline = () => setIsOfflineMode(true);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    let realtimeReloadTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleOrdersReload = () => {
      if (realtimeReloadTimer) clearTimeout(realtimeReloadTimer);
      realtimeReloadTimer = setTimeout(() => {
        if (isMounted) void load();
      }, 450);
    };

    // PERF-02: Reuse the single global RealtimeSyncManager stream instead of a duplicate page channel
    const ORDERS_TABLES = new Set(["orders", "order_items", "customers", "products", "collections"]);
    const handleScopedRealtime = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const eventType = String(detail?.type || "");
      if (eventType !== "realtime_cdc" && eventType !== "scoped_pull_completed") return;
      const changed: string[] = [];
      if (typeof detail?.table === "string") changed.push(detail.table);
      if (Array.isArray(detail?.tables)) changed.push(...detail.tables);
      if (Array.isArray(detail?.updatedTables)) changed.push(...detail.updatedTables);
      if (changed.some((t) => ORDERS_TABLES.has(t))) {
        scheduleOrdersReload();
      }
    };
    window.addEventListener("sales_erp_storage_update", handleScopedRealtime);

    return () => {
      isMounted = false;
      isMountedRef.current = false;
      clearTimeout(watchdog);
      if (realtimeReloadTimer) clearTimeout(realtimeReloadTimer);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("sales_erp_storage_update", handleScopedRealtime);
    };
  }, []);

  const filtered = useMemo(() => {
    const s = search.toLowerCase();
    return orders.filter((o) => {
      const orderNum = (o.order_number || "").toLowerCase();
      const custName = (o.customer?.name || "").toLowerCase();
      const matchSearch = !s || orderNum.includes(s) || custName.includes(s);
      const matchStatus = !statusFilter || o.status === statusFilter;
      const matchArea =
        !areaFilter ||
        (o.customer?.area && o.customer.area.trim().toLowerCase() === areaFilter.trim().toLowerCase()) ||
        (o.customer?.city && o.customer.city.trim().toLowerCase() === areaFilter.trim().toLowerCase());
      const matchOfficer = !officerFilter || String(o.sales_rep_id) === String(officerFilter);
      return matchSearch && matchStatus && matchArea && matchOfficer;
    });
  }, [orders, search, statusFilter, areaFilter, officerFilter]);

  function openNew() {
    setEditingOrder(null);
    pendingCreateOrderIdRef.current = null;
    setDialogOpen(true);
  }

  function handlePrintInvoice() {
    void printElementOrDocument({
      elementId: "print-invoice",
      filename: `Invoice_${viewing?.order_number || viewing?.id || "Order"}`,
      bodyPrintClass: "printing-invoice",
      orientation: "portrait",
      title: `Order Invoice ${viewing?.order_number || ""}`,
    }).catch((err: any) => toast.error(err?.message || "Failed to print invoice"));
  }

  function openEdit(o: Order) {
    if (!canModifyOrder(o)) {
      toast.error("Permission denied: You can only edit orders created by yourself.");
      return;
    }
    const rawItems: any[] = o.order_items || (o as any).items || [];
    const deduped: OrderItem[] = deduplicateOrderItems(rawItems).map((item: any, idx: number) => ({
      id: item.id || `item-${o.id}-${idx}`,
      order_id: item.order_id || o.id,
      product_id: item.product_id || "",
      product_name: item.product_name || item.product?.name || null,
      sku_code: item.sku_code || item.product?.sku_code || null,
      quantity: Number(item.quantity) || 1,
      unit_price: Number(item.unit_price) || 0,
      discount: Number(item.discount) || 0,
      subtotal: Number(item.subtotal) || 0,
      price_tier: item.price_tier || "Custom",
      created_at: item.created_at || o.created_at || new Date().toISOString(),
      product: item.product,
    }));
    setEditingOrder({
      ...o,
      order_items: deduped,
      items: deduped,
    } as any);
    setDialogOpen(true);
  }

  async function handleSaveOrder(orderFormData: {
    customer_id: string;
    status: string;
    order_date?: string | null;
    delivery_date?: string | null;
    notes: string;
    discount: number;
    subtotal: number;
    total: number;
    payment_status?: string;
    paymentStatus?: string;
    paid_amount?: number;
    paidAmount?: number;
    due_amount?: number;
    dueAmount?: number;
    payment_method?: string;
    items: OrderItemForm[];
    allow_negative_stock?: boolean;
  }) {
    if (isSubmittingOrderRef.current || saving) return;
    if (!orderFormData.customer_id) {
      toast.error(t("selectCustomer") || "Please select a customer");
      return;
    }
    if (orderFormData.items.length === 0) {
      toast.error(t("addItem") || "Please add at least one item");
      return;
    }

    // Evaluate Draft-to-Pending promotion BEFORE stock validation (CALC-01)
    const incomingCash = Number((orderFormData as any).additional_paid || 0);
    const effectiveSubmittedStatus =
      orderFormData.status === "Draft" && incomingCash > 0 ? "Pending" : (orderFormData.status || "Pending");

    // Backend/submission handler re-validates aggregated stock accounting for reserved Pending/Approved stock (ORD-05)
    // Skips Draft & Cancelled so cancelling out-of-stock orders is never blocked (CALC-01, CALC-15)
    let allowNegativeStock = Boolean(orderFormData.allow_negative_stock && isAdmin);
    if (["Pending", "Approved", "Delivered"].includes(effectiveSubmittedStatus) && !allowNegativeStock) {
      const freshProducts = getProducts();
      const productQuantities = new Map<string, number>();
      for (const it of orderFormData.items) {
        if (!it.product_id) continue;
        const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
        productQuantities.set(it.product_id, (productQuantities.get(it.product_id) || 0) + qty);
      }

      const reservedMap = getProductReservedStockMap(getOrders(), editingOrder?.id);
      const origItemsList = editingOrder ? (editingOrder.order_items || (editingOrder as any).items || []) : [];
      const shortfalls: string[] = [];

      for (const [prodId, totalRequested] of productQuantities.entries()) {
        const prod = freshProducts.find((p) => p.id === prodId) || (Array.isArray(products) ? products : []).find((p: Product) => p.id === prodId);
        const prodName = prod?.name || "Product";
        const baseStock = Math.max(0, Number(prod?.stock_quantity ?? (prod as any)?.stock ?? 0));
        // Sum across ALL duplicate lines in the original Delivered order (not .find())
        const origDeliveredQty =
          editingOrder && editingOrder.status === "Delivered"
            ? origItemsList
                .filter((o: any) => String(o?.product_id || "") === String(prodId))
                .reduce((s: number, o: any) => s + Math.max(0, Number(o?.quantity || 0)), 0)
            : 0;
        const otherReserved = reservedMap.get(String(prodId)) || 0;
        const availableStock = Math.max(0, baseStock + origDeliveredQty - otherReserved);

        if (availableStock <= 0 || totalRequested > availableStock) {
          shortfalls.push(
            `${prodName} (need ${totalRequested}, available ${availableStock}${
              otherReserved > 0 ? `, ${otherReserved} reserved` : ""
            })`
          );
        }
      }

      if (shortfalls.length > 0) {
        if (!isAdmin) {
          toast.error(`Insufficient available stock: ${shortfalls[0]}`);
          return;
        }
        const confirmed = window.confirm(
          `Super Admin Stock Override Required:\n\nInsufficient available stock for:\n- ${shortfalls.join("\n- ")}\n\nProceed anyway with Admin stock override?`
        );
        if (!confirmed) return;
        allowNegativeStock = true;
      }
    }

    isSubmittingOrderRef.current = true;
    setSaving(true);
    try {
      const customer = (Array.isArray(customers) ? customers : []).find((c: Customer) => c.id === orderFormData.customer_id);

      // Strict format for delivery_date (YYYY-MM-DD or null)
      let formattedDeliveryDate: string | null = null;
      if (orderFormData.delivery_date) {
        const dStr = String(orderFormData.delivery_date).trim();
        const m = dStr.match(/^(\d{4}-\d{2}-\d{2})/);
        if (m) formattedDeliveryDate = m[1];
      }

      if (editingOrder) {
        // --- EDIT EXISTING ORDER (Defense-in-depth RBAC + Atomic RPC + Cancelled Collection Voiding) ---
        if (!canModifyOrder(editingOrder)) {
          toast.error("Permission denied: You do not have access to modify this order.");
          return;
        }
        const isTransitioningToCancelled =
          editingOrder.status !== "Cancelled" && effectiveSubmittedStatus === "Cancelled";
        const newTotal = r2(Number(orderFormData.total) || 0);
        const editPaid = isTransitioningToCancelled
          ? 0
          : Math.max(0, r2(Number(orderFormData.paidAmount ?? orderFormData.paid_amount ?? (editingOrder.paid_amount || 0))));
        const editDue = isTransitioningToCancelled
          ? 0
          : Math.max(0, r2(Number(orderFormData.dueAmount ?? orderFormData.due_amount ?? (newTotal - editPaid))));
        const editPayStatus = isTransitioningToCancelled
          ? "Full Due"
          : (orderFormData.paymentStatus || (editDue <= 0 && newTotal > 0 ? "Full Paid" : editPaid > 0 ? "Partial Payment" : "Full Due"));
        const editDbPayStatus: "Paid" | "Partial" | "Unpaid" = isTransitioningToCancelled
          ? "Unpaid"
          : editPayStatus === "Full Paid" || (editDue <= 0 && newTotal > 0)
            ? "Paid"
            : editPaid > 0
              ? "Partial"
              : "Unpaid";

        const oldDue = Number(editingOrder.due_amount ?? (Number(editingOrder.total_amount) - Number(editingOrder.paid_amount))) || 0;
        const dueDiff = r2(editDue - oldDue);
        const oldPaid = Number(editingOrder.paid_amount) || 0;
        const newCashPortion = isTransitioningToCancelled
          ? 0
          : (orderFormData as any).additional_paid !== undefined
            ? Math.max(0, r2(Number((orderFormData as any).additional_paid)))
            : Math.max(0, r2(editPaid - Number((orderFormData as any).advance_applied || 0)));

        // Fetch live DB linked collections (including settlement_discount) so we never compute paidDiff from stale localStorage
        let existingLinkedOrderCols: any[] = getCollections().filter(
          (c: any) => String(c.order_id || "").trim() === String(editingOrder.id).trim()
        );
        let liveCollectionsFetched = false;
        if (isValidUuid(editingOrder.id)) {
          try {
            const { data: liveLinkedCols, error: liveColsErr } = await supabase
              .from("collections")
              .select("id, customer_id, order_id, amount, settlement_discount, settlement_reason, payment_method, collection_date, notes, created_at")
              .eq("order_id", editingOrder.id);
            if (!liveColsErr && Array.isArray(liveLinkedCols)) {
              existingLinkedOrderCols = liveLinkedCols;
              liveCollectionsFetched = true;
            }
          } catch {
            // Fall back to local cache if offline
          }
        }
        const existingCashForOrder =
          liveCollectionsFetched || existingLinkedOrderCols.length > 0
            ? r2(
                existingLinkedOrderCols.reduce(
                  (s: number, c: any) => s + Number(c.amount || 0) + getEffectiveSettlementDiscount(c),
                  0
                )
              )
            : Math.max(0, r2(oldPaid - Number((editingOrder as any).advance_applied || 0)));
        // Only record a new collection for genuine additional cash received (never double-count applied advance or settlement discounts)
        const paidDiff = isTransitioningToCancelled ? 0 : r2(newCashPortion - existingCashForOrder);

        const newItemsList = Array.from(orderFormData.items).map((it: any) => {
          const prodInfo = resolveOrderProduct(it.product, it.product_id, Array.isArray(products) ? products : [], {
            product_name: it.product_name,
            sku_code: it.sku_code,
          });
          const itemId: string = (it.id && isValidUuid(it.id)) ? (it.id as string) : generateUuid();
          const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
          const uPrice = Math.max(0, r2(Number(it.unit_price) || 0));
          const disc = Math.max(0, r2(Number(it.discount) || 0));
          const prodCost = prodInfo.product
            ? Math.max(0, r2(Number((prodInfo.product as any).purchase_cost || prodInfo.product.distributor_price || 0)))
            : Math.max(0, r2(Number(it.purchase_cost || 0)));
          return {
            id: itemId,
            order_id: editingOrder.id,
            product_id: it.product_id,
            product_name: prodInfo.hasPreservedName ? prodInfo.name : (it.product_name || null),
            sku_code: prodInfo.sku_code || it.sku_code || null,
            purchase_cost: prodCost > 0 ? prodCost : null,
            quantity: qty,
            unit_price: uPrice,
            discount: disc,
            subtotal: Math.max(0, r2((uPrice - disc) * qty)),
            price_tier: it.price_tier || "Custom",
            created_at: editingOrder.created_at,
            product: prodInfo.product || null,
          };
        });

        const cleanOrderUpdate = sanitizeOrderPayload({
          customer_id: orderFormData.customer_id,
          status: effectiveSubmittedStatus,
          order_date: orderFormData.order_date || editingOrder.order_date || new Date().toISOString(),
          delivery_date: formattedDeliveryDate,
          notes: orderFormData.notes?.trim() || null,
          discount: r2(Number(orderFormData.discount || 0)),
          subtotal: r2(Number(orderFormData.subtotal || 0)),
          total_amount: newTotal,
          due_amount: editDue,
          paid_amount: editPaid,
          payment_status: editDbPayStatus,
          updated_at: new Date().toISOString(),
        });

        const dbItemsPayload = newItemsList.map((it) =>
          sanitizeOrderItemPayload({
            id: it.id,
            order_id: editingOrder.id,
            product_id: it.product_id,
            product_name: it.product_name || it.product?.name || null,
            sku_code: it.sku_code || it.product?.sku_code || null,
            purchase_cost: it.purchase_cost ?? null,
            quantity: it.quantity,
            unit_price: it.unit_price,
            discount: it.discount,
            subtotal: it.subtotal,
            price_tier: it.price_tier || "DP",
          }, true)
        );

        // 1. If user lowered cash paid on edit (`paidDiff < 0`), reduce/delete unlocked linked collections FIRST
        //    so `update_order_with_items` below persists the authoritative final order paid_amount & customer balance.
        let updatedColsAfterEdit: Collection[] = getCollections();
        let didRawSecondaryCollectionMutation = false;

        if (paidDiff < 0 && existingLinkedOrderCols.length > 0) {
          let remainingToReduce = Math.abs(paidDiff);
          const adjustableCols = [...existingLinkedOrderCols]
            .filter((c: any) => !isCollectionLockedInLocalHandovers(c))
            .sort((a: any, b: any) => new Date(b.created_at || b.collection_date || 0).getTime() - new Date(a.created_at || a.collection_date || 0).getTime());

          for (const col of adjustableCols) {
            if (remainingToReduce <= 0.005) break;
            const liveLock = await checkCollectionLockedInHandoverLive(col.id, col);
            if (liveLock.locked) continue;
            const colAmt = r2(Number(col.amount || 0));
            if (colAmt <= remainingToReduce + 0.005) {
              const { error: delRpcErr } = await supabase.rpc("delete_collection_atomic", {
                p_collection_id: col.id,
              });
              if (!delRpcErr) {
                updatedColsAfterEdit = updatedColsAfterEdit.filter((c: any) => String(c.id) !== String(col.id));
                remainingToReduce = r2(Math.max(0, remainingToReduce - colAmt));
              } else if (isRpcMissingError(delRpcErr)) {
                const { data: delRows, error: delColErr } = await supabase
                  .from("collections")
                  .delete()
                  .eq("id", col.id)
                  .select("id");
                if (!delColErr && Array.isArray(delRows) && delRows.length > 0) {
                  updatedColsAfterEdit = updatedColsAfterEdit.filter((c: any) => String(c.id) !== String(col.id));
                  remainingToReduce = r2(Math.max(0, remainingToReduce - colAmt));
                  didRawSecondaryCollectionMutation = true;
                }
              }
            } else {
              const reducedAmt = r2(colAmt - remainingToReduce);
              const { error: updRpcErr } = await supabase.rpc("update_collection_atomic", {
                p_collection_id: col.id,
                p_payload: { amount: reducedAmt },
              });
              if (!updRpcErr) {
                updatedColsAfterEdit = updatedColsAfterEdit.map((c: any) =>
                  String(c.id) === String(col.id) ? { ...c, amount: reducedAmt } : c
                );
                remainingToReduce = 0;
              } else if (isRpcMissingError(updRpcErr)) {
                const { data: updRows, error: updColErr } = await supabase
                  .from("collections")
                  .update({ amount: reducedAmt })
                  .eq("id", col.id)
                  .select("id");
                if (!updColErr && Array.isArray(updRows) && updRows.length > 0) {
                  updatedColsAfterEdit = updatedColsAfterEdit.map((c: any) =>
                    String(c.id) === String(col.id) ? { ...c, amount: reducedAmt } : c
                  );
                  remainingToReduce = 0;
                  didRawSecondaryCollectionMutation = true;
                }
              }
            }
          }
          if (remainingToReduce > 0.01) {
            toast.error("Cannot reduce paid amount: one or more linked collections are locked in a submitted or verified cash handover.");
            return;
          }
        }

        // 2. Atomic Postgres Transaction via `update_order_with_items` RPC (prevents line-item loss on mid-flight error!)
        //    When `paidDiff > 0`, pass pre-additional-cash paid_amount to `update_order_with_items` so `record_collection`
        //    cleanly adds `paidDiff` without double-counting `orders.paid_amount`.
        const rpcOrderPaidBeforeNewCash = paidDiff > 0 ? Math.max(0, r2(editPaid - paidDiff)) : editPaid;
        let atomicEditRpcSucceeded = false;
        const editOrderDateKey = getDhakaDateKey(cleanOrderUpdate.order_date) || undefined;
        const { data: rpcEditData, error: rpcEditErr } = await supabase.rpc("update_order_with_items", {
          p_order_id: editingOrder.id,
          p_order: {
            ...cleanOrderUpdate,
            paid_amount: rpcOrderPaidBeforeNewCash,
            due_amount: Math.max(0, r2(newTotal - rpcOrderPaidBeforeNewCash)),
            order_date: editOrderDateKey,
            allow_negative_stock: allowNegativeStock,
          },
          p_items: dbItemsPayload.map((it, idx) => ({
            ...it,
            is_free: Boolean(
              (orderFormData.items[idx] as any)?.is_free ||
                String(orderFormData.items[idx]?.price_tier || "").trim().toLowerCase() === "free" ||
                Number(it.unit_price || 0) === 0
            ),
          })),
        });
        if (!rpcEditErr && rpcEditData?.order?.id) {
          atomicEditRpcSucceeded = true;
        } else if (rpcEditErr && !isRpcMissingError(rpcEditErr)) {
          toast.error(`Order update failed: ${rpcEditErr.message}`);
          return;
        }

        if (!atomicEditRpcSucceeded) {
          const { data: updOrderRows, error: orderUpdateErr } = await supabase
            .from("orders")
            .update(cleanOrderUpdate)
            .eq("id", editingOrder.id)
            .select("id");

          if (orderUpdateErr) {
            toast.error(`Order update failed: ${orderUpdateErr.message}`);
            return;
          }
          if (!Array.isArray(updOrderRows) || updOrderRows.length === 0) {
            toast.error("Order update rejected by database permissions or order no longer exists (0 rows updated).");
            return;
          }

          const { error: delErr } = await supabase
            .from("order_items")
            .delete()
            .eq("order_id", editingOrder.id);

          if (delErr) {
            toast.error(`Order items deletion failed: ${delErr.message}`);
            return;
          }

          if (dbItemsPayload.length > 0) {
            let { error: itemsErr } = await supabase.from("order_items").insert(dbItemsPayload);
            if (
              itemsErr &&
              (itemsErr.code === "PGRST204" ||
                String(itemsErr.message || "").includes("product_name") ||
                String(itemsErr.message || "").includes("sku_code") ||
                String(itemsErr.message || "").includes("purchase_cost"))
            ) {
              const legacyItemsPayload = dbItemsPayload.map(
                ({ product_name: _pn, sku_code: _sk, purchase_cost: _pc, ...rest }) => rest
              );
              const retryRes = await supabase.from("order_items").insert(legacyItemsPayload);
              itemsErr = retryRes.error;
            }
            if (itemsErr) {
              toast.error(`Order items insert failed: ${itemsErr.message}`);
              return;
            }
          }
        }

        // 3. Handle linked collection adjustments (voiding on Cancel, customer reassignment, and additional cash `paidDiff > 0`)
        let createdEditCollection: Collection | null = null;
        let editColRpcSucceeded = false;
        let editAuthoritativeSignedDue: number | null =
          atomicEditRpcSucceeded && rpcEditData?.customer_signed_due != null
            ? Number(rpcEditData.customer_signed_due)
            : null;
        let editAuthoritativeOldSignedDue: number | null =
          atomicEditRpcSucceeded && rpcEditData?.old_customer_signed_due != null
            ? Number(rpcEditData.old_customer_signed_due)
            : null;

        if (isTransitioningToCancelled) {
          if (!atomicEditRpcSucceeded && existingLinkedOrderCols.length > 0) {
            for (const c of existingLinkedOrderCols) {
              const lockRes = await checkCollectionLockedInHandoverLive(c.id, c);
              if (lockRes.locked) {
                toast.error(
                  `Cannot void linked collection${lockRes.handoverNumber ? ` (locked in handover ${lockRes.handoverNumber})` : ""}: it is locked in a submitted or verified cash handover.`
                );
                return;
              }
            }
            await voidOrderCollectionsVerified(editingOrder.id);
          }
          const voidedIds = new Set(existingLinkedOrderCols.map((c: any) => String(c.id)));
          updatedColsAfterEdit = updatedColsAfterEdit.filter(
            (c: any) => String(c.order_id || "").trim() !== String(editingOrder.id).trim() && !voidedIds.has(String(c.id))
          );
          saveCollections(updatedColsAfterEdit);
        }

        // If customer_id changed on edit, reassign linked collections to the new customer in Supabase & local cache
        const customerChangedOnEdit = Boolean(
          editingOrder.customer_id &&
            orderFormData.customer_id &&
            String(editingOrder.customer_id) !== String(orderFormData.customer_id)
        );
        if (customerChangedOnEdit && !isTransitioningToCancelled && existingLinkedOrderCols.length > 0) {
          const linkedIds = existingLinkedOrderCols.map((c: any) => c.id).filter(Boolean);
          if (linkedIds.length > 0) {
            await supabase
              .from("collections")
              .update({ customer_id: orderFormData.customer_id })
              .in("id", linkedIds);
            didRawSecondaryCollectionMutation = true;
            updatedColsAfterEdit = updatedColsAfterEdit.map((c: any) =>
              linkedIds.includes(c.id) ? { ...c, customer_id: orderFormData.customer_id, customer: customer || c.customer } : c
            );
          }
        }

        if (paidDiff > 0) {
          const colNumber = generateCollectionNumber(updatedColsAfterEdit);
          const colId = generateUuid();
          const colCreatedIso = new Date().toISOString();
          const colDateIso = orderFormData.order_date || colCreatedIso;
          const colDateKey = getDhakaDateKey(colDateIso) || getDhakaTodayDateKey();
          const colMethod = normalizePaymentMethod(orderFormData.payment_method || "Cash");
          const colCollectorId = isValidUuid(profile?.id) ? profile?.id : (isValidUuid(user?.id) ? user?.id : null);
          const preEditBal = orderFormData.customer_id
            ? getCustomerCurrentBalance(orderFormData.customer_id).balance
            : 0;
          const remBalAfterPay = r2(preEditBal - paidDiff);

          let savedEditColId: string | null = null;
          let colRpcSucceeded = false;
          const { data: colRpcData, error: colRpcErr } = await supabase.rpc("record_collection", {
            p_collection_number: colNumber,
            p_customer_id: orderFormData.customer_id,
            p_order_id: editingOrder.id,
            p_amount: paidDiff,
            p_payment_method: colMethod,
            p_collection_date: colDateKey,
            p_collected_by: colCollectorId,
            p_notes: `Payment for order ${editingOrder.order_number} (${editPayStatus})`,
          });

          if (!colRpcErr && ((colRpcData as any)?.collection?.id || (colRpcData as any)?.id)) {
            colRpcSucceeded = true;
            editColRpcSucceeded = true;
            savedEditColId = String((colRpcData as any)?.collection?.id || (colRpcData as any)?.id);
            if ((colRpcData as any)?.customer_signed_due != null) {
              editAuthoritativeSignedDue = Number((colRpcData as any).customer_signed_due);
            }
          } else if (colRpcErr && !isRpcMissingError(colRpcErr)) {
            toast.error(`Payment collection insert failed: ${colRpcErr.message}`);
          } else {
            const cleanColPayload = sanitizeCollectionPayload({
              id: colId,
              collection_number: colNumber,
              customer_id: orderFormData.customer_id,
              order_id: editingOrder.id,
              amount: paidDiff,
              payment_method: colMethod,
              collection_date: colDateIso,
              collected_by: colCollectorId,
              notes: `Payment for order ${editingOrder.order_number} (${editPayStatus})`,
              created_at: colCreatedIso,
            }, true);

            const { error: colErr } = await supabase.from("collections").insert(cleanColPayload);
            if (colErr) {
              toast.error(`Payment collection insert failed: ${colErr.message}`);
            } else {
              savedEditColId = colId;
              didRawSecondaryCollectionMutation = true;
              if (atomicEditRpcSucceeded) {
                await supabase
                  .from("orders")
                  .update({
                    paid_amount: editPaid,
                    due_amount: editDue,
                    payment_status: editDbPayStatus,
                    updated_at: new Date().toISOString(),
                  })
                  .eq("id", editingOrder.id);
              }
            }
          }

          if (savedEditColId) {
            const collectorDisplay = profile?.full_name || user?.user_metadata?.full_name || "Sales Officer";
            createdEditCollection = {
              id: savedEditColId,
              collection_number: colNumber,
              customer_id: orderFormData.customer_id,
              order_id: editingOrder.id,
              amount: paidDiff,
              payment_method: (orderFormData.payment_method as any) || "Cash",
              collection_date: colRpcSucceeded ? colDateKey : colDateIso,
              collected_by: colCollectorId ?? null,
              collector_name: collectorDisplay,
              collected_by_name: collectorDisplay,
              notes: `Payment for order ${editingOrder.order_number} (${editPayStatus})`,
              created_at: colCreatedIso,
              customer: customer || editingOrder.customer,
              previous_due: preEditBal,
              remaining_due: remBalAfterPay,
              previousDue: preEditBal,
              remainingDue: remBalAfterPay,
              _unsynced: false,
              is_offline: false,
            };
          }
        }

        // 4. Stock adjustments + audit stock_transactions log if Delivered (CALC-15)
        const wasDelivered = editingOrder.status === "Delivered";
        const isDelivered = effectiveSubmittedStatus === "Delivered";
        if (wasDelivered || isDelivered) {
          const oldItemQtyMap = new Map<string, number>();
          editingOrder.order_items?.forEach((it) => {
            oldItemQtyMap.set(it.product_id, (oldItemQtyMap.get(it.product_id) || 0) + Number(it.quantity || 0));
          });
          const newItemQtyMap = new Map<string, number>();
          newItemsList.forEach((it) => {
            newItemQtyMap.set(it.product_id, (newItemQtyMap.get(it.product_id) || 0) + Number(it.quantity || 0));
          });

          const editTxs: StockTransaction[] = [];
          const nowTxIso = new Date().toISOString();
          const allProductIds = new Set([...oldItemQtyMap.keys(), ...newItemQtyMap.keys()]);
          allProductIds.forEach((prodId) => {
            const prevDeducted = wasDelivered ? (oldItemQtyMap.get(prodId) || 0) : 0;
            const nextDeducted = isDelivered ? (newItemQtyMap.get(prodId) || 0) : 0;
            const diff = nextDeducted - prevDeducted;
            if (diff !== 0) {
              adjustProductStock(prodId, -diff, "Main Warehouse", { skipRemoteProductUpdate: atomicEditRpcSucceeded });
              const prodObj = products.find((p) => p.id === prodId);
              editTxs.push({
                id: generateUuid(),
                product_id: prodId,
                transaction_type: diff > 0 ? "Stock Out" : "Stock In",
                quantity: Math.abs(diff),
                from_warehouse: "Main",
                to_warehouse: "Main",
                reference: editingOrder.order_number,
                notes: `Order ${editingOrder.order_number} edited (${diff > 0 ? "additional delivery deduction" : "delivery stock restored"})`,
                performed_by: profile?.id ?? null,
                transaction_date: nowTxIso,
                product: prodObj,
              });
            }
          });
          if (editTxs.length > 0) {
            const existingTx = getLocalData<StockTransaction[]>(STORAGE_KEYS.TRANSACTIONS, []);
            setLocalData(STORAGE_KEYS.TRANSACTIONS, [...editTxs, ...(Array.isArray(existingTx) ? existingTx : [])]);
            if (!atomicEditRpcSucceeded) {
              const dbEditTxs = editTxs.map((tx) => sanitizeStockTxPayload({ ...tx, product: undefined }, true));
              const { error: txErr } = await supabase.from("stock_transactions").insert(dbEditTxs);
              if (txErr) {
                console.warn("Supabase edit order stock_transactions insert notice:", txErr.message);
              }
            }
          }
          setProducts(getProducts());
        }

        // 5. Update local state & storage FIRST so ledger recalculation includes the updated order & collection
        const currentOfficerName =
          (editingOrder.sales_rep_id ? getSalesOfficerById(editingOrder.sales_rep_id)?.full_name : null) ||
          (editingOrder.sales_rep_id ? getUserName(editingOrder.sales_rep_id) : null) ||
          editingOrder.sales_rep?.full_name ||
          editingOrder.sales_rep_name ||
          profile?.full_name ||
          "Sales Officer";

        const dbEditedOrder = atomicEditRpcSucceeded && rpcEditData?.order ? rpcEditData.order : null;
        const resolvedEditSubtotal = dbEditedOrder?.subtotal != null ? r2(Number(dbEditedOrder.subtotal)) : r2(Number(orderFormData.subtotal || 0));
        const resolvedEditDiscount = dbEditedOrder?.discount != null ? r2(Number(dbEditedOrder.discount)) : r2(Number(orderFormData.discount || 0));
        const resolvedEditTotal = dbEditedOrder?.total_amount != null ? r2(Number(dbEditedOrder.total_amount)) : newTotal;
        const resolvedEditPaid =
          editColRpcSucceeded && createdEditCollection
            ? Math.min(resolvedEditTotal, r2(Number(dbEditedOrder?.paid_amount ?? rpcOrderPaidBeforeNewCash) + paidDiff))
            : dbEditedOrder?.paid_amount != null
            ? r2(Number(dbEditedOrder.paid_amount))
            : editPaid;
        const resolvedEditDue = Math.max(0, r2(resolvedEditTotal - resolvedEditPaid));
        const resolvedEditDbPayStatus: "Paid" | "Partial" | "Unpaid" =
          resolvedEditDue <= 0.01 && resolvedEditTotal > 0
            ? "Paid"
            : resolvedEditPaid > 0.01
            ? "Partial"
            : "Unpaid";

        const updatedOrderRecord: Order = {
          ...editingOrder,
          customer_id: orderFormData.customer_id,
          sales_rep_id: editingOrder.sales_rep_id || profile?.id || user?.id || null,
          sales_rep_name: currentOfficerName,
          status: (dbEditedOrder?.status || effectiveSubmittedStatus) as any,
          order_date: dbEditedOrder?.order_date || orderFormData.order_date || editingOrder.order_date,
          delivery_date: dbEditedOrder?.delivery_date !== undefined ? dbEditedOrder.delivery_date : formattedDeliveryDate,
          notes: sanitizeFormulaInput(orderFormData.notes) || null,
          discount: resolvedEditDiscount,
          subtotal: resolvedEditSubtotal,
          total_amount: resolvedEditTotal,
          due_amount: resolvedEditDue,
          dueAmount: resolvedEditDue,
          paid_amount: resolvedEditPaid,
          paidAmount: resolvedEditPaid,
          payment_status: resolvedEditDbPayStatus,
          paymentStatus: editPayStatus,
          updated_at: dbEditedOrder?.updated_at || new Date().toISOString(),
          customer: customer || editingOrder.customer,
          order_items: newItemsList,
          items: newItemsList,
          advance_applied: Number((orderFormData as any).advance_applied ?? 0),
          _unsynced: false,
          is_offline: false,
        };

        setOrders((prev) => upsertOrderInList(prev, updatedOrderRecord));
        const storedOrders = getOrders();
        const nextStoredOrders = upsertOrderInList(storedOrders, updatedOrderRecord);
        saveOrders(nextStoredOrders);

        let nextStoredCols = updatedColsAfterEdit;
        if (createdEditCollection) {
          nextStoredCols = deduplicateCollections([createdEditCollection, ...nextStoredCols]);
        }
        saveCollections(nextStoredCols);

        // 6. Update customer balances locally from authoritative RPC balances (never overwrite DB from localStorage after RPC!)
        const shouldUseFallbackDueSync = !atomicEditRpcSucceeded || didRawSecondaryCollectionMutation;
        if (orderFormData.customer_id) {
          if (!shouldUseFallbackDueSync && editAuthoritativeSignedDue != null) {
            applyAuthoritativeCustomerBalance(orderFormData.customer_id, editAuthoritativeSignedDue);
          } else {
            const ledgerRes = recalculateCustomerLedger(
              orderFormData.customer_id,
              nextStoredOrders,
              nextStoredCols,
              { persist: true, skipRemoteSync: true }
            );
            if (shouldUseFallbackDueSync) {
              await supabase
                .from("customers")
                .update({
                  current_due: ledgerRes.currentDue,
                  due_status: ledgerRes.dueStatus,
                  updated_at: new Date().toISOString(),
                })
                .eq("id", orderFormData.customer_id);
            }
          }
        }
        if (customerChangedOnEdit && editingOrder.customer_id) {
          if (!shouldUseFallbackDueSync && editAuthoritativeOldSignedDue != null) {
            applyAuthoritativeCustomerBalance(editingOrder.customer_id, editAuthoritativeOldSignedDue);
          } else {
            const oldLedgerRes = recalculateCustomerLedger(
              editingOrder.customer_id,
              nextStoredOrders,
              nextStoredCols,
              { persist: true, skipRemoteSync: true }
            );
            if (shouldUseFallbackDueSync) {
              await supabase
                .from("customers")
                .update({
                  current_due: oldLedgerRes.currentDue,
                  due_status: oldLedgerRes.dueStatus,
                  updated_at: new Date().toISOString(),
                })
                .eq("id", editingOrder.customer_id);
            }
          }
        }
        setCustomers(getCustomers());

        dispatchGlobalStateUpdate({ customerId: orderFormData.customer_id, type: "order_updated" });
        toast.success(t("updated") || "Order updated successfully");
        setDialogOpen(false);
        setEditingOrder(null);
      } else {
        // --- CREATE NEW ORDER ---
        const total = r2(Number(orderFormData.total || 0));
        const paid = Math.max(0, r2(Number(orderFormData.paidAmount ?? orderFormData.paid_amount ?? 0)));
        const due = Math.max(0, r2(Number(orderFormData.dueAmount ?? orderFormData.due_amount ?? (total - paid))));
        const payStatus = orderFormData.paymentStatus || (due <= 0 && total > 0 ? "Full Paid" : paid > 0 ? "Partial Payment" : "Full Due");
        const dbPayStatus: "Paid" | "Partial" | "Unpaid" =
          payStatus === "Full Paid" || (due <= 0 && total > 0)
            ? "Paid"
            : paid > 0
              ? "Partial"
              : "Unpaid";

        const orderNumber = generateOrderNumber(orders);
        if (!pendingCreateOrderIdRef.current) {
          pendingCreateOrderIdRef.current = generateUuid();
        }
        const realOrderId = pendingCreateOrderIdRef.current;
        const currentOfficerName = profile?.full_name || user?.user_metadata?.full_name || (user as any)?.name || "Sales Officer";
        const repId: string | null = (profile?.id && isValidUuid(profile.id)) ? profile.id : ((user?.id && isValidUuid(user.id)) ? user.id : null);

        const additionalCash = (orderFormData as any).additional_paid !== undefined
          ? Number((orderFormData as any).additional_paid)
          : ((orderFormData as any).advance_applied
            ? Math.max(0, r2(paid - Number((orderFormData as any).advance_applied)))
            : paid);

        const isDraftWithPayment = (orderFormData.status === "Draft") && additionalCash > 0;
        const effectiveStatus = isDraftWithPayment ? "Pending" : (orderFormData.status || "Pending");

        // 1. Atomic Postgres Transaction via `create_order_with_items` RPC FIRST (order + items + stock + collection + customer due)
        const normalizedOrderIso = orderFormData.order_date || new Date().toISOString();
        const dbOrderPayload = sanitizeOrderPayload({
          id: realOrderId,
          order_number: orderNumber,
          customer_id: orderFormData.customer_id,
          sales_rep_id: repId,
          status: effectiveStatus,
          order_date: normalizedOrderIso,
          delivery_date: formattedDeliveryDate,
          subtotal: r2(Number(orderFormData.subtotal || 0)),
          discount: r2(Number(orderFormData.discount || 0)),
          total_amount: total,
          due_amount: due,
          paid_amount: paid,
          payment_status: dbPayStatus,
          notes: sanitizeFormulaInput(orderFormData.notes) || null,
        }, true);

        const cleanItemsList = orderFormData.items.map((it: any) => {
          const prodInfo = resolveOrderProduct(it.product, it.product_id, Array.isArray(products) ? products : [], {
            product_name: it.product_name,
            sku_code: it.sku_code,
          });
          const itemId = generateUuid();
          const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
          const uPrice = Math.max(0, r2(Number(it.unit_price) || 0));
          const disc = Math.max(0, r2(Number(it.discount) || 0));
          const prodCost = prodInfo.product
            ? Math.max(0, r2(Number((prodInfo.product as any).purchase_cost || prodInfo.product.distributor_price || 0)))
            : Math.max(0, r2(Number(it.purchase_cost || 0)));
          return {
            id: itemId,
            order_id: realOrderId,
            product_id: it.product_id,
            product_name: prodInfo.hasPreservedName ? prodInfo.name : (it.product_name || null),
            sku_code: prodInfo.sku_code || it.sku_code || null,
            purchase_cost: prodCost > 0 ? prodCost : null,
            quantity: qty,
            unit_price: uPrice,
            discount: disc,
            subtotal: Math.max(0, r2((uPrice - disc) * qty)),
            price_tier: it.price_tier || "Custom",
            created_at: new Date().toISOString(),
            product: prodInfo.product || null,
          };
        });

        const dbItemsPayload = cleanItemsList.map((it) =>
          sanitizeOrderItemPayload({
            id: it.id,
            order_id: realOrderId,
            product_id: it.product_id,
            product_name: it.product_name || it.product?.name || null,
            sku_code: it.sku_code || it.product?.sku_code || null,
            purchase_cost: it.purchase_cost ?? null,
            quantity: it.quantity,
            unit_price: it.unit_price,
            discount: it.discount,
            subtotal: it.subtotal,
            price_tier: it.price_tier || "DP",
          }, true)
        );

        const colNumber = generateCollectionNumber(getCollections());
        let persistedOrderId = realOrderId;
        let persistedColId = generateUuid();
        let atomicCreateRpcSucceeded = false;
        let collectionPersisted = false;

        const createOrderDateKey = getDhakaDateKey(normalizedOrderIso) || getDhakaTodayDateKey();
        const rpcCollectionArg = additionalCash > 0
          ? {
              collection_number: colNumber,
              amount: additionalCash,
              payment_method: normalizePaymentMethod(orderFormData.payment_method || "Cash"),
              collection_date: createOrderDateKey,
              notes: `Order ${orderNumber} payment (${payStatus})`,
            }
          : null;

        const { data: rpcCreateData, error: rpcCreateErr } = await supabase.rpc("create_order_with_items", {
          p_order: {
            ...dbOrderPayload,
            order_date: createOrderDateKey,
            allow_negative_stock: allowNegativeStock,
          },
          p_items: dbItemsPayload.map((it, idx) => ({
            ...it,
            is_free: Boolean(
              (orderFormData.items[idx] as any)?.is_free ||
                String(orderFormData.items[idx]?.price_tier || "").trim().toLowerCase() === "free" ||
                Number(it.unit_price || 0) === 0
            ),
          })),
          p_collection: rpcCollectionArg,
        });

        if (!rpcCreateErr && rpcCreateData?.order?.id) {
          atomicCreateRpcSucceeded = true;
          persistedOrderId = String(rpcCreateData.order.id);
          if (rpcCreateData?.collection?.id) {
            persistedColId = String(rpcCreateData.collection.id);
            collectionPersisted = true;
          } else if (additionalCash > 0) {
            collectionPersisted = true;
          }
        } else if (rpcCreateErr && !isRpcMissingError(rpcCreateErr)) {
          toast.error(`Order creation failed on server: ${rpcCreateErr.message}`);
          return;
        }

        if (!atomicCreateRpcSucceeded) {
          const { error: orderErr } = await supabase.from("orders").insert(dbOrderPayload);
          if (orderErr) {
            toast.error(`Order creation failed on server: ${orderErr.message}`);
            return;
          }

          if (dbItemsPayload.length > 0) {
            let { error: itemsErr } = await supabase.from("order_items").insert(dbItemsPayload);
            if (
              itemsErr &&
              (itemsErr.code === "PGRST204" ||
                String(itemsErr.message || "").includes("product_name") ||
                String(itemsErr.message || "").includes("sku_code") ||
                String(itemsErr.message || "").includes("purchase_cost"))
            ) {
              const legacyItemsPayload = dbItemsPayload.map(
                ({ product_name: _pn, sku_code: _sk, purchase_cost: _pc, ...rest }) => rest
              );
              const retryRes = await supabase.from("order_items").insert(legacyItemsPayload);
              itemsErr = retryRes.error;
            }
            if (itemsErr) {
              // Roll back orphaned order header if line items failed to save
              await supabase.from("orders").delete().eq("id", realOrderId);
              toast.error(`Order items insertion error: ${itemsErr.message}`);
              return;
            }
          }

          if (additionalCash > 0) {
            const colCreatedIso = new Date().toISOString();
            const cleanColPayload = sanitizeCollectionPayload({
              id: persistedColId,
              collection_number: colNumber,
              customer_id: orderFormData.customer_id,
              order_id: persistedOrderId,
              amount: additionalCash,
              payment_method: orderFormData.payment_method || "Cash",
              collection_date: normalizedOrderIso,
              collected_by: repId,
              notes: `Order ${orderNumber} payment (${payStatus})`,
              created_at: colCreatedIso,
            }, true);

            const { error: colErr } = await supabase.from("collections").insert(cleanColPayload);
            if (colErr) {
              toast.warning(`Order created, but upfront payment collection failed to save: ${colErr.message}`);
            } else {
              collectionPersisted = true;
            }
          }
        }

        // 3. Build confirmed linked collection only if persisted on server
        let createdOrderCollection: Collection | null = null;
        if (additionalCash > 0 && collectionPersisted) {
          const colCreatedIso = new Date().toISOString();
          const preOrderBal = orderFormData.customer_id
            ? getCustomerCurrentBalance(orderFormData.customer_id).balance
            : 0;
          const prevBeforePay = r2(preOrderBal + (effectiveStatus === "Draft" ? 0 : total));
          const remAfterPay = r2(prevBeforePay - additionalCash);

          createdOrderCollection = {
            id: persistedColId,
            collection_number: colNumber,
            customer_id: orderFormData.customer_id,
            order_id: persistedOrderId,
            amount: additionalCash,
            payment_method: (orderFormData.payment_method as any) || "Cash",
            collection_date: normalizedOrderIso,
            collected_by: repId,
            collector_name: currentOfficerName,
            collected_by_name: currentOfficerName,
            collector: profile ? ({ id: profile.id, full_name: profile.full_name, email: profile.email } as any) : undefined,
            notes: `Order ${orderNumber} payment (${payStatus})`,
            created_at: colCreatedIso,
            customer: customer || undefined,
            previous_due: prevBeforePay,
            remaining_due: remAfterPay,
            previousDue: prevBeforePay,
            remainingDue: remAfterPay,
            _unsynced: false,
            is_offline: false,
          };
        }

        // 4. Stock reduction + audit stock_transactions log if created directly as Delivered (skip remote writes when atomic RPC handled them)
        if (effectiveStatus === "Delivered") {
          const perProductQty = new Map<string, number>();
          cleanItemsList.forEach((it) => {
            perProductQty.set(it.product_id, (perProductQty.get(it.product_id) || 0) + it.quantity);
          });
          perProductQty.forEach((qty, pid) => {
            if (qty > 0) adjustProductStock(pid, -qty, "Main Warehouse", { skipRemoteProductUpdate: atomicCreateRpcSucceeded });
          });
          const nowTxIso = new Date().toISOString();
          const deliveredTxs: StockTransaction[] = cleanItemsList.map((it) => ({
            id: generateUuid(),
            product_id: it.product_id,
            transaction_type: "Stock Out" as const,
            quantity: it.quantity,
            from_warehouse: "Main",
            to_warehouse: "Main",
            reference: orderNumber,
            notes: `Order ${orderNumber} created as Delivered`,
            performed_by: repId,
            transaction_date: nowTxIso,
            product: it.product || undefined,
          }));
          const existingTx = getLocalData<StockTransaction[]>(STORAGE_KEYS.TRANSACTIONS, []);
          setLocalData(STORAGE_KEYS.TRANSACTIONS, [...deliveredTxs, ...(Array.isArray(existingTx) ? existingTx : [])]);
          if (!atomicCreateRpcSucceeded) {
            const dbDeliveredTxs = deliveredTxs.map((tx) => sanitizeStockTxPayload({ ...tx, product: undefined }, true));
            const { error: txErr } = await supabase.from("stock_transactions").insert(dbDeliveredTxs);
            if (txErr) {
              console.warn("Supabase delivered order stock_transactions insert notice:", txErr.message);
            }
          }
          setProducts(getProducts());
        }

        // 5. Hydrate new order record from authoritative RPC response when available & update local state/storage
        const dbCreatedOrder = atomicCreateRpcSucceeded && rpcCreateData?.order ? rpcCreateData.order : null;
        const resolvedCreateSubtotal = dbCreatedOrder?.subtotal != null ? r2(Number(dbCreatedOrder.subtotal)) : r2(Number(orderFormData.subtotal || 0));
        const resolvedCreateDiscount = dbCreatedOrder?.discount != null ? r2(Number(dbCreatedOrder.discount)) : r2(Number(orderFormData.discount || 0));
        const resolvedCreateTotal = dbCreatedOrder?.total_amount != null ? r2(Number(dbCreatedOrder.total_amount)) : total;
        const resolvedCreatePaid = dbCreatedOrder?.paid_amount != null ? r2(Number(dbCreatedOrder.paid_amount)) : paid;
        const resolvedCreateDue = dbCreatedOrder?.due_amount != null ? r2(Number(dbCreatedOrder.due_amount)) : due;
        const resolvedCreateDbPayStatus = (dbCreatedOrder?.payment_status || dbPayStatus) as "Paid" | "Partial" | "Unpaid";

        const syncedItemsList = cleanItemsList.map((it) => ({ ...it, order_id: persistedOrderId }));
        const newOrderRecord: Order = {
          id: persistedOrderId,
          order_number: dbCreatedOrder?.order_number || orderNumber,
          customer_id: orderFormData.customer_id,
          sales_rep_id: repId || null,
          sales_rep_name: currentOfficerName,
          created_by_name: currentOfficerName,
          sales_rep: profile ? ({ id: profile.id, full_name: profile.full_name, email: profile.email } as any) : undefined,
          order_date: dbCreatedOrder?.order_date || normalizedOrderIso,
          delivery_date: dbCreatedOrder?.delivery_date !== undefined ? dbCreatedOrder.delivery_date : formattedDeliveryDate,
          status: (dbCreatedOrder?.status || effectiveStatus) as any,
          subtotal: resolvedCreateSubtotal,
          discount: resolvedCreateDiscount,
          total_amount: resolvedCreateTotal,
          paid_amount: resolvedCreatePaid,
          paidAmount: resolvedCreatePaid,
          due_amount: resolvedCreateDue,
          dueAmount: resolvedCreateDue,
          payment_status: resolvedCreateDbPayStatus,
          paymentStatus: payStatus,
          notes: sanitizeFormulaInput(orderFormData.notes) || null,
          created_at: dbCreatedOrder?.created_at || normalizedOrderIso,
          updated_at: dbCreatedOrder?.updated_at || new Date().toISOString(),
          customer: customer || undefined,
          order_items: syncedItemsList,
          items: syncedItemsList,
          advance_applied: Number((orderFormData as any).advance_applied ?? 0),
          _unsynced: false,
          is_offline: false,
        };

        setOrders((prev) => upsertOrderInList(prev.filter((o) => o.id !== realOrderId), newOrderRecord));
        const currentOrders = getOrders();
        const nextStoredOrders = upsertOrderInList(currentOrders.filter((o) => o.id !== realOrderId), newOrderRecord);
        saveOrders(nextStoredOrders);

        let nextStoredCols = getCollections();
        if (createdOrderCollection) {
          nextStoredCols = deduplicateCollections([createdOrderCollection, ...nextStoredCols]);
          saveCollections(nextStoredCols);
        }

        // 6. Apply authoritative customer balance from RPC (never overwrite DB from localStorage after RPC!)
        if (orderFormData.customer_id) {
          if (atomicCreateRpcSucceeded && rpcCreateData?.customer_signed_due != null) {
            applyAuthoritativeCustomerBalance(orderFormData.customer_id, Number(rpcCreateData.customer_signed_due));
          } else {
            const ledgerRes = recalculateCustomerLedger(
              orderFormData.customer_id,
              nextStoredOrders,
              nextStoredCols,
              { persist: true, skipRemoteSync: true }
            );
            if (!atomicCreateRpcSucceeded) {
              const { error: custErr } = await supabase
                .from("customers")
                .update({
                  current_due: ledgerRes.currentDue,
                  due_status: ledgerRes.dueStatus,
                  updated_at: new Date().toISOString(),
                })
                .eq("id", orderFormData.customer_id);
              if (custErr) {
                console.warn("Supabase customer balance sync notice:", custErr.message);
              }
            }
          }
          setCustomers(getCustomers());
        }

        pendingCreateOrderIdRef.current = null;
        dispatchGlobalStateUpdate({ customerId: orderFormData.customer_id, type: "order_created" });
        toast.success(t("created") || "Order created successfully");
        setDialogOpen(false);
      }
    } catch (e: any) {
      toast.error(e.message || "Failed to save order");
    } finally {
      isSubmittingOrderRef.current = false;
      setSaving(false);
    }
  }

  async function updateStatus(o: Order, status: any) {
    const oldStatus = o.status;
    if (oldStatus === status) return;

    if (!canModifyOrder(o)) {
      toast.error("Permission denied: You can only update orders created by yourself.");
      return;
    }

    // Per-order in-flight lock prevents double stock deduction/restoration from rapid clicks
    if (updatingStatusIdsRef.current.has(o.id)) return;
    updatingStatusIdsRef.current.add(o.id);

    try {
      const currentOrders = getOrders();
      const orderItemsList = (o.order_items && o.order_items.length > 0)
        ? o.order_items
        : ((o as any).items && (o as any).items.length > 0)
          ? (o as any).items
          : (currentOrders.find((it) => it.id === o.id)?.order_items || []);

      const isNowDelivered = status === "Delivered";
      const wasDelivered = oldStatus === "Delivered";

      // 1. Strict stock validation BEFORE any state, DB, stock, or collection mutation (ORD-05 / ORD-07)
      let allowNegativeStock = false;
      const isEnforcingStock = ["Pending", "Approved", "Delivered"].includes(status);
      if (
        orderItemsList.length > 0 &&
        isEnforcingStock &&
        (oldStatus === "Draft" || oldStatus === "Cancelled" || isNowDelivered)
      ) {
        const freshProds = getProducts();
        const requiredByProduct = new Map<string, { qty: number; fallbackName: string }>();
        for (const it of orderItemsList as any[]) {
          const pid = String(it.product_id || "").trim();
          const q = Number(it.quantity) || 0;
          if (!pid || q <= 0) continue;
          const prevEntry = requiredByProduct.get(pid);
          requiredByProduct.set(pid, {
            qty: (prevEntry?.qty || 0) + q,
            fallbackName: prevEntry?.fallbackName || it.product_name || it.product?.name || "Product",
          });
        }

        const reservedMap = getProductReservedStockMap(currentOrders, o.id);
        const shortfalls: string[] = [];
        for (const [pid, req] of requiredByProduct.entries()) {
          const prod = freshProds.find((p: Product) => String(p.id) === pid);
          const prodName = prod?.name || req.fallbackName;
          const curStock = Math.max(0, Number(prod?.stock_quantity ?? (prod as any)?.stock ?? 0));
          const otherReserved = reservedMap.get(pid) || 0;
          const availStock = Math.max(0, curStock - otherReserved);
          if (availStock <= 0 || req.qty > availStock) {
            shortfalls.push(
              `${prodName} (need ${req.qty}, available ${availStock}${
                otherReserved > 0 ? `, ${otherReserved} reserved` : ""
              })`
            );
          }
        }
        if (shortfalls.length > 0) {
          if (!isAdmin) {
            toast.error(`Insufficient available stock: ${shortfalls[0]}`);
            return;
          }
          const confirmed = window.confirm(
            `Super Admin Stock Override Required:\n\nInsufficient available stock to mark order ${o.order_number} as ${status}:\n- ${shortfalls.join("\n- ")}\n\nProceed anyway with Admin stock override?`
          );
          if (!confirmed) return;
          allowNegativeStock = true;
        }
      }

      const nowIso = new Date().toISOString();
      const nowTs = Date.now();
      const isOfflineOnly = !isValidUuid(o.id) || isOfflineOnlyRecord(o);
      let rpcHandledAll = false;
      let rpcVoidedIds: string[] = [];
      let rpcStatusData: any = null;

      // 2. Confirm order status transition in Supabase FIRST (prefer atomic Postgres RPC)
      if (!isOfflineOnly) {
        const rpcStatusPayload: Record<string, any> = {
          p_order_id: o.id,
          p_new_status: status,
          ...(allowNegativeStock ? { p_allow_negative_stock: true } : {}),
        };
        const { data: rpcData, error: rpcErr } = await supabase.rpc(
          "transition_order_status_atomic",
          rpcStatusPayload
        );

        if (!rpcErr && rpcData) {
          rpcHandledAll = true;
          rpcStatusData = rpcData;
          rpcVoidedIds = Array.isArray((rpcData as any)?.voided_collection_ids)
            ? (rpcData as any).voided_collection_ids.map(String)
            : [];
        } else if (rpcErr && !isRpcMissingError(rpcErr)) {
          toast.error(`Database order status update failed: ${rpcErr.message}`);
          void load(false);
          return;
        } else {
          // Fallback ONLY when atomic RPC is not yet deployed on this DB
          if (status === "Cancelled" && oldStatus !== "Cancelled") {
            const { data: linkedCols } = await supabase
              .from("collections")
              .select("id")
              .eq("order_id", o.id);
            for (const c of linkedCols || []) {
              const lockRes = await checkCollectionLockedInHandoverLive((c as any).id, c);
              if (lockRes.locked) {
                toast.error(
                  `Cannot cancel order: linked collection is locked in a submitted or verified cash handover${lockRes.handoverNumber ? ` (${lockRes.handoverNumber})` : ""}.`
                );
                return;
              }
            }
          }
          const dbPatch: Record<string, any> = { status, updated_at: nowIso };
          if (status === "Cancelled" && oldStatus !== "Cancelled") {
            dbPatch.paid_amount = 0;
            dbPatch.due_amount = 0;
            dbPatch.payment_status = "Unpaid";
          } else if (oldStatus === "Cancelled" && status !== "Cancelled") {
            const totalAmt = Math.max(0, Number(o.total_amount || 0));
            dbPatch.paid_amount = 0;
            dbPatch.due_amount = totalAmt;
            dbPatch.payment_status = totalAmt > 0 ? "Unpaid" : "Paid";
          }
          const { data: updatedRows, error } = await supabase
            .from("orders")
            .update(dbPatch)
            .eq("id", o.id)
            .select("id");

          if (error) {
            toast.error(`Database order status update failed: ${error.message}`);
            void load(false);
            return;
          }
          if (!updatedRows || updatedRows.length === 0) {
            toast.error("Database rejected the order status update (permission denied or order no longer exists).");
            void load(false);
            return;
          }
        }
      }

      // 3. Apply confirmed local order mutation (hydrate authoritative fields from RPC when present; upsert so remote orders are preserved)
      const rpcOrd = rpcHandledAll && rpcStatusData?.order ? rpcStatusData.order : null;
      const applyOrderPatch = (item: Order): Order => {
        if (item.id !== o.id) return item;
        const patch: any = {
          ...item,
          status: rpcOrd?.status || status,
          updated_at: rpcOrd?.updated_at || nowIso,
          _modifiedAt: nowTs,
          _unsynced: false,
          is_offline: false,
        };
        if (rpcOrd) {
          patch.paid_amount = r2(Number(rpcOrd.paid_amount ?? item.paid_amount ?? 0));
          patch.paidAmount = patch.paid_amount;
          patch.due_amount = r2(Number(rpcOrd.due_amount ?? item.due_amount ?? 0));
          patch.dueAmount = patch.due_amount;
          patch.payment_status = rpcOrd.payment_status || item.payment_status;
        } else if (status === "Cancelled" && oldStatus !== "Cancelled") {
          patch.paid_amount = 0;
          patch.paidAmount = 0;
          patch.due_amount = 0;
          patch.dueAmount = 0;
          patch.payment_status = "Unpaid";
        } else if (oldStatus === "Cancelled" && status !== "Cancelled") {
          const totalAmt = Math.max(0, Number(item.total_amount || 0));
          patch.paid_amount = 0;
          patch.paidAmount = 0;
          patch.due_amount = totalAmt;
          patch.dueAmount = totalAmt;
          patch.payment_status = totalAmt > 0 ? "Unpaid" : "Paid";
        }
        return patch;
      };

      const patchedTargetOrder = applyOrderPatch(o);
      const nextOrders = upsertOrderInList(currentOrders, patchedTargetOrder);
      saveOrders(nextOrders);
      setOrders((prev) => upsertOrderInList(prev, patchedTargetOrder));

      // 4. Void linked collections locally (and in DB only if atomic RPC did not handle them)
      let activeCols = getCollections();
      if (status === "Cancelled" && oldStatus !== "Cancelled") {
        if (rpcHandledAll) {
          const voidSet = new Set(rpcVoidedIds);
          rpcVoidedIds.forEach((cid) => saveDeletedId(STORAGE_KEYS.DELETED_COLLECTIONS, cid));
          activeCols = activeCols.filter(
            (c: any) => String(c.order_id || "").trim() !== String(o.id).trim() && !voidSet.has(String(c.id))
          );
          saveCollections(activeCols);
          if (rpcVoidedIds.length > 0) {
            toast.info(`Voided ${rpcVoidedIds.length} linked collection(s) for cancelled order.`);
          }
        } else {
          const voidRes = await voidOrderCollectionsVerified(o.id, o.order_number);
          activeCols = voidRes.collections;
          if (!voidRes.success && voidRes.error) {
            toast.error(`Order cancelled, but some linked collections could not be voided: ${voidRes.error}`);
          } else if (voidRes.voidedCount > 0) {
            toast.info(`Voided ${voidRes.voidedCount} linked collection(s) (${formatBDT(voidRes.voidedAmount)}) for cancelled order.`);
          }
        }
      }

      // 5. Update local customer due from authoritative RPC balance (never fire secondary client customers.update after RPC!)
      const wasBillable = oldStatus !== "Draft" && oldStatus !== "Cancelled";
      const isBillable = status !== "Draft" && status !== "Cancelled";
      if (o.customer_id && (wasBillable !== isBillable || status === "Cancelled" || oldStatus === "Cancelled")) {
        if (rpcHandledAll && rpcStatusData?.customer_signed_due != null) {
          applyAuthoritativeCustomerBalance(o.customer_id, Number(rpcStatusData.customer_signed_due));
        } else {
          recalculateCustomerLedger(o.customer_id, nextOrders, activeCols, { persist: true });
        }
        setCustomers(getCustomers());
      }

      // 6. Inventory Stock Quantity & Transactions handling (skip redundant remote writes when atomic RPC handled them)
      if (orderItemsList.length > 0 && wasDelivered !== isNowDelivered) {
        const isDeducting = isNowDelivered;
        const txType: "Stock Out" | "Stock In" = isDeducting ? "Stock Out" : "Stock In";
        const txNotes = isDeducting
          ? `Order ${o.order_number} marked as Delivered`
          : status === "Cancelled"
            ? `Order ${o.order_number} cancelled (stock restored)`
            : `Order ${o.order_number} status reverted to ${status} (stock restored)`;

        const itemMap = new Map<string, number>();
        orderItemsList.forEach((it: any) => {
          const q = Number(it.quantity) || 0;
          if (q > 0 && it.product_id) {
            itemMap.set(it.product_id, (itemMap.get(it.product_id) || 0) + q);
          }
        });

        itemMap.forEach((qty, prodId) => {
          adjustProductStock(prodId, isDeducting ? -qty : qty, "Main Warehouse", {
            skipRemoteProductUpdate: rpcHandledAll,
          });
        });
        const nextProds = getProducts();
        setProducts(nextProds);

        const newTransactions: StockTransaction[] = orderItemsList.map((it: any): StockTransaction => {
          const targetProduct = nextProds.find((p: Product) => p.id === it.product_id) || it.product;
          return {
            id: generateUuid(),
            product_id: it.product_id,
            transaction_type: txType,
            quantity: Number(it.quantity) || 1,
            from_warehouse: "Main",
            to_warehouse: "Main",
            reference: o.order_number,
            notes: txNotes,
            performed_by: profile?.id ?? null,
            transaction_date: nowIso,
            product: targetProduct,
          };
        });

        const existingTx: StockTransaction[] = getLocalData<StockTransaction[]>(STORAGE_KEYS.TRANSACTIONS, []);
        const updatedTx: StockTransaction[] = [...newTransactions, ...(Array.isArray(existingTx) ? existingTx : [])];
        setLocalData(STORAGE_KEYS.TRANSACTIONS, updatedTx);

        if (!rpcHandledAll && !isOfflineOnly) {
          const dbTxPayload = newTransactions.map((tx) =>
            sanitizeStockTxPayload(
              {
                id: tx.id,
                product_id: tx.product_id,
                transaction_type: tx.transaction_type,
                quantity: tx.quantity,
                from_warehouse: tx.from_warehouse,
                to_warehouse: tx.to_warehouse,
                reference: tx.reference,
                notes: tx.notes,
                performed_by: tx.performed_by,
                transaction_date: tx.transaction_date,
              },
              true
            )
          );

          const { error: txErr } = await supabase.from("stock_transactions").insert(dbTxPayload);
          if (txErr) {
            console.warn("Supabase stock_transactions insert error:", txErr.message);
          }
        }
      }

      dispatchGlobalStateUpdate({ customerId: o.customer_id, type: "order_status_changed" });
      toast.success(t("updated"));
    } catch (err: any) {
      toast.error(`Order status update failed: ${err?.message || "Server error"}`);
      void load(false);
    } finally {
      updatingStatusIdsRef.current.delete(o.id);
    }
  }

  const proceedDeleteOrder = async (id: string) => {
    if (deletingOrderId) return;
    setDeletingOrderId(id);
    try {
      const res = await deleteOrderVerified(id, orders);
      if (!res.success) {
        toast.error(res.error || "Failed to delete order from database.");
        return;
      }
      setOrders(res.orders);
      setCustomers(getCustomers());
      setProducts(getProducts());
      toast.success(t("deleted"));
    } catch (err: any) {
      toast.error(err?.message || "Failed to delete order.");
    } finally {
      setDeletingOrderId(null);
    }
  };

  const handleDeleteOrder = (id: string, confirmed = false) => {
    const o = orders.find((ord) => String(ord.id) === String(id)) || getOrders().find((ord) => String(ord.id) === String(id));
    if (o && !canModifyOrder(o)) {
      toast.error("Permission denied: You can only delete orders created by yourself.");
      return;
    }
    const orderNumber = o?.order_number || id;
    const paidAmount = Number(o?.paid_amount ?? (o as any)?.paidAmount ?? 0);

    const allCollections = getCollections();
    const linkedCols = allCollections.filter(
      (c: any) =>
        String(c.order_id) === String(id) ||
        (o?.order_number && String(c.reference) === String(o.order_number))
    );
    const hasLinkedCollection = linkedCols.length > 0;
    const linkedTotal = linkedCols.reduce((sum, c) => sum + (Number(c.amount) || 0), 0);
    const effectivePaid = paidAmount > 0 ? paidAmount : linkedTotal;

    const isCancelled = o?.status === "Cancelled";

    if (isCancelled && (effectivePaid > 0 || hasLinkedCollection)) {
      if (!confirmed) {
        setCancelledOrderToUnlink({
          order: o!,
          paidAmount: effectivePaid,
        });
        return;
      }
    } else if (paidAmount > 0 || hasLinkedCollection) {
      toast.error(
        `Cannot delete order ${orderNumber} because it has recorded payments. Please void/refund the linked payment first or change status to Cancelled.`
      );
      return;
    }

    if (!confirmed) {
      setOrderToDelete(o || ({ id, order_number: orderNumber } as Order));
      return;
    }

    proceedDeleteOrder(id);
  };

  const remove = (o: Order) => {
    handleDeleteOrder(o.id);
  };

  function view(o: Order) {
    const rawItems: any[] = o.order_items || (o as any).items || [];
    const deduped: OrderItem[] = deduplicateOrderItems(rawItems).map((item: any, idx: number) => ({
      id: item.id || `item-${o.id}-${idx}`,
      order_id: item.order_id || o.id,
      product_id: item.product_id || "",
      product_name: item.product_name || item.product?.name || null,
      sku_code: item.sku_code || item.product?.sku_code || null,
      quantity: Number(item.quantity) || 1,
      unit_price: Number(item.unit_price) || 0,
      discount: Number(item.discount) || 0,
      subtotal: Number(item.subtotal) || 0,
      price_tier: item.price_tier || "Custom",
      created_at: item.created_at || o.created_at || new Date().toISOString(),
      product: item.product,
    }));
    setViewing({
      ...o,
      order_items: deduped,
      items: deduped,
    } as any);
    setViewOpen(true);
  }

  function handleExport() {
    exportToExcel("orders", filtered.map((o) => ({
      OrderNo: o.order_number, Customer: o.customer?.name ?? "",
      Date: formatDate(o.order_date), Status: o.status,
      Total: o.total_amount, Paid: o.paid_amount, Due: o.due_amount,
      Payment: o.payment_status,
    })));
  }


  return (
    <div className="space-y-3.5 lg:space-y-4">
      {/* Mobile & Tablet (< 1024px) Decluttered Search, Filter Sheet Trigger, Horizontal Status Strip & Secondary Actions */}
      <div className="lg:hidden space-y-2.5">
        {/* Row 1: Full-Width Search Input + Compact Filters Sheet Trigger */}
        <div className="flex items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
            <Input
              placeholder={t("search")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9 pr-8 h-10 rounded-xl bg-white dark:bg-[#0F1829] border-slate-200 dark:border-slate-800"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setMobileFiltersOpen(true)}
            className={cn(
              "h-10 shrink-0 rounded-xl px-3 gap-1.5 bg-white dark:bg-[#0F1829] border-slate-200 dark:border-slate-800",
              activeFilterCount > 0 && "border-sky-500/60 bg-sky-50/70 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300",
            )}
          >
            <SlidersHorizontal className="h-4 w-4 shrink-0" />
            <span className="text-xs font-semibold">{lang === "bn" ? "ফিল্টার" : "Filters"}</span>
            {activeFilterCount > 0 && (
              <span className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full bg-sky-600 px-1 text-[10px] font-bold text-white tabular-nums">
                {activeFilterCount}
              </span>
            )}
          </Button>
        </div>

        {/* Row 2: Compact Horizontal Scrollable Status Strip (No orphan 5th card pushing list below fold) */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 -mx-0.5 px-0.5">
          <button
            type="button"
            onClick={() => setStatusFilter("")}
            className={cn(
              "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition-all active:scale-95",
              statusFilter === ""
                ? "bg-sky-600 text-white border-sky-600 dark:bg-sky-400 dark:text-slate-950 dark:border-sky-400 shadow-2xs"
                : "bg-white dark:bg-[#0F1829] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800",
            )}
          >
            <span>{lang === "bn" ? "সব" : "All"}</span>
            <span
              className={cn(
                "rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums leading-none",
                statusFilter === ""
                  ? "bg-white/20 text-white dark:bg-slate-950/15 dark:text-slate-950"
                  : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
              )}
            >
              {orders.length}
            </span>
          </button>

          {statuses.map((s) => {
            const count = statusCounts[s] ?? 0;
            const config = getOrderStatusConfig(s);
            const isSelected = statusFilter === s;
            return (
              <button
                key={s}
                type="button"
                onClick={() => setStatusFilter(isSelected ? "" : s)}
                className={cn(
                  "inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition-all active:scale-95",
                  isSelected
                    ? "bg-sky-600 text-white border-sky-600 dark:bg-sky-400 dark:text-slate-950 dark:border-sky-400 shadow-2xs"
                    : "bg-white dark:bg-[#0F1829] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800",
                )}
              >
                <span className={cn("h-2 w-2 rounded-full shrink-0", isSelected ? "bg-white dark:bg-slate-950" : config.dot)} />
                <span>{t(s.toLowerCase()) || s}</span>
                <span
                  className={cn(
                    "rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums leading-none",
                    isSelected
                      ? "bg-white/20 text-white dark:bg-slate-950/15 dark:text-slate-950"
                      : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
                  )}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Active Area / Officer Chips (1-tap clear without reopening Filters sheet) */}
        {(areaFilter || officerFilter) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {areaFilter && (
              <button
                type="button"
                onClick={() => setAreaFilter("")}
                className="inline-flex items-center gap-1 rounded-full bg-sky-50 dark:bg-sky-950/60 border border-sky-200/80 dark:border-sky-800/70 px-2.5 py-1 text-[11px] font-semibold text-sky-800 dark:text-sky-200"
              >
                <MapPin className="h-3 w-3 shrink-0" />
                <span className="truncate max-w-[150px]">{areaFilter}</span>
                <X className="h-3 w-3 shrink-0" />
              </button>
            )}
            {officerFilter && (
              <button
                type="button"
                onClick={() => setOfficerFilter("")}
                className="inline-flex items-center gap-1 rounded-full bg-sky-50 dark:bg-sky-950/60 border border-sky-200/80 dark:border-sky-800/70 px-2.5 py-1 text-[11px] font-semibold text-sky-800 dark:text-sky-200"
              >
                <User className="h-3 w-3 shrink-0" />
                <span className="truncate max-w-[160px]">{selectedOfficerLabel || "Officer"}</span>
                <X className="h-3 w-3 shrink-0" />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setStatusFilter("");
                setAreaFilter("");
                setOfficerFilter("");
              }}
              className="text-[11px] font-semibold text-muted-foreground hover:text-foreground px-1.5 py-1"
            >
              {lang === "bn" ? "সব মুছুন" : "Clear all"}
            </button>
          </div>
        )}

        {/* Row 3: Balanced Secondary Utility Row (Refresh + Export Excel; primary order creation stays on mobile + New flow) */}
        <div className="grid grid-cols-2 gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => load(true)}
            disabled={loading}
            className="h-10 rounded-xl gap-1.5 bg-white dark:bg-[#0F1829] border-slate-200 dark:border-slate-800 text-xs font-semibold"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin text-primary" : ""}`} />
            <span>{loading ? (lang === "bn" ? "সিঙ্ক হচ্ছে..." : "Syncing...") : (lang === "bn" ? "রিফ্রেশ" : "Refresh")}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleExport}
            className="h-10 rounded-xl gap-1.5 bg-white dark:bg-[#0F1829] border-slate-200 dark:border-slate-800 text-xs font-semibold"
          >
            <Download className="h-3.5 w-3.5" />
            <span className="truncate">{t("exportExcel")}</span>
          </Button>
        </div>

        {isOfflineMode && (
          <Badge variant="outline" className="gap-1 border-amber-500/40 bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-400">
            <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
            Offline Mode
          </Badge>
        )}
      </div>

      {/* Desktop Filter & Action Bar (>= 1024px — 100% unchanged) */}
      <div className="hidden lg:flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-1 flex-wrap gap-2 items-center min-w-0">
          <div className="relative flex-1 min-w-[200px] sm:max-w-xs">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input placeholder={t("search")} value={search} onChange={(e) => setSearch(e.target.value)} className="pl-9 h-9" />
          </div>
          <Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="w-full sm:w-36 h-9">
            <option value="">{t("selectStatus")}</option>
            {statuses.map((s) => <option key={s} value={s}>{t(s.toLowerCase())}</option>)}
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
            {officerOptions.map((so) => (
              <option key={so.id} value={so.id}>
                {so.full_name || so.email}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex flex-wrap gap-2 items-center shrink-0">
          {isOfflineMode && (
            <Badge variant="outline" className="gap-1 border-amber-500/40 bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-400">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
              Offline Mode
            </Badge>
          )}
          <Button variant="outline" size="sm" onClick={() => load(true)} disabled={loading} title="Live cloud sync" className="gap-1.5">
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin text-primary' : ''}`} />
            <span className="hidden sm:inline">{loading ? "Syncing..." : "Live Sync"}</span>
          </Button>
          <Button variant="outline" size="sm" onClick={handleExport}><Download className="h-4 w-4" /> {t("exportExcel")}</Button>
          <Button size="sm" onClick={openNew}><Plus className="h-4 w-4" /> {t("addOrder")}</Button>
        </div>
      </div>

      {/* Desktop 5-Column Status Summary Cards (>= 1024px — 100% unchanged) */}
      <div className="hidden lg:grid lg:grid-cols-5 gap-3">
        {statuses.map((s) => {
          const count = statusCounts[s] ?? 0;
          const config = getOrderStatusConfig(s);
          const Icon = config.icon;
          const isSelected = statusFilter === s;
          return (
            <Card
              key={s}
              interactive
              className={cn(
                "cursor-pointer",
                config.border,
                isSelected ? `${config.activeBorder} ring-2 ring-primary/40` : "hover:border-primary/30"
              )}
              onClick={() => setStatusFilter(statusFilter === s ? "" : s)}
              title={`Click to filter by ${s}`}
            >
              <CardContent className="p-4 flex items-center justify-between">
                <div>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold border shadow-2xs",
                      config.badge
                    )}
                  >
                    <span className={cn("w-1.5 h-1.5 rounded-full", config.dot)} />
                    {t(s.toLowerCase()) || s}
                  </span>
                  <p className="text-2xl font-bold mt-2 font-mono tabular-nums tracking-tight">{count}</p>
                </div>
                <div className={cn("w-10 h-10 rounded-xl flex items-center justify-center ring-1 ring-inset ring-black/[0.04] dark:ring-white/[0.08] transition-colors", config.iconBg)}>
                  <Icon className={cn("h-5 w-5", config.iconColor)} />
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>

      {/* Mobile Filters Bottom Sheet (< 1024px ONLY — portaled to document.body above bottom nav & + New FAB) */}
      {mobileFiltersOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed inset-0 z-[80] lg:hidden flex flex-col justify-end pt-[max(1.5rem,calc(env(safe-area-inset-top)+0.75rem))] bg-slate-950/60 backdrop-blur-xs animate-in fade-in duration-150 print:hidden"
            onClick={() => setMobileFiltersOpen(false)}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={lang === "bn" ? "অর্ডার ফিল্টার" : "Filter Orders"}
              onClick={(e) => e.stopPropagation()}
              className="relative z-[81] flex w-full max-h-[min(85dvh,calc(100dvh-2rem-env(safe-area-inset-top)))] flex-col overflow-hidden rounded-t-3xl bg-[#F4F6FA] dark:bg-[#070D19] border-t border-slate-200 dark:border-slate-800 shadow-[0_-16px_48px_rgba(15,23,42,0.28)] dark:shadow-[0_-16px_52px_rgba(0,0,0,0.75)] animate-in slide-in-from-bottom-4 duration-200"
            >
              {/* Pinned Sheet Header */}
              <div className="shrink-0 px-4 pt-2.5 pb-3 border-b border-slate-200/80 dark:border-slate-800/80 bg-white/95 dark:bg-[#0F1829]/95 rounded-t-3xl">
                <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-slate-300/90 dark:bg-slate-700" aria-hidden="true" />
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-bold text-foreground leading-tight">
                      {lang === "bn" ? "অর্ডার ফিল্টার" : "Filter Orders"}
                    </h2>
                    <p className="text-[11px] text-muted-foreground leading-tight mt-0.5">
                      {lang === "bn" ? "স্ট্যাটাস, এরিয়া ও অফিসার নির্বাচন করুন" : "Filter by status, area, or sales officer"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setMobileFiltersOpen(false)}
                    aria-label="Close filters"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 text-muted-foreground hover:text-foreground active:scale-95 transition-transform"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* Bounded Scrollable Filter Fields Body */}
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-3">
                <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1829] p-3 space-y-2.5">
                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-foreground block">
                      {lang === "bn" ? "অর্ডার স্ট্যাটাস" : "Order Status"}
                    </label>
                    <Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="w-full h-10">
                      <option value="">{lang === "bn" ? "সকল স্ট্যাটাস" : "All Statuses"}</option>
                      {statuses.map((s) => (
                        <option key={s} value={s}>
                          {t(s.toLowerCase()) || s} ({statusCounts[s] ?? 0})
                        </option>
                      ))}
                    </Select>
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-foreground block">
                      {lang === "bn" ? "এরিয়া / এলাকা" : "Area / Territory"}
                    </label>
                    <Select value={areaFilter} onChange={(e) => setAreaFilter(e.target.value)} className="w-full h-10">
                      <option value="">{lang === "bn" ? "সকল এরিয়া" : "All Areas"}</option>
                      {areas.map((ar) => (
                        <option key={ar.id} value={ar.name}>
                          {ar.name}
                        </option>
                      ))}
                    </Select>
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-semibold text-foreground block">
                      {lang === "bn" ? "সেলস অফিসার" : "Sales Officer"}
                    </label>
                    <Select value={officerFilter} onChange={(e) => setOfficerFilter(e.target.value)} className="w-full h-10">
                      <option value="">{lang === "bn" ? "সকল অফিসার" : "All Officers"}</option>
                      {officerOptions.map((so) => (
                        <option key={so.id} value={so.id}>
                          {so.full_name || so.email}
                        </option>
                      ))}
                    </Select>
                  </div>
                </div>
              </div>

              {/* Pinned Safe-Area Footer Actions */}
              <div className="shrink-0 border-t border-slate-200/80 dark:border-slate-800/80 bg-white/95 dark:bg-[#0F1829]/95 px-4 pt-2.5 pb-[max(1rem,calc(env(safe-area-inset-bottom)+0.75rem))]">
                <div className="grid grid-cols-2 gap-2.5">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setStatusFilter("");
                      setAreaFilter("");
                      setOfficerFilter("");
                    }}
                    className="h-11 rounded-xl font-semibold"
                  >
                    {lang === "bn" ? "রিসেট করুন" : "Reset All"}
                  </Button>
                  <Button
                    type="button"
                    onClick={() => setMobileFiltersOpen(false)}
                    className="h-11 rounded-xl font-semibold"
                  >
                    {lang === "bn" ? `ফলাফল দেখুন (${filtered.length})` : `Show Results (${filtered.length})`}
                  </Button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Orders List: Mobile Cards + Desktop Table */}
      <Card>
        <CardContent className="p-0 relative max-w-full">
          {loading ? (
            <div className="flex h-64 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
          ) : filtered.length === 0 ? (
            <EmptyState icon={<ShoppingCart className="h-10 w-10" />} title={t("noData")} />
          ) : (
            <div>
              {/* Mobile Order Cards (< 1024px) */}
              <div data-mobile-card-stack="" className="block lg:hidden">
                {filtered.map((o) => (
                  <div key={o.id} className="p-3.5 space-y-2.5 bg-transparent hover:bg-white/40 dark:hover:bg-white/[0.04] transition-colors">
                    {/* Header: Order Number + Date + Status */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <button
                          type="button"
                          onClick={() => view(o)}
                          className="font-mono text-sm font-bold text-primary hover:underline hover:text-primary/80 transition-colors text-left"
                        >
                          {o.order_number}
                        </button>
                        <p className="text-[11px] text-muted-foreground mt-0.5">{formatDate(o.order_date)}</p>
                      </div>

                      {canModifyOrder(o) ? (
                        <Select
                          value={o.status}
                          onChange={(e) => updateStatus(o, e.target.value)}
                          className={cn(
                            "h-7 w-auto min-w-[100px] shrink-0 text-xs font-semibold rounded-full border px-2.5 py-0.5 shadow-2xs",
                            getOrderStatusBadgeClass(o.status)
                          )}
                        >
                          {statuses.map((s) => (
                            <option key={s} value={s}>
                              {t(s.toLowerCase()) || s}
                            </option>
                          ))}
                        </Select>
                      ) : (
                        <span
                          className={cn(
                            "inline-flex items-center shrink-0 px-2.5 py-0.5 rounded-full text-xs font-semibold border opacity-80",
                            getOrderStatusBadgeClass(o.status)
                          )}
                        >
                          {t(o.status.toLowerCase()) || o.status}
                        </span>
                      )}
                    </div>

                    {/* Customer & Sales Officer */}
                    <div className="space-y-1 text-xs">
                      <div className="flex items-baseline gap-1.5 font-semibold text-foreground min-w-0">
                        <span className="text-muted-foreground font-normal shrink-0">Outlet:</span>
                        <button
                          type="button"
                          onClick={() => {
                            const target = (Array.isArray(customers) ? customers : []).find((c: Customer) => c.id === o.customer_id) || {
                              id: o.customer_id || `cust-${o.id}`,
                              name: o.customer?.name || (o as any).customer_name || "Customer",
                              opening_balance: 0,
                              current_due: o.due_amount,
                              due_status: o.due_amount > 0 ? "Partial" : "Clear",
                              is_active: true,
                              created_at: o.created_at,
                              customer_type: "Retailer",
                            } as Customer;
                            setSelectedLedgerCustomer(target);
                            setLedgerOpen(true);
                          }}
                          className="hover:text-primary hover:underline transition-colors text-left break-words min-w-0"
                        >
                          {o.customer?.name ?? "—"}
                        </button>
                      </div>
                      <div className="flex items-center gap-1.5 text-muted-foreground min-w-0">
                        <User className="h-3 w-3 shrink-0" />
                        <span className="truncate">
                          {getUserName(
                            o.sales_rep_id,
                            o.sales_rep?.full_name || o.sales_rep_name || (o as any).created_by_name
                          )}
                        </span>
                      </div>
                    </div>

                    {/* Financial Summary Strip: Total & Due (tabular-nums) */}
                    <div className="grid grid-cols-2 gap-2 rounded-xl bg-slate-50/90 dark:bg-slate-900/70 border border-slate-200/75 dark:border-slate-800/80 px-3 py-2 text-xs">
                      <div className="min-w-0">
                        <span className="text-muted-foreground block text-[10px] font-medium uppercase tracking-wide">
                          {lang === "bn" ? "মোট বিল" : "Total Amount"}
                        </span>
                        <span className="font-mono text-sm font-bold tabular-nums text-foreground block truncate mt-0.5">
                          {formatBDT(o.total_amount)}
                        </span>
                      </div>
                      <div className="text-right min-w-0">
                        <span className="text-muted-foreground block text-[10px] font-medium uppercase tracking-wide">
                          {lang === "bn" ? "বকেয়া" : "Due Amount"}
                        </span>
                        <span className={`font-mono text-sm font-bold tabular-nums block truncate mt-0.5 ${o.due_amount > 0 ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400"}`}>
                          {o.due_amount > 0 ? formatBDT(o.due_amount) : (lang === "bn" ? "পরিশোধিত" : "Paid in Full")}
                        </span>
                      </div>
                    </div>

                    {/* Actions Toolbar */}
                    <div className="flex items-center gap-2 pt-0.5">
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-9 text-xs flex-1 gap-1.5 rounded-xl font-semibold"
                        onClick={() => view(o)}
                      >
                        <Eye className="h-3.5 w-3.5 text-primary shrink-0" />
                        <span>{lang === "bn" ? "ইনভয়েস / বিস্তারিত" : "Invoice / Details"}</span>
                      </Button>
                      {canModifyOrder(o) && (
                        <div className="flex items-center gap-1 shrink-0">
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-9 w-9 rounded-xl"
                            onClick={() => openEdit(o)}
                            title={t("edit")}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-9 w-9 rounded-xl text-destructive border-destructive/25 hover:bg-destructive/10"
                            onClick={() => handleDeleteOrder(o.id)}
                            title={t("delete")}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop & Tablet Table (screens md+ >= 768px) */}
              <div className="hidden lg:block max-w-full overflow-hidden">
                <Table className="min-w-[820px]" containerClassName="max-h-[calc(100vh-300px)]">
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead>{t("orderNumber")}</TableHead>
                      <TableHead>{t("customer")}</TableHead>
                      <TableHead>Sales Officer</TableHead>
                      <TableHead>{t("orderDate")}</TableHead>
                      <TableHead>{t("status")}</TableHead>
                      <TableHead className="text-right">{t("total")}</TableHead>
                      <TableHead className="text-right">{t("dueAmount")}</TableHead>
                      <TableHead className="text-right sticky right-0 top-0 z-30 bg-card/95 dark:bg-slate-900/95 backdrop-blur-md shadow-[-6px_0_10px_-3px_rgba(15,23,42,0.1)]">{t("actions")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filtered.map((o) => (
                      <TableRow key={o.id}>
                        <TableCell className="font-mono text-xs">
                          <button
                            type="button"
                            onClick={() => view(o)}
                            className="font-mono text-xs font-semibold text-primary hover:underline hover:text-primary/80 transition-colors text-left"
                            title="Click to view order details & invoice"
                          >
                            {o.order_number}
                          </button>
                        </TableCell>
                        <TableCell className="font-medium">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                const target = (Array.isArray(customers) ? customers : []).find((c: Customer) => c.id === o.customer_id) || {
                                  id: o.customer_id || `cust-${o.id}`,
                                  name: o.customer?.name || (o as any).customer_name || "Customer",
                                  opening_balance: 0,
                                  current_due: o.due_amount,
                                  due_status: o.due_amount > 0 ? "Partial" : "Clear",
                                  is_active: true,
                                  created_at: o.created_at,
                                  customer_type: "Retailer",
                                } as Customer;
                                setSelectedLedgerCustomer(target);
                                setLedgerOpen(true);
                              }}
                              className="font-medium text-left text-foreground hover:text-primary hover:underline transition-colors"
                              title="View Customer Ledger Statement"
                            >
                              {o.customer?.name ?? "—"}
                            </button>
                            {o.customer?.name && (
                              <button
                                type="button"
                                onClick={() => navigate(`/customers?search=${encodeURIComponent(o.customer?.name || "")}`)}
                                className="text-muted-foreground hover:text-primary transition-colors p-0.5"
                                title="Go to Customer in CRM"
                              >
                                <ExternalLink className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-sm">
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium bg-muted/80 text-foreground border border-border/60 whitespace-nowrap">
                            <User className="h-3 w-3 text-muted-foreground" />
                            {getUserName(
                              o.sales_rep_id,
                              o.sales_rep?.full_name || o.sales_rep_name || (o as any).created_by_name
                            )}
                          </span>
                        </TableCell>
                        <TableCell className="text-sm">{formatDate(o.order_date)}</TableCell>
                        <TableCell>
                          {canModifyOrder(o) ? (
                            <Select
                              value={o.status}
                              onChange={(e) => updateStatus(o, e.target.value)}
                              className={cn(
                                "h-7 w-auto min-w-[96px] text-xs font-semibold rounded-full border px-2.5 py-0.5 shadow-2xs",
                                getOrderStatusBadgeClass(o.status)
                              )}
                              title={`Current status: ${o.status}. Click to change.`}
                            >
                              {statuses.map((s) => (
                                <option key={s} value={s}>
                                  {t(s.toLowerCase()) || s}
                                </option>
                              ))}
                            </Select>
                          ) : (
                            <span
                              className={cn(
                                "inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold border cursor-not-allowed opacity-80",
                                getOrderStatusBadgeClass(o.status)
                              )}
                              title="Status is read-only (created by another Sales Officer)"
                            >
                              {t(o.status.toLowerCase()) || o.status}
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="text-right font-medium">{formatBDT(o.total_amount)}</TableCell>
                        <TableCell className="text-right">{o.due_amount > 0 ? <span className="text-amber-600">{formatBDT(o.due_amount)}</span> : "—"}</TableCell>
                        <TableCell className="text-right sticky right-0 z-10 bg-card/95 dark:bg-slate-900/95 backdrop-blur-md shadow-[-6px_0_10px_-3px_rgba(15,23,42,0.1)]">
                          <div className="whitespace-nowrap flex items-center justify-end gap-1">
                            <Button variant="ghost" size="icon" onClick={() => view(o)} title={t("viewAll")}><Eye className="h-3.5 w-3.5" /></Button>
                            {canModifyOrder(o) ? (
                              <>
                                <Button variant="ghost" size="icon" onClick={() => openEdit(o)} title={t("edit")}><Pencil className="h-3.5 w-3.5" /></Button>
                                <Button variant="ghost" size="icon" onClick={() => handleDeleteOrder(o.id)} title={t("delete")}><Trash2 className="h-3.5 w-3.5 text-destructive" /></Button>
                              </>
                            ) : (
                              <>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  disabled
                                  className="opacity-30 cursor-not-allowed"
                                  title="Only the creator can edit this order"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  disabled
                                  className="opacity-30 cursor-not-allowed"
                                  title="Only the creator can delete this order"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              </>
                            )}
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

      {/* Create / Edit Order Modal */}
      <AddOrderModal
        open={dialogOpen}
        onClose={() => {
          setDialogOpen(false);
          setEditingOrder(null);
        }}
        order={editingOrder}
        customers={Array.isArray(customers) ? customers : []}
        products={Array.isArray(products) ? products : []}
        onSave={handleSaveOrder}
        saving={saving}
      />

      {/* View dialog */}
      <Dialog open={viewOpen} onClose={() => setViewOpen(false)} title={viewing?.order_number} size="lg">
        {viewing && (
          <div className="space-y-4">
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={handlePrintInvoice}><Printer className="h-4 w-4" /> {t("print")}</Button>
            </div>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <p className="text-xs text-muted-foreground">{t("customer")}</p>
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="font-medium">{viewing.customer?.outlet_name || viewing.customer?.name}</p>
                  {(viewing.customer?.party_code || (Array.isArray(customers) ? customers.find((c: Customer) => c.id === viewing.customer_id)?.party_code : null)) && (
                    <Badge variant="outline" className="font-mono text-[11px] font-bold bg-primary/10 text-primary border-primary/20">
                      {viewing.customer?.party_code || (Array.isArray(customers) ? customers.find((c: Customer) => c.id === viewing.customer_id)?.party_code : null)}
                    </Badge>
                  )}
                </div>
              </div>
              <div><p className="text-xs text-muted-foreground">{t("orderDate")}</p><p className="font-medium">{formatDate(viewing.order_date)}</p></div>
              <div>
                <p className="text-xs text-muted-foreground">Sales Officer</p>
                <p className="font-medium">
                  {getUserName(
                    viewing.sales_rep_id,
                    viewing.sales_rep?.full_name || viewing.sales_rep_name || (viewing as any).created_by_name
                  )}
                </p>
              </div>
              <div><p className="text-xs text-muted-foreground">{t("status")}</p><span className={cn("inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold border", getOrderStatusBadgeClass(viewing.status))}>{t(viewing.status.toLowerCase()) || viewing.status}</span></div>
              <div><p className="text-xs text-muted-foreground">{t("paymentStatus")}</p><Badge variant="secondary" className="text-[10px]">{t(viewing.payment_status.toLowerCase())}</Badge></div>
            </div>
            {/* Mobile & Tablet Order Line Item Cards (< 1024px) */}
            <div data-mobile-card-stack="" className="block lg:hidden max-h-[45vh] overflow-y-auto">
              {deduplicateOrderItems(viewing.order_items || (viewing as any).items || []).map((it: any) => {
                const prodInfo = resolveOrderProduct(it.product, it.product_id, products, {
                  product_name: it.product_name,
                  sku_code: it.sku_code,
                });
                return (
                  <div key={it.id || `${it.product_id}-${it.unit_price}`} className="space-y-2 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        {prodInfo.exists ? (
                          <button
                            type="button"
                            onClick={() => {
                              setViewOpen(false);
                              navigate(`/products?search=${encodeURIComponent(prodInfo.name || prodInfo.sku_code || "")}`);
                            }}
                            className="font-semibold text-sm text-left text-primary hover:underline break-words"
                          >
                            {prodInfo.name}
                          </button>
                        ) : prodInfo.hasPreservedName ? (
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-semibold text-sm text-foreground break-words">{prodInfo.name}</span>
                            <Badge variant="outline" className="text-[9px] px-1 py-0 text-muted-foreground">Archived</Badge>
                          </div>
                        ) : (
                          <span className="font-medium text-destructive/90 italic">[Deleted Product]</span>
                        )}
                      </div>
                      <Badge variant="secondary" className="text-[10px] shrink-0">
                        {formatTierLabel(it.price_tier) || "DP"}
                      </Badge>
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-border/50">
                      <span className="text-muted-foreground font-mono">
                        {it.quantity} × {formatBDT(it.unit_price)}
                      </span>
                      <span className="font-bold font-mono text-sm text-foreground">
                        {formatBDT(it.subtotal)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
            {/* Desktop Order Line Item Table (>= 1024px) */}
            <div className="hidden lg:block rounded-lg border">
              <Table containerClassName="max-h-[45vh]">
                <TableHeader><TableRow className="hover:bg-transparent"><TableHead>{t("product")}</TableHead><TableHead className="text-right">{t("quantity")}</TableHead><TableHead>{t("priceTier")}</TableHead><TableHead className="text-right">{t("unitPrice")}</TableHead><TableHead className="text-right">{t("subtotal")}</TableHead></TableRow></TableHeader>
                <TableBody>
                  {deduplicateOrderItems(viewing.order_items || (viewing as any).items || []).map((it: any) => {
                    const prodInfo = resolveOrderProduct(it.product, it.product_id, products, {
                      product_name: it.product_name,
                      sku_code: it.sku_code,
                    });
                    return (
                      <TableRow key={it.id || `${it.product_id}-${it.unit_price}`}>
                        <TableCell className="text-sm">
                          <div className="flex items-center gap-2">
                            {prodInfo.exists ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setViewOpen(false);
                                    navigate(`/products?search=${encodeURIComponent(prodInfo.name || prodInfo.sku_code || "")}`);
                                  }}
                                  className="font-medium text-left text-primary hover:underline hover:text-primary/80 transition-colors"
                                  title="View product in Products catalog"
                                >
                                  {prodInfo.name}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setViewOpen(false);
                                    navigate(`/inventory?search=${encodeURIComponent(prodInfo.name || prodInfo.sku_code || "")}`);
                                  }}
                                  className="text-[10px] text-muted-foreground hover:text-foreground bg-muted hover:bg-muted/80 px-1.5 py-0.5 rounded transition-colors"
                                  title="View product stock & transactions in Inventory"
                                >
                                  Stock
                                </button>
                              </>
                            ) : prodInfo.hasPreservedName ? (
                              <div className="flex items-center gap-1.5">
                                <span className="font-medium text-foreground">{prodInfo.name}</span>
                                <Badge variant="outline" className="text-[9px] px-1 py-0 text-muted-foreground">
                                  Archived
                                </Badge>
                              </div>
                            ) : (
                              <span className="font-medium text-destructive/90 italic">
                                [Deleted Product]
                              </span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-right text-sm">{it.quantity}</TableCell>
                        <TableCell className="text-sm">
                          <Badge
                            variant="secondary"
                            className="text-[10px]"
                            title={
                              (formatTierLabel(it.price_tier) || "DP").toUpperCase() === "DP"
                                ? "DP: Dealer Price (Wholesale Base Tier)"
                                : undefined
                            }
                          >
                            {formatTierLabel(it.price_tier) || "DP"}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right text-sm">{formatBDT(it.unit_price)}</TableCell>
                        <TableCell className="text-right text-sm font-medium">{formatBDT(it.subtotal)}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
            {(() => {
              const snap = getOrderLedgerBalanceSnapshot(viewing);
              return (
                <div className="space-y-1.5 border-t pt-3 text-sm">
                  {snap.discount > 0 && (
                    <>
                      <div className="flex justify-between text-xs text-muted-foreground">
                        <span>Sub Total (Items)</span>
                        <span>{formatBDT(snap.subtotal)}</span>
                      </div>
                      <div className="flex justify-between text-xs text-muted-foreground">
                        <span>Discount / Adjustment</span>
                        <span>-{formatBDT(snap.discount)}</span>
                      </div>
                    </>
                  )}
                  <div className="flex justify-between font-bold text-base">
                    <span>{t("total")}</span>
                    <span className="text-primary">{formatBDT(snap.currentBill)}</span>
                  </div>
                  {snap.previousBalance < 0 ? (
                    <div className="flex justify-between text-xs font-medium text-emerald-600 dark:text-emerald-400">
                      <span>Less: Previous Advance Deposit</span>
                      <span>-{formatBDT(snap.previousAdvance)}</span>
                    </div>
                  ) : snap.previousBalance > 0 ? (
                    <div className="flex justify-between text-xs font-medium text-amber-600 dark:text-amber-400">
                      <span>Add: Previous Due</span>
                      <span>+{formatBDT(snap.previousDue)}</span>
                    </div>
                  ) : null}
                  {snap.cashPaidOnOrder > 0 && (
                    <div className="flex justify-between text-xs font-medium text-emerald-600 dark:text-emerald-400">
                      <span>Less: Paid on Invoice</span>
                      <span>-{formatBDT(snap.cashPaidOnOrder)}</span>
                    </div>
                  )}
                  {snap.netBalance < 0 ? (
                    <div className="flex justify-between font-bold text-sm border-t border-dashed pt-1.5 text-emerald-600 dark:text-emerald-400">
                      <span>Remaining Advance Credit</span>
                      <span>{formatBDT(snap.remainingAdvance)}</span>
                    </div>
                  ) : (
                    <div className="flex justify-between font-bold text-sm border-t border-dashed pt-1.5 text-amber-600 dark:text-amber-400">
                      <span>Net Payable</span>
                      <span>{formatBDT(snap.netPayable)}</span>
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        )}
      </Dialog>

      {/* Print-only invoice */}
      {viewOpen && viewing && <OrderPrintInvoice order={viewing} />}

      {/* Customer Ledger Statement Modal */}
      <CustomerLedgerModal
        open={ledgerOpen}
        onClose={() => {
          setLedgerOpen(false);
          setSelectedLedgerCustomer(null);
        }}
        customer={selectedLedgerCustomer}
      />

      {/* Confirmation Dialog for Deleting Cancelled Orders with Recorded Payments */}
      <Dialog
        open={Boolean(cancelledOrderToUnlink)}
        onClose={() => setCancelledOrderToUnlink(null)}
        title="Unlink Payment & Delete Cancelled Order"
        size="md"
      >
        {cancelledOrderToUnlink && (
          <div className="space-y-4">
            <p className="text-sm text-foreground leading-relaxed">
              This cancelled order has ৳{formatCurrency(cancelledOrderToUnlink.paidAmount)} in recorded payments. Deleting this order will convert the payment into Customer Advance Balance. Proceed?
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setCancelledOrderToUnlink(null)}
              >
                {t("cancel") || "Cancel"}
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={Boolean(deletingOrderId)}
                onClick={() => {
                  const targetId = cancelledOrderToUnlink.order.id;
                  setCancelledOrderToUnlink(null);
                  handleDeleteOrder(targetId, true);
                }}
              >
                {t("confirm") || "Proceed"}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      {/* Confirmation Dialog for Deleting Orders */}
      <Dialog
        open={Boolean(orderToDelete)}
        onClose={() => setOrderToDelete(null)}
        title={t("confirmDelete") || "Delete Order"}
        size="sm"
      >
        {orderToDelete && (
          <div className="space-y-4">
            <p className="text-sm text-foreground leading-relaxed">
              Are you sure you want to delete Order #{String(orderToDelete.order_number || orderToDelete.id).replace(/^#/, "")}? This action cannot be undone.
            </p>
            <div className="rounded-lg bg-muted/60 border p-3 text-xs space-y-1">
              <p><span className="font-semibold text-foreground">Customer:</span> {orderToDelete.customer?.name ?? (orderToDelete as any).customer_name ?? "—"}</p>
              <p><span className="font-semibold text-foreground">Status:</span> {orderToDelete.status}</p>
              <p><span className="font-semibold text-foreground">Amount:</span> ৳{formatCurrency(orderToDelete.total_amount)}</p>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setOrderToDelete(null)}
              >
                {t("cancel") || "Cancel"}
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={Boolean(deletingOrderId)}
                onClick={() => {
                  const targetId = orderToDelete.id;
                  setOrderToDelete(null);
                  handleDeleteOrder(targetId, true);
                }}
              >
                {t("confirm") || "Confirm"}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}


