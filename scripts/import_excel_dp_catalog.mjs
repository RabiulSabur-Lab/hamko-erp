#!/usr/bin/env node
/**
 * Secure Excel (New DP Dec v8.xlsm / Sheet1) -> Supabase ERP Importer
 *
 * Parses Category, SKU, Product Name, Size, DP (Dealer Price), and all 9 chained
 * dynamic price tiers (D.6, B.8, D.8, B.10, D.10, B.12, D1B.12, D.12, D1B.14)
 * from the Excel sheet and safely upserts into `public.categories` & `public.products`:
 *
 * Safety & Schema Guarantees:
 * - Zero hardcoded secrets: reads credentials from --url/--key, env vars, or local .env.
 * - Schema-adaptive: inspects live columns before writing `price_tiers` or legacy tier columns.
 * - Conflict-free (42P10-safe): inserts missing categories/products and updates existing rows by ID.
 * - Preserves live `stock_quantity` and `distributor_price` (purchase cost) on existing products.
 * - Handles duplicate SKUs gracefully (maps Gift Set duplicates HA15-01 / HA15-02 -> HA15-01-GS / HA15-02-GS
 *   and normalizes hyphen-only SKU variants like HEC-1-03 <-> HEC1-03 so zero duplicates are created).
 * - Never modifies printed invoice/memo templates or alters Supabase table structure.
 *
 * Usage:
 *   node scripts/import_excel_dp_catalog.mjs --file "./New DP Dec v8.xlsm" --dry-run
 *   node scripts/import_excel_dp_catalog.mjs --file "./New DP Dec v8.xlsm"
 *   node scripts/import_excel_dp_catalog.mjs --file "./New DP Dec v8.xlsm" --export-artifacts
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import XLSX from "xlsx";
import { createClient } from "@supabase/supabase-js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

const DRY_RUN = process.argv.includes("--dry-run");
const EXPORT_ARTIFACTS = process.argv.includes("--export-artifacts");
const BATCH_SIZE = 50;

const TIER_DEFINITIONS = [
  { col: 6, name: "D.6", tier1: 6, tier2: null, tier3: null },
  { col: 7, name: "B.8", tier1: 6, tier2: 2, tier3: null },
  { col: 8, name: "D.8", tier1: 8, tier2: null, tier3: null },
  { col: 9, name: "B.10", tier1: 8, tier2: 2, tier3: null },
  { col: 10, name: "D.10", tier1: 10, tier2: null, tier3: null },
  { col: 11, name: "B.12", tier1: 8, tier2: 4, tier3: null },
  { col: 12, name: "D1B.12", tier1: 10, tier2: 2, tier3: null },
  { col: 13, name: "D.12", tier1: 12, tier2: null, tier3: null },
  { col: 14, name: "D1B.14", tier1: 12, tier2: 2, tier3: null },
];

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith("--")) {
    return process.argv[idx + 1].trim();
  }
  return null;
}

function r2(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function loadEnvFiles() {
  const merged = {};
  for (const name of [".env.production", ".env"]) {
    const filePath = path.join(PROJECT_ROOT, name);
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (match) {
        merged[match[1]] = match[2].replace(/^["']|["']$/g, "").trim();
      }
    }
  }
  return { ...merged, ...process.env };
}

const CATEGORY_ALIAS_MAP = {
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
  gasstove: "Gas Stove",
  "gas stove": "Gas Stove",
  ricecooker: "Rice Cooker",
  "rice cooker": "Rice Cooker",
  pressurecooker: "Pressure Cooker",
  "pressure cooker": "Pressure Cooker",
  "electrick kettle": "Electric Kettle",
  "electric kettle": "Electric Kettle",
  "ss milkpan": "SS Milk Pan",
  "ss milk pan": "SS Milk Pan",
  milkpan: "Milk Pan",
  "milk pan": "Milk Pan",
  grillpan: "Grill Pan",
  "grill pan": "Grill Pan",
  pizzapan: "Pizza Pan",
  "pizza pan": "Pizza Pan",
  rutitawa: "Ruti Tawa",
  "ruti tawa": "Ruti Tawa",
};

function normalizeCategoryName(raw) {
  const trimmed = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!trimmed) return "";
  return CATEGORY_ALIAS_MAP[trimmed.toLowerCase()] || trimmed;
}

function buildDisplayProductName(rawName, rawSize) {
  const name = String(rawName ?? "").trim().replace(/\s+/g, " ");
  const size = String(rawSize ?? "").trim().replace(/\s+/g, " ");
  if (!size) return name;
  const normName = name.toLowerCase().replace(/[\s\-_]+/g, "");
  const normSize = size.toLowerCase().replace(/[\s\-_]+/g, "");
  if (normName.includes(normSize)) return name;
  return `${name} (${size})`;
}

function computeChainedPrice(dp, tier1, tier2, tier3) {
  let price = Number(dp) || 0;
  if (tier1) price *= 1 - tier1 / 100;
  if (tier2) price *= 1 - tier2 / 100;
  if (tier3) price *= 1 - tier3 / 100;
  return r2(price);
}

function parseExcelSheet(filePath, sheetName = "Sheet1") {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Excel file not found: ${filePath}`);
  }

  const wb = XLSX.readFile(filePath, { cellFormula: false, cellStyles: false });
  const targetSheet = wb.SheetNames.includes(sheetName) ? sheetName : wb.SheetNames[0];
  const ws = wb.Sheets[targetSheet];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: true });

  // Locate header row dynamically (contains Category, SKU, Product Name, DP)
  let headerIdx = -1;
  for (let i = 0; i < Math.min(10, rows.length); i++) {
    const normalized = rows[i].map((c) => String(c ?? "").trim().toLowerCase());
    if (normalized.includes("category") && normalized.includes("sku") && normalized.includes("dp")) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx === -1) {
    throw new Error(`Could not locate header row with Category, SKU, DP in sheet "${targetSheet}".`);
  }

  const rawItems = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    const categoryRaw = String(r[1] ?? "").trim();
    const skuRaw = String(r[2] ?? "").trim();
    const nameRaw = String(r[3] ?? "").trim();
    const sizeRaw = String(r[4] ?? "").trim();
    const dpNum = r2(String(r[5] ?? "").replace(/,/g, "").trim());

    if (!categoryRaw && !skuRaw && !nameRaw) continue;
    if (!categoryRaw || !skuRaw || !nameRaw || dpNum <= 0) {
      throw new Error(
        `Invalid data at Excel row ${i + 1}: category="${categoryRaw}", sku="${skuRaw}", name="${nameRaw}", dp="${r[5]}"`,
      );
    }

    const category = normalizeCategoryName(categoryRaw);
    const productName = buildDisplayProductName(nameRaw, sizeRaw);

    const priceTiers = TIER_DEFINITIONS.map((td) => {
      const sheetVal = r2(r[td.col]);
      const finalRate = sheetVal > 0 ? sheetVal : computeChainedPrice(dpNum, td.tier1, td.tier2, td.tier3);
      return {
        name: td.name,
        tier1: td.tier1,
        tier2: td.tier2,
        tier3: td.tier3,
        price: finalRate,
        rate: finalRate,
      };
    });

    rawItems.push({
      sl: Number(r[0]) || i - headerIdx,
      excel_row: i + 1,
      category,
      raw_category: categoryRaw,
      raw_sku: skuRaw,
      product_name: productName,
      raw_product_name: nameRaw,
      size: sizeRaw || null,
      dp: dpNum,
      price_tiers: priceTiers,
    });
  }

  // Deduplicate SKUs gracefully (consistent with ERP catalog convention: Gift Set HA15-01/02 -> -GS)
  const skuOccurrences = new Map();
  for (const item of rawItems) {
    const key = item.raw_sku.toUpperCase();
    skuOccurrences.set(key, (skuOccurrences.get(key) || 0) + 1);
  }

  const assignedSkus = new Set();
  const duplicateResolutions = [];

  const finalItems = rawItems.map((item) => {
    let skuCode = item.raw_sku;
    const isDup = (skuOccurrences.get(item.raw_sku.toUpperCase()) || 0) > 1;

    if (isDup && item.category.toLowerCase().includes("gift set")) {
      skuCode = `${item.raw_sku}-GS`;
      duplicateResolutions.push({
        excel_row: item.excel_row,
        raw_sku: item.raw_sku,
        resolved_sku: skuCode,
        category: item.category,
        product_name: item.product_name,
      });
    } else if (assignedSkus.has(skuCode.toUpperCase())) {
      let n = 2;
      while (assignedSkus.has(`${item.raw_sku}-V${n}`.toUpperCase())) n++;
      skuCode = `${item.raw_sku}-V${n}`;
      duplicateResolutions.push({
        excel_row: item.excel_row,
        raw_sku: item.raw_sku,
        resolved_sku: skuCode,
        category: item.category,
        product_name: item.product_name,
      });
    }

    assignedSkus.add(skuCode.toUpperCase());
    return {
      ...item,
      sku_code: skuCode,
    };
  });

  return { sheetName: targetSheet, items: finalItems, duplicateResolutions };
}

function writeExportArtifacts(items) {
  const dataDir = path.join(PROJECT_ROOT, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  // 1. Clean JSON export
  const jsonOut = items.map((it) => ({
    sl: it.sl,
    category: it.category,
    sku_code: it.sku_code,
    raw_sku: it.raw_sku,
    product_name: it.product_name,
    size: it.size,
    dp: it.dp,
    price_tiers: it.price_tiers,
  }));
  const jsonPath = path.join(dataDir, "hamko_dp_dec_v8.json");
  fs.writeFileSync(jsonPath, JSON.stringify(jsonOut, null, 2) + "\n", "utf8");

  // 2. 42P10-safe SQL migration script
  const cats = [...new Set(items.map((i) => i.category))].sort((a, b) => a.localeCompare(b));
  const esc = (s) => String(s).replace(/'/g, "''");
  const sqlLines = [
    "-- =============================================================================",
    "-- HAMKO ERP PRODUCT CATALOG & DP PRICE LIST (New DP Dec v8.xlsm / Sheet1)",
    `-- Total Products: ${items.length} | Categories: ${cats.length}`,
    "-- Safe for any Supabase project (no ON CONFLICT / 42P10 requirement);",
    "-- preserves existing live stock_quantity and distributor_price (purchase cost).",
    "-- =============================================================================",
    "",
    "BEGIN;",
    "",
    "-- 1. Insert missing categories",
    "INSERT INTO public.categories (name, description)",
    "SELECT v.name, v.description",
    "FROM (VALUES",
    cats.map((c, idx) => `  ('${esc(c)}', 'Hamko Cookware — ${esc(c)}')${idx < cats.length - 1 ? "," : ""}`).join("\n"),
    ") AS v(name, description)",
    "WHERE NOT EXISTS (",
    "  SELECT 1 FROM public.categories c WHERE LOWER(TRIM(c.name)) = LOWER(TRIM(v.name))",
    ");",
    "",
    "-- 2. Update existing products by SKU (preserving stock_quantity & distributor_price)",
    "WITH dp_catalog(sku_code, name, category_name, dp, price_tiers_json, d10_price, b12_price) AS (",
    "  VALUES",
    items
      .map((it, idx) => {
        const d10 = it.price_tiers.find((t) => t.name === "D.10")?.price ?? null;
        const b12 = it.price_tiers.find((t) => t.name === "D1B.12")?.price ?? null;
        const tiersJson = esc(JSON.stringify(it.price_tiers));
        return `    ('${esc(it.sku_code)}', '${esc(it.product_name)}', '${esc(it.category)}', ${it.dp}, '${tiersJson}'::jsonb, ${d10 ?? "NULL"}, ${b12 ?? "NULL"})${idx < items.length - 1 ? "," : ""}`;
      })
      .join("\n"),
    ")",
    "UPDATE public.products p",
    "SET",
    "  sku_code = dc.sku_code,",
    "  name = dc.name,",
    "  brand = COALESCE(NULLIF(TRIM(p.brand), ''), 'Hamko'),",
    "  category_id = c.id,",
    "  unit_price = dc.dp,",
    "  dealer_price = dc.dp,",
    "  d10_price = dc.d10_price,",
    "  b12_price = dc.b12_price,",
    "  is_active = true,",
    "  updated_at = now()",
    "FROM dp_catalog dc",
    "JOIN public.categories c ON LOWER(TRIM(c.name)) = LOWER(TRIM(dc.category_name))",
    "WHERE REGEXP_REPLACE(UPPER(TRIM(p.sku_code)), '[^A-Z0-9]', '', 'g') = REGEXP_REPLACE(UPPER(TRIM(dc.sku_code)), '[^A-Z0-9]', '', 'g');",
    "",
    "-- 3. Insert new catalog products",
    "WITH dp_catalog(sku_code, name, category_name, dp, d10_price, b12_price) AS (",
    "  VALUES",
    items
      .map((it, idx) => {
        const d10 = it.price_tiers.find((t) => t.name === "D.10")?.price ?? null;
        const b12 = it.price_tiers.find((t) => t.name === "D1B.12")?.price ?? null;
        return `    ('${esc(it.sku_code)}', '${esc(it.product_name)}', '${esc(it.category)}', ${it.dp}, ${d10 ?? "NULL"}, ${b12 ?? "NULL"})${idx < items.length - 1 ? "," : ""}`;
      })
      .join("\n"),
    ")",
    "INSERT INTO public.products (sku_code, name, brand, category_id, unit_price, dealer_price, distributor_price, d10_price, b12_price, stock_quantity, reorder_level, unit, is_active)",
    "SELECT",
    "  dc.sku_code, dc.name, 'Hamko', c.id, dc.dp, dc.dp, 0, dc.d10_price, dc.b12_price, 0, 10, 'pcs', true",
    "FROM dp_catalog dc",
    "JOIN public.categories c ON LOWER(TRIM(c.name)) = LOWER(TRIM(dc.category_name))",
    "WHERE NOT EXISTS (",
    "  SELECT 1 FROM public.products p WHERE UPPER(TRIM(p.sku_code)) = UPPER(TRIM(dc.sku_code))",
    ");",
    "",
    "COMMIT;",
    "",
  ];
  const sqlPath = path.join(dataDir, "hamko_dp_dec_v8_import.sql");
  fs.writeFileSync(sqlPath, sqlLines.join("\n"), "utf8");
  console.log(`Exported artifacts:\n  - ${jsonPath}\n  - ${sqlPath}`);
}

async function fetchAllRows(supabase, table, columns) {
  const rows = [];
  const pageSize = 1000;
  let from = 0;
  while (true) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .range(from, from + pageSize - 1);
    if (error) throw new Error(`Failed reading ${table}: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return rows;
}

function normSku(sku) {
  return String(sku ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function getTierPrice(priceTiers, tierName) {
  return priceTiers.find((t) => t.name === tierName)?.price ?? 0;
}

async function main() {
  const env = loadEnvFiles();
  const excelPath = getArgValue("--file") || env.EXCEL_FILE;
  const sheetArg = getArgValue("--sheet") || "Sheet1";

  if (!excelPath) {
    throw new Error('Provide the Excel file path via --file "<path-to-New_DP_Dec_v8.xlsm>"');
  }

  const { sheetName, items, duplicateResolutions } = parseExcelSheet(excelPath, sheetArg);
  const categoryNames = [...new Set(items.map((i) => i.category))].sort((a, b) => a.localeCompare(b));

  if (EXPORT_ARTIFACTS) {
    writeExportArtifacts(items);
  }

  const supabaseUrl = getArgValue("--url") || env.SUPABASE_URL || env.VITE_SUPABASE_URL;
  const supabaseKey =
    getArgValue("--key") || env.SUPABASE_SERVICE_ROLE_KEY || env.VITE_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseKey) {
    throw new Error("Missing Supabase URL/Key. Provide via --url/--key or .env variables.");
  }

  console.log("=================================================================");
  console.log(`Excel DP Import (${sheetName}) -> Supabase ${DRY_RUN ? "(DRY RUN)" : "(LIVE)"}`);
  console.log(`Target Supabase: ${supabaseUrl}`);
  console.log(`Parsed Products: ${items.length} | Unique Categories: ${categoryNames.length}`);
  if (duplicateResolutions.length > 0) {
    console.log("Resolved Duplicate SKUs:", duplicateResolutions);
  }
  console.log("=================================================================");

  const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 1. Upsert missing categories
  const existingCategories = await fetchAllRows(supabase, "categories", "id,name");
  const existingCatMap = new Map(
    existingCategories.map((c) => [String(c.name || "").trim().toLowerCase(), c]),
  );
  const missingCategories = categoryNames
    .filter((name) => !existingCatMap.has(name.toLowerCase()))
    .map((name) => ({ name, description: `Hamko Cookware — ${name}` }));

  console.log(
    `Categories: ${categoryNames.length - missingCategories.length} already exist, ${missingCategories.length} to create`,
  );

  if (!DRY_RUN && missingCategories.length > 0) {
    const { error: catErr } = await supabase.from("categories").insert(missingCategories);
    if (catErr) throw new Error(`Category insert failed: ${catErr.message}`);
  }

  const liveCategories = DRY_RUN
    ? [
        ...existingCategories,
        ...missingCategories.map((c, idx) => ({ id: `dry-run-cat-${idx}`, name: c.name })),
      ]
    : await fetchAllRows(supabase, "categories", "id,name");

  const catIdByLower = new Map(
    liveCategories.map((c) => [String(c.name || "").trim().toLowerCase(), c.id]),
  );

  // 2. Inspect live products table schema & existing rows
  const existingProducts = await fetchAllRows(supabase, "products", "*");
  const liveColumns = new Set(existingProducts[0] ? Object.keys(existingProducts[0]) : []);
  const hasCol = (col) => liveColumns.size === 0 || liveColumns.has(col);

  const existingByExactSku = new Map();
  const existingByNormSku = new Map();
  for (const p of existingProducts) {
    if (!p.sku_code) continue;
    const exact = String(p.sku_code).trim().toUpperCase();
    existingByExactSku.set(exact, p);
    const n = normSku(p.sku_code);
    if (n && !existingByNormSku.has(n)) existingByNormSku.set(n, p);
  }

  const nowIso = new Date().toISOString();
  const toInsert = [];
  const toUpdate = [];
  const hyphenRenames = [];

  for (const item of items) {
    const categoryId = catIdByLower.get(item.category.toLowerCase());
    if (!categoryId) {
      throw new Error(`Could not resolve category_id for "${item.category}"`);
    }

    const exactMatch = existingByExactSku.get(item.sku_code.toUpperCase());
    const normMatch = !exactMatch ? existingByNormSku.get(normSku(item.sku_code)) : null;
    const existing = exactMatch || normMatch;

    if (normMatch && !exactMatch) {
      hyphenRenames.push({ from: normMatch.sku_code, to: item.sku_code, name: item.product_name });
    }

    const tierCols = {};
    if (hasCol("price_tiers")) tierCols.price_tiers = item.price_tiers;
    if (hasCol("b8_price")) tierCols.b8_price = getTierPrice(item.price_tiers, "B.8");
    if (hasCol("d8_price")) tierCols.d8_price = getTierPrice(item.price_tiers, "D.8");
    if (hasCol("d10_price")) tierCols.d10_price = getTierPrice(item.price_tiers, "D.10");
    if (hasCol("b12_price")) tierCols.b12_price = getTierPrice(item.price_tiers, "D1B.12");
    if (hasCol("d12_price")) tierCols.d12_price = getTierPrice(item.price_tiers, "D.12");
    if (hasCol("b14_price")) tierCols.b14_price = getTierPrice(item.price_tiers, "D1B.14");

    if (!existing) {
      toInsert.push({
        sku_code: item.sku_code,
        name: item.product_name,
        brand: "Hamko",
        category_id: categoryId,
        unit_price: item.dp,
        dealer_price: item.dp,
        distributor_price: 0,
        stock_quantity: 0,
        reorder_level: 10,
        unit: "pcs",
        is_active: true,
        updated_at: nowIso,
        ...tierCols,
      });
    } else {
      toUpdate.push({
        id: existing.id,
        sku_code: item.sku_code,
        prevStock: Number(existing.stock_quantity || 0),
        prevCost: Number(existing.distributor_price || 0),
        payload: {
          sku_code: item.sku_code,
          name: item.product_name,
          brand: existing.brand || "Hamko",
          category_id: categoryId,
          unit_price: item.dp,
          dealer_price: item.dp,
          is_active: true,
          updated_at: nowIso,
          ...tierCols,
        },
      });
    }
  }

  console.log(
    `Products: ${toInsert.length} new to insert, ${toUpdate.length} existing to update (preserving existing stock & purchase cost)`,
  );
  if (hyphenRenames.length > 0) {
    console.log("Normalized hyphen-variant SKUs:", hyphenRenames);
  }

  if (DRY_RUN) {
    console.log("Dry run complete — no changes written to Supabase.");
    return;
  }

  // 3. Bulk insert new products in batches of 50
  let insertedCount = 0;
  for (let i = 0; i < toInsert.length; i += BATCH_SIZE) {
    const chunk = toInsert.slice(i, i + BATCH_SIZE);
    const { data, error } = await supabase.from("products").insert(chunk).select("id,sku_code");
    if (error) throw new Error(`Bulk insert batch ${i}-${i + chunk.length} failed: ${error.message}`);
    insertedCount += data?.length ?? chunk.length;
  }

  // 4. Update existing products with bounded concurrency (preserving stock & purchase cost)
  let updatedCount = 0;
  const CONCURRENCY = 10;
  for (let i = 0; i < toUpdate.length; i += CONCURRENCY) {
    const batch = toUpdate.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (row) => {
        const { error } = await supabase.from("products").update(row.payload).eq("id", row.id);
        if (error) throw new Error(`Failed updating SKU ${row.sku_code}: ${error.message}`);
        updatedCount++;
      }),
    );
  }

  // 5. Post-import live verification directly against Supabase
  const postCategories = await fetchAllRows(supabase, "categories", "id,name");
  const postProducts = await fetchAllRows(supabase, "products", "*");
  const postCatById = new Map(postCategories.map((c) => [c.id, c.name]));
  const postBySku = new Map(
    postProducts
      .filter((p) => p.sku_code)
      .map((p) => [String(p.sku_code).trim().toUpperCase(), p]),
  );

  const missing = [];
  const priceMismatch = [];
  const stockAltered = [];

  for (const item of items) {
    const row = postBySku.get(item.sku_code.toUpperCase());
    if (!row) {
      missing.push(item.sku_code);
      continue;
    }
    if (r2(row.unit_price) !== item.dp || r2(row.dealer_price) !== item.dp) {
      priceMismatch.push({ sku: item.sku_code, expected: item.dp, actualUnit: row.unit_price, actualDealer: row.dealer_price });
    }
  }

  for (const upd of toUpdate) {
    const row = postProducts.find((p) => p.id === upd.id);
    if (row && (Number(row.stock_quantity || 0) !== upd.prevStock || Number(row.distributor_price || 0) !== upd.prevCost)) {
      stockAltered.push(upd.sku_code);
    }
  }

  console.log("\n=== LIVE VERIFICATION REPORT ===");
  console.log(`Target Supabase:               ${supabaseUrl}`);
  console.log(`Categories Created:            ${missingCategories.length} (Total in DB: ${postCategories.length})`);
  console.log(`Excel Products Inserted:       ${insertedCount}`);
  console.log(`Excel Products Updated:        ${updatedCount}`);
  console.log(`Excel Products Verified Live:  ${items.length - missing.length} / ${items.length}`);
  console.log(`Total Active Products in DB:   ${postProducts.filter((p) => p.is_active !== false).length}`);
  console.log(`Missing After Import:          ${missing.length}`);
  console.log(`DP Price Mismatches:           ${priceMismatch.length}`);
  console.log(`Existing Stock/Cost Altered:   ${stockAltered.length}`);
  console.log(
    `Has price_tiers populated:     ${hasCol("price_tiers") ? items.filter((it) => Array.isArray(postBySku.get(it.sku_code.toUpperCase())?.price_tiers) && postBySku.get(it.sku_code.toUpperCase()).price_tiers.length === 9).length + " / " + items.length : "N/A (column absent on this DB)"}`,
  );

  // Sample 5 live verified rows
  const sampleSkus = ["HB1-01", "HEC-1-03", "HA15-01", "HA15-01-GS", "HA15-02-GS", "HAF8-08"];
  console.log(
    "\nSample Live Rows:",
    JSON.stringify(
      sampleSkus
        .map((s) => postBySku.get(s))
        .filter(Boolean)
        .map((r) => ({
          sku: r.sku_code,
          name: r.name,
          category: postCatById.get(r.category_id),
          dp: r.unit_price,
          stock: r.stock_quantity,
          cost: r.distributor_price,
          tiers: Array.isArray(r.price_tiers) ? r.price_tiers.length : 0,
        })),
      null,
      2,
    ),
  );

  if (missing.length > 0 || priceMismatch.length > 0 || stockAltered.length > 0) {
    throw new Error("Post-import verification detected anomalies! Inspect report above.");
  }
}

main().catch((err) => {
  console.error("EXCEL IMPORT FAILED:", err.message || err);
  process.exit(1);
});
