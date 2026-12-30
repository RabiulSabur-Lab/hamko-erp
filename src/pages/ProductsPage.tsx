import { useEffect, useState, useMemo, useRef } from "react";
import { supabase } from "@/lib/supabase";
import { fetchAllPaginated } from "@/lib/supabaseQuery";
import { useI18n } from "@/lib/i18n";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui/empty";
import { formatBDT, toBnDigit } from "@/lib/utils";
import { exportToExcel } from "@/lib/export";
import { Plus, Search, Pencil, Trash2, Download, Package, Layers, Loader2, ExternalLink, HelpCircle, Info, X } from "lucide-react";
import { useRouter } from "@/router";
import { toast } from "sonner";
import { useAutoSync } from "@/hooks/useAutoSync";

import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  getDeletedIds,
  saveDeletedId,
  r2,
  getOrders,
  getProducts,
  getProductPurchasePrice,
  reconcileProductsWithRemote,
  reconcileCategoriesWithRemote,
  isPendingOfflineRecord,
  dispatchGlobalStateUpdate,
  isRpcMissingError,
  markDeleteInFlight,
  clearDeleteInFlight,
  isDeleteInFlight,
} from "@/utils/localStore";
import {
  sanitizeFormulaInput,
  formatTierLabel,
  normalizeTierKey,
  firstPositivePrice,
  productSchema,
  filterProductPayloadForSupabase,
  calculateChainedTierPrice,
  parseTierPercent,
  filterActiveProducts,
  getEffectiveStockQuantity,
  getEffectiveReorderLevel,
  classifyProductStock,
  canonicalizeCategoryName,
  getCategoryNormalizationKey,
  extractUniqueProductCategories,
} from "@/utils/productUtils";
import { sanitizeProductPayload, executeWithSchemaResilience } from "@/lib/payloadSanitizer";
import { triggerGlobalLiveSync, clearCloudPullThrottle } from "@/utils/cloudSync";
import {
  ensureOfficialCatalogSeeded,
  isCatalogSeedingInProgress,
} from "@/services/catalogSeedService";

export interface Category {
  id: string;
  name: string;
  description?: string;
  [key: string]: any;
}

export interface Product {
  id: string;
  name: string;
  sku?: string;
  sku_code?: string;
  category?: string | Category | any;
  price_tiers?:
    | Record<string, number>
    | Array<{
        name: string;
        price: number;
        rate?: number;
        tier1?: number | null;
        tier2?: number | null;
        tier3?: number | null;
      }>
    | string;
  [key: string]: any;
}

import { EditProductModal } from "@/components/EditProductModal";
import type { ProductFormData } from "@/components/ProductEditModal";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";

export function ProductsPage() {
  const queryClient = useQueryClient();
  const { profile, user } = useAuth();
  const { t, lang } = useI18n();
  const { query, navigate } = useRouter();

  // Strict centralized RBAC bound to DB-verified profile (never trusts user_metadata or email substrings)
  const { isSuperAdmin: isAdmin, isManagerOrAdmin, isSalesOfficer } = resolveVerifiedRole(profile, user);
  const canManageProducts = isManagerOrAdmin;
  const [loading, setLoading] = useState(true);
  const [products, setProducts] = useState<Product[]>(() =>
    filterActiveProducts(getProducts() as Product[], getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS)),
  );
  const [categories, setCategories] = useState<Category[]>(() =>
    getLocalData<Category[]>(STORAGE_KEYS.CATEGORIES, [])
  );
  const [search, setSearch] = useState(() => query.search || "");
  const [catFilter, setCatFilter] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [editing, setEditing] = useState<Product | null>(null);
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null);
  const [saving, setSaving] = useState(false);
  const [deletingProductId, setDeletingProductId] = useState<string | null>(null);
  const [form, setForm] = useState<any>({ sku: '', name: '', brand: '', category_id: '', base_price: 0, purchase_cost: 0, reorder_level: 10, unit: 'pcs' });

  // Category management sub-modal state
  const [catModalOpen, setCatModalOpen] = useState(false);
  const [newCatName, setNewCatName] = useState("");
  const [editingCat, setEditingCat] = useState<Category | null>(null);
  const [savingCat, setSavingCat] = useState(false);
  const [deletingCatId, setDeletingCatId] = useState<string | null>(null);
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

    let realtimeReloadTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRealtimeReload = () => {
      if (isCatalogSeedingInProgress()) return;
      if (realtimeReloadTimer) clearTimeout(realtimeReloadTimer);
      realtimeReloadTimer = setTimeout(() => {
        if (mountedRef.current && !isCatalogSeedingInProgress()) {
          void loadData(false);
        }
      }, 450);
    };

    // PERF-02: Reuse the single global RealtimeSyncManager stream instead of a duplicate page channel
    const PRODUCTS_TABLES = new Set(["products", "categories", "orders", "stock_transactions"]);
    let storageSyncTimer: ReturnType<typeof setTimeout> | null = null;
    const handleStorageSync = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const detailKey = detail?.key;
      const detailTable = detail?.table;
      const detailTables: string[] = Array.isArray(detail?.tables)
        ? detail.tables
        : Array.isArray(detail?.updatedTables)
          ? detail.updatedTables
          : [];
      const eventType = String(detail?.type || "");

      if (eventType === "realtime_cdc" || eventType === "scoped_pull_completed") {
        const hitsRelevant =
          (typeof detailTable === "string" && PRODUCTS_TABLES.has(detailTable)) ||
          detailTables.some((t) => PRODUCTS_TABLES.has(t));
        if (hitsRelevant) {
          scheduleRealtimeReload();
        }
        return;
      }

      if (
        detailKey &&
        detailKey !== STORAGE_KEYS.PRODUCTS &&
        detailKey !== STORAGE_KEYS.DELETED_PRODUCTS &&
        detailKey !== STORAGE_KEYS.CATEGORIES &&
        detailKey !== STORAGE_KEYS.DELETED_CATEGORIES &&
        detailTable !== "products" &&
        detailTable !== "categories"
      ) {
        return;
      }
      if (storageSyncTimer) clearTimeout(storageSyncTimer);
      storageSyncTimer = setTimeout(() => {
        if (!mountedRef.current) return;
        const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
        const deletedCatIds = getDeletedIds(STORAGE_KEYS.DELETED_CATEGORIES);
        const latestCats = getLocalData<Category[]>(STORAGE_KEYS.CATEGORIES, []).filter(
          (c) => !deletedCatIds.has(String(c.id)) && !deletedCatIds.has(String(c.name || "").trim().toLowerCase())
        );
        const catMap = new Map<string, Category>(latestCats.map((c) => [c.id, c]));
        setCategories(latestCats);
        const latestProducts = filterActiveProducts(getProducts() as Product[], deletedIds)
          .filter((p) => !isDeleteInFlight("products", p.id))
          .map((p: any) => ({
            ...p,
            category: p.category_id && catMap.has(p.category_id) ? catMap.get(p.category_id) : (p.category || null),
          }))
          .sort((a: Product, b: Product) => (a.name || "").localeCompare(b.name || ""));
        setProducts(latestProducts);
      }, 450);
    };
    window.addEventListener("sales_erp_storage_update", handleStorageSync);
    window.addEventListener("storage", handleStorageSync);

    return () => {
      mountedRef.current = false;
      clearTimeout(watchdog);
      if (realtimeReloadTimer) clearTimeout(realtimeReloadTimer);
      if (storageSyncTimer) clearTimeout(storageSyncTimer);
      window.removeEventListener("sales_erp_storage_update", handleStorageSync);
      window.removeEventListener("storage", handleStorageSync);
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
    ["products", "categories", "orders", "stock_transactions"],
  );

  useEffect(() => {
    if (query.search && query.search !== search) {
      setSearch(query.search);
    }
  }, [query.search]);

  async function loadData(isManual = false) {
    const myVersion = ++loadVersionRef.current;
    if (isManual) {
      setLoading(true);
    }
    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Products fetch timeout")), 12000)
      );
      const [pRes, cRes] = await Promise.race([
        Promise.all([
          fetchAllPaginated<any>(
            (from, to) => supabase.from("products").select("*, category:categories(*)").order("name", { ascending: true }).range(from, to),
            { label: "Products list" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("categories").select("*").order("name").range(from, to),
            { label: "Products categories" },
          ),
        ]),
        timeoutPromise,
      ]);

      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;

      const deletedCatIds = getDeletedIds(STORAGE_KEYS.DELETED_CATEGORIES);
      let cats: Category[] = categories;
      if (!cRes.error && Array.isArray(cRes.data)) {
        cats = (cRes.data as Category[]).filter(
          (c) =>
            !deletedCatIds.has(String(c.id)) &&
            !deletedCatIds.has(String(c.name || "").trim().toLowerCase()) &&
            !isDeleteInFlight("categories", c.id)
        );
        reconcileCategoriesWithRemote(cats as any, { persist: true, silent: true });
        if (mountedRef.current) setCategories(cats);
      }
      const catMap = new Map<string, Category>(cats.map((c: Category) => [c.id, c]));
      const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);

      let rawProductList: any[] | null = !pRes.error && Array.isArray(pRes.data) ? pRes.data : null;
      if (pRes.error) {
        console.warn("Products joined select notice, attempting flat query fallback:", pRes?.error?.message);
        const fbRes = await fetchAllPaginated<any>(
          (from, to) => supabase.from("products").select("*").order("name", { ascending: true }).range(from, to),
          { label: "Products flat fallback" },
        );
        if (!mountedRef.current || myVersion !== loadVersionRef.current) return;
        if (!fbRes.error && Array.isArray(fbRes.data)) {
          rawProductList = fbRes.data;
        }
      }

      if (rawProductList) {
        // One-time automatic bootstrap if the connected live Supabase project has not yet imported the 230 official products
        if (!isCatalogSeedingInProgress() && rawProductList.length < 200) {
          const seedResult = await ensureOfficialCatalogSeeded(rawProductList, cats);
          if (!mountedRef.current || myVersion !== loadVersionRef.current) return;
          if (seedResult.seeded) {
            toast.success(
              lang === "bn"
                ? `অফিশিয়াল হ্যামকো ক্যাটালগের ${seedResult.insertedProducts}টি পণ্য ডাটাবেজে যুক্ত হয়েছে`
                : `Synced ${seedResult.insertedProducts} official Hamko Cookware products & ${seedResult.insertedCategories} categories to database`,
            );
            await loadData(false);
            return;
          }
        }

        const validRemote = filterActiveProducts(rawProductList as Product[], deletedIds).filter(
          (rp) => !isDeleteInFlight("products", rp.id)
        );

        const enrichedRemote: Product[] = validRemote.map((rp: any) => {
          const resolvedCat = (rp.category_id && catMap.has(rp.category_id))
            ? catMap.get(rp.category_id)
            : (rp.category || null);
          const remoteStock = getEffectiveStockQuantity(rp);
          const resolvedCost = getProductPurchasePrice(rp);
          const resolvedDp = rp.unit_price ?? rp.dealer_price ?? rp.dp_price ?? rp.price ?? 0;

          let candidateTiers: any = rp.price_tiers;
          if (typeof candidateTiers === "string") {
            try { candidateTiers = JSON.parse(candidateTiers); } catch { candidateTiers = undefined; }
          }
          const resolvedPriceTiers = Array.isArray(candidateTiers) ? candidateTiers : [];

          return {
            ...rp,
            unit_price: resolvedDp,
            dealer_price: resolvedDp,
            category: resolvedCat,
            purchase_cost: resolvedCost > 0 ? resolvedCost : null,
            distributor_price: resolvedCost > 0 ? resolvedCost : (Number(rp.distributor_price) || 0),
            purchase_price: resolvedCost > 0 ? resolvedCost : null,
            cost_price: resolvedCost > 0 ? resolvedCost : null,
            stock_quantity: remoteStock,
            stock: remoteStock,
            reorder_level: getEffectiveReorderLevel(rp),
            price_tiers: resolvedPriceTiers,
          } as Product;
        });

        const merged: Product[] = enrichedRemote.sort((a: Product, b: Product) =>
          (a.name || "").localeCompare(b.name || "")
        );

        // Persist authoritative live cloud catalog back to localStorage silently (SYNC-03: reads must NEVER broadcast cross-device mutations)
        if (merged.length > 0) {
          reconcileProductsWithRemote(merged as any, { persist: true, silent: true });
          if (mountedRef.current) setProducts(merged);
        } else {
          const existingLocal = filterActiveProducts(getProducts() as Product[], deletedIds);
          if (mountedRef.current && existingLocal.length === 0) {
            setProducts([]);
          }
        }
        if (isManual) {
          toast.success(lang === "bn" ? `ক্লাউড ডাটাবেজ থেকে ${merged.length}টি পণ্য সিন্ক হয়েছে` : `Live sync: ${merged.length} products loaded from cloud`);
        }
      } else {
        const storedLocal = getLocalData<Product[]>(STORAGE_KEYS.PRODUCTS, []);
        const localList: Product[] = filterActiveProducts(
          Array.isArray(storedLocal) ? storedLocal : [],
          deletedIds,
        )
          .map((p: any) => {
            const resolvedCost = getProductPurchasePrice(p);
            const resolvedDp = firstPositivePrice(p.unit_price, p.dp_price, p.selling_price, p.dealer_price, p.price);
            return {
              ...p,
              unit_price: resolvedDp,
              dealer_price: resolvedDp,
              purchase_cost: resolvedCost > 0 ? resolvedCost : null,
              distributor_price: resolvedCost > 0 ? resolvedCost : (Number(p.distributor_price) || 0),
              category: (p.category_id && catMap.has(p.category_id)) ? catMap.get(p.category_id) : (p.category || null),
            };
          })
          .sort((a: Product, b: Product) => (a.name || "").localeCompare(b.name || ""));
        setProducts(localList);
      }
    } catch (err) {
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;
      console.warn("Using local product cache due to fetch error:", err);
      const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
      const storedLocal = getLocalData<Product[]>(STORAGE_KEYS.PRODUCTS, []);
      const localList: Product[] = filterActiveProducts(
        Array.isArray(storedLocal) ? storedLocal : [],
        deletedIds,
      )
        .sort((a: Product, b: Product) => (a.name || "").localeCompare(b.name || ""));
      setProducts(localList);
    } finally {
      if (mountedRef.current && myVersion === loadVersionRef.current) setLoading(false);
    }
  }

  // Lookup map of all DB categories by ID (with embedded product.category fallback)
  const categoriesByIdMap = useMemo(() => {
    const map = new Map<string, { id: string; name: string }>();
    (categories || []).forEach((c) => {
      if (c?.id && c?.name) map.set(String(c.id), { id: String(c.id), name: String(c.name) });
    });
    (products || []).forEach((p) => {
      const cid = p?.category_id ? String(p.category_id) : (p?.category && typeof p.category === "object" && p.category.id ? String(p.category.id) : "");
      const cname = p?.category && typeof p.category === "object" && p.category.name ? String(p.category.name).trim() : "";
      if (cid && cname && !map.has(cid)) map.set(cid, { id: cid, name: cname });
    });
    return map;
  }, [categories, products]);

  // Dynamically derive unique, trimmed, case-insensitive, typo-normalized categories directly from active products
  const filterCategoryOptions = useMemo(() => {
    return extractUniqueProductCategories(products as any[], categoriesByIdMap);
  }, [products, categoriesByIdMap]);

  // Deduplicated categories for the Category Manager modal (canonicalized & case-insensitive unique)
  const deduplicatedManagedCategories = useMemo(() => {
    const seen = new Map<string, Category>();
    (categories || []).forEach((c) => {
      if (!c?.id || !c?.name) return;
      const canonical = canonicalizeCategoryName(c.name);
      const key = canonical.toLowerCase();
      if (!seen.has(key)) {
        seen.set(key, { ...c, name: canonical });
      }
    });
    return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [categories]);

  const filtered = useMemo(() => {
    const s = search.trim().toLowerCase();
    return [...products]
      .filter((p: Product) => {
        const matchSearch =
          !s ||
          (p.name || "").toLowerCase().includes(s) ||
          (p.sku_code || p.sku || "").toLowerCase().includes(s) ||
          (p.brand ?? "").toLowerCase().includes(s);
        if (!matchSearch) return false;
        if (!catFilter) return true;

        // Support matching by canonical normalized category key (or legacy category UUID)
        if (p.category_id === catFilter) return true;
        const catId = p.category_id ? String(p.category_id) : "";
        const rawCatName =
          (p.category && typeof p.category === "object" ? p.category.name : typeof p.category === "string" ? p.category : "") ||
          (catId ? categoriesByIdMap.get(catId)?.name : "") ||
          "";
        return getCategoryNormalizationKey(rawCatName) === catFilter;
      })
      .sort((a: Product, b: Product) => (a.name || "").localeCompare(b.name || ""));
  }, [products, search, catFilter, categoriesByIdMap]);

  function handleEditProduct(product: Product) {
    if (!canManageProducts) {
      toast.error("You do not have permission to edit products.");
      return;
    }
    setSelectedProduct(product);
    setEditing(product);
    const dpVal = firstPositivePrice(
      product.unit_price,
      (product as any).dp_price,
      (product as any).selling_price,
      (product as any).price,
      (product as any).dealer_price,
      (product as any).base_price,
    );
    const purchaseCost = firstPositivePrice(
      (product as any).purchase_cost,
      product.distributor_price,
      (product as any).distributorPrice,
      (product as any).purchase_price,
      (product as any).cost_price,
    );
    setForm({
      id: product.id,
      sku: product.sku_code || "",
      sku_code: product.sku_code || "",
      name: product.name || "",
      brand: product.brand || "",
      category_id: product.category_id || (typeof product.category === "object" ? product.category?.id : "") || "",
      base_price: dpVal,
      unit_price: dpVal,
      dp_price: dpVal,
      selling_price: dpVal,
      price: dpVal,
      dealer_price: dpVal,
      purchase_cost: purchaseCost,
      distributor_price: purchaseCost,
      reorder_level: product.reorder_level ?? 10,
      unit: product.unit || "pcs",
      is_active: product.is_active ?? true,
      price_tiers: product.price_tiers || [],
    });
    setIsEditOpen(true);
    setIsEditModalOpen(true);
    setDialogOpen(true);
  }

  const handleEdit = handleEditProduct;
  const openEditModal = handleEditProduct;
  const openEdit = handleEditProduct;

  function openNew() {
    if (!canManageProducts) {
      toast.error("You do not have permission to add products.");
      return;
    }
    setSelectedProduct(null);
    setEditing(null);
    setForm({
      sku: "",
      sku_code: "",
      name: "",
      brand: "",
      category_id: "",
      base_price: 0,
      unit_price: 0,
      purchase_cost: 0,
      distributor_price: 0,
      reorder_level: 10,
      unit: "pcs",
      is_active: true,
    });
    setIsEditOpen(true);
    setIsEditModalOpen(true);
    setDialogOpen(true);
  }

  function handleCloseModal() {
    setDialogOpen(false);
    setIsEditOpen(false);
    setIsEditModalOpen(false);
    setSelectedProduct(null);
    setEditing(null);
    setForm({
      sku: "",
      sku_code: "",
      name: "",
      brand: "",
      category_id: "",
      base_price: 0,
      unit_price: 0,
      purchase_cost: 0,
      distributor_price: 0,
      reorder_level: 10,
      unit: "pcs",
      is_active: true,
    });
  }

  async function addProduct(baseDbPayload: Record<string, any>, category: Category | null, purchaseCost: number | null) {
    const costValue = purchaseCost ?? baseDbPayload.purchase_cost ?? baseDbPayload.distributor_price ?? 0;
    const finalDp = Math.max(0, r2(parseFloat(String(baseDbPayload.unit_price ?? baseDbPayload.dealer_price ?? 0)) || 0));

    // Construct clean payload strictly adhering to physical PostgreSQL columns
    const payload = filterProductPayloadForSupabase(baseDbPayload);
    payload.unit_price = finalDp;
    payload.dealer_price = finalDp;
    payload.distributor_price = costValue;
    payload.price_tiers = baseDbPayload.price_tiers || [];
    payload.updated_at = new Date().toISOString();

    console.log("Adding product payload:", payload);

    const cleanPayload = sanitizeProductPayload(payload, true);
    let res = await executeWithSchemaResilience("products", cleanPayload, (p) =>
      supabase
        .from("products")
        .insert(p)
        .select("*, category:categories(*)")
        .single(),
    );

    // Clean SKU reuse fallback if an un-migrated database still has global UNIQUE(sku_code)
    // and an archived (is_active = false) product holds the same SKU.
    if (
      res.error &&
      (res.error.code === "23505" || String(res.error.message || "").toLowerCase().includes("sku_code")) &&
      cleanPayload.sku_code
    ) {
      const { data: archivedDup } = await supabase
        .from("products")
        .select("id, sku_code, is_active")
        .eq("sku_code", cleanPayload.sku_code)
        .eq("is_active", false)
        .maybeSingle();

      if (archivedDup?.id) {
        const archivedSku = `${String(archivedDup.sku_code).trim()}__ARCHIVED_${String(archivedDup.id).slice(0, 8)}`;
        const { error: releaseErr } = await supabase
          .from("products")
          .update({ sku_code: archivedSku, updated_at: new Date().toISOString() })
          .eq("id", archivedDup.id);

        if (!releaseErr) {
          res = await executeWithSchemaResilience("products", cleanPayload, (p) =>
            supabase
              .from("products")
              .insert(p)
              .select("*, category:categories(*)")
              .single(),
          );
        }
      }
    }

    if (res.error || !res.data) {
      console.error("Supabase product insert error:", res.error);
      const errMsg = res.error?.message || "Failed to add product to database";
      toast.error(`Database insert failed: ${errMsg}`);
      throw new Error(errMsg);
    }

    const createdProduct: Product = {
      ...(res.data as Product),
      unit_price: finalDp,
      dealer_price: finalDp,
      dp_price: finalDp,
      selling_price: finalDp,
      price: finalDp,
      base_price: finalDp,
      distributor_price: costValue,
      purchase_cost: costValue,
      cost_price: costValue,
      purchase_price: costValue,
      category_id: baseDbPayload.category_id,
      category: category || (res.data as any)?.category,
      price_tiers: baseDbPayload.price_tiers || [],
      updated_at: new Date().toISOString(),
      _modifiedAt: Date.now(),
      _unsynced: false,
      is_offline: false,
    };

    // Pure state update + separate localStorage persistence (never mutate storage inside React updater)
    const nextSorted = [createdProduct, ...products.filter((p) => p.id !== createdProduct.id)].sort((a, b) =>
      (a.name || "").localeCompare(b.name || "")
    );
    setProducts(nextSorted);
    setLocalData(STORAGE_KEYS.PRODUCTS, nextSorted);

    await queryClient.invalidateQueries({ queryKey: ["products"] });
    dispatchGlobalStateUpdate({ type: "product_created", recordId: createdProduct.id });

    toast.success(t("created"));
    handleCloseModal();
  }

  async function updateProduct(id: string, baseDbPayload: Record<string, any>, category: Category | null, purchaseCost: number | null) {
    const costValue = purchaseCost ?? baseDbPayload.purchase_cost ?? baseDbPayload.distributor_price ?? 0;
    const finalDp = Math.max(0, r2(parseFloat(String(baseDbPayload.unit_price ?? baseDbPayload.dealer_price ?? 0)) || 0));

    // Construct clean payload strictly adhering to physical PostgreSQL columns
    const payload = filterProductPayloadForSupabase(baseDbPayload);
    payload.unit_price = finalDp;
    payload.dealer_price = finalDp;
    payload.distributor_price = costValue;
    payload.price_tiers = baseDbPayload.price_tiers || [];
    payload.updated_at = new Date().toISOString();

    console.log("Updating product payload:", payload);

    const cleanPayload = sanitizeProductPayload(payload);
    const res = await executeWithSchemaResilience("products", cleanPayload, (p) =>
      supabase
        .from("products")
        .update(p)
        .eq("id", id)
        .select("*, category:categories(*)")
        .single(),
    );

    if (res.error || !res.data) {
      console.error("Supabase product update error:", res.error);
      const errMsg = res.error?.message || "Failed to update product in database";
      toast.error(`Database update failed: ${errMsg}`);
      throw new Error(errMsg);
    }

    const updatedProduct: Product = {
      ...(selectedProduct || editing || {}),
      ...(res.data as Product),
      id,
      is_active: baseDbPayload.is_active !== undefined ? Boolean(baseDbPayload.is_active) : ((res.data as any)?.is_active ?? true),
      unit_price: finalDp,
      dealer_price: finalDp,
      dp_price: finalDp,
      selling_price: finalDp,
      price: finalDp,
      base_price: finalDp,
      distributor_price: costValue,
      purchase_cost: costValue,
      cost_price: costValue,
      purchase_price: costValue,
      category_id: baseDbPayload.category_id,
      category: category || (res.data as any)?.category,
      price_tiers: baseDbPayload.price_tiers,
      updated_at: new Date().toISOString(),
      _modifiedAt: Date.now(),
      _unsynced: false,
      is_offline: false,
    };

    // Pure state update + separate localStorage persistence
    const nextSorted = products
      .map((item) => (String(item.id) === String(id) ? updatedProduct : item))
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    setProducts(nextSorted);
    setLocalData(STORAGE_KEYS.PRODUCTS, nextSorted);

    await queryClient.invalidateQueries({ queryKey: ["products"] });
    dispatchGlobalStateUpdate({ type: "product_updated", recordId: id });

    toast.success(t("updated"));
    handleCloseModal();
  }

  async function deleteProduct(p: Product) {
    if (deletingProductId) return;
    if (!canManageProducts) {
      toast.error("You do not have permission to delete products.");
      return;
    }
    if (!confirm(t("confirmDelete"))) return;

    setDeletingProductId(p.id);
    markDeleteInFlight("products", p.id);
    const nowIso = new Date().toISOString();
    let softDeleted = false;

    try {
      // 1. Prefer atomic Postgres RPC (handles hard delete vs soft-archive + inventory cleanup atomically)
      let rpcHandled = false;
      const { data: rpcDelData, error: rpcDelErr } = await supabase.rpc("delete_product_atomic", {
        p_product_id: p.id,
      });
      if (!rpcDelErr && rpcDelData) {
        rpcHandled = true;
        softDeleted = String((rpcDelData as any)?.mode || "").toLowerCase() === "archived";
      } else if (rpcDelErr && !isRpcMissingError(rpcDelErr)) {
        toast.error(`Failed to delete product: ${rpcDelErr.message}`);
        return;
      }

      if (!rpcHandled) {
        // Fallback ONLY when atomic RPC is not yet deployed on this DB
        const { data: deletedRows, error: delErr } = await supabase
          .from("products")
          .delete()
          .eq("id", p.id)
          .select("id");

        if (delErr) {
          const msgLower = String(delErr.message || "").toLowerCase();
          const isFkRef =
            delErr.code === "23503" ||
            msgLower.includes("foreign key") ||
            msgLower.includes("violates foreign key");

          if (!isFkRef) {
            toast.error(`Failed to delete product: ${delErr.message}`);
            return;
          }

          // 2. Product is referenced by historical orders/invoices:
          //    Soft-deactivate (`is_active: false`) while PERMANENTLY PRESERVING its original `name` and `sku_code`!
          const { data: archivedRows, error: archiveErr } = await supabase
            .from("products")
            .update({
              is_active: false,
              stock_quantity: 0,
              updated_at: nowIso,
            })
            .eq("id", p.id)
            .select("id");

          if (archiveErr) {
            toast.error(`Failed to archive referenced product: ${archiveErr.message}`);
            return;
          }
          if (!archivedRows || archivedRows.length === 0) {
            toast.error("Permission denied: Database blocked archiving this product.");
            return;
          }
          softDeleted = true;
        } else if (!deletedRows || deletedRows.length === 0) {
          const { data: stillExists } = await supabase
            .from("products")
            .select("id")
            .eq("id", p.id)
            .maybeSingle();
          if (stillExists) {
            toast.error("Permission denied: Database blocked deletion of this product.");
            return;
          }
        }

        // Clean up orphan inventory rows for the deleted/archived product
        await supabase.from("inventory").delete().eq("product_id", p.id);
      }

      // 3. Persist deletion in deleted IDs tombstone set ONLY after DB confirmed
      saveDeletedId(STORAGE_KEYS.DELETED_PRODUCTS, p.id);

      // 4. Update state and localStorage for products & inventory (CRUD-12: keep state updater pure)
      const remainingProducts = products.filter((item) => item.id !== p.id);
      setProducts(remainingProducts);
      setLocalData(STORAGE_KEYS.PRODUCTS, remainingProducts);
      try {
        const localInv = getLocalData<any[]>(STORAGE_KEYS.INVENTORY, []);
        if (Array.isArray(localInv) && localInv.some((inv) => String(inv.product_id) === String(p.id))) {
          setLocalData(
            STORAGE_KEYS.INVENTORY,
            localInv.filter((inv) => String(inv.product_id) !== String(p.id))
          );
        }
      } catch {
        // ignore local inventory cleanup errors
      }

      // 5. Preserve original product name & SKU snapshots on all historical local orders (DEL-06)
      try {
        const currentOrders = getOrders();
        let ordersUpdated = false;
        const nextOrders = currentOrders.map((ord: any) => {
          const items = ord.order_items || ord.items;
          if (Array.isArray(items) && items.some((it: any) => String(it.product_id) === String(p.id))) {
            ordersUpdated = true;
            const preservedItems = items.map((it: any) => {
              if (String(it.product_id) !== String(p.id)) return it;
              const preservedName = it.product_name || it.product?.name || p.name;
              const preservedSku = it.sku_code || it.product?.sku_code || p.sku_code;
              return {
                ...it,
                product_name: preservedName,
                sku_code: preservedSku,
                product: {
                  ...(it.product || {}),
                  id: p.id,
                  name: preservedName,
                  sku_code: preservedSku,
                  is_active: false,
                },
              };
            });
            return {
              ...ord,
              order_items: preservedItems,
              items: preservedItems,
            };
          }
          return ord;
        });
        if (ordersUpdated) {
          setLocalData(STORAGE_KEYS.ORDERS, nextOrders);
        }
      } catch (err) {
        console.warn("Historical order product snapshot preservation notice:", err);
      }

      window.dispatchEvent(new Event("sales_erp_storage_update"));
      dispatchGlobalStateUpdate({ type: "product_deleted", recordId: p.id });

      toast.success(
        softDeleted
          ? "Product archived (original product name preserved on historical invoices)"
          : t("deleted")
      );
    } catch (err: any) {
      console.error("Supabase product delete exception:", err);
      toast.error(`Failed to delete product: ${err?.message || "Server error"}`);
    } finally {
      clearDeleteInFlight("products", p.id);
      setDeletingProductId(null);
    }
  }

  async function handleSaveProduct(productData?: ProductFormData) {
    if (saving) return;
    if (!canManageProducts) {
      toast.error("You do not have permission to manage products.");
      return;
    }
    const data = productData || (form as any);
    const sku = sanitizeFormulaInput(data.sku_code);
    const name = sanitizeFormulaInput(data.name);
    const brand = data.brand ? sanitizeFormulaInput(data.brand) : null;
    if (!name || !sku) {
      toast.error("Valid Name and SKU required (formula characters =, +, -, @ prohibited)");
      return;
    }
    setSaving(true);
    try {
      const activeProduct = selectedProduct || editing || (data?.id ? products.find((p) => p.id === data.id) : null);
      const category = categories.find((c) => c.id === data.category_id) ?? null;
      const categoryId = data.category_id || null;
      const rawDp = data.dp_price ?? data.unit_price ?? data.selling_price ?? data.price ?? (data as any).base_price ?? (data as any).dealer_price ?? 0;
      const finalDp = Math.max(0, r2(parseFloat(String(rawDp)) || 0));

      // Properly extract and parse Company Purchase Price (Cost)
      const rawCost = data.purchase_cost ?? data.distributor_price ?? data.cost_price ?? data.purchase_price ?? 0;
      const purchaseCost = Math.max(0, r2(parseFloat(String(rawCost)) || 0));
      const distributorPrice = purchaseCost;
      const dealerPrice = finalDp; // DP = Dealer Price (Selling Base Rate)
      const reorderLevel = getEffectiveReorderLevel(data);
      const unit = data.unit?.trim() || "pcs";
      const isActive = data.is_active ?? true;

      // Zod validation to ensure DP and required fields are valid and never NaN/undefined
      const validationResult = productSchema.safeParse({
        ...data,
        name,
        sku_code: sku,
        brand,
        unit_price: finalDp,
        dp_price: finalDp,
        dealer_price: finalDp,
        distributor_price: purchaseCost,
      });

      if (!validationResult.success) {
        const errMsg = validationResult.error.errors[0]?.message || "Product validation failed";
        toast.error(errMsg);
        return;
      }

      // Map and clean price tiers - filter out empty tier names
      let rawInputTiers = data.price_tiers;
      if (typeof rawInputTiers === "string") {
        try { rawInputTiers = JSON.parse(rawInputTiers); } catch { rawInputTiers = []; }
      }
      const priceTiers: {
        name: string;
        tier1?: number | null;
        tier2?: number | null;
        tier3?: number | null;
        price: number;
        rate: number;
      }[] = Array.isArray(rawInputTiers)
        ? rawInputTiers
          .filter((t: any) => t && typeof t.name === "string" && sanitizeFormulaInput(t.name).length > 0)
          .map((t: any) => {
            const t1 = parseTierPercent(t.tier1);
            const t2 = parseTierPercent(t.tier2);
            const t3 = parseTierPercent(t.tier3);
            const hasChain = t1 !== null || t2 !== null || t3 !== null;
            const rawNumeric = parseFloat(String(t.price != null && t.price !== "" ? t.price : t.rate));
            const val = hasChain && finalDp > 0
              ? calculateChainedTierPrice(finalDp, t1, t2, t3)
              : Math.max(0, r2(Number.isFinite(rawNumeric) ? rawNumeric : (finalDp > 0 ? finalDp : 0)));
            return {
              name: formatTierLabel(sanitizeFormulaInput(t.name)),
              ...(t1 !== null ? { tier1: t1 } : {}),
              ...(t2 !== null ? { tier2: t2 } : {}),
              ...(t3 !== null ? { tier3: t3 } : {}),
              price: val,
              rate: val,
            };
          })
        : [];

      const baseDbPayload: Record<string, any> = {
        sku_code: sku,
        name: name,
        brand: brand,
        category_id: categoryId,
        unit_price: finalDp,
        dealer_price: dealerPrice,
        distributor_price: distributorPrice,
        purchase_cost: purchaseCost,
        // CALC-02: Only set stock_quantity on NEW product creation; never overwrite live cloud stock on metadata/price edits!
        ...(activeProduct ? {} : { stock_quantity: 0 }),
        reorder_level: reorderLevel,
        unit: unit,
        is_active: isActive,
        price_tiers: priceTiers,
      };

      // CALC-04: Sync legacy tier columns using normalized keys so dotted tiers ("D.10", "D.12", "B.12", "D1B.14") match cleanly
      const d10Tier = priceTiers.find((t: any) => normalizeTierKey(t.name) === "D10");
      const b12Tier = priceTiers.find((t: any) => {
        const k = normalizeTierKey(t.name);
        return k === "B12" || k === "D1B12";
      });
      if (d10Tier) baseDbPayload.d10_price = r2(Number(d10Tier.price));
      else if ((data as any).d10_price != null && Number((data as any).d10_price) <= finalDp) baseDbPayload.d10_price = r2(Number((data as any).d10_price));

      if (b12Tier) baseDbPayload.b12_price = r2(Number(b12Tier.price));
      else if ((data as any).b12_price != null && Number((data as any).b12_price) <= finalDp) baseDbPayload.b12_price = r2(Number((data as any).b12_price));

      const d12Tier = priceTiers.find((t: any) => normalizeTierKey(t.name) === "D12");
      const b14Tier = priceTiers.find((t: any) => {
        const k = normalizeTierKey(t.name);
        return k === "B14" || k === "D1B14";
      });
      if (d12Tier) baseDbPayload.d12_price = r2(Number(d12Tier.price));
      else if ((data as any).d12_price != null && Number((data as any).d12_price) <= finalDp) baseDbPayload.d12_price = r2(Number((data as any).d12_price));
      if (b14Tier) baseDbPayload.b14_price = r2(Number(b14Tier.price));
      else if ((data as any).b14_price != null && Number((data as any).b14_price) <= finalDp) baseDbPayload.b14_price = r2(Number((data as any).b14_price));

      if ((data as any).image_url != null) baseDbPayload.image_url = (data as any).image_url;

      const targetId = activeProduct?.id || data?.id;
      if (targetId) {
        await updateProduct(targetId, baseDbPayload, category, purchaseCost);
      } else {
        await addProduct(baseDbPayload, category, purchaseCost);
      }
    } catch (e: any) {
      toast.error(e.message || "Failed to save product");
    } finally {
      setSaving(false);
    }
  }

  const save = handleSaveProduct;

  const remove = deleteProduct;

  function formatCategoryDbError(err: any, fallbackAction: string): string {
    if (!err) return fallbackAction;
    const code = err.code ? `[${err.code}] ` : "";
    const msg = String(err.message || fallbackAction).trim();
    const extra = [err.details, err.hint].filter(Boolean).join(" — ");
    if (err.code === "23503") {
      return `${code}Foreign key constraint prevented deletion: products still reference this category. (${msg})`;
    }
    if (err.code === "42501") {
      return `${code}Permission denied by Supabase RLS policy: ${msg}${extra ? ` (${extra})` : ""}`;
    }
    if (err.code === "23505") {
      return `${code}A category with this name already exists in the database.`;
    }
    return `${code}${msg}${extra ? ` (${extra})` : ""}`;
  }

  async function handleCreateCategory() {
    if (!canManageProducts) {
      toast.error("Access Denied: Only Administrators or Sales Managers can manage categories.");
      return;
    }
    if (savingCat) return;
    const catName = canonicalizeCategoryName(newCatName);
    if (!catName) {
      toast.error("Category name required");
      return;
    }

    // Data integrity validation: prevent case-insensitive or misspelled duplicates (e.g., "Blander" vs "Blender")
    const targetKey = getCategoryNormalizationKey(catName);
    const existingMatch = categories.find(
      (c: Category) => getCategoryNormalizationKey(c.name) === targetKey,
    );
    if (existingMatch) {
      setForm((prev: any) => ({ ...prev, category_id: existingMatch.id }));
      toast.info(`Category "${existingMatch.name}" already exists — selected existing category.`);
      setNewCatName("");
      setCatModalOpen(false);
      return;
    }

    setSavingCat(true);
    try {
      // 1. Insert directly into Supabase and require confirmed database row before updating UI
      const { data, error } = await supabase
        .from("categories")
        .insert({ name: catName })
        .select("id, name, description, created_at")
        .single();

      if (error) {
        console.error("Supabase category insert failed:", error);
        toast.error(formatCategoryDbError(error, `Failed to create category "${catName}"`));
        return;
      }
      if (!data || !data.id) {
        toast.error(
          `Failed to create category "${catName}": database did not return the created row (check RLS INSERT policy).`,
        );
        return;
      }

      const createdCat = data as Category;

      // 2. Update local state & localStorage ONLY after Supabase confirmation
      const updatedCats = [...categories.filter((c: Category) => c.id !== createdCat.id), createdCat].sort(
        (a: Category, b: Category) => a.name.localeCompare(b.name),
      );
      setCategories(updatedCats);
      setLocalData(STORAGE_KEYS.CATEGORIES, updatedCats);
      window.dispatchEvent(new Event("sales_erp_storage_update"));
      dispatchGlobalStateUpdate({ type: "category_created", recordId: createdCat.id });

      // 3. Set newly created category as active selection in product form
      setForm((prev: any) => ({ ...prev, category_id: createdCat.id }));

      toast.success(`Category "${createdCat.name}" created`);
      setNewCatName("");
      setCatModalOpen(false);
    } catch (err: any) {
      console.error("Category creation error:", err);
      toast.error(formatCategoryDbError(err, "Failed to create category"));
    } finally {
      setSavingCat(false);
    }
  }

  async function handleUpdateCategory() {
    if (!canManageProducts) {
      toast.error("Access Denied: Only Administrators or Sales Managers can manage categories.");
      return;
    }
    if (!editingCat || savingCat) return;
    const catName = canonicalizeCategoryName(newCatName);
    if (!catName) {
      toast.error("Category name required");
      return;
    }

    // Prevent renaming into an existing category (case-insensitive / alias collision)
    const targetKey = getCategoryNormalizationKey(catName);
    const conflict = categories.find(
      (c: Category) => c.id !== editingCat.id && getCategoryNormalizationKey(c.name) === targetKey,
    );
    if (conflict) {
      toast.error(`Category "${conflict.name}" already exists. Cannot create duplicate category.`);
      return;
    }

    setSavingCat(true);
    try {
      // 1. Update in database and verify affected row (prevents silent 0-row RLS failure)
      const { data: updatedRows, error } = await supabase
        .from("categories")
        .update({ name: catName })
        .eq("id", editingCat.id)
        .select("id, name, description, created_at");

      if (error) {
        console.error("Supabase category update failed:", error);
        toast.error(formatCategoryDbError(error, `Failed to update category "${editingCat.name}"`));
        return;
      }
      if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
        toast.error(
          `Update failed: database modified 0 rows for "${editingCat.name}". Check Supabase RLS UPDATE policy on categories.`,
        );
        return;
      }

      const confirmedCat = updatedRows[0] as Category;

      // 2. Update categories state & storage ONLY after Supabase confirmation
      const updatedCats = categories
        .map((c: Category) => (c.id === editingCat.id ? { ...c, ...confirmedCat, name: confirmedCat.name || catName } : c))
        .sort((a: Category, b: Category) => a.name.localeCompare(b.name));
      setCategories(updatedCats);
      setLocalData(STORAGE_KEYS.CATEGORIES, updatedCats);

      // 3. Update all linked products in state & storage cleanly (no side-effect inside React updater)
      const updatedLinkedProds = products.map((p: Product) =>
        (p.category_id === editingCat.id || (typeof p.category === "object" && (p.category as any)?.id === editingCat.id))
          ? { ...p, category_id: editingCat.id, category: { ...(typeof p.category === "object" ? p.category : {}), id: editingCat.id, name: confirmedCat.name || catName } }
          : p
      );
      setProducts(updatedLinkedProds);
      setLocalData(STORAGE_KEYS.PRODUCTS, updatedLinkedProds);

      dispatchGlobalStateUpdate({ type: "category_updated", recordId: editingCat.id });

      toast.success(`Category updated to "${confirmedCat.name || catName}"`);
      setEditingCat(null);
      setNewCatName("");
    } catch (err: any) {
      console.error("Category update error:", err);
      toast.error(formatCategoryDbError(err, "Failed to update category"));
    } finally {
      setSavingCat(false);
    }
  }

  async function handleDeleteCategory(catId: string, catName: string) {
    if (!canManageProducts) {
      toast.error("Access Denied: Only Administrators or Sales Managers can manage categories.");
      return;
    }
    if (deletingCatId) return;

    const localLinkedCount = products.filter(
      (p: Product) => p.category_id === catId || (typeof p.category === "object" && (p.category as any)?.id === catId),
    ).length;
    if (localLinkedCount > 0) {
      toast.warning(
        `Cannot delete "${catName}": ${localLinkedCount} active product(s) are currently linked to this category. Please reassign their category first.`,
      );
      return;
    }
    if (!confirm(`Are you sure you want to delete category "${catName}"?`)) return;

    setDeletingCatId(catId);
    markDeleteInFlight("categories", catId);
    try {
      // 1. Prefer atomic Postgres RPC (blocks active linked products, unlinks soft-deleted products, and deletes category in 1 tx)
      let rpcHandled = false;
      const { error: rpcCatErr } = await supabase.rpc("delete_category_atomic", {
        p_category_id: catId,
      });
      if (!rpcCatErr) {
        rpcHandled = true;
      } else if (!isRpcMissingError(rpcCatErr)) {
        toast.error(formatCategoryDbError(rpcCatErr, `Failed to delete category "${catName}"`));
        return;
      }

      if (!rpcHandled) {
        // Fallback ONLY if atomic RPC is not yet deployed on this DB
        const { count: liveActiveCount, error: activeCheckErr } = await supabase
          .from("products")
          .select("id", { count: "exact", head: true })
          .eq("category_id", catId)
          .neq("is_active", false);

        if (activeCheckErr) {
          console.error("Supabase linked-product check error:", activeCheckErr);
          toast.error(formatCategoryDbError(activeCheckErr, `Could not verify products linked to "${catName}"`));
          return;
        }
        if ((liveActiveCount ?? 0) > 0) {
          toast.warning(
            `Cannot delete "${catName}": ${liveActiveCount} active product(s) in the database are linked to this category. Please reassign them first.`,
          );
          return;
        }

        const { error: unlinkSoftDeletedErr } = await supabase
          .from("products")
          .update({ category_id: null })
          .eq("category_id", catId)
          .eq("is_active", false);
        if (unlinkSoftDeletedErr) {
          console.warn("Soft-deleted product category unlink notice:", unlinkSoftDeletedErr.message);
        }

        const { data: deletedRows, error } = await supabase
          .from("categories")
          .delete()
          .eq("id", catId)
          .select("id");

        if (error) {
          console.error("Supabase category delete failed:", error);
          toast.error(formatCategoryDbError(error, `Failed to delete category "${catName}"`));
          return;
        }

        if (!Array.isArray(deletedRows) || deletedRows.length === 0) {
          const { data: stillExists, error: verifyErr } = await supabase
            .from("categories")
            .select("id, name")
            .eq("id", catId)
            .maybeSingle();

          if (verifyErr) {
            console.error("Supabase category delete verification error:", verifyErr);
            toast.error(formatCategoryDbError(verifyErr, `Failed to confirm deletion of "${catName}"`));
            return;
          }

          if (stillExists) {
            toast.error(
              `Delete failed: database rejected deleting "${catName}" (0 rows affected). Your account may lack Supabase RLS DELETE permission on the categories table.`,
            );
            return;
          }
        }
      }

      // 5. Database deletion is verified — now update local state, cache, and tombstones
      saveDeletedId(STORAGE_KEYS.DELETED_CATEGORIES, catId);
      if (catName.trim()) {
        saveDeletedId(STORAGE_KEYS.DELETED_CATEGORIES, catName.trim().toLowerCase());
      }
      const updatedCats = categories.filter((c: Category) => c.id !== catId);
      setCategories(updatedCats);
      setLocalData(STORAGE_KEYS.CATEGORIES, updatedCats);

      if (editingCat?.id === catId) {
        setEditingCat(null);
        setNewCatName("");
      }
      if (form.category_id === catId) {
        setForm((prev: any) => ({ ...prev, category_id: null }));
      }
      if (catFilter && catFilter === getCategoryNormalizationKey(catName)) {
        setCatFilter("");
      }

      dispatchGlobalStateUpdate({ type: "category_deleted", recordId: catId });

      toast.success(`Category "${catName}" deleted`);
    } catch (err: any) {
      console.error("Category delete exception:", err);
      toast.error(formatCategoryDbError(err, `Failed to delete category "${catName}"`));
    } finally {
      clearDeleteInFlight("categories", catId);
      setDeletingCatId(null);
    }
  }

  function handleExport() {
    exportToExcel(
      "products",
      filtered.map((p: Product) => {
        const row: Record<string, unknown> = {
          SKU: p.sku_code || p.sku || "",
          Name: p.name,
          Brand: p.brand ?? "",
          Category: typeof p.category === "object" ? p.category?.name ?? "" : p.category ?? "",
          UnitPrice: p.unit_price,
        };

        // Restrict confidential procurement / distributor price to administrators only
        if (isAdmin) {
          row["DistributorPrice"] = p.distributor_price ?? p.purchase_cost ?? 0;
        }

        row["Stock"] = p.stock_quantity;
        row["ReorderLevel"] = p.reorder_level;
        row["Unit"] = p.unit;

        return row;
      })
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-1 flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative flex-1 max-w-sm">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder={t("search")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9 pr-9"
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
          <Select value={catFilter} onChange={(e) => setCatFilter(e.target.value)} className="sm:w-52">
            <option value="">{t("allCategories")}</option>
            {filterCategoryOptions.map((c) => (
              <option key={c.key} value={c.key}>
                {c.name} ({c.productCount})
              </option>
            ))}
          </Select>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={handleExport}><Download className="h-4 w-4" /> {t("exportExcel")}</Button>
          {canManageProducts && (
            <Button size="sm" onClick={openNew}><Plus className="h-4 w-4" /> {t("addProduct")}</Button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Card interactive>
          <CardContent className="p-4 flex items-center justify-between gap-3">
            <div>
              <p className="text-xs font-medium text-muted-foreground">{t("products")}</p>
              <p className="text-2xl font-bold tabular-nums tracking-tight mt-1 text-foreground">{lang === "bn" ? toBnDigit(products.length) : products.length}</p>
            </div>
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sky-500/12 text-sky-600 dark:bg-sky-500/15 dark:text-sky-400 ring-1 ring-inset ring-sky-500/20">
              <Package className="h-5 w-5" />
            </div>
          </CardContent>
        </Card>
        <Card interactive>
          <CardContent className="p-4 flex items-center justify-between gap-3">
            <div>
              <p className="text-xs font-medium text-muted-foreground">{t("allCategories")}</p>
              <p className="text-2xl font-bold tabular-nums tracking-tight mt-1 text-foreground">{lang === "bn" ? toBnDigit(filterCategoryOptions.length) : filterCategoryOptions.length}</p>
            </div>
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-500/12 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-400 ring-1 ring-inset ring-indigo-500/20">
              <Layers className="h-5 w-5" />
            </div>
          </CardContent>
        </Card>
      </div>

      <Card className="overflow-hidden">
        <CardContent className="p-0">
          {loading ? (
            <div className="flex h-64 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
          ) : filtered.length === 0 ? (
            <EmptyState icon={<Package className="h-10 w-10" />} title={t("noData")} />
          ) : (
            <div>
              {/* Informative Helper Note on DP vs. Retail Price */}
              <div className="px-4 py-2.5 bg-muted/40 border-b flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <div className="flex items-center gap-1.5">
                  <Info className="h-3.5 w-3.5 text-primary shrink-0" />
                  <span>
                    {lang === "bn"
                      ? "মূল্য নির্দেশিকা: DP (Dealer Price) হলো অনুমোদিত ডিলার ও রিটেইলার আউটলেটের পাইকারি বিক্রয় রেট। সাধারণ একক মূল্য খুচরা/MRP রেট নির্দেশ করে।"
                      : "Pricing Guide: DP (Dealer Price) represents the wholesale base tier rate for authorized dealers & retail outlets (distinct from retail MRP)."}
                  </span>
                </div>
                <Badge variant="outline" className="text-[11px] font-normal border-primary/30 text-primary">
                  {lang === "bn" ? "ডিলার পাইকারি রেট" : "Wholesale Dealer Rate"}
                </Badge>
              </div>

              {/* Mobile & Tablet Product Cards (< 1024px) */}
              <div data-mobile-card-stack="" className="block lg:hidden">
                {filtered.map((p: Product) => {
                  const dpPrice = p.unit_price ?? (p as any).dp_price ?? (p as any).selling_price ?? (p as any).price ?? (p as any).dealer_price ?? 0;
                  return (
                    <div key={p.id} className="p-4 space-y-2.5 bg-transparent hover:bg-white/40 dark:hover:bg-white/[0.04] transition-colors">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <button
                            type="button"
                            onClick={() => navigate(`/inventory?search=${encodeURIComponent(p.name)}`)}
                            className="font-semibold text-base text-left text-foreground hover:text-primary hover:underline transition-colors leading-snug"
                            title="Click to view stock in Inventory"
                          >
                            {p.name}
                          </button>
                          <p className="text-xs text-muted-foreground mt-0.5">{p.brand || "—"}</p>
                        </div>
                        <Badge variant="outline" className="font-mono text-[10px] shrink-0 border-border/70">
                          {p.sku_code}
                        </Badge>
                      </div>

                      <div className="flex items-center justify-between text-xs pt-1">
                        <Badge variant="secondary" className="text-[10px]">
                          {p.category?.name ?? "General"}
                        </Badge>
                        <div className="text-right">
                          <span className="text-[10px] text-muted-foreground block">Dealer Price (DP)</span>
                          <span className="font-mono text-sm font-bold text-foreground">{formatBDT(dpPrice)}</span>
                        </div>
                      </div>

                      {canManageProducts && (
                        <div className="flex items-center justify-end gap-1.5 pt-2 border-t border-border/40">
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-8 text-xs gap-1 flex-1"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleEditProduct(p);
                            }}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                            <span>{t("edit")}</span>
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-8 text-xs gap-1 text-destructive hover:bg-destructive/10 border-destructive/30"
                            onClick={(e) => {
                              e.stopPropagation();
                              remove(p);
                            }}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span>{t("delete")}</span>
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Desktop Table (screens lg+ >= 1024px) */}
              <div className="hidden lg:block border rounded-lg max-w-full">
                <Table containerClassName="max-h-[calc(100vh-280px)] rounded-lg">
                  <TableHeader className="sticky top-0 z-20 bg-white/90 dark:bg-slate-900/90 backdrop-blur-md shadow-xs">
                    <TableRow className="border-b hover:bg-transparent">
                      <TableHead className="w-28 min-w-[100px]">{t("skuCode")}</TableHead>
                      <TableHead className="min-w-[200px]">{t("productName")}</TableHead>
                      <TableHead className="min-w-[120px]">{t("category")}</TableHead>
                      <TableHead className="text-right min-w-[150px]">
                        <div className="flex items-center justify-end gap-1.5">
                          <span>{lang === "bn" ? "ডিলার মূল্য (DP)" : "DP (Dealer Price)"}</span>
                          <span
                            className="inline-flex cursor-help text-muted-foreground hover:text-foreground transition-colors"
                            title={
                              lang === "bn"
                                ? "ডিলার মূল্য (DP): ডিলার ও রিটেইলার আউটলেটের পাইকারি বিক্রয় রেট (খুচরা বা MRP নয়)"
                                : "Dealer Price (DP): Wholesale base tier rate for dealers & retail outlets (distinct from retail MRP)"
                            }
                          >
                            <HelpCircle className="h-3.5 w-3.5" />
                          </span>
                        </div>
                      </TableHead>
                      {canManageProducts && (
                        <TableHead className="text-right w-24 min-w-[90px]">{t("actions")}</TableHead>
                      )}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filtered.map((p: Product) => {
                      return (
                        <TableRow key={p.id}>
                          <TableCell className="font-mono text-xs whitespace-nowrap">{p.sku_code}</TableCell>
                          <TableCell className="min-w-[200px]">
                            <div>
                              <button
                                type="button"
                                onClick={() => navigate(`/inventory?search=${encodeURIComponent(p.name)}`)}
                                className="font-medium text-left text-foreground hover:text-primary hover:underline transition-colors"
                                title="Click to view stock and transactions in Inventory"
                              >
                                {p.name}
                              </button>
                              <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                                <p className="text-xs text-muted-foreground">{p.brand ?? "—"}</p>
                                {(() => {
                                  const stockState = classifyProductStock(p);
                                  const effStock = getEffectiveStockQuantity(p);
                                  const effReorder = getEffectiveReorderLevel(p);
                                  if (stockState === "out_of_stock") {
                                    return (
                                      <Badge variant="destructive" className="text-[10px] py-0 px-1.5 h-4">
                                        {t("outOfStock")} (0)
                                      </Badge>
                                    );
                                  }
                                  if (stockState === "low_stock") {
                                    return (
                                      <Badge variant="warning" className="text-[10px] py-0 px-1.5 h-4">
                                        {t("lowStockAlert")} ({effStock}/{effReorder})
                                      </Badge>
                                    );
                                  }
                                  return null;
                                })()}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-sm whitespace-nowrap">{p.category?.name ?? "—"}</TableCell>
                          <TableCell
                            className="text-right font-mono text-xs font-semibold whitespace-nowrap"
                            title={
                              lang === "bn"
                                ? "ডিলার মূল্য (DP): অনুমোদিত ডিলার ও আউটলেটের পাইকারি বিক্রয় রেট"
                                : "DP (Dealer Price): Wholesale base tier rate for dealers & retail outlets"
                            }
                          >
                            {formatBDT(p.unit_price ?? (p as any).dp_price ?? (p as any).selling_price ?? (p as any).price ?? (p as any).dealer_price ?? 0)}
                          </TableCell>
                          {canManageProducts && (
                            <TableCell className="text-right whitespace-nowrap">
                              <div className="flex justify-end gap-1">
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleEditProduct(p);
                                  }}
                                  title={t("edit")}
                                  aria-label={`Edit ${p.name}`}
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    remove(p);
                                  }}
                                  title={t("delete")}
                                  aria-label={`Delete ${p.name}`}
                                >
                                  <Trash2 className="h-3.5 w-3.5 text-destructive" />
                                </Button>
                              </div>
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

      {/* Edit / Add Product Modal */}
      {canManageProducts && (
        <EditProductModal
          open={isEditOpen || isEditModalOpen || dialogOpen}
          isOpen={isEditOpen || isEditModalOpen || dialogOpen}
          onClose={handleCloseModal}
          editing={selectedProduct || editing}
          selectedProduct={selectedProduct || editing}
          product={selectedProduct || editing}
          form={form}
          setForm={setForm}
          categories={deduplicatedManagedCategories}
          onSave={handleSaveProduct}
          saving={saving}
          onManageCategories={() => {
            setEditingCat(null);
            setNewCatName("");
            setCatModalOpen(true);
          }}
        />
      )}

      {/* Category Management Sub-Modal */}
      <Dialog
        open={catModalOpen}
        onClose={() => {
          setCatModalOpen(false);
          setEditingCat(null);
          setNewCatName("");
        }}
        title="Add / Manage Categories"
        size="md"
      >
        <div className="space-y-4">
          {/* Add / Edit Input Group */}
          <div className="space-y-1.5">
            <Label>{editingCat ? "Edit Category Name" : "New Category Name"}</Label>
            <div className="flex gap-2">
              <Input
                placeholder="e.g., Cookware, Pressure Cooker..."
                value={newCatName}
                onChange={(e) => setNewCatName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (editingCat) handleUpdateCategory();
                    else handleCreateCategory();
                  }
                }}
                className="flex-1"
                autoFocus
              />
              {editingCat ? (
                <div className="flex gap-1">
                  <Button
                    onClick={handleUpdateCategory}
                    disabled={savingCat || !newCatName.trim()}
                    size="sm"
                  >
                    {savingCat && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
                    Update
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setEditingCat(null);
                      setNewCatName("");
                    }}
                    size="sm"
                  >
                    Cancel
                  </Button>
                </div>
              ) : (
                <Button
                  onClick={handleCreateCategory}
                  disabled={savingCat || !newCatName.trim()}
                  size="sm"
                >
                  {savingCat && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
                  <Plus className="h-4 w-4 mr-1" /> Add
                </Button>
              )}
            </div>
          </div>

          {/* List of Existing Categories */}
          <div className="space-y-1.5 pt-2">
            <div className="flex items-center justify-between text-xs text-muted-foreground font-medium border-b pb-1.5">
              <span>{lang === "bn" ? `বিদ্যমান ক্যাটাগরি (${toBnDigit(categories.length)})` : `Existing Categories (${categories.length})`}</span>
            </div>
            <div className="max-h-60 overflow-y-auto space-y-1 divide-y divide-border/40 pr-1">
              {categories.length === 0 ? (
                <p className="text-xs text-muted-foreground text-center py-4">No categories created yet</p>
              ) : (
                categories.map((c: Category) => (
                  <div
                    key={c.id}
                    className="flex items-center justify-between py-1.5 px-2 rounded-md hover:bg-muted/50 transition-colors"
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <span className="text-sm font-medium truncate text-foreground">{c.name}</span>
                      {form.category_id === c.id && (
                        <Badge variant="secondary" className="text-[10px] py-0 px-1">Selected</Badge>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0 ml-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-muted-foreground hover:text-foreground"
                        disabled={savingCat || deletingCatId !== null}
                        onClick={() => {
                          setEditingCat(c);
                          setNewCatName(c.name);
                        }}
                        title="Edit category name"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-destructive hover:bg-destructive/10"
                        disabled={savingCat || deletingCatId !== null}
                        onClick={() => handleDeleteCategory(c.id, c.name)}
                        title="Delete category"
                      >
                        {deletingCatId === c.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        <div className="flex justify-end gap-2 mt-6">
          <Button
            variant="outline"
            onClick={() => {
              setCatModalOpen(false);
              setEditingCat(null);
              setNewCatName("");
            }}
          >
            Close
          </Button>
        </div>
      </Dialog>
    </div>
  );
}
