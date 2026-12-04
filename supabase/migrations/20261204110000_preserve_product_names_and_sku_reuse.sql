-- ============================================================================
-- Migration: 20261204110000_preserve_product_names_and_sku_reuse.sql
-- Purpose:
--   1. Permanently preserve original product names and SKUs on historical
--      `order_items` snapshots (DEL-06) so soft-deleting a product NEVER
--      erases product details from historical invoices, PDFs, or reports.
--   2. Backfill existing `order_items` from `products` and add a BEFORE INSERT
--      trigger to automatically snapshot `product_name` and `sku_code`.
--   3. Replace the global `UNIQUE(sku_code)` constraint on `public.products`
--      with a partial unique index on ACTIVE products (`COALESCE(is_active, true) = true`)
--      so soft-deleted products retain their original `name` and `sku_code`
--      without blocking SKU reuse for new active products.
-- ============================================================================

-- 1. Add immutable historical snapshot columns to order_items
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS product_name text,
  ADD COLUMN IF NOT EXISTS sku_code text;

-- 2. Backfill existing order_items with original product names & SKUs
UPDATE public.order_items oi
SET
  product_name = COALESCE(
    NULLIF(TRIM(oi.product_name), ''),
    CASE
      WHEN p.name IS NOT NULL AND TRIM(p.name) <> '' AND TRIM(p.name) <> '[Deleted Product]'
        THEN TRIM(p.name)
      ELSE oi.product_name
    END
  ),
  sku_code = COALESCE(
    NULLIF(TRIM(oi.sku_code), ''),
    NULLIF(TRIM(p.sku_code), '')
  )
FROM public.products p
WHERE oi.product_id = p.id
  AND (
    oi.product_name IS NULL OR TRIM(oi.product_name) = ''
    OR oi.sku_code IS NULL OR TRIM(oi.sku_code) = ''
  );

-- 3. Trigger: automatically populate order_items.product_name & sku_code on INSERT
--    (Covers direct client inserts AND server RPCs like create_order_with_items)
CREATE OR REPLACE FUNCTION public.snapshot_order_item_product_details()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prod_name text;
  v_prod_sku  text;
BEGIN
  IF NEW.product_id IS NOT NULL AND (
    NEW.product_name IS NULL OR TRIM(NEW.product_name) = ''
    OR NEW.sku_code IS NULL OR TRIM(NEW.sku_code) = ''
  ) THEN
    SELECT p.name, p.sku_code
      INTO v_prod_name, v_prod_sku
      FROM public.products p
     WHERE p.id = NEW.product_id
     LIMIT 1;

    IF (NEW.product_name IS NULL OR TRIM(NEW.product_name) = '')
       AND v_prod_name IS NOT NULL
       AND TRIM(v_prod_name) <> ''
       AND TRIM(v_prod_name) <> '[Deleted Product]' THEN
      NEW.product_name := TRIM(v_prod_name);
    END IF;

    IF (NEW.sku_code IS NULL OR TRIM(NEW.sku_code) = '')
       AND v_prod_sku IS NOT NULL
       AND TRIM(v_prod_sku) <> '' THEN
      NEW.sku_code := TRIM(v_prod_sku);
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_items_snapshot_product ON public.order_items;
CREATE TRIGGER trg_order_items_snapshot_product
  BEFORE INSERT ON public.order_items
  FOR EACH ROW
  EXECUTE FUNCTION public.snapshot_order_item_product_details();

-- 4. Replace global UNIQUE(sku_code) constraint with partial unique index for active products
--    so archived/soft-deleted products keep their exact original SKU & name while
--    allowing new active products to cleanly reuse the same SKU.
DO $$
DECLARE
  v_constraint record;
  v_index record;
BEGIN
  -- Drop any table-level UNIQUE constraint solely on (sku_code)
  FOR v_constraint IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'products'
      AND c.contype = 'u'
      AND pg_get_constraintdef(c.oid) ILIKE '%(sku_code)%'
  LOOP
    EXECUTE format('ALTER TABLE public.products DROP CONSTRAINT IF EXISTS %I', v_constraint.conname);
  END LOOP;

  -- Drop any standalone non-partial unique index solely on (sku_code)
  FOR v_index IN
    SELECT i.relname AS index_name
    FROM pg_index ix
    JOIN pg_class t ON t.oid = ix.indrelid
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'products'
      AND ix.indisunique = true
      AND ix.indisprimary = false
      AND ix.indpred IS NULL
      AND pg_get_indexdef(i.oid) ILIKE '%(sku_code)%'
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS public.%I', v_index.index_name);
  END LOOP;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_products_active_sku_unique
  ON public.products (sku_code)
  WHERE COALESCE(is_active, true) = true;

-- Refresh PostgREST schema cache so new columns are immediately queryable
NOTIFY pgrst, 'reload schema';
