import { useState, useEffect, useMemo, useRef } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Plus, X, Loader2, HelpCircle } from "lucide-react";
import { formatBDT, cn, getDhakaDateKey, getDhakaTodayDateKey, parseDhakaDateTimeToIso } from "@/lib/utils";
import {
  r2,
  getProducts,
  getOrders,
  getCollections,
  getLocalData,
  getCustomerCurrentBalance,
  getEffectiveSettlementDiscount,
  deduplicateOrderItems,
  getProductReservedStockMap,
  STORAGE_KEYS,
  getDeletedIds,
} from "@/utils/localStore";
import { pullFreshCloudStateToLocalStore } from "@/utils/cloudSync";
import { sanitizeFormulaInput, formatTierLabel, normalizeTierKey, matchPriceTier, filterActiveProducts, canonicalizeCategoryName } from "@/utils/productUtils";
import { useI18n } from "@/lib/i18n";
import { SearchableSelect, type SearchableOption } from "@/components/SearchableSelect";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
import {
  getProductUnitPrice,
  getProductPriceTiers,
  getTierForCustomerType,
  priceForTier,
} from "@/pages/OrderCreate";
import { supabase, type Order, type Customer, type Product } from "@/lib/supabase";
import { isValidUuid } from "@/lib/payloadSanitizer";

export interface OrderItemForm {
  _rowId?: string;
  id?: string;
  category?: string;
  product_id: string;
  quantity: number | string;
  price_tier?: string;
  is_free?: boolean;
  unit_price: number | string;
  discount: number | string;
  subtotal: number;
}

export interface NewOrderModalProps {
  open: boolean;
  onClose: () => void;
  order?: Order | null;
  customers: Customer[];
  products: Product[];
  onSave: (orderData: {
    customer_id: string;
    status: string;
    order_date?: string | null;
    delivery_date?: string | null;
    notes: string;
    discount: number;
    subtotal: number;
    total: number;
    payment_status?: "Unpaid" | "Partial" | "Paid" | string;
    paymentStatus?: string;
    paid_amount?: number;
    paidAmount?: number;
    due_amount?: number;
    dueAmount?: number;
    payment_method?: string;
    items: OrderItemForm[];
    advance_applied?: number;
    additional_paid?: number;
    allow_negative_stock?: boolean;
  }) => Promise<void> | void;
  saving?: boolean;
}

const orderStatuses = ["Draft", "Pending", "Approved", "Delivered", "Cancelled"] as const;

/** Returns the category_id (UUID) for a product — the authoritative key for filtering. */
export function getProductCategoryId(p?: Product | null): string {
  if (!p) return "";
  if (p.category_id && typeof p.category_id === "string") return p.category_id;
  if (p.category && typeof p.category === "object" && (p.category as any).id) return (p.category as any).id;
  return "";
}

/** Resolves a readable category name from a product (for display only). */
export function getProductCategoryName(p?: Product | null): string {
  if (!p) return "";
  if (p.category && typeof p.category === "object" && p.category.name) return p.category.name.trim();
  return "";
}


export function NewOrderModal({
  open,
  onClose,
  order,
  customers,
  products,
  onSave,
  saving = false,
}: NewOrderModalProps) {
  const { t, lang } = useI18n();
  const { profile, user } = useAuth();
  const isEditing = Boolean(order && order.id);

  const { isSuperAdmin: isAdmin, isManagerOrAdmin } = resolveVerifiedRole(profile, user);

  const [customerId, setCustomerId] = useState("");
  const [status, setStatus] = useState("Draft");
  const [orderDate, setOrderDate] = useState("");
  const [deliveryDate, setDeliveryDate] = useState("");
  const [notes, setNotes] = useState("");
  const [orderDiscount, setOrderDiscount] = useState<number | string>(0);
  const [items, setItems] = useState<OrderItemForm[]>([]);
  // Strictly UI-only per-row category filter map (never persisted to Supabase or printed memos)
  const [rowCategoryFilters, setRowCategoryFilters] = useState<Record<string, string>>({});

  // Payment Breakdown State
  const [paymentStatusType, setPaymentStatusType] = useState<"Full Due" | "Full Paid" | "Partial Payment">("Full Due");
  const [paidAmount, setPaidAmount] = useState<number | string>(0);
  const [paymentMethod, setPaymentMethod] = useState<string>("Cash");
  // Live DB edit baseline (reconstructed from linked collections + settlement_discount so advance is never wiped or duplicated)
  const [editExistingCollectionCredit, setEditExistingCollectionCredit] = useState(0);
  const [editExistingAdvanceApplied, setEditExistingAdvanceApplied] = useState(0);
  const [paymentTouched, setPaymentTouched] = useState(false);
  const paymentTouchedRef = useRef(false);
  const isSubmittingRef = useRef(false);
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const isBusy = saving || localSubmitting;
  const markPaymentTouched = () => {
    paymentTouchedRef.current = true;
    setPaymentTouched(true);
  };

  const allowedStatuses = isManagerOrAdmin
    ? orderStatuses
    : orderStatuses.filter((s) => s === "Draft" || s === "Pending" || s === status);

  // Local copy of products & categories — refreshed reactively via storage events
  const [localProducts, setLocalProducts] = useState<Product[]>(() => getProducts());
  const [localCategories, setLocalCategories] = useState<Array<{ id: string; name: string }>>(() =>
    getLocalData<Array<{ id: string; name: string }>>(STORAGE_KEYS.CATEGORIES, [])
  );

  // Subscribe to storage change events so dropdowns update in real-time (only active when modal is open)
  useEffect(() => {
    if (!open) return;
    let isMounted = true;
    const current = getProducts();
    const cachedCats = getLocalData<Array<{ id: string; name: string }>>(STORAGE_KEYS.CATEGORIES, []);
    setLocalProducts(current);
    setLocalCategories(cachedCats);
    if (current.length === 0) {
      void pullFreshCloudStateToLocalStore({ force: true, silent: true })
        .then(() => {
          if (!isMounted) return;
          setLocalProducts(getProducts());
          setLocalCategories(getLocalData<Array<{ id: string; name: string }>>(STORAGE_KEYS.CATEGORIES, []));
        })
        .catch(() => {});
    } else if (cachedCats.length === 0) {
      Promise.resolve(
        supabase
          .from("categories")
          .select("id, name")
          .order("name", { ascending: true })
          .limit(500)
      )
        .then(({ data, error }) => {
          if (isMounted && !error && Array.isArray(data) && data.length > 0) {
            setLocalCategories(data as Array<{ id: string; name: string }>);
          }
        })
        .catch(() => {});
    }

    let timeoutId: any;
    const refresh = () => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(() => {
        if (!isMounted) return;
        setLocalProducts(getProducts());
        setLocalCategories(getLocalData<Array<{ id: string; name: string }>>(STORAGE_KEYS.CATEGORIES, []));
      }, 100);
    };
    window.addEventListener("sales_erp_storage_update", refresh);
    window.addEventListener("storage", refresh);
    return () => {
      isMounted = false;
      clearTimeout(timeoutId);
      window.removeEventListener("sales_erp_storage_update", refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [open]);

  // Source of all active products for NEW line item dropdowns — exclude deleted, inactive, or formula products (INV-04)
  const rawSourceProducts = useMemo(() => {
    return products && products.length > 0 ? products : localProducts;
  }, [products, localProducts]);

  const allProducts = useMemo(() => {
    const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
    return filterActiveProducts(rawSourceProducts || [], deletedIds).filter(
      (p) => !String(p.name || "").startsWith("=")
    );
  }, [rawSourceProducts]);

  // INV-04: Preserve inactive/archived products already attached to an existing historical order being edited
  const historicalEditProductsMap = useMemo(() => {
    const map = new Map<string, Product>();
    if (!isEditing || !order) return map;
    const rawById = new Map<string, Product>();
    (rawSourceProducts || []).forEach((p) => {
      if (p?.id) rawById.set(String(p.id), p);
    });
    const orderLines: any[] = (order as any).items || order.order_items || [];
    orderLines.forEach((it: any) => {
      const pid = String(it?.product_id || "").trim();
      if (!pid || map.has(pid)) return;
      const found = rawById.get(pid) || it.product;
      if (found) {
        map.set(pid, found as Product);
      } else if (it.product_name) {
        map.set(pid, {
          id: pid,
          name: it.product_name,
          sku_code: it.sku_code || "",
          unit_price: Number(it.unit_price) || 0,
          stock_quantity: 0,
          is_active: false,
        } as any);
      }
    });
    return map;
  }, [isEditing, order, rawSourceProducts]);

  const allProductsMap = useMemo(() => {
    const map = new Map<string, Product>();
    historicalEditProductsMap.forEach((p, id) => map.set(id, p));
    (allProducts || []).forEach((p) => {
      if (p && p.id) map.set(p.id, p);
    });
    return map;
  }, [allProducts, historicalEditProductsMap]);

  // Category lookup map derived from localCategories + embedded product.category relations
  const categoryNameById = useMemo(() => {
    const map = new Map<string, string>();
    (localCategories || []).forEach((c) => {
      if (c?.id && c?.name) map.set(String(c.id), String(c.name).trim());
    });
    (allProducts || []).forEach((p) => {
      const cid = getProductCategoryId(p);
      const cname = getProductCategoryName(p);
      if (cid && cname && !map.has(cid)) {
        map.set(cid, cname);
      }
    });
    return map;
  }, [localCategories, allProducts]);

  const resolveProductCategoryKey = (p?: Product | null): { id: string; name: string } => {
    if (!p) return { id: "", name: "" };
    const cid = getProductCategoryId(p);
    const rawName =
      getProductCategoryName(p) ||
      (typeof (p as any)?.category === "string" ? String((p as any).category).trim() : "") ||
      (cid ? categoryNameById.get(cid) || "" : "");
    const canonicalName = canonicalizeCategoryName(rawName);
    if (canonicalName) return { id: `cat::${canonicalName.toLowerCase()}`, name: canonicalName };
    if (cid) return { id: cid, name: rawName };
    return { id: "", name: "" };
  };

  // Sorted category options with live product counts for the per-row Category filter dropdown
  const categoryFilterOptions = useMemo(() => {
    const grouped = new Map<string, { id: string; name: string; productCount: number }>();
    (allProducts || []).forEach((p) => {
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
  }, [allProducts, categoryNameById]);

  // Pre-sorted active products with resolved category metadata for fast per-row filtering
  const sortedProductsWithCategory = useMemo(() => {
    return [...allProducts]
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
      .sort((a, b) => {
        const catCmp = a.catName.localeCompare(b.catName);
        return catCmp !== 0 ? catCmp : a.cleanName.localeCompare(b.cleanName);
      });
  }, [allProducts, categoryNameById]);

  const getProductOptionsForCategory = (selectedCatId: string, currentRowProductId?: string): SearchableOption[] => {
    const list = selectedCatId
      ? sortedProductsWithCategory.filter((entry) => entry.catId === selectedCatId)
      : sortedProductsWithCategory;

    const options: SearchableOption[] = list.map((entry) => ({
      value: entry.product.id,
      label: selectedCatId
        ? entry.cleanName
        : entry.catName
        ? `[${entry.catName}] ${entry.cleanName}`
        : entry.cleanName,
      sublabel: `${entry.cleanSku} · Stock: ${entry.stock}`,
    }));

    // INV-04: If editing an existing order row that references an archived/inactive product, keep ONLY that row's label visible
    if (
      currentRowProductId &&
      !options.some((opt) => opt.value === currentRowProductId) &&
      historicalEditProductsMap.has(currentRowProductId)
    ) {
      const archived = historicalEditProductsMap.get(currentRowProductId)!;
      options.unshift({
        value: archived.id,
        label: `[Archived] ${sanitizeFormulaInput(archived.name || "Historical Product")}`,
        sublabel: `${sanitizeFormulaInput(archived.sku_code || "")} · Inactive`,
      });
    }

    return options;
  };

  const isDirtyRef = useRef(false);
  const prevOpenRef = useRef(false);
  const prevOrderIdRef = useRef<string | null | undefined>(undefined);

  // Sync state when modal opens or target order changes
  useEffect(() => {
    let isCancelled = false;
    if (!open) {
      prevOpenRef.current = false;
      isDirtyRef.current = false;
      paymentTouchedRef.current = false;
      setPaymentTouched(false);
      setEditExistingCollectionCredit(0);
      setEditExistingAdvanceApplied(0);
      setItems([]);
      setRowCategoryFilters({});
      return;
    }

    const currentOrdId = order?.id || null;
    const isNewOpen = !prevOpenRef.current && open;
    const isDifferentOrder = currentOrdId !== prevOrderIdRef.current;

    // Only re-initialize form state if the modal just opened OR if switching to a different order while not dirty.
    if (isNewOpen || (isDifferentOrder && !isDirtyRef.current)) {
      prevOpenRef.current = true;
      prevOrderIdRef.current = currentOrdId;
      isDirtyRef.current = false;
      paymentTouchedRef.current = false;
      setPaymentTouched(false);
      setRowCategoryFilters({});

      if (order) {
        setCustomerId(order.customer_id || "");
        setStatus(order.status || "Pending");
        setOrderDate(order.order_date ? getDhakaDateKey(order.order_date) : getDhakaTodayDateKey());
        setDeliveryDate(order.delivery_date ? getDhakaDateKey(order.delivery_date) : "");
        setNotes(order.notes || "");
        setOrderDiscount(Number(order.discount) || 0);

        const currentPaid = Math.max(0, r2(Number(order.paid_amount ?? (order as any).paidAmount ?? 0)));
        const currentTotal = Math.max(0, r2(Number(order.total_amount ?? (order as any).total ?? 0)));
        const applyPaymentBaseline = (linkedCredit: number, explicitAdvFallback = 0, preferredMethod?: string) => {
          const safeLinkedCredit = Math.max(0, r2(linkedCredit));
          const reconstructedAdv =
            safeLinkedCredit > 0 || explicitAdvFallback <= 0
              ? Math.max(0, r2(currentPaid - safeLinkedCredit))
              : Math.max(0, r2(explicitAdvFallback));
          setEditExistingCollectionCredit(safeLinkedCredit);
          setEditExistingAdvanceApplied(reconstructedAdv);
          setUseAdvance(reconstructedAdv > 0);

          if (currentPaid >= currentTotal && currentTotal > 0) {
            setPaymentStatusType("Full Paid");
            setPaidAmount(safeLinkedCredit);
          } else if (currentPaid > 0) {
            if (safeLinkedCredit <= 0 && reconstructedAdv > 0) {
              setPaymentStatusType("Full Due");
              setPaidAmount(0);
            } else {
              setPaymentStatusType("Partial Payment");
              setPaidAmount(safeLinkedCredit);
            }
          } else {
            setPaymentStatusType("Full Due");
            setPaidAmount(0);
          }
          if (preferredMethod) {
            setPaymentMethod(preferredMethod);
          } else {
            setPaymentMethod((order as any).payment_method || "Cash");
          }
        };

        // Immediate baseline from local cache (including settlement_discount) while live DB fetch resolves
        const existingAdvMeta = Math.max(0, r2(Number((order as any).advance_applied || 0)));
        const linkedColsForOrder = getCollections().filter(
          (c: any) => String(c.order_id || "").trim() === String(order.id).trim()
        );
        const localLinkedCredit = r2(
          linkedColsForOrder.reduce(
            (s: number, c: any) => s + Number(c.amount || 0) + getEffectiveSettlementDiscount(c),
            0
          )
        );
        const initialLinkedCredit =
          linkedColsForOrder.length > 0
            ? localLinkedCredit
            : Math.max(0, r2(currentPaid - existingAdvMeta));
        applyPaymentBaseline(
          initialLinkedCredit,
          existingAdvMeta,
          (linkedColsForOrder[0] as any)?.payment_method || (order as any).payment_method || "Cash"
        );

        // Authoritative live DB lookup of linked collections (accounts for settlement_discount & 0-row pure-advance orders)
        if (isValidUuid(order.id)) {
          Promise.resolve(
            supabase
              .from("collections")
              .select("id, amount, settlement_discount, settlement_reason, notes, payment_method, order_id")
              .eq("order_id", order.id)
          )
            .then(({ data: liveCols, error: liveColsErr }) => {
              if (isCancelled || liveColsErr || !Array.isArray(liveCols)) return;
              const liveLinkedCredit = r2(
                liveCols.reduce(
                  (s: number, c: any) => s + Number(c.amount || 0) + getEffectiveSettlementDiscount(c),
                  0
                )
              );
              const liveAdvApplied = Math.max(0, r2(currentPaid - liveLinkedCredit));
              setEditExistingCollectionCredit(liveLinkedCredit);
              setEditExistingAdvanceApplied(liveAdvApplied);
              if (!paymentTouchedRef.current) {
                applyPaymentBaseline(
                  liveLinkedCredit,
                  liveAdvApplied,
                  (liveCols[0] as any)?.payment_method || (order as any).payment_method || "Cash"
                );
              }
            })
            .catch(() => {});
        }

        // Explicitly load editing order items directly without dropping legitimate multi-line items (CALC-16)
        const sourceItems: any[] = (order as any).items ? [...(order as any).items] : order.order_items ? [...order.order_items] : [];
        if (sourceItems.length > 0) {
          const cleanItems = deduplicateOrderItems(sourceItems);

          setItems(
            cleanItems.map((it: any, i: number) => {
              const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
              const isFreeItem = Boolean(
                it.is_free ||
                String(it.price_tier || "").trim().toLowerCase() === "free" ||
                String(it.price_tier || "").trim().toLowerCase() === "bonus"
              );
              const uPrice = isFreeItem ? 0 : Math.max(0, r2(Number(it.unit_price) || 0));
              const disc = isFreeItem ? 0 : Math.min(uPrice, Math.max(0, r2(Number(it.discount) || 0)));
              return {
                _rowId: it._rowId || `nom-${it.id || i}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                id: it.id,
                product_id: it.product_id,
                quantity: qty,
                price_tier: isFreeItem ? "Free" : (it.price_tier || "Custom"),
                is_free: isFreeItem,
                unit_price: uPrice,
                discount: disc,
                // CALC-03 / ORD-07: Free/bonus items keep financial subtotal 0 while deducting stock
                subtotal: isFreeItem ? 0 : Math.max(0, r2((uPrice - disc) * qty)),
              };
            })
          );
        } else {
          setItems([]);
        }
      } else {
        // Reset for new order
        setCustomerId("");
        setStatus("Draft");
        setOrderDate(getDhakaTodayDateKey());
        setDeliveryDate("");
        setNotes("");
        setOrderDiscount(0);
        setPaymentStatusType("Full Due");
        setPaidAmount(0);
        setPaymentMethod("Cash");
        setEditExistingCollectionCredit(0);
        setEditExistingAdvanceApplied(0);
        setUseAdvance(true);
        setItems([
          {
            _rowId: "nom-init-1",
            product_id: "",
            quantity: 1,
            unit_price: 0,
            discount: 0,
            price_tier: "DP",
            subtotal: 0,
          },
        ]);
      }
    }
    return () => {
      isCancelled = true;
    };
  }, [open, order?.id]);

  // Options for Searchable Customer Select (inactive customers filtered out)
  const customerOptions: SearchableOption[] = useMemo(() => {
    return (customers || [])
      .filter((c) => {
        if (!c || !c.id) return false;
        if (c.id === customerId) return true; // keep existing selected customer for edit
        if (c.status === "Inactive") return false;
        if (c.is_active === false) return false;
        if (c.status && c.status !== "Active") return false;
        return true;
      })
      .sort((a, b) => (a?.outlet_name || a?.name || "").localeCompare(b?.outlet_name || b?.name || ""))
      .map((c) => {
        const baseName = (c?.outlet_name || c?.name || "Customer").trim();
        const areaText = (c?.area || c?.city || (c?.territory as any)?.name || "").trim();
        const partyCode = (c?.party_code || (c as any)?.partyCode || (c as any)?.code || "").trim();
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
  }, [customers, customerId]);

  const selectedCustomer = useMemo(() => {
    return (customers || []).find((c) => c?.id === customerId);
  }, [customers, customerId]);

  // Live ledger revision tracker so customer balance updates immediately on storage/ledger mutations
  const [ledgerRevision, setLedgerRevision] = useState(0);
  useEffect(() => {
    if (!open) return;
    const bump = () => setLedgerRevision((r) => r + 1);
    window.addEventListener("sales_erp_storage_update", bump);
    window.addEventListener("customer_ledger_updated", bump);
    window.addEventListener("storage", bump);
    return () => {
      window.removeEventListener("sales_erp_storage_update", bump);
      window.removeEventListener("customer_ledger_updated", bump);
      window.removeEventListener("storage", bump);
    };
  }, [open]);

  // Fetch customer's live signed running balance (excluding current order when editing so advance isn't hidden)
  const customerBalance = useMemo(() => {
    if (!selectedCustomer) return null;
    return getCustomerCurrentBalance(selectedCustomer, {
      excludeOrderId: isEditing ? order?.id : undefined,
    });
  }, [selectedCustomer, isEditing, order?.id, ledgerRevision]);

  const availableAdvance = customerBalance?.advanceDeposit ?? 0;
  const previousDueBalance = customerBalance?.currentDue ?? 0;
  const signedPreviousBalance = customerBalance?.balance ?? 0;

  // On edit, preserve previously applied advance for this order even if later orders consumed external advance,
  // and avoid silently pulling extra external advance during non-payment edits.
  const effectiveAdvanceCapacity = useMemo(() => {
    if (isEditing && order && customerId === order.customer_id) {
      return paymentTouched
        ? Math.max(availableAdvance, editExistingAdvanceApplied)
        : editExistingAdvanceApplied;
    }
    return availableAdvance;
  }, [isEditing, order, customerId, paymentTouched, availableAdvance, editExistingAdvanceApplied]);

  const [useAdvance, setUseAdvance] = useState(true);

  // Automatically enable useAdvance ONLY for new orders when customer has advance balance (CALC-06)
  useEffect(() => {
    if (!isEditing && availableAdvance > 0) {
      setUseAdvance((prev) => (prev ? prev : true));
    }
  }, [customerId, availableAdvance, isEditing]);

  const customerDefaultTier = useMemo(() => {
    return getTierForCustomerType(selectedCustomer?.customer_type);
  }, [selectedCustomer]);

  // When customer changes, apply their dynamic price tier across line items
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
        const prod = allProductsMap.get(it.product_id) || (allProducts || []).find((p) => p?.id === it.product_id);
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

  // Add Item - defaults to selected customer's dynamic price tier
  function addItem() {
    isDirtyRef.current = true;
    setItems((prev) => [
      ...prev,
      {
        _rowId: `nom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        product_id: "",
        quantity: 1,
        unit_price: 0,
        discount: 0,
        price_tier: formatTierLabel(customerDefaultTier) || "DP",
        subtotal: 0,
      },
    ]);
  }

  // Remove Item - fully active across ALL order statuses
  function removeItem(index: number) {
    isDirtyRef.current = true;
    const targetRow = items[index];
    const rowKey = targetRow?.id || targetRow?._rowId || String(index);
    setRowCategoryFilters((prev) => {
      if (!(rowKey in prev)) return prev;
      const next = { ...prev };
      delete next[rowKey];
      return next;
    });
    setItems((prev) => (prev || []).filter((_, i) => i !== index));
  }

  // UI-only per-row Category filter handler (does NOT modify DB schema or printed memo)
  function handleRowCategoryChange(index: number, rowKey: string, nextCatId: string) {
    setRowCategoryFilters((prev) => ({
      ...prev,
      [rowKey]: nextCatId,
    }));
    if (!nextCatId) return;
    const currentItem = items[index];
    if (currentItem?.product_id) {
      const selectedProd =
        allProductsMap.get(currentItem.product_id) ||
        (allProducts || []).find((p) => p?.id === currentItem.product_id);
      const prodCat = resolveProductCategoryKey(selectedProd);
      if (prodCat.id !== nextCatId) {
        updateItem(index, "product_id", "");
      }
    }
  }

  // Update line item with real-time recalculations and category filtering
  function updateItem(index: number, field: keyof OrderItemForm, value: any) {
    isDirtyRef.current = true;
    setItems((prev) => {
      const next = [...(prev || [])];
      if (!next[index]) return prev;
      const current = { ...next[index] };

      if (field === "product_id") {
        current.product_id = value;
        const selectedProd = allProductsMap.get(value) || (allProducts || []).find((p) => p?.id === value);
        if (selectedProd) {
          const baseDP = getProductUnitPrice(selectedProd);
          const dynamicTiers = getProductPriceTiers(selectedProd) || [];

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
          const selectedProd = allProductsMap.get(current.product_id) || (allProducts || []).find((p) => p?.id === current.product_id);
          if (selectedProd) {
            const dynamicTiers = getProductPriceTiers(selectedProd) || [];
            const matchedCustom = matchPriceTier(dynamicTiers, cleanVal) || matchPriceTier(dynamicTiers, value);

            if (normalizeTierKey(cleanVal) === "DP" || normalizeTierKey(value) === "DP") {
              current.price_tier = "DP";
              current.unit_price = getProductUnitPrice(selectedProd);
            } else if (matchedCustom) {
              // Selecting a Tier Name automatically updates the Unit Price field
              current.price_tier = formatTierLabel(matchedCustom.name);
              current.unit_price = Number(matchedCustom.price) || priceForTier(getProductUnitPrice(selectedProd), cleanVal);
            } else if (cleanVal !== "Custom" && value !== "Custom") {
              const baseDP = getProductUnitPrice(selectedProd);
              current.unit_price = priceForTier(baseDP, cleanVal);
            }
          }
        }
      } else if (field === "unit_price") {
        // Direct manual override of unit price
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
  }

  // Real-time calculations (BUG-012: Explicit numeric coercions to prevent NaN / string concatenations)
  const subtotal = useMemo(() => {
    return r2(items.reduce((sum, it) => sum + (Number(it.subtotal) || 0), 0));
  }, [items]);

  const total = useMemo(() => {
    const disc = Math.max(0, Number(orderDiscount) || 0);
    return Math.max(0, r2((Number(subtotal) || 0) - disc));
  }, [subtotal, orderDiscount]);

  const appliedAdvance = useMemo(() => {
    // CALC-19: Never apply advance credit to unconfirmed Draft or Cancelled orders
    if (status === "Draft" || status === "Cancelled") return 0;
    if (!useAdvance || (Number(effectiveAdvanceCapacity) || 0) <= 0) return 0;
    const tot = Number(total) || 0;
    const adv = Number(effectiveAdvanceCapacity) || 0;
    return r2(Math.min(tot, adv));
  }, [status, useAdvance, effectiveAdvanceCapacity, total]);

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

  async function handleFormSubmit() {
    if (isSubmittingRef.current || saving) return;
    if (!customerId) {
      toast.error(t("selectCustomer") || "Please select a customer");
      return;
    }

    if (!orderDate || isNaN(Date.parse(orderDate))) {
      toast.error("Please select a valid order date");
      return;
    }

    const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
    const validItems = items.filter((it) => {
      if (!it.product_id) return false;
      if (allProducts.some((p) => p.id === it.product_id) && !deletedIds.has(it.product_id)) return true;
      // INV-04: Preserve historical line item already belonging to this order during edit
      return Boolean(isEditing && historicalEditProductsMap.has(it.product_id));
    });
    if (validItems.length === 0) {
      toast.error(t("addItem") || "Please select valid products for all items");
      return;
    }

    // Strict input validation: reject <= 0 or NaN quantities and negative/excessive discounts (CRUD-05 / ORD-08)
    for (const it of validItems) {
      const rawQty = Number(it.quantity);
      if (!Number.isFinite(rawQty) || rawQty <= 0) {
        toast.error("Every line item must have a quantity greater than 0");
        return;
      }
      const isFreeLine = Boolean(it.is_free || String(it.price_tier || "").trim().toLowerCase() === "free");
      const uPrice = isFreeLine ? 0 : Number(it.unit_price);
      const disc = isFreeLine ? 0 : Number(it.discount || 0);
      if (!Number.isFinite(uPrice) || uPrice < 0) {
        toast.error("Unit price cannot be negative");
        return;
      }
      if (!Number.isFinite(disc) || disc < 0 || disc > uPrice) {
        toast.error("Line discount must be between 0 and the unit price");
        return;
      }
    }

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
      const { category: _omitCategory, ...cleanItem } = it;
      return {
        ...cleanItem,
        quantity: qty,
        price_tier: isFreeLine ? "Free" : (cleanItem.price_tier || "DP"),
        is_free: isFreeLine,
        unit_price: uPrice,
        discount: disc,
        subtotal: isFreeLine ? 0 : Math.max(0, r2((uPrice - disc) * qty)),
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
    const advanceCap =
      isEditing && order && customerId === order.customer_id
        ? paymentTouchedRef.current
          ? Math.max(Number(availableAdvance) || 0, editExistingAdvanceApplied)
          : editExistingAdvanceApplied
        : Number(availableAdvance) || 0;
    const tentativeAdv =
      status === "Draft" || status === "Cancelled" || !useAdvance || advanceCap <= 0
        ? 0
        : r2(Math.min(finalTotal, advanceCap));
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
      finalOrderStatus === "Draft" || finalOrderStatus === "Cancelled" || !useAdvance || advanceCap <= 0
        ? 0
        : r2(Math.min(finalTotal, advanceCap));
    const finalRemAfterAdv = Math.max(0, r2(finalTotal - finalAppliedAdvance));
    let finalAdditionalCash = 0;
    let finalPaid = 0;
    let finalDue = 0;
    if (finalTotal > 0) {
      if (isEditing && !paymentTouchedRef.current && order && customerId === order.customer_id && finalOrderStatus !== "Cancelled") {
        // Non-payment edit: preserve existing recorded collection credit & advance allocation exactly (no phantom cash!)
        const preservedCash = Math.min(finalRemAfterAdv, Math.max(0, r2(editExistingCollectionCredit)));
        finalAdditionalCash = preservedCash;
        finalPaid = r2(finalAppliedAdvance + finalAdditionalCash);
        finalDue = Math.max(0, r2(finalTotal - finalPaid));
      } else if (paymentStatusType === "Full Paid") {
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

    // 2. Aggregated real-time stock validation for active billable statuses ONLY (CALC-01, CALC-15, ORD-05, ORD-07)
    //    - Runs AFTER Draft-to-Pending promotion so promoted orders cannot bypass stock checks
    //    - Includes free/bonus item quantities so physical stock cannot silently go negative
    //    - Only Super Admin may explicitly confirm an override
    let allowNegativeStock = false;
    const isEnforcingStock = ["Pending", "Approved", "Delivered"].includes(finalOrderStatus);
    if (isEnforcingStock) {
      const productQuantities = new Map<string, number>();
      for (const it of sanitizedItems) {
        productQuantities.set(it.product_id, (productQuantities.get(it.product_id) || 0) + it.quantity);
      }

      const reservedMap = getProductReservedStockMap(getOrders(), isEditing ? order?.id : undefined);
      const origItemsList = order ? (order.order_items || (order as any).items || []) : [];
      const shortfalls: string[] = [];

      for (const [prodId, totalRequested] of productQuantities.entries()) {
        const prod = allProductsMap.get(prodId) || allProducts.find((p) => p.id === prodId);
        const prodName = prod?.name || "Product";
        const baseStock = Math.max(0, Number(prod?.stock_quantity ?? (prod as any)?.stock ?? 0));
        // Sum across ALL duplicate lines in the original Delivered order (not .find())
        const origDeliveredQty =
          order && order.status === "Delivered"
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

    const finalDbPaymentStatus: "Paid" | "Partial" | "Unpaid" =
      paymentStatusType === "Full Paid" || (finalDue <= 0 && finalTotal > 0)
        ? "Paid"
        : finalPaid > 0
        ? "Partial"
        : "Unpaid";

    isSubmittingRef.current = true;
    setLocalSubmitting(true);
    try {
      await Promise.resolve(
        onSave({
          customer_id: customerId,
          status: finalOrderStatus,
          order_date: orderDate?.trim() ? parseDhakaDateTimeToIso(orderDate.trim()) : new Date().toISOString(),
          delivery_date: deliveryDate?.trim() ? deliveryDate.trim() : null,
          notes: sanitizeFormulaInput(notes),
          discount: finalDiscount,
          subtotal: finalSubtotal,
          total: finalTotal,
          payment_status: finalDbPaymentStatus,
          paymentStatus: paymentStatusType,
          paid_amount: finalPaid,
          paidAmount: finalPaid,
          due_amount: finalDue,
          dueAmount: finalDue,
          payment_method: paymentMethod,
          items: sanitizedItems,
          advance_applied: finalAppliedAdvance,
          additional_paid: finalAdditionalCash,
          allow_negative_stock: allowNegativeStock,
        })
      );
      isDirtyRef.current = false;
    } catch (err: any) {
      toast.error(err?.message || "Failed to save order");
    } finally {
      isSubmittingRef.current = false;
      setLocalSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={isEditing ? `Edit Order (${order?.order_number})` : t("addOrder")}
      size="2xl"
    >
      <div className="space-y-4">
        {/* Order Details Header */}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-1.5 sm:col-span-2 lg:col-span-1">
            <Label>{t("selectCustomer")}</Label>
            <SearchableSelect
              options={customerOptions}
              value={customerId}
              onChange={handleCustomerChange}
              placeholder="Select outlet or customer..."
              searchPlaceholder="Filter by name, party code, area..."
            />
          </div>

          {/* Previous Ledger Due Alert (when customer has existing due) */}
          {selectedCustomer && previousDueBalance > 0 && (
            <div className="sm:col-span-2 lg:col-span-4 flex items-center justify-between p-2 rounded-lg border border-amber-300/70 bg-amber-50/70 dark:bg-amber-950/30 dark:border-amber-800 text-xs">
              <span className="font-semibold text-amber-900 dark:text-amber-200">
                Previous Ledger Due: {formatBDT(previousDueBalance)}
              </span>
              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                Included in invoice Net Payable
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
                    markPaymentTouched();
                    setUseAdvance(e.target.checked);
                  }}
                  className="rounded border-emerald-400 text-emerald-600 focus:ring-emerald-500 h-3.5 w-3.5"
                />
                <span>Apply Advance</span>
              </label>
            </div>
          )}
          <div className="space-y-1.5">
            <Label>{t("status")}</Label>
            <Select value={status} onChange={(e) => setStatus(e.target.value)}>
              {allowedStatuses.map((s) => (
                <option key={s} value={s}>
                  {t(s.toLowerCase())}
                </option>
              ))}
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Order Date</Label>
            <Input
              type="date"
              value={orderDate}
              onChange={(e) => setOrderDate(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label>{t("deliveryDate" as string) || "Delivery Date"}</Label>
            <Input
              type="date"
              value={deliveryDate}
              onChange={(e) => setDeliveryDate(e.target.value)}
            />
          </div>
        </div>

        {/* Line Items Table */}
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Label className="text-sm font-semibold">{t("orderItems")}</Label>
            <Badge variant="secondary" className="text-xs px-2 py-0.5 font-normal">
              {items.length} {items.length === 1 ? "item" : "items"}
            </Badge>
          </div>

          <div className="rounded-lg border">
            {/* Mobile / Android APK (< 768px): Spacious stacked item cards with full-width Category above Product */}
            <div className="block md:hidden divide-y divide-border/60">
              {items.length === 0 ? (
                <div className="text-center text-sm text-muted-foreground py-8 px-4">
                  No items in this order. Click "+ Add Item" below to add products.
                </div>
              ) : (
                items.map((it, idx) => {
                  const rowKey = it.id || it._rowId || `item-${idx}`;
                  const selectedCatId = rowCategoryFilters[rowKey] || "";
                  const rowProductOptions = getProductOptionsForCategory(selectedCatId, it.product_id);
                  const isDraft = status === "Draft";
                  const selectedProd = allProductsMap.get(it.product_id) || (allProducts || []).find((p) => p?.id === it.product_id);
                  const baseStock = Math.max(0, Number(selectedProd?.stock_quantity ?? (selectedProd as any)?.stock ?? 0));
                  const origQty = order && order.status === "Delivered"
                    ? Number(order.order_items?.find((o: any) => o.product_id === it.product_id)?.quantity || 0)
                    : 0;
                  const availableStock = baseStock + origQty;
                  const otherRowsQty = (items || []).reduce(
                    (sum, other, otherIdx) =>
                      otherIdx !== idx && other?.product_id === it.product_id
                        ? sum + (Number(other?.quantity) || 0)
                        : sum,
                    0
                  );
                  const remainingForThisRow = Math.max(0, availableStock - otherRowsQty);
                  const requestedQty = Number(it?.quantity) || 0;
                  const isRowOverStock = Boolean(
                    selectedProd && (requestedQty > remainingForThisRow || availableStock <= 0)
                  );
                  const dynamicTiers = getProductPriceTiers(selectedProd) || [];

                  return (
                    <div key={rowKey} className="p-3 space-y-2.5 bg-card">
                      {/* Card Top Bar */}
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
                          title="Remove line item"
                          aria-label="Remove line item"
                        >
                          <X className="h-4 w-4" />
                        </Button>
                      </div>

                      {/* 1. Category Filter Dropdown (Full Width directly above Product) */}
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

                      {/* 2. Product Search Dropdown (Full Width directly below Category) */}
                      <div className="space-y-1">
                        <Label className="text-[11px] text-muted-foreground">
                          {t("product") || "Product"}
                        </Label>
                        <SearchableSelect
                          options={rowProductOptions}
                          value={it.product_id}
                          onChange={(val) => updateItem(idx, "product_id", val)}
                          placeholder={selectedCatId ? "Select product in category..." : "Search by category or product name..."}
                          searchPlaceholder="Type product name or SKU..."
                          className="w-full"
                        />
                        <div className="h-4 mt-0.5 px-0.5 flex items-center justify-between gap-2 text-[11px] font-mono leading-4 overflow-hidden">
                          {selectedProd ? (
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
                                Stock: {availableStock}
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
                                      : availableStock <= 0
                                      ? "Out of stock"
                                      : `Max available: ${remainingForThisRow}`
                                  }
                                >
                                  {isDraft
                                    ? "Replenish before approval"
                                    : availableStock <= 0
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
                          <Label className="text-[11px] text-muted-foreground">{t("quantity")}</Label>
                          <Input
                            type="number"
                            min="1"
                            max={!isDraft && selectedProd ? Math.max(0, remainingForThisRow) : undefined}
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
                          <Label className="text-[11px] text-muted-foreground">{t("priceTier")}</Label>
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

                      {/* 4. Unit Price & Discount */}
                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="space-y-1">
                          <Label className="text-[11px] text-muted-foreground">{t("unitPrice")}</Label>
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
                          <Label className="text-[11px] text-muted-foreground">{t("discount")}</Label>
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            value={it.discount}
                            onChange={(e) => updateItem(idx, "discount", e.target.value)}
                            onBlur={() => updateItem(idx, "discount", Math.min(Math.max(0, Number(it.unit_price) || 0), Math.max(0, r2(Number(it.discount) || 0))))}
                            className="h-10 font-mono text-right"
                          />
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Desktop / Web (>= 768px): Compact Category column directly to the left of Product */}
            <div className="hidden md:block">
              <Table className="table-fixed" containerClassName="max-h-[45vh] rounded-lg">
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="w-[136px] lg:w-[152px] px-2">{t("category") || "Category"}</TableHead>
                    <TableHead className="min-w-0 px-2">{t("product")}</TableHead>
                    <TableHead className="w-[68px] px-1.5 text-center">{t("quantity")}</TableHead>
                    <TableHead className="w-24 max-w-[96px] px-1.5">
                      <div className="flex items-center gap-1">
                        <span className="truncate">{t("priceTier")}</span>
                        <span
                          className="inline-flex shrink-0 cursor-help text-muted-foreground hover:text-foreground transition-colors"
                          title={
                            lang === "bn"
                              ? "প্রাইস টিয়ার: DP হলো পাইকারি ডিলার মূল্য"
                              : "Price Tier: DP represents Dealer Price (wholesale outlet rate)"
                          }
                        >
                          <HelpCircle className="h-3 w-3" />
                        </span>
                      </div>
                    </TableHead>
                    <TableHead className="w-28 max-w-[116px] px-2 text-right">{t("unitPrice")}</TableHead>
                    <TableHead className="w-[68px] max-w-[68px] px-1.5 text-right">{t("discount")}</TableHead>
                    <TableHead className="w-24 px-1.5 text-right whitespace-nowrap">{t("subtotal")}</TableHead>
                    <TableHead className="w-10 px-1 text-center"></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={8} className="text-center text-sm text-muted-foreground py-8">
                        No items in this order. Click "+ Add Item" below to add products.
                      </TableCell>
                    </TableRow>
                  ) : (
                    items.map((it, idx) => {
                      const rowKey = it.id || it._rowId || `item-${idx}`;
                      const selectedCatId = rowCategoryFilters[rowKey] || "";
                      const rowProductOptions = getProductOptionsForCategory(selectedCatId, it.product_id);
                      const isDraft = status === "Draft";
                      const selectedProd = allProductsMap.get(it.product_id) || (allProducts || []).find((p) => p?.id === it.product_id);
                      const baseStock = Math.max(0, Number(selectedProd?.stock_quantity ?? (selectedProd as any)?.stock ?? 0));
                      const origQty = order && order.status === "Delivered"
                        ? Number(order.order_items?.find((o: any) => o.product_id === it.product_id)?.quantity || 0)
                        : 0;
                      const availableStock = baseStock + origQty;
                      const otherRowsQty = (items || []).reduce(
                        (sum, other, otherIdx) =>
                          otherIdx !== idx && other?.product_id === it.product_id
                            ? sum + (Number(other?.quantity) || 0)
                            : sum,
                        0
                      );
                      const remainingForThisRow = Math.max(0, availableStock - otherRowsQty);
                      const requestedQty = Number(it?.quantity) || 0;
                      const isRowOverStock = Boolean(
                        selectedProd && (requestedQty > remainingForThisRow || availableStock <= 0)
                      );

                      return (
                        <TableRow key={rowKey}>
                          {/* UI-Only Category Filter Dropdown (to the left of Product) */}
                          <TableCell className="p-1.5 align-top w-[136px] lg:w-[152px]">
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

                          {/* Searchable Product Select (isolated fixed-height stock status line prevents row stretch) */}
                          <TableCell className="p-1.5 align-top min-w-0">
                            <SearchableSelect
                              options={rowProductOptions}
                              value={it.product_id}
                              onChange={(val) => updateItem(idx, "product_id", val)}
                              placeholder={selectedCatId ? "Select product in category..." : "Search by category or product name..."}
                              searchPlaceholder="Type category or product name..."
                            />
                            <div className="h-4 mt-0.5 px-1 flex items-center justify-between gap-2 text-[11px] font-mono leading-4 overflow-hidden">
                              {selectedProd ? (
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
                                    Stock: {availableStock}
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
                                          : availableStock <= 0
                                          ? "Out of stock"
                                          : `Max available: ${remainingForThisRow}`
                                      }
                                    >
                                      {isDraft
                                        ? "Replenish before approval"
                                        : availableStock <= 0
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
                              max={!isDraft && selectedProd ? Math.max(0, remainingForThisRow) : undefined}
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
                                    : availableStock <= 0
                                    ? "Out of stock"
                                    : `Max available: ${remainingForThisRow}`
                                  : undefined
                              }
                            />
                          </TableCell>

                          {/* Price Tier Selection */}
                          <TableCell className="p-1.5 align-top w-24 max-w-[96px]">
                            {(() => {
                              const dynamicTiers = getProductPriceTiers(selectedProd) || [];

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

                          {/* Unit Price - Directly editable per line item */}
                          <TableCell className="p-1.5 align-top w-28 max-w-[116px]">
                            <Input
                              type="number"
                              step="0.01"
                              min="0"
                              value={it.unit_price}
                              onChange={(e) => updateItem(idx, "unit_price", e.target.value)}
                              onBlur={() => updateItem(idx, "unit_price", Math.max(0, r2(Number(it.unit_price) || 0)))}
                              className="h-9 max-h-9 w-full min-w-[96px] max-w-[116px] px-2 md:text-[13px] font-mono text-right"
                              title="Click to override unit price"
                            />
                          </TableCell>

                          {/* Discount per line item */}
                          <TableCell className="p-1.5 align-top w-[68px] max-w-[68px]">
                            <Input
                              type="number"
                              step="0.01"
                              min="0"
                              value={it.discount}
                              onChange={(e) => updateItem(idx, "discount", e.target.value)}
                              onBlur={() => updateItem(idx, "discount", Math.min(Math.max(0, Number(it.unit_price) || 0), Math.max(0, r2(Number(it.discount) || 0))))}
                              className="h-9 max-h-9 w-full max-w-[60px] ml-auto px-1.5 md:text-[13px] font-mono text-right [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                            />
                          </TableCell>

                          {/* Line Subtotal */}
                          <TableCell className="p-1.5 text-right font-medium align-top w-24 whitespace-nowrap">
                            <div className="h-9 flex items-center justify-end font-mono text-xs tracking-tight whitespace-nowrap">
                              {formatBDT(it.subtotal || 0)}
                            </div>
                          </TableCell>

                          {/* Delete item button - Always active across all statuses */}
                          <TableCell className="p-1 text-center align-top w-10">
                            <div className="h-9 flex items-center justify-center">
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                onClick={() => removeItem(idx)}
                                className="h-8 w-8 text-muted-foreground hover:text-destructive"
                                title="Remove line item"
                              >
                                <X className="h-4 w-4" />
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
        </div>

        {/* Bottom Section: Notes & Summary Totals */}
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>{t("notes")}</Label>
            <Textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Order remarks, special delivery instructions..."
              rows={3}
            />
          </div>
          <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">{t("subtotal")}</span>
              <span className="font-semibold">{formatBDT(subtotal)}</span>
            </div>
            <div className="flex justify-between text-sm items-center">
              <span className="text-muted-foreground">{t("discount")}</span>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={orderDiscount === 0 ? "" : orderDiscount}
                placeholder="0.00"
                onChange={(e) =>
                  setOrderDiscount(e.target.value === "" ? "" : Math.max(0, Number(e.target.value) || 0))
                }
                className="h-8 w-28 text-right font-mono"
              />
            </div>
            <div className="flex justify-between font-bold border-t pt-2 text-base">
              <span>{t("total")}</span>
              <span className="text-primary">{formatBDT(total)}</span>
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
              const projectedBalance = r2(
                signedPreviousBalance + (status === "Draft" || status === "Cancelled" ? 0 : total) - additionalCashPaid
              );
              return (
                <div className="flex justify-between items-center text-xs px-2 py-1 rounded border bg-background/80">
                  <span className="text-muted-foreground font-medium">Projected Ledger Balance</span>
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

            {/* Payment Breakdown Section */}
            <div className="border-t pt-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-xs font-semibold text-muted-foreground">Payment Status</Label>
                <Select
                  value={paymentStatusType}
                  onChange={(e) => {
                    markPaymentTouched();
                    const val = e.target.value as "Full Due" | "Full Paid" | "Partial Payment";
                    setPaymentStatusType(val);
                    if (val === "Full Paid") {
                      setPaidAmount(remainingAfterAdvance);
                    } else if (val === "Full Due") {
                      setPaidAmount(0);
                    } else if (val === "Partial Payment") {
                      setPaidAmount(Number(paidAmount) > 0 ? paidAmount : 0);
                    }
                  }}
                  className="h-8 w-36 text-xs"
                >
                  <option value="Full Due">Full Due</option>
                  <option value="Full Paid">Full Paid</option>
                  <option value="Partial Payment">Partial Payment</option>
                </Select>
              </div>

              {/* Partial Payment: Additional Cash Paid input & auto-calculated Due Amount */}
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
                        markPaymentTouched();
                        const val = e.target.value;
                        setPaidAmount(val === "" ? "" : Math.max(0, Number(val) || 0));
                      }}
                      className="h-8 w-32 text-right font-mono text-xs"
                    />
                  </div>
                  <div className="flex items-center justify-between text-xs pt-1">
                    <span className="text-muted-foreground">Remaining Due (৳)</span>
                    <span className="font-semibold text-amber-600 font-mono text-sm">
                      {formatBDT(calculatedDue)}
                    </span>
                  </div>
                </div>
              )}

              {/* Full Paid Breakdown indicator */}
              {paymentStatusType === "Full Paid" && (
                <div className="flex items-center justify-between text-xs pt-1 text-emerald-600 font-medium">
                  <span>Paid: {formatBDT(calculatedPaid)}</span>
                  <span>Due: {formatBDT(0)}</span>
                </div>
              )}

              {/* Full Due Breakdown indicator */}
              {paymentStatusType === "Full Due" && (
                <div className="flex items-center justify-between text-xs pt-1 text-muted-foreground">
                  <span>Paid: {formatBDT(calculatedPaid)}</span>
                  <span>Due: {formatBDT(calculatedDue)}</span>
                </div>
              )}

              {/* Payment Method selector when payment > 0 */}
              {(paymentStatusType === "Partial Payment" || paymentStatusType === "Full Paid") && (
                <div className="flex items-center justify-between gap-2 pt-1 border-t border-dashed">
                  <Label className="text-xs text-muted-foreground">{t("paymentMethod" as string) || "Payment Method"}</Label>
                  <Select
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value)}
                    className="h-8 w-32 text-xs"
                  >
                    <option value="Cash">Cash</option>
                    <option value="Bank Transfer">Bank Transfer</option>
                    <option value="Cheque">Cheque</option>
                    <option value="Mobile Banking">Mobile Banking</option>
                  </Select>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="sticky bottom-0 z-20 -mx-4 sm:-mx-6 -mb-4 sm:-mb-6 mt-6 px-4 sm:px-6 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-card/95 backdrop-blur-md border-t flex justify-end gap-2">
        <Button variant="outline" onClick={onClose} disabled={isBusy}>
          {t("cancel")}
        </Button>
        <Button onClick={handleFormSubmit} disabled={isBusy}>
          {isBusy && <Loader2 className="h-4 w-4 animate-spin mr-1.5" />}
          {isEditing ? t("updated") || "Update Order" : t("save")}
        </Button>
      </div>
    </Dialog>
  );
}
export { NewOrderModal as AddOrderModal };
export default NewOrderModal;
