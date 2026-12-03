-- =============================================================================
-- Migration: 20261203170000_normalize_categories.sql
-- Description: Merges misspelled/duplicate categories (e.g., Blander -> Blender,
--              Frypan -> Fry Pan, Suacepan -> Saucepan, Wokpan -> Wok Pan,
--              SS 3 Layer Sauce Pan -> SS 3L Saucepan), removes orphaned empty/test
--              categories, and enforces case-insensitive uniqueness on categories.name.
-- =============================================================================

BEGIN;

-- 1. Merge misspelled / duplicate categories into their canonical target
DO $$
DECLARE
  mapping RECORD;
  v_src_id uuid;
  v_dst_id uuid;
BEGIN
  FOR mapping IN
    SELECT * FROM (VALUES
      ('Blander',              'Blender'),
      ('Suacepan',             'Saucepan'),
      ('Sauce Pan',            'Saucepan'),
      ('SS 3L Suacepan',       'SS 3L Saucepan'),
      ('SS 3 Layer Sauce Pan', 'SS 3L Saucepan'),
      ('SS 3 Layer Wok Pan',   'SS 3L Wok Pan'),
      ('Frypan',               'Fry Pan'),
      ('Wokpan',               'Wok Pan'),
      ('Two Side Handle Pot',  'TH Pot')
    ) AS m(old_name, new_name)
  LOOP
    SELECT id INTO v_src_id
    FROM public.categories
    WHERE LOWER(TRIM(name)) = LOWER(TRIM(mapping.old_name))
    LIMIT 1;

    IF v_src_id IS NOT NULL THEN
      SELECT id INTO v_dst_id
      FROM public.categories
      WHERE LOWER(TRIM(name)) = LOWER(TRIM(mapping.new_name))
      LIMIT 1;

      IF v_dst_id IS NULL THEN
        -- Target does not exist yet: simply rename the misspelled row in place
        UPDATE public.categories
        SET name = mapping.new_name
        WHERE id = v_src_id;
      ELSIF v_dst_id <> v_src_id THEN
        -- Reassign all linked products to the canonical category, then remove duplicate
        UPDATE public.products
        SET category_id = v_dst_id, updated_at = now()
        WHERE category_id = v_src_id;

        DELETE FROM public.categories WHERE id = v_src_id;
      END IF;
    END IF;
  END LOOP;
END $$;

-- 2. Trim whitespace on remaining category names
UPDATE public.categories
SET name = REGEXP_REPLACE(TRIM(name), '\s+', ' ', 'g')
WHERE name <> REGEXP_REPLACE(TRIM(name), '\s+', ' ', 'g');

-- 3. Remove empty orphaned / temporary test categories with 0 linked products
DELETE FROM public.categories c
WHERE NOT EXISTS (
  SELECT 1 FROM public.products p WHERE p.category_id = c.id
)
AND (
  LOWER(c.name) LIKE 'test category%'
  OR LOWER(TRIM(c.name)) IN (
    'blander', 'aluminum cookware', 'induction cooker', 'infrared cooker',
    'accessories', 'ss plate/bowl', 'ss 3 layer sauce pan', 'ss 3 layer wok pan',
    'two side handle pot', 'wokpan', 'frypan'
  )
);

-- 4. Enforce case-insensitive uniqueness to block future duplicate category insertions
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_name_lower_unique
  ON public.categories (LOWER(TRIM(name)));

NOTIFY pgrst, 'reload schema';

COMMIT;
