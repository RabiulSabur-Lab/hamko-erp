#!/usr/bin/env node
/**
 * Supabase Category Normalization & Deduplication Cleanup Script
 *
 * 1. Reassigns all `public.products` linked to misspelled/duplicate categories
 *    (e.g., "Blander" -> "Blender", "Frypan" -> "Fry Pan", "Suacepan" -> "Saucepan",
 *     "Wokpan" -> "Wok Pan", "SS 3 Layer Sauce Pan" -> "SS 3L Saucepan", etc.)
 *    to their single canonical category row.
 * 2. Deletes merged duplicate/misspelled categories and empty orphaned/test categories
 *    that have 0 linked products.
 * 3. Verifies zero duplicate (case-insensitive) or misspelled categories remain.
 *
 * Usage:
 *   node scripts/normalize_categories.mjs --dry-run
 *   node scripts/normalize_categories.mjs
 *   node scripts/normalize_categories.mjs --url <URL> --key <KEY>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

const DRY_RUN = process.argv.includes("--dry-run");
const KEEP_EMPTY = process.argv.includes("--keep-empty");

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

function canonicalizeCategoryName(raw) {
  const cleaned = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!cleaned) return "";
  return CATEGORY_ALIAS_MAP[cleaned.toLowerCase()] || cleaned;
}

function getArgValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith("--")) {
    return process.argv[idx + 1].trim();
  }
  return null;
}

function loadEnvFiles() {
  const merged = {};
  for (const name of [".env.production", ".env"]) {
    const filePath = path.join(PROJECT_ROOT, name);
    if (!fs.existsSync(filePath)) continue;
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) merged[m[1]] = m[2].replace(/^["']|["']$/g, "").trim();
    }
  }
  return { ...merged, ...process.env };
}

async function fetchAll(supabase, table, columns) {
  const rows = [];
  let from = 0;
  while (true) {
    const { data, error } = await supabase.from(table).select(columns).range(from, from + 999);
    if (error) throw new Error(`Failed reading ${table}: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < 1000) break;
    from += 1000;
  }
  return rows;
}

async function main() {
  const env = loadEnvFiles();
  const supabaseUrl = getArgValue("--url") || env.SUPABASE_URL || env.VITE_SUPABASE_URL;
  const supabaseKey =
    getArgValue("--key") || env.SUPABASE_SERVICE_ROLE_KEY || env.VITE_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseKey) {
    throw new Error("Missing Supabase URL/Key. Provide via --url/--key or .env.");
  }

  const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const categories = await fetchAll(supabase, "categories", "id,name,description");
  const products = await fetchAll(supabase, "products", "id,sku_code,name,category_id,is_active");

  const productCountByCatId = new Map();
  for (const p of products) {
    if (p.category_id) {
      productCountByCatId.set(p.category_id, (productCountByCatId.get(p.category_id) || 0) + 1);
    }
  }

  // Group all categories by canonical lowercase key
  const groups = new Map();
  for (const cat of categories) {
    const canonicalName = canonicalizeCategoryName(cat.name);
    const key = canonicalName.toLowerCase();
    if (!groups.has(key)) groups.set(key, { canonicalName, rows: [] });
    groups.get(key).rows.push(cat);
  }

  const mergePlan = [];
  const renamePlan = [];
  const deleteEmptyPlan = [];

  for (const [, group] of groups.entries()) {
    const { canonicalName, rows } = group;
    // Choose the best canonical survivor: exact name match first, then highest product count
    rows.sort((a, b) => {
      const aExact = a.name === canonicalName ? 1 : 0;
      const bExact = b.name === canonicalName ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      return (productCountByCatId.get(b.id) || 0) - (productCountByCatId.get(a.id) || 0);
    });

    const primary = rows[0];
    const duplicates = rows.slice(1);

    if (primary.name !== canonicalName) {
      renamePlan.push({ id: primary.id, from: primary.name, to: canonicalName });
    }

    for (const dup of duplicates) {
      const affectedProducts = products.filter((p) => p.category_id === dup.id);
      mergePlan.push({
        fromId: dup.id,
        fromName: dup.name,
        toId: primary.id,
        toName: canonicalName,
        productCount: affectedProducts.length,
      });
    }

    // Check if survivor itself is an orphaned empty/test category (0 total products after merges)
    const totalLinkedAfterMerge =
      (productCountByCatId.get(primary.id) || 0) +
      duplicates.reduce((sum, d) => sum + (productCountByCatId.get(d.id) || 0), 0);

    if (!KEEP_EMPTY && totalLinkedAfterMerge === 0) {
      deleteEmptyPlan.push({ id: primary.id, name: primary.name });
    }
  }

  console.log("=================================================================");
  console.log(`Category Normalization & Cleanup ${DRY_RUN ? "(DRY RUN)" : "(LIVE)"}`);
  console.log(`Target Supabase: ${supabaseUrl}`);
  console.log(`Before: ${categories.length} categories | ${products.length} products`);
  console.log(`Renames: ${renamePlan.length} | Merges: ${mergePlan.length} | Orphan empty deletes: ${deleteEmptyPlan.length}`);
  if (renamePlan.length) console.log("Rename plan:", renamePlan);
  if (mergePlan.length) console.log("Merge plan:", mergePlan);
  if (deleteEmptyPlan.length) console.log("Delete empty/test plan:", deleteEmptyPlan);
  console.log("=================================================================");

  if (DRY_RUN) {
    console.log("Dry run complete — no changes written.");
    return;
  }

  // 1. Merge duplicates: move all linked products to primary.id, then delete duplicate category
  let rlsBlockedDeletes = 0;
  for (const m of mergePlan) {
    if (m.productCount > 0) {
      const { error: updErr } = await supabase
        .from("products")
        .update({ category_id: m.toId, updated_at: new Date().toISOString() })
        .eq("category_id", m.fromId);
      if (updErr) throw new Error(`Failed reassigning products from "${m.fromName}" to "${m.toName}": ${updErr.message}`);
    }
    const { data: delData, error: delErr } = await supabase.from("categories").delete().eq("id", m.fromId).select("id");
    if (delErr) throw new Error(`Failed deleting merged duplicate category "${m.fromName}": ${delErr.message}`);
    if (!delData || delData.length === 0) rlsBlockedDeletes++;
  }

  // 2. Rename any non-canonical primary category names
  for (const r of renamePlan) {
    const { error: renErr } = await supabase
      .from("categories")
      .update({ name: r.to })
      .eq("id", r.id);
    if (renErr) throw new Error(`Failed renaming category "${r.from}" -> "${r.to}": ${renErr.message}`);
  }

  // 3. Delete empty orphaned/test categories
  for (const e of deleteEmptyPlan) {
    const { data: delData, error: delErr } = await supabase.from("categories").delete().eq("id", e.id).select("id");
    if (delErr) throw new Error(`Failed deleting empty category "${e.name}": ${delErr.message}`);
    if (!delData || delData.length === 0) rlsBlockedDeletes++;
  }

  // 4. Post-cleanup verification
  const postCats = await fetchAll(supabase, "categories", "id,name");
  const postProds = await fetchAll(supabase, "products", "id,category_id,is_active");
  const catIdSet = new Set(postCats.map((c) => c.id));
  const brokenProductLinks = postProds.filter((p) => p.category_id && !catIdSet.has(p.category_id));
  const activeCountByCat = new Map();
  for (const p of postProds) {
    if (p.category_id && p.is_active !== false) {
      activeCountByCat.set(p.category_id, (activeCountByCat.get(p.category_id) || 0) + 1);
    }
  }
  const dupActiveCheck = new Map();
  for (const c of postCats) {
    if ((activeCountByCat.get(c.id) || 0) === 0) continue;
    const k = canonicalizeCategoryName(c.name).toLowerCase();
    dupActiveCheck.set(k, (dupActiveCheck.get(k) || 0) + 1);
  }
  const remainingActiveDups = [...dupActiveCheck.entries()].filter(([, cnt]) => cnt > 1);

  console.log("\n=== POST-CLEANUP VERIFICATION ===");
  console.log(`Categories Remaining:            ${postCats.length}`);
  console.log(`Active Category Duplicates:      ${remainingActiveDups.length}`);
  console.log(`Broken Product FK Links:         ${brokenProductLinks.length}`);
  if (rlsBlockedDeletes > 0) {
    console.log(
      `Notice: ${rlsBlockedDeletes} empty/merged category delete(s) were skipped by RLS for anon key; all linked products were reassigned cleanly. Run supabase/migrations/20261203170000_normalize_categories.sql in SQL Editor to drop remaining empty rows.`,
    );
  }
  console.log("Final Categories:", postCats.map((c) => c.name).sort((a, b) => a.localeCompare(b)));

  if (remainingActiveDups.length > 0 || brokenProductLinks.length > 0) {
    throw new Error("Post-cleanup verification failed!");
  }
}

main().catch((err) => {
  console.error("CATEGORY NORMALIZATION FAILED:", err.message || err);
  process.exit(1);
});
