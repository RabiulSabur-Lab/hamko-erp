-- =============================================================================
-- Migration: 20261203173000_fix_categories_delete_rls_and_fk.sql
-- Purpose:
--   1. Ensure products.category_id -> categories(id) uses ON DELETE SET NULL
--      so soft-deleted/inactive products never block deleting an unused category
--      (and active products are never accidentally cascade-deleted).
--   2. Fix Row Level Security (RLS) policies on public.categories so authenticated
--      Super Admins, Admins, and Sales Managers can reliably SELECT, INSERT,
--      UPDATE, and DELETE categories — matching by auth.uid(), JWT email,
--      app_metadata role, or primary Super Admin account without silent 0-row
--      RLS denials.
--   3. Clean up any soft-deleted product references and temporary test categories.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Ensure products.category_id foreign key uses ON DELETE SET NULL
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  fk_record RECORD;
BEGIN
  FOR fk_record IN
    SELECT
      con.conname,
      con.confdeltype
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    JOIN pg_class ref ON ref.oid = con.confrelid
    WHERE con.contype = 'f'
      AND nsp.nspname = 'public'
      AND rel.relname = 'products'
      AND ref.relname = 'categories'
  LOOP
    -- confdeltype: 'n' = SET NULL. Replace any RESTRICT ('r') / NO ACTION ('a') / CASCADE ('c')
    IF fk_record.confdeltype <> 'n' THEN
      EXECUTE format('ALTER TABLE public.products DROP CONSTRAINT %I', fk_record.conname);
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    JOIN pg_class ref ON ref.oid = con.confrelid
    WHERE con.contype = 'f'
      AND nsp.nspname = 'public'
      AND rel.relname = 'products'
      AND ref.relname = 'categories'
      AND con.confdeltype = 'n'
  ) THEN
    ALTER TABLE public.products
      ADD CONSTRAINT products_category_id_fkey
      FOREIGN KEY (category_id)
      REFERENCES public.categories(id)
      ON DELETE SET NULL;
  END IF;
END $$;

-- Unlink soft-deleted products from categories so no hidden rows hold stale references
UPDATE public.products
SET category_id = NULL, updated_at = now()
WHERE is_active = false AND category_id IS NOT NULL;

-- Remove temporary/audit test categories if any exist and have no active products
DELETE FROM public.categories c
WHERE (c.name LIKE '__TEST_CAT_DELETE_AUDIT_%' OR c.name LIKE 'Test Category Temp%')
  AND NOT EXISTS (
    SELECT 1 FROM public.products p
    WHERE p.category_id = c.id AND COALESCE(p.is_active, true) = true
  );

-- -----------------------------------------------------------------------------
-- 2. Grant Table Privileges & Create Robust Category Management Helper
-- -----------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.categories TO authenticated;
GRANT SELECT ON TABLE public.categories TO anon;

CREATE OR REPLACE FUNCTION public.can_manage_categories()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    -- 1) Primary Super Admin email (exact match)
    lower(coalesce(auth.jwt() ->> 'email', '')) = 'mdrabiulislam.sabur.9@gmail.com'
    -- 2) Server-controlled JWT app_metadata role
    OR lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) IN (
      'super admin', 'super_admin', 'admin', 'sales manager', 'sales_manager', 'manager'
    )
    -- 3) Active public.users record matched by auth.uid() OR authenticated JWT email
    OR EXISTS (
      SELECT 1
      FROM public.users u
      WHERE COALESCE(u.is_active, true) = true
        AND (
          u.id = auth.uid()
          OR (
            coalesce(auth.jwt() ->> 'email', '') <> ''
            AND lower(coalesce(u.email, '')) = lower(auth.jwt() ->> 'email')
          )
        )
        AND lower(coalesce(u.role_name, '')) IN (
          'super admin', 'super_admin', 'admin', 'sales manager', 'sales_manager', 'manager'
        )
    );
$$;

GRANT EXECUTE ON FUNCTION public.can_manage_categories() TO authenticated, anon;

-- -----------------------------------------------------------------------------
-- 3. Clean Up Conflicting Policies & Apply Explicit Categories RLS Policies
-- -----------------------------------------------------------------------------
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS staff_read_categories ON public.categories;
DROP POLICY IF EXISTS staff_insert_categories ON public.categories;
DROP POLICY IF EXISTS staff_update_categories ON public.categories;
DROP POLICY IF EXISTS admin_delete_categories ON public.categories;
DROP POLICY IF EXISTS demo_insert_categories ON public.categories;
DROP POLICY IF EXISTS categories_select_policy ON public.categories;
DROP POLICY IF EXISTS categories_insert_policy ON public.categories;
DROP POLICY IF EXISTS categories_update_policy ON public.categories;
DROP POLICY IF EXISTS categories_delete_policy ON public.categories;
DROP POLICY IF EXISTS categories_modify_policy ON public.categories;
DROP POLICY IF EXISTS "Allow all insert for categories" ON public.categories;

CREATE POLICY categories_select_policy ON public.categories
  FOR SELECT
  TO authenticated, anon
  USING (true);

CREATE POLICY categories_insert_policy ON public.categories
  FOR INSERT
  TO authenticated
  WITH CHECK (public.can_manage_categories());

CREATE POLICY categories_update_policy ON public.categories
  FOR UPDATE
  TO authenticated
  USING (public.can_manage_categories())
  WITH CHECK (public.can_manage_categories());

CREATE POLICY categories_delete_policy ON public.categories
  FOR DELETE
  TO authenticated
  USING (public.can_manage_categories());

COMMIT;

-- Reload PostgREST schema cache so changes take effect immediately
NOTIFY pgrst, 'reload schema';
