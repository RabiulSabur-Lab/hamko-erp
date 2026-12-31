import { useState, useEffect, useMemo, useRef } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Plus, Trash2, ArrowLeft, Loader2, DollarSign, Info, Sparkles, Mic, HelpCircle } from "lucide-react";
import { formatBDT, cn, getDhakaDateKey, getDhakaTodayDateKey, parseDhakaDateTimeToIso } from "@/lib/utils";
import { useRouter } from "@/router";
import { useI18n } from "@/lib/i18n";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
import { SearchableSelect, type SearchableOption } from "@/components/SearchableSelect";
import { SmartOrderAIModal } from "@/components/SmartOrderAIModal";
import { useUsers } from "@/context/UsersContext";
import { toast } from "sonner";
import {
  supabase,
  SUPABASE_TABLE_SELECTS,
  type Customer,
  type Product,
  type Order,
  type Collection,
} from "@/lib/supabase";
import { fetchAllPaginated } from "@/lib/supabaseQuery";
import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  saveOrders,
  saveCollections,
  getOrders,
  getCustomers,
  getProducts,
  getCollections,
  recalculateCustomerLedger,
  applyAuthoritativeCustomerBalance,
  upsertOrderInList,
  r2,
  dispatchGlobalStateUpdate,
  deduplicateCollections,
  getCustomerLedgerDetails,
  getCustomerCurrentBalance,
  getProductReservedStockMap,
  adjustProductStock,
  generateOrderNumber,
  generateCollectionNumber,
  getDeletedIds,
  mergeAndEnrichCustomers,
  reconcileProductsWithRemote,
  isRpcMissingError,
} from "@/utils/localStore";
import { normalizePaymentMethod } from "@/utils/cloudSync";
import {
  sanitizeFormulaInput,
  formatTierLabel,
  normalizeTierKey,
  matchPriceTier,
  firstPositivePrice,
  calculateDefaultPriceTiers,
  DEFAULT_TIER_NAMES,
  filterActiveProducts,
  canonicalizeCategoryName,
} from "@/utils/productUtils";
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

export interface OrderItemRow {
  _rowId?: string;
  product_id: string;
  quantity: number | string;
  price_tier: string;
  is_free?: boolean;
  unit_price: number | string;
  discount: number | string;
  subtotal: number;
}

/**
 * Resolves the Company Purchase Price (Cost) at which M/S Swarna Enterprise buys products from supplier.
 * Purchase cost = product.distributor_price.
 */
export function getProductDistributorPrice(product?: Product | null): number {
  if (!product) return 0;
  return firstPositivePrice(
    (product as any).purchase_cost,
    product.distributor_price,
    (product as any).purchase_price,
    (product as any).cost_price,
  );
}

/**
 * Resolves the DP (Selling Base Rate) for a product (CALC-05 / CALC-17).
 * Uses `firstPositivePrice` so `unit_price: 0` cleanly falls back to `dealer_price` instead of triggering legacy markup columns.
 */
export function getProductUnitPrice(product?: Product | null): number {
  if (!product) return 0;
  return firstPositivePrice(
    product.unit_price,
    (product as any).dp_price,
    (product as any).selling_price,
    product.dealer_price,
    (product as any).price,
  );
}

/**
 * Safely parses and resolves the dynamic price tiers for a product.
 * Returns array of { name: string, price: number }.
 */
export function getProductPriceTiers(product?: any | null): { name: string; price: number }[] {
  if (!product) return [];
  const dpVal = getProductUnitPrice(product);
  let tiers = product?.price_tiers;
  if (typeof tiers === "string") {
    try {
      tiers = JSON.parse(tiers);
    } catch {
      tiers = [];
    }
  }
  if (Array.isArray(tiers) && tiers.length > 0) {
    const resolved = tiers
      .filter((t: any) => t && (t?.name != null || t?.tier_name != null))
      .map((t: any) => {
        const rawPrice = Number(t?.price != null && t?.price !== "" ? t.price : t?.rate);
        const hasChain = t?.tier1 != null || t?.tier2 != null || t?.tier3 != null;
        let price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 0;
        if (price <= 0 && hasChain && dpVal > 0) {
          const t1 = Math.min(100, Math.max(0, Number(t?.tier1) || 0));
          const t2 = Math.min(100, Math.max(0, Number(t?.tier2) || 0));
          const t3 = Math.min(100, Math.max(0, Number(t?.tier3) || 0));
          price = r2(dpVal * (1 - t1 / 100) * (1 - t2 / 100) * (1 - t3 / 100));
        }
        return {
          name: formatTierLabel(String(t?.name ?? t?.tier_name ?? "")).trim(),
          price,
        };
      })
      .filter((t: any) => t.name.length > 0);

    return resolved;
  }
  if (tiers && typeof tiers === "object" && !Array.isArray(tiers)) {
    return Object.entries(tiers).map(([name, price]) => ({
      name: formatTierLabel(String(name)).trim(),
      price: Number(price) || 0,
    }));
  }
  if (dpVal > 0) {
    return calculateDefaultPriceTiers(dpVal).map((t) => ({ name: t.name, price: t.price }));
  }
  // Fallback to legacy columns ONLY when sane (guard against CALC-05 inverted +10%/+12% markups > base dealer_price)
  const legacyBase = firstPositivePrice(product?.dealer_price, product?.unit_price);
  const legacy: { name: string; price: number }[] = [];
  const pushSafeLegacy = (tierName: string, rawVal: any) => {
    const num = Number(rawVal);
    if (!Number.isFinite(num) || num <= 0) return;
    if (legacyBase > 0 && num > legacyBase) {
      // Inverted legacy markup detected: replace with true discounted tier price
      legacy.push({ name: tierName, price: priceForTier(legacyBase, tierName) });
    } else {
      legacy.push({ name: tierName, price: r2(num) });
    }
  };
  pushSafeLegacy("D10", product?.d10_price);
  pushSafeLegacy("B12", product?.b12_price);
  pushSafeLegacy("D12", product?.d12_price);
  pushSafeLegacy("B14", product?.b14_price);
  return legacy;
}

/**
 * Dynamic Customer Tier Rule:
 * Returns the default price tier based on the selected customer type:
 * - Dealer: "D10" (10% discount on top of DP)
 * - Wholesale: "D12" (12% discount on top of DP)
 * - Retailer / other: "DP" (Base DP Rate)
 */
export function getTierForCustomerType(customerType?: string | null): string {
  if (!customerType) return "DP";
  const norm = customerType.toLowerCase().trim();
  if (norm.includes("dealer")) return "D10";
  if (norm.includes("wholesale")) return "D12";
  return "DP";
}

/**
 * Tier Calculation Rule:
 * Dynamic calculation applied directly on top of product.unit_price (DP / Base Rate):
 * - DP: Base selling price (100% of unit_price)
 * - D6: 6% discount (`unit_price * 0.94`)
 * - B8: 6% + 2% cash bonus (`unit_price * 0.94 * 0.98`)
 * - D8: 8% discount (`unit_price * 0.92`)
 * - D10: 10% discount (`unit_price * 0.90`)
 * - B12: 10% + 2% cash bonus (`unit_price * 0.90 * 0.98`)
 * - D12: 12% discount (`unit_price * 0.88`)
 * - B14: 12% + 2% cash bonus (`unit_price * 0.88 * 0.98`)
 */
export function priceForTier(baseDistributorPrice: number, tier: string): number {
  const dp = Math.max(0, Number(baseDistributorPrice) || 0);
  const cleanTier = normalizeTierKey(tier);
  switch (cleanTier) {
    case "D6":
      return r2(dp * 0.94);
    case "B8":
      return r2(dp * 0.94 * 0.98);
    case "D8":
      return r2(dp * 0.92);
    case "B10":
      return r2(dp * 0.92 * 0.98);
    case "D10":
      return r2(dp * 0.9);
    case "B12":
    case "D1B12":
      return r2(dp * 0.9 * 0.98);
    case "D12":
      return r2(dp * 0.88);
    case "B14":
    case "D1B14":
      return r2(dp * 0.88 * 0.98);
    case "DP":
    default:
      return r2(dp);
  }
}

/**
 * Calculates item price given product, price tier, and optional customer type.
 * Default base calculation price is product.unit_price (DP).
 */
export function calculateItemPrice(
  product: Product | null | undefined,
  tier?: string,
  customerType?: string
): number {
  if (!product) return 0;
  const baseDP = getProductUnitPrice(product);
  const activeTier = tier && tier !== "Custom" ? tier : getTierForCustomerType(customerType);
  return priceForTier(baseDP, activeTier);
}


export function OrderCreate() {
  const { navigate } = useRouter();
  const { t, lang } = useI18n();
  const { profile, user } = useAuth();
  const { getUserName } = useUsers();

  const { isSuperAdmin: isAdmin, isManagerOrAdmin } = resolveVerifiedRole(profile, user);

  const [customers, setCustomers] = useState<Customer[]>(() => getCustomers());
  const [products, setProducts] = useState<Product[]>(() =>
    filterActiveProducts(getProducts(), getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS)),
  );
  const [categories, setCategories] = useState<Array<{ id: string; name: string }>>(() =>
    getLocalData<Array<{ id: string; name: string }>>(STORAGE_KEYS.CATEGORIES, []),
  );
  const [saving, setSaving] = useState(false);
  const isSubmittingRef = useRef(false);
  const pendingOrderIdRef = useRef<string | null>(null);

  // Strictly UI-only per-row category filter map (never persisted to Supabase or printed memos)
  const [rowCategoryFilters, setRowCategoryFilters] = useState<Record<string, string>>({});

  // Form State
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(() => getDhakaTodayDateKey());
  const [deliveryDate, setDeliveryDate] = useState("");
  const [status, setStatus] = useState<"Draft" | "Pending" | "Approved" | "Delivered">("Pending");
  const [notes, setNotes] = useState("");
  const [orderDiscount, setOrderDiscount] = useState<number | string>(0);
  const [paymentStatusType, setPaymentStatusType] = useState<"Full Due" | "Full Paid" | "Partial Payment">("Full Due");
  const [paidAmount, setPaidAmount] = useState<number | string>(0);
  const [paymentMethod, setPaymentMethod] = useState("Cash");
  const [aiModalOpen, setAiModalOpen] = useState(false);

  const [items, setItems] = useState<OrderItemRow[]>([
    {
      _rowId: "row-init-1",
      product_id: "",
      quantity: 1,
      price_tier: "DP",
      unit_price: 0,
      discount: 0,
      subtotal: 0,
    },
  ]);

  const fetchVersionRef = useRef(0);
  const [ledgerRevision, setLedgerRevision] = useState(0);

  useEffect(() => {
    let storageTimer: ReturnType<typeof setTimeout> | null = null;
    let realtimeTimer: ReturnType<typeof setTimeout> | null = null;
    let isMounted = true;

    // Live paginated Supabase fetch with stale-fetch guard
    async function fetchLive() {
      const myVersion = ++fetchVersionRef.current;
      try {
        const [cRes, pRes, catRes] = await Promise.all([
          fetchAllPaginated<Customer>(
            (from, to) =>
              supabase
                .from("customers")
                .select(SUPABASE_TABLE_SELECTS.customers)
                .order("name", { ascending: true })
                .range(from, to) as unknown as PromiseLike<{ data: Customer[] | null; error: any }>,
            { label: "OrderCreate customers" }
          ),
          fetchAllPaginated<Product>(
            (from, to) =>
              supabase
                .from("products")
                .select(SUPABASE_TABLE_SELECTS.productsFull)
                .order("name", { ascending: true })
                .range(from, to) as unknown as PromiseLike<{ data: Product[] | null; error: any }>,
            { label: "OrderCreate products" }
          ),
          supabase.from("categories").select("id, name").order("name", { ascending: true }).limit(500),
        ]);
        if (!isMounted || myVersion !== fetchVersionRef.current) return;

        const deletedCatIds = getDeletedIds(STORAGE_KEYS.DELETED_CATEGORIES);
        if (!catRes.error && Array.isArray(catRes.data)) {
          setCategories(
            (catRes.data as Array<{ id: string; name: string }>).filter(
              (cat) => !deletedCatIds.has(String(cat.id)) && !deletedCatIds.has(String(cat.name || "").trim().toLowerCase())
            )
          );
        }

        const deletedCustIds = getDeletedIds(STORAGE_KEYS.DELETED_CUSTOMERS);
        if (!cRes.error && Array.isArray(cRes.data)) {
          setCustomers(
            cRes.data.filter((c) => !deletedCustIds.has(c.id) && c.is_active !== false && c.status !== "Inactive")
          );
        } else if (cRes.error) {
          const fbCust = await fetchAllPaginated<Customer>(
            (from, to) =>
              supabase.from("customers").select("*").order("name", { ascending: true }).range(from, to) as unknown as PromiseLike<{
                data: Customer[] | null;
                error: any;
              }>,
            { label: "OrderCreate customers fallback" }
          );
          if (!fbCust.error && Array.isArray(fbCust.data) && isMounted && myVersion === fetchVersionRef.current) {
            setCustomers(
              fbCust.data.filter((c) => !deletedCustIds.has(c.id) && c.is_active !== false && c.status !== "Inactive")
            );
          }
        }

        const deletedProdIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
        if (!pRes.error && Array.isArray(pRes.data)) {
          setProducts(filterActiveProducts(pRes.data, deletedProdIds));
        } else if (pRes.error) {
          const fbProd = await fetchAllPaginated<Product>(
            (from, to) =>
              supabase.from("products").select("*").order("name", { ascending: true }).range(from, to) as unknown as PromiseLike<{
                data: Product[] | null;
                error: any;
              }>,
            { label: "OrderCreate products fallback" }
          );
          if (!fbProd.error && Array.isArray(fbProd.data) && isMounted && myVersion === fetchVersionRef.current) {
            setProducts(filterActiveProducts(fbProd.data, deletedProdIds));
          }
        }
      } catch (err) {
        console.warn("OrderCreate live fetch notice:", err);
      }
    }
    void fetchLive();

    const scheduleRealtimeFetch = () => {
      if (realtimeTimer) clearTimeout(realtimeTimer);
      realtimeTimer = setTimeout(() => {
        if (isMounted) void fetchLive();
      }, 450);
    };

    let orderCreateChannel: any = null;
    try {
      if (supabase?.channel) {
        orderCreateChannel = supabase
          .channel(`order-create-realtime-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`)
          .on("postgres_changes", { event: "*", schema: "public", table: "customers" }, scheduleRealtimeFetch)
          .on("postgres_changes", { event: "*", schema: "public", table: "products" }, scheduleRealtimeFetch)
          .on("postgres_changes", { event: "*", schema: "public", table: "categories" }, scheduleRealtimeFetch)
          .subscribe();
      }
    } catch (e) {
      console.warn("OrderCreate realtime setup notice:", e);
    }

    const handleLocalCatalogSync = (e: Event) => {
      if (storageTimer) clearTimeout(storageTimer);
      storageTimer = setTimeout(() => {
        if (!isMounted) return;
        setLedgerRevision((r) => r + 1);
        const detailKey = (e as CustomEvent)?.detail?.key;
        if (
          !detailKey ||
          detailKey === STORAGE_KEYS.PRODUCTS ||
          detailKey === STORAGE_KEYS.DELETED_PRODUCTS ||
          detailKey === STORAGE_KEYS.CATEGORIES
        ) {
          const deletedProdIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
          setProducts(filterActiveProducts(getProducts(), deletedProdIds));
          setCategories(getLocalData<Array<{ id: string; name: string }>>(STORAGE_KEYS.CATEGORIES, []));
        }
      }, 400);
    };
    window.addEventListener("sales_erp_storage_update", handleLocalCatalogSync);
    window.addEventListener("customer_ledger_updated", handleLocalCatalogSync);
    window.addEventListener("storage", handleLocalCatalogSync);

    return () => {
      isMounted = false;
      if (storageTimer) clearTimeout(storageTimer);
      if (realtimeTimer) clearTimeout(realtimeTimer);
      window.removeEventListener("sales_erp_storage_update", handleLocalCatalogSync);
      window.removeEventListener("customer_ledger_updated", handleLocalCatalogSync);
      window.removeEventListener("storage", handleLocalCatalogSync);
      try {
        if (orderCreateChannel && supabase?.removeChannel) {
          supabase.removeChannel(orderCreateChannel);
        }
      } catch (e) {}
    };
  }, []);

  const productsMap = useMemo(() => {
    const map = new Map<string, Product>();
    (products || []).forEach((p) => {
      if (p && p.id) map.set(p.id, p);
    });
    return map;
  }, [products]);

  const selectedCustomer = useMemo(() => {
    return (customers || []).find((c) => c?.id === customerId);
  }, [customers, customerId]);

  // Fetch customer's live signed running balance from unified master ledger helper
  const customerBalance = useMemo(() => {
    if (!selectedCustomer) return null;
    return getCustomerCurrentBalance(selectedCustomer);
  }, [selectedCustomer, ledgerRevision]);

  const availableAdvance = customerBalance?.advanceDeposit ?? 0;
  const previousDueBalance = customerBalance?.currentDue ?? 0;
  const signedPreviousBalance = customerBalance?.balance ?? 0;

  const [useAdvance, setUseAdvance] = useState(true);
  const userToggledAdvanceRef = useRef(false);

  // Automatically enable useAdvance when customer changes and has advance balance (unless explicitly disabled by user)
  useEffect(() => {
    userToggledAdvanceRef.current = false;
  }, [customerId]);

  useEffect(() => {
    if (availableAdvance > 0 && !userToggledAdvanceRef.current) {
      setUseAdvance(true);
    }
  }, [customerId, availableAdvance]);

  const customerDefaultTier = useMemo(() => {
    return getTierForCustomerType(selectedCustomer?.customer_type);
  }, [selectedCustomer]);

  // Searchable Customer options (inactive customers filtered out)
  const customerOptions: SearchableOption[] = useMemo(() => {
    return (customers || [])
      .filter((c) => {
        if (!c || !c.id) return false;
        // Exclude customers explicitly marked Inactive
        if (c.status === "Inactive") return false;
        if (c.is_active === false) return false;
        // Keep active or legacy records where status is undefined/null and is_active is not false
        if (c.status && c.status !== "Active") return false;
        return true;
      })
      .sort((a, b) => (a?.outlet_name || a?.name || "").localeCompare(b?.outlet_name || b?.name || ""))
      .map((c) => {
        const baseName = (c?.outlet_name || c?.name || "Customer").trim();
        const areaText = (c?.area || c?.city || (c?.territory as any)?.name || "").trim();
        const partyCode = (c?.party_code || (c as any)?.partyCode || "").trim();
        const phone = (c?.phone || "").trim();
        const details = [partyCode, areaText || phone].filter(Boolean).join(" - ");
        const label = details ? `${baseName} (${details})` : baseName;
        const sublabelParts = [partyCode, areaText, phone].filter(Boolean);
        return {
          value: c.id,
          label,
          sublabel: sublabelParts.length > 0 ? sublabelParts.join(" · ") : undefined,
          badge: c?.customer_type,
          keywords: [partyCode, phone, partyCode.replace(/[-_\s]/g, "")].filter(Boolean) as string[],
        };
      });
  }, [customers]);

  // Category lookup map derived from categories table + embedded product.category
  const categoryNameById = useMemo(() => {
    const map = new Map<string, string>();
    (categories || []).forEach((c) => {
      if (c?.id && c?.name) map.set(String(c.id), String(c.name).trim());
    });
    (products || []).forEach((p) => {
      const cid = p?.category_id ? String(p.category_id) : (p?.category && typeof p.category === "object" && (p.category as any).id ? String((p.category as any).id) : "");
      const cname = p?.category && typeof p.category === "object" && p.category.name ? String(p.category.name).trim() : "";
      if (cid && cname && !map.has(cid)) map.set(cid, cname);
    });
    return map;
  }, [categories, products]);

  const resolveProductCategoryKey = (p?: Product | null): { id: string; name: string } => {
    if (!p) return { id: "", name: "" };
    const cid =
      (p.category_id && typeof p.category_id === "string" ? p.category_id : "") ||
      (p.category && typeof p.category === "object" && (p.category as any).id ? String((p.category as any).id) : "");
    const rawName =
      (p.category && typeof p.category === "object" && p.category.name ? String(p.category.name).trim() : "") ||
      (typeof (p as any)?.category === "string" ? String((p as any).category).trim() : "") ||
      (cid ? categoryNameById.get(cid) || "" : "");
    const canonicalName = canonicalizeCategoryName(rawName);
    if (canonicalName) return { id: `cat::${canonicalName.toLowerCase()}`, name: canonicalName };
    if (cid) return { id: cid, name: rawName };
    return { id: "", name: "" };
  };

  const activeCleanProducts = useMemo(() => {
    const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
    return filterActiveProducts(products || [], deletedIds).filter(
      (p) => !String(p.name || "").startsWith("="),
    );
  }, [products]);

  const categoryFilterOptions = useMemo(() => {
    const grouped = new Map<string, { id: string; name: string; productCount: number }>();
    activeCleanProducts.forEach((p) => {
      const { id, name } = resolveProductCategoryKey(p);
      if (!id || !name) return;
      const existing = grouped.get(id);
      if (existing) {
        existing.productCount += 1;
      } else {
        grouped.set(id, { id, name, productCount: 1 });
      }
    });
    return Array.from(grouped.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [activeCleanProducts, categoryNameById]);

  // Searchable Product options sorted cleanly with category metadata for fast per-row filtering
  const sortedProductsWithCategory = useMemo(() => {
    return [...activeCleanProducts]
      .map((p) => {
        const cat = resolveProductCategoryKey(p);
        const cleanName = sanitizeFormulaInput(p?.name || "");
        const cleanSku = sanitizeFormulaInput(p?.sku_code || "");
        return {
          product: p,
          catId: cat.id,
          catName: cat.name,
          cleanName,
          cleanSku,
          stock: p?.stock_quantity ?? 0,
        };
      })
      .sort((a, b) => a.cleanName.localeCompare(b.cleanName));
  }, [activeCleanProducts, categoryNameById]);

  const getProductOptionsForCategory = (selectedCatId: string): SearchableOption[] => {
    const list = selectedCatId
      ? sortedProductsWithCategory.filter((entry) => entry.catId === selectedCatId)
      : sortedProductsWithCategory;

    return list.map((entry) => ({
      value: entry.product.id,
      label: selectedCatId
        ? entry.cleanName
        : entry.catName
        ? `[${entry.catName}] ${entry.cleanName}`
        : entry.cleanName,
      sublabel: `${entry.cleanSku} · Stock: ${entry.stock}`,
    }));
  };

  // When customer changes, update non-customized item price tiers according to customer type
  const handleCustomerChange = (newCustId: string) => {
    setCustomerId(newCustId);
    const targetCust = (customers || []).find((c) => c?.id === newCustId);
    const defaultTier = getTierForCustomerType(targetCust?.customer_type);

    setItems((prev) =>
      (prev || []).map((it) => {
        if (!it?.product_id) {
          return {
            ...it,
            price_tier: defaultTier,
            unit_price: 0,
            discount: 0,
            subtotal: 0,
          };
        }
        if (it.price_tier === "Custom" || it.price_tier === "Free" || it.is_free) return it;
        const prod = productsMap.get(it.product_id) || (products || []).find((p) => p?.id === it.product_id);
        if (!prod) {
          return {
            ...it,
            price_tier: defaultTier,
            unit_price: 0,
            discount: 0,
            subtotal: 0,
          };
        }

        const baseDP = getProductUnitPrice(prod);
        const dynamicTiers = getProductPriceTiers(prod) || [];

        let newUnitPrice = 0;
        let appliedTier = defaultTier;

        if (normalizeTierKey(defaultTier) === "DP") {
          appliedTier = "DP";
          newUnitPrice = baseDP;
        } else if (dynamicTiers.length > 0) {
          const matched = matchPriceTier(dynamicTiers, defaultTier);
          if (matched) {
            appliedTier = formatTierLabel(matched.name);
            newUnitPrice = Number(matched.price) || priceForTier(baseDP, defaultTier);
          } else {
            appliedTier = defaultTier;
            newUnitPrice = priceForTier(baseDP, defaultTier);
          }
        } else {
          newUnitPrice = priceForTier(baseDP, defaultTier);
        }

        const qty = Number(it.quantity) || 1;
        const disc = Number(it.discount) || 0;
        return {
          ...it,
          price_tier: appliedTier,
          unit_price: newUnitPrice,
          subtotal: Math.max(0, r2((newUnitPrice - disc) * qty)),
        };
      })
    );
  };

  const addItem = () => {
    setItems((prev) => [
      ...prev,
      {
        _rowId: `row-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        product_id: "",
        quantity: 1,
        price_tier: formatTierLabel(customerDefaultTier) || "DP",
        unit_price: 0,
        discount: 0,
        subtotal: 0,
      },
    ]);
  };

  const handleApplyAiItems = (parsedItems: Array<{ productId: string; qty: number; tier?: string }>) => {
    if (!parsedItems || parsedItems.length === 0) return;

    setItems((prev) => {
      // If previous items only contained a single empty row, replace it; otherwise append
      const existingValid = (prev || []).filter((it) => it?.product_id && it.product_id.trim() !== "");
      const newRows: OrderItemRow[] = parsedItems.map((item, i) => {
        const prod = productsMap.get(item.productId) || (products || []).find((p) => String(p?.id) === String(item.productId));
        const baseDP = prod ? getProductUnitPrice(prod) : 0;
        const dynamicTiers = prod ? getProductPriceTiers(prod) : [];
        const appliedTier = item.tier || formatTierLabel(customerDefaultTier) || "DP";

        let unitPrice = baseDP;
        if (normalizeTierKey(appliedTier) === "DP") {
          unitPrice = baseDP;
        } else if (dynamicTiers.length > 0) {
          const matched = matchPriceTier(dynamicTiers, appliedTier);
          if (matched) {
            unitPrice = Number(matched.price) || priceForTier(baseDP, appliedTier);
          } else {
            unitPrice = priceForTier(baseDP, appliedTier);
          }
        } else {
          unitPrice = priceForTier(baseDP, appliedTier);
        }

        const qty = Math.max(1, Number(item.qty) || 1);
        return {
          _rowId: `row-ai-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`,
          product_id: item.productId,
          quantity: qty,
          price_tier: appliedTier,
          unit_price: unitPrice,
          discount: 0,
          subtotal: Math.max(0, r2(unitPrice * qty)),
        };
      });

      return [...existingValid, ...newRows];
    });
  };

  const removeItem = (index: number) => {
    const targetRow = items[index];
    const rowKey = targetRow?._rowId || `item-${index}`;
    setRowCategoryFilters((prev) => {
      if (!(rowKey in prev)) return prev;
      const next = { ...prev };
      delete next[rowKey];
      return next;
    });
    setItems((prev) => (prev || []).filter((_, i) => i !== index));
  };

  // UI-only per-row Category filter handler (does NOT modify DB schema or printed memo)
  const handleRowCategoryChange = (index: number, rowKey: string, nextCatId: string) => {
    setRowCategoryFilters((prev) => ({
      ...prev,
      [rowKey]: nextCatId,
    }));
    if (!nextCatId) return;
    const currentItem = items[index];
    if (currentItem?.product_id) {
      const selectedProd =
        productsMap.get(currentItem.product_id) ||
        (products || []).find((p) => p?.id === currentItem.product_id);
      const prodCat = resolveProductCategoryKey(selectedProd);
      if (prodCat.id !== nextCatId) {
        updateItem(index, "product_id", "");
      }
    }
  };

  const updateItem = (index: number, field: keyof OrderItemRow, value: any) => {
    setItems((prev) => {
      const next = [...(prev || [])];
      if (!next[index]) return prev;
      const current = { ...next[index] };

      if (field === "product_id") {
        current.product_id = value;
        const prod = productsMap.get(value) || (products || []).find((p) => p?.id === value);
        if (prod) {
          const baseDP = getProductUnitPrice(prod);
          const dynamicTiers = getProductPriceTiers(prod) || [];

          const targetTierName = formatTierLabel(current.price_tier || customerDefaultTier);
          const targetKey = normalizeTierKey(targetTierName);
          if (current.is_free || targetKey === "FREE" || targetKey === "BONUS") {
            current.price_tier = "Free";
            current.is_free = true;
            current.unit_price = 0;
            current.discount = 0;
          } else if (current.price_tier === "Custom" && current.unit_price) {
            // keep custom override
          } else if (targetKey === "DP" || !targetKey) {
            current.price_tier = "DP";
            current.unit_price = baseDP;
          } else if (dynamicTiers.length > 0) {
            const matchedTier = matchPriceTier(dynamicTiers, targetTierName);
            if (matchedTier) {
              current.price_tier = formatTierLabel(matchedTier.name);
              current.unit_price = Number(matchedTier.price) || priceForTier(baseDP, targetTierName);
            } else {
              current.price_tier = targetTierName;
              current.unit_price = priceForTier(baseDP, targetTierName);
            }
          } else {
            current.price_tier = targetTierName;
            current.unit_price = priceForTier(baseDP, targetTierName);
          }
        } else {
          current.unit_price = 0;
          current.discount = 0;
          current.subtotal = 0;
        }
      } else if (field === "price_tier") {
        const cleanVal = formatTierLabel(value) || value;
        const isFreeSelected = normalizeTierKey(cleanVal) === "FREE" || normalizeTierKey(cleanVal) === "BONUS";
        current.price_tier = isFreeSelected ? "Free" : cleanVal;
        current.is_free = isFreeSelected;
        if (isFreeSelected) {
          current.unit_price = 0;
          current.discount = 0;
          current.subtotal = 0;
        } else if (!current.product_id) {
          current.unit_price = 0;
          current.subtotal = 0;
        } else {
          const prod = productsMap.get(current.product_id) || (products || []).find((p) => p?.id === current.product_id);
          if (prod) {
            const dynamicTiers = getProductPriceTiers(prod) || [];
            const matchedCustom = matchPriceTier(dynamicTiers, cleanVal) || matchPriceTier(dynamicTiers, value);

            if (normalizeTierKey(cleanVal) === "DP" || normalizeTierKey(value) === "DP") {
              current.price_tier = "DP";
              current.unit_price = getProductUnitPrice(prod);
            } else if (matchedCustom) {
              current.price_tier = formatTierLabel(matchedCustom.name);
              current.unit_price = Number(matchedCustom.price) || priceForTier(getProductUnitPrice(prod), cleanVal);
            } else if (cleanVal !== "Custom" && value !== "Custom") {
              const baseDP = getProductUnitPrice(prod);
              current.unit_price = priceForTier(baseDP, cleanVal);
            }
          }
        }
      } else if (field === "unit_price") {
        current.unit_price = value;
        const numP = Number(value);
        if (Number.isFinite(numP) && numP === 0) {
          current.price_tier = "Free";
          current.is_free = true;
          current.discount = 0;
        } else {
          current.price_tier = "Custom";
          current.is_free = false;
        }
      } else if (field === "quantity") {
        current.quantity = value;
      } else if (field === "discount") {
        current.discount = current.is_free ? 0 : value;
      }

      // Dynamically calculate line item subtotal: (Unit Price - Discount) * Quantity (0 for Free/Bonus)
      if (!current.product_id) {
        current.unit_price = 0;
        current.subtotal = 0;
      } else if (current.is_free || String(current.price_tier || "").toLowerCase() === "free") {
        current.unit_price = 0;
        current.discount = 0;
        current.subtotal = 0;
      } else {
        const qty = Math.max(0, Number(current.quantity) || 0);
        const uPrice = Math.max(0, Number(current.unit_price) || 0);
        const lineDisc = Math.min(uPrice, Math.max(0, Number(current.discount) || 0));
        current.subtotal = Math.max(0, r2((uPrice - lineDisc) * qty));
      }

      next[index] = current;
      return next;
    });
  };

  // Calculations (BUG-012: Explicit numeric coercions to prevent NaN / string concatenations)
  const subtotal = useMemo(() => {
    return r2(items.reduce((sum, it) => sum + (Number(it.subtotal) || 0), 0));
  }, [items]);

  const total = useMemo(() => {
    const disc = Math.max(0, Number(orderDiscount) || 0);
    return Math.max(0, r2((Number(subtotal) || 0) - disc));
  }, [subtotal, orderDiscount]);

  // Advance balance applied to reduce due (CALC-19: never apply advance credit to unconfirmed Draft/Cancelled orders)
  const appliedAdvance = useMemo(() => {
    if (String(status) === "Draft" || String(status) === "Cancelled") return 0;
    if (!useAdvance || (Number(availableAdvance) || 0) <= 0) return 0;
    const tot = Number(total) || 0;
    const adv = Number(availableAdvance) || 0;
    return r2(Math.min(tot, adv));
  }, [status, useAdvance, availableAdvance, total]);

  const remainingAfterAdvance = useMemo(() => {
    const tot = Number(total) || 0;
    const appAdv = Number(appliedAdvance) || 0;
    return Math.max(0, r2(tot - appAdv));
  }, [total, appliedAdvance]);

  const { calculatedPaid, calculatedDue, additionalCashPaid } = useMemo(() => {
    const tot = Number(total) || 0;
    const remAdv = Number(remainingAfterAdvance) || 0;
    const appAdv = Number(appliedAdvance) || 0;

    if (tot <= 0) {
      return { calculatedPaid: 0, calculatedDue: 0, additionalCashPaid: 0 };
    }

    if (paymentStatusType === "Full Paid") {
      const addPaid = remAdv;
      return {
        calculatedPaid: tot,
        calculatedDue: 0,
        additionalCashPaid: addPaid,
      };
    }

    if (paymentStatusType === "Full Due") {
      return {
        calculatedPaid: appAdv,
        calculatedDue: remAdv,
        additionalCashPaid: 0,
      };
    }

    // Partial Payment: user specifies additional cash paid on top of advance
    const numPaid = Math.max(0, Number(paidAmount) || 0);
    const cappedAdditional = Math.min(remAdv, numPaid);
    const totalPaid = r2(appAdv + cappedAdditional);
    const due = Math.max(0, r2(remAdv - cappedAdditional));
    return {
      calculatedPaid: totalPaid,
      calculatedDue: due,
      additionalCashPaid: cappedAdditional,
    };
  }, [paymentStatusType, paidAmount, total, appliedAdvance, remainingAfterAdvance]);

  async function handleSaveOrder() {
    if (isSubmittingRef.current || saving) return;
    if (!customerId) {
      toast.error("Please select a customer");
      return;
    }

    if (orderDate && isNaN(Date.parse(orderDate))) {
      toast.error("Please select a valid order date");
      return;
    }

    const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
    const validItems = items.filter(
      (it) => it.product_id && !deletedIds.has(it.product_id) && activeCleanProducts.some((p) => p.id === it.product_id)
    );
    if (validItems.length === 0) {
      toast.error("Please add at least one valid active product");
      return;
    }

    // Strict input validation (CRUD-05 / ORD-08): reject <= 0 or NaN quantities & negative/excessive discounts
    for (const it of validItems) {
      const rawQty = Number(it.quantity);
      const isFreeLine = Boolean(it.is_free || String(it.price_tier || "").trim().toLowerCase() === "free");
      const uPrice = isFreeLine ? 0 : Number(it.unit_price);
      const disc = isFreeLine ? 0 : Number(it.discount || 0);
      if (!Number.isFinite(rawQty) || rawQty <= 0) {
        toast.error("Every line item must have a quantity greater than 0");
        return;
      }
      if (!Number.isFinite(uPrice) || uPrice < 0) {
        toast.error("Unit price cannot be negative");
        return;
      }
      if (!Number.isFinite(disc) || disc < 0 || disc > uPrice) {
        toast.error("Line discount must be between 0 and the unit price");
        return;
      }
    }

    if (!pendingOrderIdRef.current) {
      pendingOrderIdRef.current = generateUuid();
    }
    const orderId = pendingOrderIdRef.current;
    const nowIso = new Date().toISOString();

    // 1. Build sanitized line items FIRST so header totals & stock validation use the exact clamped values (CALC-16 / ORD-07)
    const sanitizedItems = validItems.map((it) => {
      const qty = Math.round(Number(it.quantity));
      const isFreeLine = Boolean(
        it.is_free ||
        String(it.price_tier || "").trim().toLowerCase() === "free" ||
        Number(it.unit_price || 0) === 0
      );
      const uPrice = isFreeLine ? 0 : Math.max(0, r2(Number(it.unit_price) || 0));
      const disc = isFreeLine ? 0 : Math.min(uPrice, Math.max(0, r2(Number(it.discount) || 0)));
      const prod = products.find((p) => p.id === it.product_id);
      const prodCost = prod
        ? Math.max(0, r2(Number((prod as any).purchase_cost || prod.distributor_price || 0)))
        : 0;
      return {
        id: generateUuid(),
        order_id: orderId,
        product_id: it.product_id,
        product_name: prod?.name || null,
        sku_code: prod?.sku_code || null,
        purchase_cost: prodCost > 0 ? prodCost : null,
        quantity: qty,
        unit_price: uPrice,
        discount: disc,
        subtotal: isFreeLine ? 0 : Math.max(0, r2((uPrice - disc) * qty)),
        price_tier: isFreeLine ? "Free" : (it.price_tier || "DP"),
        is_free: isFreeLine,
        created_at: nowIso,
        product: prod,
      };
    });

    const finalSubtotal = r2(sanitizedItems.reduce((sum, it) => sum + it.subtotal, 0));
    const rawOrderDiscount = Number(orderDiscount || 0);
    if (!Number.isFinite(rawOrderDiscount) || rawOrderDiscount < 0 || rawOrderDiscount > finalSubtotal) {
      toast.error("Order discount must be between 0 and the order subtotal");
      return;
    }
    const finalDiscount = Math.max(0, r2(rawOrderDiscount));
    const finalTotal = Math.max(0, r2(finalSubtotal - finalDiscount));

    // Evaluate Draft-to-Pending promotion BEFORE stock validation (CALC-01)
    const tentativeAdv =
      String(status) === "Draft" || String(status) === "Cancelled" || !useAdvance || (Number(availableAdvance) || 0) <= 0
        ? 0
        : r2(Math.min(finalTotal, Number(availableAdvance) || 0));
    const tentativeRemAfterAdv = Math.max(0, r2(finalTotal - tentativeAdv));
    const tentativeAdditionalCash =
      finalTotal <= 0
        ? 0
        : paymentStatusType === "Full Paid"
        ? tentativeRemAfterAdv
        : paymentStatusType === "Full Due"
        ? 0
        : Math.min(tentativeRemAfterAdv, Math.max(0, r2(Number(paidAmount) || 0)));

    const isDraftWithPayment = status === "Draft" && tentativeAdditionalCash > 0;
    const finalOrderStatus = isDraftWithPayment ? "Pending" : status;

    const finalAppliedAdvance =
      String(finalOrderStatus) === "Draft" || String(finalOrderStatus) === "Cancelled" || !useAdvance || (Number(availableAdvance) || 0) <= 0
        ? 0
        : r2(Math.min(finalTotal, Number(availableAdvance) || 0));
    const finalRemAfterAdv = Math.max(0, r2(finalTotal - finalAppliedAdvance));
    let finalAdditionalCash = 0;
    let finalPaid = 0;
    let finalDue = 0;
    if (finalTotal > 0) {
      if (paymentStatusType === "Full Paid") {
        finalAdditionalCash = finalRemAfterAdv;
        finalPaid = finalTotal;
        finalDue = 0;
      } else if (paymentStatusType === "Full Due") {
        finalAdditionalCash = 0;
        finalPaid = finalAppliedAdvance;
        finalDue = finalRemAfterAdv;
      } else {
        finalAdditionalCash = Math.min(finalRemAfterAdv, Math.max(0, r2(Number(paidAmount) || 0)));
        finalPaid = r2(finalAppliedAdvance + finalAdditionalCash);
        finalDue = Math.max(0, r2(finalRemAfterAdv - finalAdditionalCash));
      }
    }

    // 2. Aggregated real-time stock validation accounting for existing Pending/Approved reserved stock (CALC-01 / ORD-05 / ORD-07)
    let allowNegativeStock = false;
    if (["Pending", "Approved", "Delivered"].includes(finalOrderStatus)) {
      const freshProducts = getProducts().length > 0 ? getProducts() : products;
      const productQuantities = new Map<string, number>();
      for (const it of sanitizedItems) {
        productQuantities.set(it.product_id, (productQuantities.get(it.product_id) || 0) + it.quantity);
      }

      const reservedMap = getProductReservedStockMap(getOrders());
      const shortfalls: string[] = [];
      for (const [prodId, totalRequested] of productQuantities.entries()) {
        const prod = freshProducts.find((p) => p.id === prodId) || products.find((p) => p.id === prodId);
        const prodName = prod?.name || "Product";
        const baseStock = Math.max(0, Number(prod?.stock_quantity ?? (prod as any)?.stock ?? 0));
        const reservedByOthers = reservedMap.get(String(prodId)) || 0;
        const availableStock = Math.max(0, baseStock - reservedByOthers);

        if (availableStock <= 0 || totalRequested > availableStock) {
          shortfalls.push(
            `${prodName} (need ${totalRequested}, available ${availableStock}${
              reservedByOthers > 0 ? `, ${reservedByOthers} reserved` : ""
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

    isSubmittingRef.current = true;
    setSaving(true);
    try {
      const orderNumber = generateOrderNumber();

      let formattedDeliveryDate: string | null = null;
      if (deliveryDate) {
        const dStr = String(deliveryDate).trim();
        const m = dStr.match(/^(\d{4}-\d{2}-\d{2})/);
        if (m) formattedDeliveryDate = m[1];
      }

      const finalDbPaymentStatus: "Paid" | "Partial" | "Unpaid" =
        paymentStatusType === "Full Paid" || (finalDue <= 0 && finalTotal > 0)
          ? "Paid"
          : finalPaid > 0
          ? "Partial"
          : "Unpaid";

      const currentUserId = (isValidUuid(profile?.id) ? profile?.id : null) || (isValidUuid(user?.id) ? user?.id : null);
      const currentUserName = getUserName(profile?.id || user?.id, "Sales Officer");

      if (isDraftWithPayment) {
        toast.info("Advance cash received: Order promoted from Draft to Pending to maintain symmetric ledger balance.");
      }

      const normalizedOrderIso = orderDate ? parseDhakaDateTimeToIso(orderDate) : nowIso;

      const newOrderRecord: Order & { items?: any[] } = {
        id: orderId,
        order_number: orderNumber,
        customer_id: customerId,
        sales_rep_id: currentUserId || null,
        sales_rep_name: currentUserName,
        created_by_name: currentUserName,
        sales_rep: profile ? ({ id: profile.id, full_name: profile.full_name, email: profile.email } as any) : undefined,
        order_date: normalizedOrderIso,
        delivery_date: formattedDeliveryDate,
        status: finalOrderStatus as any,
        subtotal: finalSubtotal,
        discount: finalDiscount,
        total_amount: finalTotal,
        due_amount: finalDue,
        dueAmount: finalDue,
        paid_amount: finalPaid,
        paidAmount: finalPaid,
        payment_status: finalDbPaymentStatus,
        paymentStatus: paymentStatusType,
        payment_method: paymentMethod,
        notes: sanitizeFormulaInput(notes) || null,
        created_at: nowIso,
        updated_at: nowIso,
        customer: selectedCustomer,
        order_items: sanitizedItems,
        items: Array.from(sanitizedItems),
        advance_applied: finalAppliedAdvance,
        additional_paid: finalAdditionalCash,
      };

      // 1. Atomic Postgres Transaction via `create_order_with_items` RPC (order + items + stock + upfront collection + customer ledger)
      let persistedOrderId = orderId;
      let persistedColId = generateUuid();
      const colNumber = generateCollectionNumber(getCollections());
      const colCreatedIso = new Date(Date.now() + 1000).toISOString();
      let atomicRpcSucceeded = false;

      const cleanOrderPayload = sanitizeOrderPayload({
        id: orderId,
        order_number: orderNumber,
        customer_id: customerId,
        sales_rep_id: currentUserId,
        order_date: normalizedOrderIso,
        delivery_date: formattedDeliveryDate,
        status: finalOrderStatus,
        subtotal: finalSubtotal,
        discount: finalDiscount,
        total_amount: finalTotal,
        due_amount: finalDue,
        paid_amount: finalPaid,
        payment_status: finalDbPaymentStatus,
        notes: newOrderRecord.notes,
        created_at: nowIso,
      }, true);

      const cleanItemsPayload = sanitizedItems.map((it) =>
        sanitizeOrderItemPayload({
          id: it.id,
          order_id: orderId,
          product_id: it.product_id,
          product_name: it.product_name || it.product?.name || null,
          sku_code: it.sku_code || it.product?.sku_code || null,
          purchase_cost: it.purchase_cost ?? null,
          quantity: it.quantity,
          unit_price: it.unit_price,
          discount: it.discount,
          subtotal: it.subtotal,
          price_tier: it.price_tier || "DP",
        }, true),
      );

      const orderDateKey = getDhakaDateKey(normalizedOrderIso) || getDhakaTodayDateKey();
      const rpcCollectionArg = finalAdditionalCash > 0
        ? {
            collection_number: colNumber,
            amount: finalAdditionalCash,
            payment_method: normalizePaymentMethod(paymentMethod || "Cash"),
            collection_date: orderDateKey,
            notes: `Payment for order ${orderNumber} (${paymentStatusType})`,
          }
        : null;

      let collectionPersisted = false;
      let rpcAuthoritativeSignedDue: number | null = null;
      const { data: rpcOrderData, error: rpcOrderErr } = await supabase.rpc("create_order_with_items", {
        p_order: {
          ...cleanOrderPayload,
          order_date: orderDateKey,
          allow_negative_stock: allowNegativeStock,
        },
        p_items: cleanItemsPayload.map((it, i) => ({
          ...it,
          is_free: Boolean(sanitizedItems[i]?.is_free),
        })),
        p_collection: rpcCollectionArg,
      });

      if (!rpcOrderErr && rpcOrderData?.order?.id) {
        atomicRpcSucceeded = true;
        const dbOrd = rpcOrderData.order;
        persistedOrderId = String(dbOrd.id);
        newOrderRecord.id = persistedOrderId;
        newOrderRecord.order_number = dbOrd.order_number || newOrderRecord.order_number;
        newOrderRecord.order_date = dbOrd.order_date || newOrderRecord.order_date;
        newOrderRecord.delivery_date = dbOrd.delivery_date ?? newOrderRecord.delivery_date;
        newOrderRecord.status = (dbOrd.status || newOrderRecord.status) as any;
        newOrderRecord.subtotal = r2(Number(dbOrd.subtotal ?? newOrderRecord.subtotal));
        newOrderRecord.discount = r2(Number(dbOrd.discount ?? newOrderRecord.discount));
        newOrderRecord.total_amount = r2(Number(dbOrd.total_amount ?? newOrderRecord.total_amount));
        newOrderRecord.paid_amount = r2(Number(dbOrd.paid_amount ?? newOrderRecord.paid_amount));
        newOrderRecord.paidAmount = newOrderRecord.paid_amount;
        newOrderRecord.due_amount = r2(Number(dbOrd.due_amount ?? newOrderRecord.due_amount));
        newOrderRecord.dueAmount = newOrderRecord.due_amount;
        newOrderRecord.payment_status = dbOrd.payment_status || newOrderRecord.payment_status;
        newOrderRecord.updated_at = dbOrd.updated_at || newOrderRecord.updated_at;
        newOrderRecord.order_items = sanitizedItems.map((it) => ({ ...it, order_id: persistedOrderId }));
        newOrderRecord.items = Array.from(newOrderRecord.order_items);
        if (rpcOrderData?.customer_signed_due != null) {
          rpcAuthoritativeSignedDue = Number(rpcOrderData.customer_signed_due);
        }
        if (rpcOrderData?.collection?.id) {
          persistedColId = String(rpcOrderData.collection.id);
          collectionPersisted = true;
        } else if (finalAdditionalCash > 0) {
          collectionPersisted = true;
        }
      } else if (rpcOrderErr && !isRpcMissingError(rpcOrderErr)) {
        // NEVER fall back on network/timeout/permission errors (prevents duplicate orders!)
        toast.error(`Server order creation failed: ${rpcOrderErr.message}`);
        return;
      }

      if (!atomicRpcSucceeded) {
        const { error: ordErr } = await supabase.from("orders").insert(cleanOrderPayload);

        if (ordErr) {
          toast.error(`Server order creation failed: ${ordErr.message}`);
          return;
        }

        let { error: itemsErr } = await supabase.from("order_items").insert(cleanItemsPayload);
        if (
          itemsErr &&
          (itemsErr.code === "PGRST204" ||
            String(itemsErr.message || "").includes("product_name") ||
            String(itemsErr.message || "").includes("sku_code") ||
            String(itemsErr.message || "").includes("purchase_cost"))
        ) {
          const legacyItemsPayload = cleanItemsPayload.map(
            ({ product_name: _pn, sku_code: _sk, purchase_cost: _pc, ...rest }) => rest
          );
          const retryRes = await supabase.from("order_items").insert(legacyItemsPayload);
          itemsErr = retryRes.error;
        }
        if (itemsErr) {
          // Roll back orphaned header best-effort if items insert fails in fallback path
          await supabase.from("orders").delete().eq("id", orderId);
          toast.error(`Order items insert failed: ${itemsErr.message}`);
          return;
        }

        if (finalAdditionalCash > 0) {
          const cleanColPayload = sanitizeCollectionPayload({
            id: persistedColId,
            collection_number: colNumber,
            customer_id: customerId,
            order_id: persistedOrderId,
            amount: finalAdditionalCash,
            payment_method: paymentMethod,
            collection_date: normalizedOrderIso,
            collected_by: currentUserId,
            notes: `Payment for order ${orderNumber} (${paymentStatusType})`,
            created_at: colCreatedIso,
          }, true);

          const { error: colErr } = await supabase.from("collections").insert(cleanColPayload);
          if (colErr) {
            toast.error(`Order saved, but collection recording failed: ${colErr.message}`);
          } else {
            collectionPersisted = true;
          }
        }
      }

      const colId = persistedColId;

      // 4. Update local storage caches FIRST so master ledger recalculation includes the new order & collection
      const existingOrders = getOrders();
      const syncedOrderRecord = { ...newOrderRecord, _unsynced: false, is_offline: false };
      const updatedOrdersList = upsertOrderInList(
        existingOrders.filter((o) => String(o.id) !== String(orderId)),
        syncedOrderRecord
      );
      saveOrders(updatedOrdersList);

      let updatedCollectionsList = getCollections();
      if (finalAdditionalCash > 0 && collectionPersisted) {
        const newCollection: Collection = {
          id: colId,
          collection_number: colNumber,
          customer_id: customerId,
          order_id: persistedOrderId,
          amount: finalAdditionalCash,
          payment_method: paymentMethod as any,
          collection_date: normalizedOrderIso,
          collected_by: currentUserId || null,
          collector_name: currentUserName,
          collected_by_name: currentUserName,
          collector: profile ? ({ id: profile.id, full_name: profile.full_name, email: profile.email } as any) : undefined,
          notes: `Payment for order ${orderNumber} (${paymentStatusType})`,
          created_at: colCreatedIso,
          customer: selectedCustomer ? { ...selectedCustomer } : undefined,
          previous_due: r2(signedPreviousBalance + (finalOrderStatus === "Draft" ? 0 : finalTotal)),
          remaining_due: r2(signedPreviousBalance + (finalOrderStatus === "Draft" ? 0 : finalTotal) - finalAdditionalCash),
          previousDue: r2(signedPreviousBalance + (finalOrderStatus === "Draft" ? 0 : finalTotal)),
          remainingDue: r2(signedPreviousBalance + (finalOrderStatus === "Draft" ? 0 : finalTotal) - finalAdditionalCash),
          _unsynced: false,
          is_offline: false,
        };
        updatedCollectionsList = deduplicateCollections([newCollection, ...updatedCollectionsList]);
        saveCollections(updatedCollectionsList);
      }

      // 5. Update customer dues locally from authoritative RPC balance (never fire client customers.update after RPC!)
      if (atomicRpcSucceeded && rpcAuthoritativeSignedDue != null) {
        applyAuthoritativeCustomerBalance(customerId, rpcAuthoritativeSignedDue);
      } else {
        const latestCustDetails = recalculateCustomerLedger(
          customerId,
          updatedOrdersList,
          updatedCollectionsList,
          { persist: true, skipRemoteSync: true }
        );
        if (!atomicRpcSucceeded) {
          const nextDue = r2(latestCustDetails.currentDue);
          const nextDueStatus = latestCustDetails.dueStatus;
          const cleanCustUpdate = sanitizeCustomerPayload({
            current_due: nextDue,
            due_status: nextDueStatus,
          });
          const { error: custErr } = await supabase
            .from("customers")
            .update({
              ...cleanCustUpdate,
              updated_at: new Date().toISOString(),
            })
            .eq("id", customerId);
          if (custErr) {
            console.warn("OrderCreate fallback customer balance sync notice:", custErr.message);
          }
        }
      }

      // 6. Stock reduction + audit stock_transactions log if created directly as Delivered (skip duplicate remote writes when RPC succeeded)
      if (finalOrderStatus === "Delivered") {
        const perProductQty = new Map<string, number>();
        for (const it of sanitizedItems) {
          perProductQty.set(it.product_id, (perProductQty.get(it.product_id) || 0) + it.quantity);
        }
        perProductQty.forEach((qty, pid) => {
          if (qty > 0) adjustProductStock(pid, -qty, "Main Warehouse", { skipRemoteProductUpdate: atomicRpcSucceeded });
        });
        const newTxs = sanitizedItems.map((it) => ({
          id: generateUuid(),
          product_id: it.product_id,
          transaction_type: "Stock Out" as const,
          quantity: it.quantity,
          from_warehouse: "Main",
          to_warehouse: "Main",
          reference: orderNumber,
          notes: `Order ${orderNumber} created as Delivered`,
          performed_by: currentUserId,
          transaction_date: nowIso,
          product: it.product,
        }));
        const existingTx = getLocalData<any[]>(STORAGE_KEYS.TRANSACTIONS, []);
        setLocalData(STORAGE_KEYS.TRANSACTIONS, [...newTxs, ...(Array.isArray(existingTx) ? existingTx : [])]);
        if (!atomicRpcSucceeded) {
          const dbTxRows = newTxs.map(({ product: _p, ...tx }) => sanitizeStockTxPayload(tx, true));
          const { error: txErr } = await supabase.from("stock_transactions").insert(dbTxRows);
          if (txErr) {
            console.warn("Supabase delivered order stock_transactions insert notice:", txErr.message);
          }
        }
      }

      pendingOrderIdRef.current = null;
      dispatchGlobalStateUpdate({ customerId, type: "order_created" });
      toast.success(`Order ${newOrderRecord.order_number || orderNumber} created successfully!`);
      navigate("/orders");
    } catch (e: any) {
      toast.error(e.message || "Failed to create order");
    } finally {
      isSubmittingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6 max-w-6xl mx-auto pb-12">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div className="flex items-center gap-3">
          <Button
            variant="ghost"
            size="icon"
            className="hidden lg:inline-flex"
            onClick={() => navigate("/orders")}
          >
            <ArrowLeft className="h-5 w-5" />
          </Button>
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Create Order</h1>
            <p className="text-sm text-muted-foreground">
              Base price from product Distributor Price with customer-type tiered discounts
            </p>
          </div>
        </div>
        <div className="hidden lg:flex items-center gap-2">
          <Button variant="outline" onClick={() => navigate("/orders")} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={handleSaveOrder} disabled={saving}>
            {saving && <Loader2 className="h-4 w-4 animate-spin mr-1.5" />}
            Create Order
          </Button>
        </div>
      </div>

      {/* Main Order Details Card */}
      <Card>
        <CardHeader className="pb-4">
          <CardTitle className="text-base font-semibold">1. Customer & Schedule</CardTitle>
          <CardDescription>
            Select a customer to automatically apply their pricing tier (Dealer: D10, Wholesale: D12, Retailer: DP)
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {/* Customer Select */}
            <div className="space-y-1.5 sm:col-span-2">
              <Label>Customer / Party</Label>
              <SearchableSelect
                options={customerOptions}
                value={customerId}
                onChange={handleCustomerChange}
                placeholder="Search by customer name, area, phone..."
                searchPlaceholder="Search customer..."
              />
            </div>

            {/* Order Date */}
            <div className="space-y-1.5">
              <Label>Order Date</Label>
              <Input
                type="date"
                value={orderDate}
                onChange={(e) => setOrderDate(e.target.value)}
              />
            </div>

            {/* Delivery Date */}
            <div className="space-y-1.5">
              <Label>Delivery Date</Label>
              <Input
                type="date"
                value={deliveryDate}
                onChange={(e) => setDeliveryDate(e.target.value)}
              />
            </div>

            {/* Status */}
            <div className="space-y-1.5">
              <Label>Status</Label>
              <Select value={status} onChange={(e) => setStatus(e.target.value as any)}>
                <option value="Draft">Draft</option>
                <option value="Pending">Pending</option>
                {isManagerOrAdmin && <option value="Approved">Approved</option>}
                {isManagerOrAdmin && <option value="Delivered">Delivered</option>}
              </Select>
            </div>

            {/* Live Customer Previous Due Alert (when customer has existing due) */}
            {selectedCustomer && previousDueBalance > 0 && (
              <div className="sm:col-span-2 lg:col-span-4 flex items-center justify-between p-2.5 rounded-lg border border-amber-300/70 bg-amber-50/70 dark:bg-amber-950/30 dark:border-amber-800 text-xs">
                <div className="flex items-center gap-2">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-amber-200/80 text-amber-800 dark:bg-amber-900/60 dark:text-amber-300 font-bold">
                    ৳
                  </span>
                  <span className="font-semibold text-amber-900 dark:text-amber-200">
                    Previous Ledger Due: {formatBDT(previousDueBalance)}
                  </span>
                </div>
                <span className="text-[11px] text-amber-700 dark:text-amber-400">
                  Will carry forward into Net Payable on invoice
                </span>
              </div>
            )}

            {/* Available Advance Deposit Alert / Badge */}
            {selectedCustomer && availableAdvance > 0 && (
              <div className="sm:col-span-2 lg:col-span-4 flex items-center justify-between p-2.5 rounded-lg border border-emerald-300 bg-emerald-50/90 dark:bg-emerald-950/40 dark:border-emerald-800 text-xs transition-all">
                <div className="flex items-center gap-2">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-200/80 text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300 font-bold">
                    ৳
                  </span>
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="font-bold text-emerald-900 dark:text-emerald-200">
                        Available Advance Deposit: {formatBDT(availableAdvance)}
                      </span>
                      <Badge variant="outline" className="bg-emerald-100 text-emerald-800 border-emerald-300 text-[10px] py-0 px-1.5 h-4">
                        Credit Balance
                      </Badge>
                    </div>
                    <p className="text-[11px] text-emerald-700 dark:text-emerald-400 mt-0.5">
                      {useAdvance && appliedAdvance > 0
                        ? `${formatBDT(appliedAdvance)} automatically applied to reduce order due amount`
                        : "Can be applied to reduce this order's due amount"}
                    </p>
                  </div>
                </div>
                <label className="flex items-center gap-1.5 cursor-pointer text-xs font-semibold text-emerald-800 dark:text-emerald-300 select-none bg-white/70 dark:bg-emerald-900/30 px-2 py-1 rounded border border-emerald-300/60">
                  <input
                    type="checkbox"
                    checked={useAdvance}
                    onChange={(e) => {
                      userToggledAdvanceRef.current = true;
                      setUseAdvance(e.target.checked);
                    }}
                    className="rounded border-emerald-400 text-emerald-600 focus:ring-emerald-500 h-3.5 w-3.5"
                  />
                  <span>Apply Advance</span>
                </label>
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Line Items Card */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <CardTitle className="text-base font-semibold">2. Order Items</CardTitle>
              <CardDescription>
                Selling price defaults to DP (product.unit_price) with customer tier discounts applied.
              </CardDescription>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAiModalOpen(true)}
              className="h-8 gap-2 text-xs font-semibold border-primary/50 text-primary bg-primary/10 hover:bg-primary/20 shadow-sm shrink-0 self-start sm:self-auto transition-all"
            >
              <div className="flex items-center gap-1 text-primary">
                <Sparkles className="h-3.5 w-3.5 text-amber-500 animate-pulse" />
                <Mic className="h-3.5 w-3.5 text-primary" />
              </div>
              <span>Smart AI Order Entry</span>
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <div>
            {/* Mobile / Tablet / Android APK (< 1024px): Spacious stacked item cards with Category above Product */}
            <div data-mobile-card-stack="" className="block lg:hidden">
              {items.length === 0 ? (
                <div className="text-center py-8 px-4 text-muted-foreground text-sm">
                  No items added. Click "+ Add Item" below to select products.
                </div>
              ) : (
                items.map((it, idx) => {
                  const rowKey = it._rowId || `item-${idx}`;
                  const selectedCatId = rowCategoryFilters[rowKey] || "";
                  const rowProductOptions = getProductOptionsForCategory(selectedCatId);
                  const isDraft = status === "Draft";
                  const prod = productsMap.get(it.product_id) || (products || []).find((p) => p?.id === it.product_id);
                  const baseStock = Math.max(0, Number(prod?.stock_quantity ?? (prod as any)?.stock ?? 0));
                  const otherRowsQty = (items || []).reduce(
                    (sum, other, otherIdx) =>
                      otherIdx !== idx && other?.product_id === it.product_id
                        ? sum + (Number(other?.quantity) || 0)
                        : sum,
                    0
                  );
                  const remainingForThisRow = Math.max(0, baseStock - otherRowsQty);
                  const requestedQty = Number(it?.quantity) || 0;
                  const isRowOverStock = Boolean(
                    prod && (requestedQty > remainingForThisRow || baseStock <= 0)
                  );
                  const dynamicTiers = getProductPriceTiers(prod) || [];

                  return (
                    <div key={rowKey} className="p-3.5 space-y-2.5 bg-card">
                      {/* Card Header */}
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-mono">
                            #{idx + 1}
                          </Badge>
                          <span className="text-xs font-semibold text-primary font-mono">
                            {formatBDT(it.subtotal || 0)}
                          </span>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          onClick={() => removeItem(idx)}
                          className="h-7 w-7 text-muted-foreground hover:text-destructive"
                          aria-label="Remove item"
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>

                      {/* 1. Category Dropdown (Full Width directly above Product) */}
                      <div className="space-y-1">
                        <Label className="text-[11px] text-muted-foreground">
                          {t("category") || "Category"}
                        </Label>
                        <Select
                          value={selectedCatId}
                          onChange={(e) => handleRowCategoryChange(idx, rowKey, e.target.value)}
                          className="w-full h-10 text-sm"
                          aria-label={`Filter category for item ${idx + 1}`}
                        >
                          <option value="">
                            {lang === "bn" ? "সকল ক্যাটাগরি" : "All Categories"}
                          </option>
                          {categoryFilterOptions.map((cat) => (
                            <option key={cat.id} value={cat.id}>
                              {cat.name} ({cat.productCount})
                            </option>
                          ))}
                        </Select>
                      </div>

                      {/* 2. Product Search (Full Width directly below Category) */}
                      <div className="space-y-1">
                        <Label className="text-[11px] text-muted-foreground">
                          {t("product") || "Product"}
                        </Label>
                        <SearchableSelect
                          options={rowProductOptions}
                          value={it.product_id}
                          onChange={(val) => updateItem(idx, "product_id", val)}
                          placeholder={selectedCatId ? "Select product in category..." : "Select product..."}
                          searchPlaceholder="Search product by name or SKU..."
                          className="w-full"
                        />
                        <div className="h-4 mt-0.5 px-0.5 flex items-center justify-between gap-2 text-[11px] font-mono leading-4 overflow-hidden">
                          {prod ? (
                            <>
                              <span
                                className={cn(
                                  "truncate transition-colors",
                                  isRowOverStock
                                    ? isDraft
                                      ? "text-amber-600 dark:text-amber-400 font-medium flex items-center gap-1"
                                      : "text-destructive font-semibold flex items-center gap-1"
                                    : "text-muted-foreground"
                                )}
                              >
                                {isRowOverStock && (
                                  <span
                                    className={cn(
                                      "inline-block w-1.5 h-1.5 rounded-full shrink-0",
                                      isDraft ? "bg-amber-500" : "bg-destructive animate-pulse"
                                    )}
                                  />
                                )}
                                Stock: {baseStock}
                              </span>
                              {isRowOverStock && (
                                <span
                                  className={cn(
                                    "text-[10px] font-medium truncate shrink-0",
                                    isDraft ? "text-amber-600 dark:text-amber-400" : "text-destructive font-semibold"
                                  )}
                                  title={
                                    isDraft
                                      ? "Low stock - replenish before approval"
                                      : baseStock <= 0
                                      ? "Out of stock"
                                      : `Max available: ${remainingForThisRow}`
                                  }
                                >
                                  {isDraft
                                    ? "Replenish before approval"
                                    : baseStock <= 0
                                    ? "Out of stock"
                                    : `Max: ${remainingForThisRow}`}
                                </span>
                              )}
                            </>
                          ) : (
                            <span className="sr-only">No product selected</span>
                          )}
                        </div>
                      </div>

                      {/* 3. Qty & Price Tier */}
                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="space-y-1">
                          <Label className="text-[11px] text-muted-foreground">Qty</Label>
                          <Input
                            type="number"
                            min="1"
                            max={!isDraft && prod ? Math.max(0, remainingForThisRow) : undefined}
                            value={it.quantity}
                            onChange={(e) => updateItem(idx, "quantity", e.target.value)}
                            onBlur={() => updateItem(idx, "quantity", Math.max(1, Math.round(Number(it.quantity) || 1)))}
                            className={cn(
                              "h-10 max-h-10 text-center font-mono",
                              isRowOverStock && (
                                isDraft
                                  ? "border-amber-400 text-amber-900 dark:text-amber-200 bg-amber-50/50 dark:bg-amber-950/20 font-medium"
                                  : "border-destructive text-destructive bg-destructive/10 font-semibold"
                              )
                            )}
                            aria-invalid={!isDraft && isRowOverStock}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label className="text-[11px] text-muted-foreground">{t("priceTier") || "Price Tier"}</Label>
                          <Select
                            value={formatTierLabel(it.price_tier) || "DP"}
                            onChange={(e) => updateItem(idx, "price_tier", e.target.value)}
                            className="h-10 max-h-10 text-xs"
                          >
                            <option value="DP">
                              {lang === "bn" ? "ডিলার মূল্য (DP)" : "DP (Dealer Price)"}
                            </option>
                            {dynamicTiers.map((dt: any, dtIdx: number) => {
                              const cleanName = formatTierLabel(dt?.name);
                              return (
                                <option key={dtIdx} value={cleanName || dt?.name}>
                                  {cleanName || dt?.name}
                                </option>
                              );
                            })}
                            <option value="Custom">Custom</option>
                            <option value="Free">{lang === "bn" ? "ফ্রি / বোনাস" : "Free / Bonus"}</option>
                          </Select>
                        </div>
                      </div>

                      {/* 4. Selling Price & Discount */}
                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="space-y-1">
                          <Label className="text-[11px] text-muted-foreground">Selling Price</Label>
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            value={it.unit_price}
                            onChange={(e) => updateItem(idx, "unit_price", e.target.value)}
                            onBlur={() => updateItem(idx, "unit_price", Math.max(0, r2(Number(it.unit_price) || 0)))}
                            className="h-10 font-mono text-right"
                          />
                        </div>
                        <div className="space-y-1">
                          <Label className="text-[11px] text-muted-foreground">Discount</Label>
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            value={it.discount}
                            onChange={(e) => updateItem(idx, "discount", e.target.value)}
                            onBlur={() => updateItem(idx, "discount", Math.min(Math.max(0, Number(it.unit_price) || 0), Math.max(0, r2(Number(it.discount) || 0))))}
                            className="h-10 font-mono text-right"
                            placeholder="0"
                          />
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Desktop / Web (>= 1024px): Compact Category column to the left of Product */}
            <div className="hidden lg:block">
              <Table className="table-fixed" containerClassName="max-h-[55vh]">
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="w-[140px] lg:w-[160px] px-2">{t("category") || "Category"}</TableHead>
                    <TableHead className="min-w-0 px-2">Product</TableHead>
                    <TableHead className="w-[68px] px-1.5 text-center">Qty</TableHead>
                    <TableHead className="w-24 max-w-[96px] px-1.5">
                      <div className="flex items-center gap-1">
                        <span className="truncate">{t("priceTier") || "Price Tier"}</span>
                        <span
                          className="inline-flex shrink-0 cursor-help text-muted-foreground hover:text-foreground transition-colors"
                          title={
                            lang === "bn"
                              ? "প্রাইস টিয়ার: DP হলো পাইকারি ডিলার মূল্য; Custom দিয়ে নির্দিষ্ট দর নির্ধারণ করা যায়।"
                              : "Price Tier: DP (Dealer Price) is wholesale tier rate; Custom allows manual price entry."
                          }
                        >
                          <HelpCircle className="h-3 w-3" />
                        </span>
                      </div>
                    </TableHead>
                    <TableHead className="w-28 max-w-[116px] px-2 text-right">Selling Price</TableHead>
                    <TableHead className="w-[68px] max-w-[68px] px-1.5 text-right">Discount</TableHead>
                    <TableHead className="w-24 px-1.5 text-right whitespace-nowrap">Subtotal</TableHead>
                    <TableHead className="w-10 px-1 text-center"></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={8} className="text-center py-8 text-muted-foreground text-sm">
                        No items added. Click "+ Add Item" below to select products.
                      </TableCell>
                    </TableRow>
                  ) : (
                    items.map((it, idx) => {
                      const rowKey = it._rowId || `item-${idx}`;
                      const selectedCatId = rowCategoryFilters[rowKey] || "";
                      const rowProductOptions = getProductOptionsForCategory(selectedCatId);
                      const isDraft = status === "Draft";
                      const prod = productsMap.get(it.product_id) || (products || []).find((p) => p?.id === it.product_id);
                      const baseStock = Math.max(0, Number(prod?.stock_quantity ?? (prod as any)?.stock ?? 0));
                      const otherRowsQty = (items || []).reduce(
                        (sum, other, otherIdx) =>
                          otherIdx !== idx && other?.product_id === it.product_id
                            ? sum + (Number(other?.quantity) || 0)
                            : sum,
                        0
                      );
                      const remainingForThisRow = Math.max(0, baseStock - otherRowsQty);
                      const requestedQty = Number(it?.quantity) || 0;
                      const isRowOverStock = Boolean(
                        prod && (requestedQty > remainingForThisRow || baseStock <= 0)
                      );

                      return (
                        <TableRow key={rowKey}>
                          {/* UI-Only Category Filter Dropdown (left of Product) */}
                          <TableCell className="p-1.5 align-top w-[140px] lg:w-[160px]">
                            <Select
                              value={selectedCatId}
                              onChange={(e) => handleRowCategoryChange(idx, rowKey, e.target.value)}
                              className="h-9 max-h-9 w-full max-w-full px-2 text-xs"
                              aria-label={`Filter category for item ${idx + 1}`}
                            >
                              <option value="">
                                {lang === "bn" ? "সকল ক্যাটাগরি" : "All Categories"}
                              </option>
                              {categoryFilterOptions.map((cat) => (
                                <option key={cat.id} value={cat.id}>
                                  {cat.name} ({cat.productCount})
                                </option>
                              ))}
                            </Select>
                          </TableCell>

                          {/* Product Search (isolated fixed-height stock status line prevents row stretch) */}
                          <TableCell className="p-1.5 align-top min-w-0">
                            <SearchableSelect
                              options={rowProductOptions}
                              value={it.product_id}
                              onChange={(val) => updateItem(idx, "product_id", val)}
                              placeholder={selectedCatId ? "Select product in category..." : "Select product..."}
                              searchPlaceholder="Search product by name or category..."
                            />
                            <div className="h-4 mt-0.5 px-1 flex items-center justify-between gap-2 text-[11px] font-mono leading-4 overflow-hidden">
                              {prod ? (
                                <>
                                  <span
                                    className={cn(
                                      "truncate transition-colors",
                                      isRowOverStock
                                        ? isDraft
                                          ? "text-amber-600 dark:text-amber-400 font-medium flex items-center gap-1"
                                          : "text-destructive font-semibold flex items-center gap-1"
                                        : "text-muted-foreground"
                                    )}
                                  >
                                    {isRowOverStock && (
                                      <span
                                        className={cn(
                                          "inline-block w-1.5 h-1.5 rounded-full shrink-0",
                                          isDraft ? "bg-amber-500" : "bg-destructive animate-pulse"
                                        )}
                                      />
                                    )}
                                    Stock: {baseStock}
                                  </span>
                                  {isRowOverStock && (
                                    <span
                                      className={cn(
                                        "text-[10px] font-medium truncate shrink-0",
                                        isDraft ? "text-amber-600 dark:text-amber-400" : "text-destructive font-semibold"
                                      )}
                                      title={
                                        isDraft
                                          ? "Low stock - replenish before approval"
                                          : baseStock <= 0
                                          ? "Out of stock"
                                          : `Max available: ${remainingForThisRow}`
                                      }
                                    >
                                      {isDraft
                                        ? "Replenish before approval"
                                        : baseStock <= 0
                                        ? "Out of stock"
                                        : `Max: ${remainingForThisRow}`}
                                    </span>
                                  )}
                                </>
                              ) : (
                                <span className="sr-only">No product selected</span>
                              )}
                            </div>
                          </TableCell>

                          {/* Quantity (strict fixed height & width — warning indicator shown in Product status line + border/tooltip) */}
                          <TableCell className="p-1.5 align-top w-[68px]">
                            <Input
                              type="number"
                              min="1"
                              max={!isDraft && prod ? Math.max(0, remainingForThisRow) : undefined}
                              value={it.quantity}
                              onChange={(e) => updateItem(idx, "quantity", e.target.value)}
                              onBlur={() => updateItem(idx, "quantity", Math.max(1, Math.round(Number(it.quantity) || 1)))}
                              className={cn(
                                "h-9 max-h-9 w-full text-center font-mono px-1.5",
                                isRowOverStock && (
                                  isDraft
                                    ? "border-amber-400 text-amber-900 dark:text-amber-200 bg-amber-50/50 dark:bg-amber-950/20 focus-visible:ring-amber-400 font-medium"
                                    : "border-destructive text-destructive bg-destructive/10 focus-visible:ring-destructive font-semibold"
                                )
                              )}
                              aria-invalid={!isDraft && isRowOverStock}
                              title={
                                isRowOverStock
                                  ? isDraft
                                    ? "Low stock - replenish before approval"
                                    : baseStock <= 0
                                    ? "Out of stock"
                                    : `Max available: ${remainingForThisRow}`
                                  : undefined
                              }
                            />
                          </TableCell>

                          {/* Price Tier Selector */}
                          <TableCell className="p-1.5 align-top w-24 max-w-[96px]">
                            {(() => {
                              const dynamicTiers = getProductPriceTiers(prod) || [];

                              return (
                                <Select
                                  value={formatTierLabel(it.price_tier) || "DP"}
                                  onChange={(e) => updateItem(idx, "price_tier", e.target.value)}
                                  className="h-9 max-h-9 w-full max-w-[96px] px-1.5 text-xs"
                                >
                                  <option value="DP">
                                     {lang === "bn" ? "ডিলার মূল্য (DP)" : "DP (Dealer Price)"}
                                  </option>
                                  {dynamicTiers.map((dt: any, dtIdx: number) => {
                                    const cleanName = formatTierLabel(dt?.name);
                                    return (
                                      <option key={dtIdx} value={cleanName || dt?.name}>
                                        {cleanName || dt?.name}
                                      </option>
                                    );
                                  })}
                                  <option value="Custom">Custom</option>
                            <option value="Free">{lang === "bn" ? "ফ্রি / বোনাস" : "Free / Bonus"}</option>
                                </Select>
                              );
                            })()}
                          </TableCell>

                          {/* Selling Price */}
                          <TableCell className="p-1.5 align-top w-28 max-w-[116px]">
                            <Input
                              type="number"
                              step="0.01"
                              min="0"
                              value={it.unit_price}
                              onChange={(e) => updateItem(idx, "unit_price", e.target.value)}
                              onBlur={() => updateItem(idx, "unit_price", Math.max(0, r2(Number(it.unit_price) || 0)))}
                              className="h-9 max-h-9 w-full min-w-[96px] max-w-[116px] px-2 md:text-[13px] font-mono text-right"
                            />
                          </TableCell>

                          {/* Discount */}
                          <TableCell className="p-1.5 align-top w-[68px] max-w-[68px]">
                            <Input
                              type="number"
                              step="0.01"
                              min="0"
                              value={it.discount}
                              onChange={(e) => updateItem(idx, "discount", e.target.value)}
                              onBlur={() => updateItem(idx, "discount", Math.min(Math.max(0, Number(it.unit_price) || 0), Math.max(0, r2(Number(it.discount) || 0))))}
                              className="h-9 max-h-9 w-full max-w-[60px] ml-auto px-1.5 md:text-[13px] font-mono text-right [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                              placeholder="0"
                            />
                          </TableCell>

                          {/* Subtotal */}
                          <TableCell className="p-1.5 text-right font-mono font-medium align-top w-24 whitespace-nowrap">
                            <div className="h-9 flex items-center justify-end text-xs tracking-tight whitespace-nowrap">
                              {formatBDT(it.subtotal || 0)}
                            </div>
                          </TableCell>

                          {/* Remove Button */}
                          <TableCell className="p-1 text-center align-top w-10">
                            <div className="h-9 flex items-center justify-center">
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => removeItem(idx)}
                                className="h-8 w-8 text-muted-foreground hover:text-destructive"
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
            <div className="p-2.5 border-t border-border/70 bg-muted/20 dark:bg-slate-900/60">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={addItem}
                className="w-full h-10 gap-2 text-xs sm:text-sm font-semibold rounded-lg bg-primary/10 text-primary border-2 border-primary/50 hover:bg-primary hover:text-primary-foreground hover:border-primary dark:bg-sky-500/20 dark:text-sky-200 dark:border-sky-400/75 dark:hover:bg-sky-500 dark:hover:text-slate-950 dark:hover:border-sky-400 shadow-xs transition-all cursor-pointer"
              >
                <Plus className="h-4 w-4 stroke-[2.5]" />
                <span>{t("addItem") || "Add Item"}</span>
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Bottom Summary & Payment Section */}
      <div className="grid gap-6 md:grid-cols-2">
        {/* Notes & Instructions */}
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">Notes & Delivery Details</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <Textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Add order instructions, transport or delivery notes..."
              rows={4}
            />
            <div className="flex items-start gap-2 text-xs text-muted-foreground bg-muted/40 p-3 rounded-lg border">
              <Info className="h-4 w-4 shrink-0 mt-0.5 text-primary" />
              <div>
                <p className="font-semibold text-foreground">HAMKO Pricing Schema Summary</p>
                <p className="mt-0.5">
                  - <strong>Unit Price</strong>: Supplier purchase cost from HAMKO.
                </p>
                <p>
                  - <strong>Distributor Price</strong>: Base selling price used for order creation.
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Order Financials & Payment */}
        <Card className="bg-gradient-to-br from-white/50 via-white/35 to-sky-100/45 dark:from-slate-900/50 dark:via-slate-900/40 dark:to-sky-950/40 border-primary/30">
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">Order Summary</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {/* Subtotal */}
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">Subtotal</span>
              <span className="font-semibold font-mono">{formatBDT(subtotal)}</span>
            </div>

            {/* Special Order Discount */}
            <div className="flex justify-between text-sm items-center">
              <span className="text-muted-foreground">Order Discount</span>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={orderDiscount === 0 ? "" : orderDiscount}
                placeholder="0.00"
                onChange={(e) =>
                  setOrderDiscount(e.target.value === "" ? "" : Math.max(0, Number(e.target.value) || 0))
                }
                className="h-8 w-32 text-right font-mono text-sm"
              />
            </div>

            {/* Total Invoiced Amount */}
            {/* Total Invoiced Amount */}
            <div className="flex justify-between font-bold border-t pt-2 text-base">
              <span>Total Payable</span>
              <span className="text-primary font-mono">{formatBDT(total)}</span>
            </div>

            {/* Advance Deposit Applied Row */}
            {appliedAdvance > 0 && (
              <div className="flex justify-between text-xs font-semibold text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 px-2.5 py-1.5 rounded-md">
                <span className="flex items-center gap-1">
                  <span>🛡️ Advance Deposit Applied</span>
                </span>
                <span className="font-mono">-{formatBDT(appliedAdvance)}</span>
              </div>
            )}

            {/* Net Due Amount */}
            <div className="flex justify-between font-bold text-sm pt-1 border-t border-dashed">
              <span className="text-foreground">Net Order Due</span>
              <span className={calculatedDue > 0 ? "text-amber-600 font-mono text-base font-bold" : "text-emerald-600 font-mono text-base font-bold"}>
                {formatBDT(calculatedDue)}
              </span>
            </div>

            {/* Projected Live Account Balance After Order */}
            {selectedCustomer && (() => {
              const projectedBalance = r2(signedPreviousBalance + (status === "Draft" ? 0 : total) - additionalCashPaid);
              return (
                <div className="flex justify-between items-center text-xs px-2.5 py-1.5 rounded-md border bg-background/80">
                  <span className="text-muted-foreground font-medium">
                    Projected Ledger Balance
                  </span>
                  <span
                    className={`font-mono font-bold ${
                      projectedBalance < 0
                        ? "text-emerald-600 dark:text-emerald-400"
                        : projectedBalance > 0
                        ? "text-amber-600 dark:text-amber-400"
                        : "text-foreground"
                    }`}
                  >
                    {projectedBalance < 0
                      ? `Advance: ${formatBDT(Math.abs(projectedBalance))}`
                      : projectedBalance > 0
                      ? `Due: ${formatBDT(projectedBalance)}`
                      : "Clear / ৳0"}
                  </span>
                </div>
              );
            })()}

            {/* Payment Section */}
            <div className="border-t pt-3 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-xs font-semibold text-muted-foreground">Payment Status</Label>
                <Select
                  value={paymentStatusType}
                  onChange={(e) => {
                    const val = e.target.value as "Full Due" | "Full Paid" | "Partial Payment";
                    setPaymentStatusType(val);
                    if (val === "Full Paid") setPaidAmount(remainingAfterAdvance);
                    else if (val === "Full Due") setPaidAmount(0);
                    else if (val === "Partial Payment") setPaidAmount(Number(paidAmount) > 0 ? paidAmount : 0);
                  }}
                  className="h-8 w-40 text-xs"
                >
                  <option value="Full Due">Full Due</option>
                  <option value="Full Paid">Full Paid</option>
                  <option value="Partial Payment">Partial Payment</option>
                </Select>
              </div>

              {paymentStatusType === "Partial Payment" && (
                <div className="space-y-2 pt-1 border-t border-dashed">
                  <div className="flex items-center justify-between gap-2">
                    <Label className="text-xs font-medium text-muted-foreground">
                      {appliedAdvance > 0 ? "Additional Cash (৳)" : "Paid Amount (৳)"}
                    </Label>
                    <Input
                      type="number"
                      step="0.01"
                      min="0"
                      max={remainingAfterAdvance}
                      value={paidAmount === 0 ? "" : paidAmount}
                      placeholder="0.00"
                      onChange={(e) => {
                        const val = e.target.value;
                        setPaidAmount(val === "" ? "" : Math.max(0, Number(val) || 0));
                      }}
                      className="h-8 w-32 text-right font-mono text-xs"
                    />
                  </div>
                  <div className="flex items-center justify-between text-xs pt-1">
                    <span className="text-muted-foreground">Remaining Due</span>
                    <span className="font-semibold text-amber-600 font-mono text-sm">
                      {formatBDT(calculatedDue)}
                    </span>
                  </div>
                </div>
              )}

              {paymentStatusType === "Full Paid" && (
                <div className="flex items-center justify-between text-xs text-emerald-600 font-medium">
                  <span>Paid: {formatBDT(calculatedPaid)}</span>
                  <span>Due: {formatBDT(0)}</span>
                </div>
              )}

              {paymentStatusType === "Full Due" && (
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Paid: {formatBDT(calculatedPaid)}</span>
                  <span>Due: {formatBDT(calculatedDue)}</span>
                </div>
              )}

              {(paymentStatusType === "Partial Payment" || paymentStatusType === "Full Paid") && (
                <div className="flex items-center justify-between gap-2 pt-1 border-t border-dashed">
                  <Label className="text-xs text-muted-foreground">Payment Method</Label>
                  <Select
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value)}
                    className="h-8 w-36 text-xs"
                  >
                    <option value="Cash">Cash</option>
                    <option value="Bank Transfer">Bank Transfer</option>
                    <option value="Cheque">Cheque</option>
                    <option value="Mobile Banking">Mobile Banking</option>
                  </Select>
                </div>
              )}
            </div>

            {/* Actions */}
            <div className="flex justify-end gap-2 pt-4">
              <Button variant="outline" onClick={() => navigate("/orders")} disabled={saving}>
                Cancel
              </Button>
              <Button
                onClick={handleSaveOrder}
                disabled={saving}
                className="gap-1.5"
              >
                {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                Save Order
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Smart AI Voice/Text Order Entry Modal */}
      <SmartOrderAIModal
        open={aiModalOpen}
        onClose={() => setAiModalOpen(false)}
        products={products}
        onAddItems={handleApplyAiItems}
      />
    </div>
  );
}

export default OrderCreate;
