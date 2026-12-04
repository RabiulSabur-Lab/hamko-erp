import { STORAGE_KEYS, getDeletedIds, getProducts, r2 } from "@/utils/localStore";
import { sanitizeFormulaInput, isFormulaInjection } from "@/utils/payloadSanitizer";

export interface PriceTierEntry {
  name: string;
  tier1?: number | string | null;
  tier2?: number | string | null;
  tier3?: number | string | null;
  price: number | string;
  rate?: number | string;
}

/**
 * Safely parses an optional discount percentage value (0–100).
 * Returns null for blank/empty inputs, or a clamped numeric percentage.
 */
export function parseTierPercent(value?: number | string | null): number | null {
  if (value === "" || value === null || value === undefined) return null;
  const parsed = parseFloat(String(value));
  if (!Number.isFinite(parsed)) return null;
  return Math.min(100, Math.max(0, r2(parsed)));
}

/**
 * Calculates the final tier rate using successive 3-tier chain discounts:
 * Final Rate = Base DP * (1 - t1/100) * (1 - t2/100) * (1 - t3/100)
 */
export function calculateChainedTierPrice(
  baseDp: number,
  tier1?: number | string | null,
  tier2?: number | string | null,
  tier3?: number | string | null,
): number {
  const dp = Math.max(0, Number(baseDp) || 0);
  if (dp <= 0) return 0;
  const t1 = parseTierPercent(tier1) ?? 0;
  const t2 = parseTierPercent(tier2) ?? 0;
  const t3 = parseTierPercent(tier3) ?? 0;
  return r2(dp * (1 - t1 / 100) * (1 - t2 / 100) * (1 - t3 / 100));
}

/**
 * Default 3-tier chain discount presets based on DP (Selling Base Rate):
 * - D6  = 6%             -> DP * 0.94
 * - B8  = 6% + 2%        -> DP * 0.94 * 0.98 = DP * (4744.18 / 5150)
 * - D8  = 8%             -> DP * 0.92
 * - D10 = 10%            -> DP * 0.90
 * - B12 = 10% + 2%       -> DP * 0.90 * 0.98 = DP * (4542.30 / 5150)
 * - D12 = 12%            -> DP * 0.88
 * - B14 = 12% + 2%       -> DP * 0.88 * 0.98 = DP * (4441.36 / 5150)
 */
export const DEFAULT_TIER_CHAIN_PRESETS: Record<
  string,
  { tier1: number; tier2: number | null; tier3: number | null }
> = {
  D6: { tier1: 6, tier2: null, tier3: null },
  B8: { tier1: 6, tier2: 2, tier3: null },
  D8: { tier1: 8, tier2: null, tier3: null },
  D10: { tier1: 10, tier2: null, tier3: null },
  B12: { tier1: 10, tier2: 2, tier3: null },
  D12: { tier1: 12, tier2: null, tier3: null },
  B14: { tier1: 12, tier2: 2, tier3: null },
};

export const DEFAULT_TIER_FORMULAS: Record<string, (dp: number) => number> = {
  D6: (dp: number) => calculateChainedTierPrice(dp, 6),
  B8: (dp: number) => calculateChainedTierPrice(dp, 6, 2),
  D8: (dp: number) => calculateChainedTierPrice(dp, 8),
  D10: (dp: number) => calculateChainedTierPrice(dp, 10),
  B12: (dp: number) => calculateChainedTierPrice(dp, 10, 2),
  D12: (dp: number) => calculateChainedTierPrice(dp, 12),
  B14: (dp: number) => calculateChainedTierPrice(dp, 12, 2),
};

export const DEFAULT_TIER_NAMES = ["D6", "B8", "D8", "D10", "B12", "D12", "B14"] as const;

export function calculateDefaultPriceTiers(
  dp: number,
): { name: string; tier1: number; tier2: number | null; tier3: number | null; price: number; rate: number }[] {
  const numDp = Math.max(0, Number(dp) || 0);
  return DEFAULT_TIER_NAMES.map((name) => {
    const preset = DEFAULT_TIER_CHAIN_PRESETS[name];
    const val = calculateChainedTierPrice(numDp, preset.tier1, preset.tier2, preset.tier3);
    return {
      name,
      tier1: preset.tier1,
      tier2: preset.tier2,
      tier3: preset.tier3,
      price: val,
      rate: val,
    };
  });
}

/**
 * Strips price amounts inside parentheses (e.g. `(৳ 5,350)`) and suffix words like "Rate" or "Price".
 * E.g.: "DP Price (৳ 5,350)" -> "DP", "D10 Rate (৳ 5,296.5)" -> "D10", "Custom Price" -> "Custom".
 */
export const formatTierLabel = (tierName?: string | null): string => {
  if (!tierName || typeof tierName !== "string") return "";
  const cleaned = tierName
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/\s*(Rate|Price)\s*/gi, "")
    .trim();
  return cleaned || tierName.trim();
};

/**
 * Canonical normalized tier lookup key (CALC-04):
 * Normalizes dotted/hyphenated/spaced Excel tier names (`"D.6"`, `"D.10"`, `"D.12"`, `"B.12"`, `"D1B.12"`, `"D1B.14"`)
 * into canonical uppercase tokens (`"D6"`, `"D10"`, `"D12"`, `"B12"`, `"D1B12"`, `"D1B14"`, `"DP"`).
 */
export function normalizeTierKey(tierName?: string | null): string {
  const label = formatTierLabel(tierName);
  if (!label) return "";
  return label.replace(/[\s._-]+/g, "").toUpperCase();
}

/**
 * Matches a requested target tier against a product's dynamic `price_tiers` list (CALC-04).
 * - Never matches `"DP"` against discounted tiers (Retailers always receive Base DP rate).
 * - Handles dotted Excel names (`"D.10"` <-> `"D10"`, `"D.12"` <-> `"D12"`, `"B.12"` <-> `"B12"`,
 *   `"D1B.12"` <-> `"B12"` / `"D1B12"`, `"D1B.14"` <-> `"B14"` / `"D1B14"`).
 */
export function matchPriceTier<T extends { name?: string | null; price?: number | string | null }>(
  dynamicTiers: T[] | null | undefined,
  targetTier?: string | null
): T | undefined {
  if (!Array.isArray(dynamicTiers) || dynamicTiers.length === 0 || !targetTier) return undefined;
  const targetKey = normalizeTierKey(targetTier);
  if (!targetKey || targetKey === "DP" || targetKey === "CUSTOM") return undefined;

  // 1. Exact canonical match (`D.10` === `D10`, `D.12` === `D12`, `D.6` === `D6`, `B.12` === `B12`, etc.)
  const exact = dynamicTiers.find((dt) => normalizeTierKey(dt?.name) === targetKey);
  if (exact) return exact;

  // 2. Known Excel/ERP alias equivalences (e.g. `B12` <-> `D1B12`, `B14` <-> `D1B14`)
  const aliasMap: Record<string, string[]> = {
    B12: ["D1B12", "B12"],
    D1B12: ["D1B12", "B12"],
    B14: ["D1B14", "B14"],
    D1B14: ["D1B14", "B14"],
  };
  const aliases = aliasMap[targetKey];
  if (aliases) {
    for (const alias of aliases) {
      const aliasHit = dynamicTiers.find((dt) => normalizeTierKey(dt?.name) === alias);
      if (aliasHit) return aliasHit;
    }
  }

  return undefined;
}

/**
 * Returns the first strictly positive finite number from candidates, or 0 if none exist (CALC-05 / CALC-17).
 * Eliminates `0 ?? fallback` bugs where a `0` value blocks valid fallback fields.
 */
export function firstPositivePrice(...candidates: unknown[]): number {
  for (const raw of candidates) {
    if (raw === null || raw === undefined || raw === "") continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return r2(n);
  }
  return 0;
}

export interface ResolvedProductInfo {
  name: string;
  sku_code?: string;
  isDeleted: boolean;
  exists: boolean;
  hasPreservedName?: boolean;
  product?: any;
}

function extractCleanPreservedName(candidate: any): string {
  if (candidate === null || candidate === undefined) return "";
  const raw = String(candidate).trim();
  if (!raw || raw === "[Deleted Product]" || raw === "[Archived Product]") return "";
  if (isFormulaInjection(raw)) return "";
  const sanitized = sanitizeFormulaInput(raw);
  if (!sanitized || sanitized === "[Deleted Product]" || sanitized === "[Archived Product]") return "";
  return sanitized;
}

function extractCleanPreservedSku(candidate: any): string | undefined {
  if (candidate === null || candidate === undefined) return undefined;
  const raw = String(candidate).trim();
  if (!raw || isFormulaInjection(raw)) return undefined;
  const sanitized = sanitizeFormulaInput(raw);
  return sanitized || undefined;
}

/**
 * Resolves a product for an order line item, checking the active catalog first and
 * ALWAYS preserving the original historical product name & SKU from snapshots or
 * archived product records if the product was later soft-deleted (DEL-06).
 * Only falls back to '[Deleted Product]' when no original product name exists anywhere.
 */
export function resolveOrderProduct(
  itemProduct?: any,
  productId?: string | null,
  allProductsList?: any[],
  itemSnapshot?: { product_name?: string | null; sku_code?: string | null } | null
): ResolvedProductInfo {
  const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
  const prodId = productId || itemProduct?.id;

  const catalog = Array.isArray(allProductsList) && allProductsList.length > 0
    ? allProductsList
    : getProducts();

  // Helper to resolve the best preserved original name & SKU for archived/deleted items
  const buildArchivedResult = (inactiveCatalogMatch?: any): ResolvedProductInfo => {
    const preservedName =
      extractCleanPreservedName(itemSnapshot?.product_name) ||
      extractCleanPreservedName(itemProduct?.product_name) ||
      extractCleanPreservedName(itemProduct?.name) ||
      extractCleanPreservedName(inactiveCatalogMatch?.name);

    const preservedSku =
      extractCleanPreservedSku(itemSnapshot?.sku_code) ||
      extractCleanPreservedSku(itemProduct?.sku_code) ||
      extractCleanPreservedSku(inactiveCatalogMatch?.sku_code);

    if (preservedName) {
      return {
        name: preservedName,
        sku_code: preservedSku,
        isDeleted: true,
        exists: false,
        hasPreservedName: true,
        product: {
          ...(inactiveCatalogMatch || itemProduct || {}),
          id: prodId || itemProduct?.id || inactiveCatalogMatch?.id,
          name: preservedName,
          sku_code: preservedSku,
          is_active: false,
        },
      };
    }

    return {
      name: "[Deleted Product]",
      sku_code: preservedSku,
      isDeleted: true,
      exists: false,
      hasPreservedName: false,
      product: null,
    };
  };

  // 1. If explicitly marked as deleted in tombstone storage, preserve original historical name
  if (prodId && deletedIds.has(String(prodId))) {
    const anyCatalogMatch = Array.isArray(catalog)
      ? catalog.find((p: any) => p && String(p.id) === String(prodId))
      : undefined;
    return buildArchivedResult(anyCatalogMatch);
  }

  // 2. Search in provided products list or in local store catalog
  if (catalog && catalog.length > 0) {
    if (!prodId) {
      return buildArchivedResult(undefined);
    }

    const matchedActive = catalog.find(
      (p: any) => p && String(p.id) === String(prodId) && p.is_active !== false
    );
    if (!matchedActive) {
      const inactiveMatch = catalog.find((p: any) => p && String(p.id) === String(prodId));
      return buildArchivedResult(inactiveMatch);
    }

    const cleanActiveName = extractCleanPreservedName(matchedActive.name);
    if (!cleanActiveName) {
      return buildArchivedResult(matchedActive);
    }

    const sanitizedSku =
      extractCleanPreservedSku(matchedActive.sku_code) ||
      extractCleanPreservedSku(itemSnapshot?.sku_code) ||
      extractCleanPreservedSku(itemProduct?.sku_code);

    return {
      name: cleanActiveName,
      sku_code: sanitizedSku,
      isDeleted: false,
      exists: true,
      hasPreservedName: true,
      product: {
        ...matchedActive,
        name: cleanActiveName,
        sku_code: sanitizedSku,
      },
    };
  }

  // 3. Fallback when catalog is not yet loaded: inspect embedded product & item snapshot
  if (!itemProduct || typeof itemProduct !== "object") {
    return buildArchivedResult(undefined);
  }

  if (itemProduct.is_active === false || itemProduct.name === "[Deleted Product]") {
    return buildArchivedResult(itemProduct);
  }

  if (isFormulaInjection(itemProduct.name)) {
    return buildArchivedResult(undefined);
  }

  const cleanEmbeddedName =
    extractCleanPreservedName(itemProduct.name) ||
    extractCleanPreservedName(itemSnapshot?.product_name);

  if (!cleanEmbeddedName) {
    return buildArchivedResult(itemProduct);
  }

  const sanitizedSku =
    extractCleanPreservedSku(itemProduct.sku_code) ||
    extractCleanPreservedSku(itemSnapshot?.sku_code);

  return {
    name: cleanEmbeddedName,
    sku_code: sanitizedSku,
    isDeleted: false,
    exists: true,
    hasPreservedName: true,
    product: {
      ...itemProduct,
      name: cleanEmbeddedName,
      sku_code: sanitizedSku,
    },
  };
}

import { z } from "zod";

/**
 * Zod validation schema for product form inputs.
 * Ensures the price field (DP / Base Rate) is never silently blocked, reset, or set to NaN/undefined.
 */
export const productSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1, "Product name is required"),
  sku_code: z.string().min(1, "SKU code is required"),
  brand: z.string().nullable().optional(),
  category_id: z.string().nullable().optional(),
  unit_price: z.coerce.number().min(0, "DP (Selling Base Rate) must be at least 0").default(0),
  dp_price: z.coerce.number().min(0).optional(),
  dealer_price: z.coerce.number().min(0).optional(),
  selling_price: z.coerce.number().min(0).optional(),
  distributor_price: z.coerce.number().min(0).default(0),
  purchase_cost: z.coerce.number().min(0).optional(),
  stock_quantity: z.coerce.number().default(0),
  reorder_level: z.coerce.number().default(10),
  unit: z.string().default("pcs"),
  is_active: z.boolean().default(true),
  price_tiers: z.any().optional(),
  mrp: z.coerce.number().nullable().optional(),
  d10_price: z.coerce.number().nullable().optional(),
  b12_price: z.coerce.number().nullable().optional(),
  image_url: z.string().nullable().optional(),
});

export type ProductSchemaType = z.infer<typeof productSchema>;

/**
 * Exact column names that physically exist in the Supabase `products` PostgreSQL table schema.
 * Passing columns outside this list causes PostgREST 400 schema cache error.
 */
export const ALLOWED_SUPABASE_PRODUCT_COLUMNS = new Set([
  "sku_code",
  "name",
  "brand",
  "category_id",
  "unit_price",
  "dealer_price",
  "distributor_price",
  "mrp",
  "d10_price",
  "b12_price",
  "price_tiers",
  "stock_quantity",
  "reorder_level",
  "unit",
  "image_url",
  "is_active",
  "updated_at",
]);

/**
 * Filters a raw product payload so only valid database columns are sent to Supabase.
 * If the brand field is omitted, undefined, or empty, it is gracefully omitted from the payload
 * so that database defaults apply and missing schema column issues are avoided.
 */
export function filterProductPayloadForSupabase(payload: Record<string, any>): Record<string, any> {
  const filtered: Record<string, any> = {};
  for (const key of Object.keys(payload)) {
    if (ALLOWED_SUPABASE_PRODUCT_COLUMNS.has(key) && payload[key] !== undefined) {
      if (key === "brand") {
        const val = payload[key];
        if (val === undefined || val === null || (typeof val === "string" && val.trim() === "")) {
          continue; // Gracefully omit brand when empty or undefined
        }
        filtered[key] = typeof val === "string" ? val.trim() : val;
        continue;
      }
      filtered[key] = payload[key];
    }
  }
  return filtered;
}

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/lib/supabase";
import { toast } from "sonner";
import { sanitizeProductPayload, executeWithSchemaResilience } from "@/lib/payloadSanitizer";

/**
 * React Query mutation hook for updating products in Supabase.
 * Logs payload, forces schema matching, validates against schema cache,
 * and executes queryClient invalidation on success.
 */
export function useUpdateProduct() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, payload }: { id: string; payload: Record<string, any> }) => {
      const cleanPayload = sanitizeProductPayload(payload);
      console.log("Updating product payload:", cleanPayload);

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

      return res.data;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
  });
}

export type ProductStockStatus = "in_stock" | "low_stock" | "out_of_stock" | "pending_stock";

/**
 * Single Source of Truth for active product visibility across Dashboard, Products,
 * Inventory, Reports, and OrderCreate. Eliminates count discrepancies caused by
 * soft-deleted (`is_active === false`) rows or `[Deleted Product]` placeholders.
 */
export function isActiveCatalogProduct(
  p: any,
  deletedIds?: Set<string> | null,
): boolean {
  if (!p || typeof p !== "object") return false;
  if (p.id && deletedIds && deletedIds.has(String(p.id))) return false;
  if (p.is_active === false) return false;
  const trimmedName = String(p.name || "").trim();
  if (trimmedName === "[Deleted Product]") return false;
  const trimmedSku = String(p.sku_code || p.sku || "").trim().toUpperCase();
  if (trimmedSku === "DELETED" && trimmedName.toLowerCase().includes("deleted")) return false;
  return true;
}

/**
 * Filters active catalog products and deduplicates by ID / SKU so all ERP modules
 * always agree on the exact product count.
 */
export function filterActiveProducts<T extends Record<string, any>>(
  products: T[] | null | undefined,
  deletedIds?: Set<string> | null,
): T[] {
  if (!Array.isArray(products) || products.length === 0) return [];
  const seenIds = new Set<string>();
  const seenSkus = new Set<string>();
  const out: T[] = [];

  for (let i = 0; i < products.length; i++) {
    const p = products[i];
    if (!isActiveCatalogProduct(p, deletedIds)) continue;
    const idKey = p.id ? String(p.id) : "";
    const skuKey = String(p.sku_code || p.sku || "").trim().toUpperCase();
    if (idKey && seenIds.has(idKey)) continue;
    if (!idKey && skuKey && seenSkus.has(skuKey)) continue;
    if (idKey) seenIds.add(idKey);
    if (skuKey) seenSkus.add(skuKey);
    out.push(p);
  }
  return out;
}

/**
 * Standardized non-negative stock quantity reader across all ERP modules.
 */
export function getEffectiveStockQuantity(p: any): number {
  const raw = Number(p?.stock_quantity ?? p?.stock ?? 0);
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return Math.round(raw);
}

/**
 * Standardized reorder threshold reader across Dashboard, Inventory, and Reports.
 * Defaults to 10 (matching PostgreSQL schema `reorder_level integer DEFAULT 10`).
 */
export function getEffectiveReorderLevel(p: any): number {
  const raw = p?.reorder_level ?? p?.min_stock_level ?? p?.minStockThreshold;
  if (raw === null || raw === undefined || raw === "") return 10;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return 10;
  return Math.round(num);
}

/**
 * Enterprise ERP stock status classifier (Single Source of Truth):
 * - "pending_stock": Newly imported catalog SKU with stock=0 and no pricing/cost configured yet
 *                    (does NOT falsely flood Low Stock Alert or Out of Stock counters).
 * - "out_of_stock":  Active priced/stocked product that has depleted to 0 stock.
 * - "low_stock":     Strictly 0 < stock <= reorder_level (disjoint from out_of_stock to prevent double-counting).
 * - "in_stock":      Healthy stock (> reorder_level, or reorder alert disabled when reorder_level === 0).
 */
export function classifyProductStock(p: any): ProductStockStatus {
  const stock = getEffectiveStockQuantity(p);
  const reorder = getEffectiveReorderLevel(p);
  // CALC-17: Use firstPositivePrice so a `0` field never blocks valid fallback pricing
  const sellingDp = firstPositivePrice(
    p?.unit_price,
    p?.dealer_price,
    p?.dp_price,
    p?.selling_price,
    p?.price,
  );
  const purchaseCost = firstPositivePrice(
    p?.purchase_cost,
    p?.distributor_price,
    p?.purchase_price,
    p?.cost_price,
  );

  if (stock === 0 && sellingDp === 0 && purchaseCost === 0) {
    return "pending_stock";
  }
  if (stock <= 0) {
    return "out_of_stock";
  }
  if (reorder > 0 && stock <= reorder) {
    return "low_stock";
  }
  return "in_stock";
}

/**
 * Returns true if a product requires active replenishment attention (Low Stock or genuinely Out of Stock).
 * Excludes uninitialized catalog drafts ("pending_stock").
 */
export function needsStockReplenishment(p: any): boolean {
  const status = classifyProductStock(p);
  return status === "low_stock" || status === "out_of_stock";
}

/**
 * Canonical category alias map to prevent and fix common misspellings / spacing duplicates
 * across Excel imports, manual category creation, and filter dropdowns.
 */
export const CATEGORY_ALIAS_MAP: Record<string, string> = {
  blander: "Blender",
  blender: "Blender",
  suacepan: "Saucepan",
  "sauce pan": "Saucepan",
  saucepan: "Saucepan",
  "ss 3l suacepan": "SS 3L Saucepan",
  "ss 3 layer sauce pan": "SS 3L Saucepan",
  "ss 3 layer saucepan": "SS 3L Saucepan",
  "ss 3l saucepan": "SS 3L Saucepan",
  "ss 3 layer wok pan": "SS 3L Wok Pan",
  "ss 3l wokpan": "SS 3L Wok Pan",
  "ss 3l wok pan": "SS 3L Wok Pan",
  frypan: "Fry Pan",
  "fry pan": "Fry Pan",
  wokpan: "Wok Pan",
  "wok pan": "Wok Pan",
  "deep fry pan": "Deep Frypan",
  "deep frypan": "Deep Frypan",
  "alu curry pan": "Alu Currypan",
  "alu currypan": "Alu Currypan",
  "alu sauce pan": "Alu Saucepan",
  "alu saucepan": "Alu Saucepan",
  "two side handle pot": "TH Pot",
  "th pot": "TH Pot",
  "gasstove": "Gas Stove",
  "gas stove": "Gas Stove",
  "ricecooker": "Rice Cooker",
  "rice cooker": "Rice Cooker",
  "pressurecooker": "Pressure Cooker",
  "pressure cooker": "Pressure Cooker",
  "electrick kettle": "Electric Kettle",
  "electric kettle": "Electric Kettle",
  "ss milkpan": "SS Milk Pan",
  "ss milk pan": "SS Milk Pan",
  "milkpan": "Milk Pan",
  "milk pan": "Milk Pan",
  "grillpan": "Grill Pan",
  "grill pan": "Grill Pan",
  "pizzapan": "Pizza Pan",
  "pizza pan": "Pizza Pan",
  "rutitawa": "Ruti Tawa",
  "ruti tawa": "Ruti Tawa",
};

/**
 * Standardizes a raw category label: trims whitespace, collapses repeated spaces,
 * and maps known misspellings/variants (e.g., "Blander" -> "Blender", "Suacepan" -> "Saucepan")
 * to their canonical display name.
 */
export function canonicalizeCategoryName(raw?: string | null): string {
  const cleaned = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!cleaned) return "";
  const lookup = cleaned.toLowerCase();
  return CATEGORY_ALIAS_MAP[lookup] || cleaned;
}

/**
 * Returns the case-insensitive canonical deduplication key for a category name.
 */
export function getCategoryNormalizationKey(raw?: string | null): string {
  return canonicalizeCategoryName(raw).toLowerCase();
}

export interface DeduplicatedCategoryOption {
  key: string;
  name: string;
  ids: string[];
  productCount: number;
}

/**
 * Derives unique, trimmed, case-insensitive, typo-normalized category options
 * directly from active products so duplicate variations or orphaned empty categories
 * never appear in the Products filter dropdown.
 */
export function extractUniqueProductCategories(
  products: Array<Record<string, any>>,
  categoriesMap?: Map<string, { id: string; name: string }>,
): DeduplicatedCategoryOption[] {
  const grouped = new Map<string, DeduplicatedCategoryOption>();

  for (let i = 0; i < (products || []).length; i++) {
    const p = products[i];
    if (!p) continue;
    const catId = p.category_id
      ? String(p.category_id)
      : p.category && typeof p.category === "object" && p.category.id
      ? String(p.category.id)
      : "";
    const rawName =
      (p.category && typeof p.category === "object" && p.category.name) ||
      (typeof p.category === "string" ? p.category : "") ||
      (catId && categoriesMap?.get(catId)?.name) ||
      "";

    const canonicalName = canonicalizeCategoryName(rawName);
    if (!canonicalName) continue;
    const key = canonicalName.toLowerCase();

    const existing = grouped.get(key);
    if (existing) {
      existing.productCount += 1;
      if (catId && !existing.ids.includes(catId)) {
        existing.ids.push(catId);
      }
    } else {
      grouped.set(key, {
        key,
        name: canonicalName,
        ids: catId ? [catId] : [],
        productCount: 1,
      });
    }
  }

  return Array.from(grouped.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export { sanitizeFormulaInput, isFormulaInjection };

