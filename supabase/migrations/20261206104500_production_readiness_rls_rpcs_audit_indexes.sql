-- =============================================================================
-- Migration: 20261206104500_production_readiness_rls_rpcs_audit_indexes.sql
-- Purpose (10-Point Production-Readiness Audit Remediation):
--   1. Align schema columns on stock_transactions, purchase_invoices,
--      supplier_payments, inventory, and notifications.
--   2. Add `public.current_erp_user_id()` and harden all RBAC helpers +
--      trigger functions (`SET search_path = public`, `REVOKE ALL FROM anon`).
--   3. Dynamically drop ALL legacy permissive / `anon` / duplicate RLS policies
--      across all 21 operational tables and install single, initplan-optimized
--      (`(select auth.uid())`) strict RBAC policies + customer financial guard.
--   4. Install/upgrade atomic transactional RPCs (`record_collection`,
--      `create_order_with_items`, `update_order_with_items`,
--      `record_stock_transaction`, `reset_all_customer_balances`) with
--      `FOR UPDATE` row locks, ledger-accurate `current_due`, and multi-warehouse
--      stock reconciliation.
--   5. Create append-only `public.audit_logs` table + automatic triggers across
--      all critical financial, inventory, procurement, and user tables.
--   6. Add missing FK covering indexes & drop exact duplicate indexes.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Schema Column & Constraint Alignment
-- -----------------------------------------------------------------------------
ALTER TABLE public.stock_transactions
  ADD COLUMN IF NOT EXISTS performed_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS from_warehouse text,
  ADD COLUMN IF NOT EXISTS to_warehouse text,
  ADD COLUMN IF NOT EXISTS reference_type text;

ALTER TABLE public.purchase_invoices
  ADD COLUMN IF NOT EXISTS warehouse text DEFAULT 'Main',
  ADD COLUMN IF NOT EXISTS status text DEFAULT 'Received';

ALTER TABLE public.supplier_payments
  ADD COLUMN IF NOT EXISTS payment_type text DEFAULT 'payment',
  ADD COLUMN IF NOT EXISTS payment_mode text,
  ADD COLUMN IF NOT EXISTS invoice_id uuid,
  ADD COLUMN IF NOT EXISTS chalan_id uuid,
  ADD COLUMN IF NOT EXISTS bank_name text,
  ADD COLUMN IF NOT EXISTS cheque_no text,
  ADD COLUMN IF NOT EXISTS cheque_date date,
  ADD COLUMN IF NOT EXISTS transaction_id text,
  ADD COLUMN IF NOT EXISTS reason text;

ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS type text,
  ADD COLUMN IF NOT EXISTS link text;

-- Ensure inventory has a unique constraint on (product_id, warehouse) for atomic upserts
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'inventory'
      AND indexdef ILIKE '%UNIQUE%'
      AND indexdef ILIKE '%product_id%'
      AND indexdef ILIKE '%warehouse%'
  ) THEN
    -- Deduplicate any existing duplicate (product_id, warehouse) rows first safely
    DELETE FROM public.inventory a
    USING public.inventory b
    WHERE a.ctid < b.ctid
      AND a.product_id = b.product_id
      AND COALESCE(a.warehouse, 'Main') = COALESCE(b.warehouse, 'Main');

    UPDATE public.inventory SET warehouse = 'Main' WHERE warehouse IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_product_warehouse_unique
      ON public.inventory (product_id, warehouse);
  END IF;
END $$;

-- Permanently deactivate legacy hardcoded demo accounts without touching real staff
DO $$
DECLARE
  v_demo_emails text[] := ARRAY['admin@saleserppro.com', 'officer@saleserppro.com'];
BEGIN
  UPDATE public.users
  SET is_active = false, updated_at = now()
  WHERE lower(trim(COALESCE(email, ''))) = ANY(v_demo_emails);

  IF to_regclass('auth.users') IS NOT NULL THEN
    UPDATE auth.users
    SET banned_until = '2999-12-31 00:00:00+00'::timestamptz, updated_at = now()
    WHERE lower(trim(COALESCE(email, ''))) = ANY(v_demo_emails);
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Authoritative RBAC & Identity Helpers (with auth_user_id + initplan safety)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.current_erp_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT u.id
  FROM public.users u
  WHERE COALESCE(u.is_active, true) = true
    AND (
      u.id = (SELECT auth.uid())
      OR u.auth_user_id = (SELECT auth.uid())
      OR (
        COALESCE(NULLIF(lower(trim((SELECT auth.jwt()) ->> 'email')), ''), '') <> ''
        AND lower(trim(u.email)) = lower(trim((SELECT auth.jwt()) ->> 'email'))
      )
    )
  ORDER BY
    CASE
      WHEN u.id = (SELECT auth.uid()) THEN 0
      WHEN u.auth_user_id = (SELECT auth.uid()) THEN 1
      ELSE 2
    END
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.can_manage_categories()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.is_manager_or_admin();
$$;

-- Fix mutable search_path on existing utility/trigger functions
DO $$
BEGIN
  IF to_regprocedure('public.update_updated_at()') IS NOT NULL THEN
    ALTER FUNCTION public.update_updated_at() SET search_path = public;
    REVOKE ALL ON FUNCTION public.update_updated_at() FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.update_updated_at() TO authenticated;
  END IF;
  IF to_regprocedure('public.generate_order_number()') IS NOT NULL THEN
    ALTER FUNCTION public.generate_order_number() SET search_path = public;
    REVOKE ALL ON FUNCTION public.generate_order_number() FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.generate_order_number() TO authenticated;
  END IF;
  IF to_regprocedure('public.generate_collection_number()') IS NOT NULL THEN
    ALTER FUNCTION public.generate_collection_number() SET search_path = public;
    REVOKE ALL ON FUNCTION public.generate_collection_number() FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.generate_collection_number() TO authenticated;
  END IF;
  IF to_regprocedure('public.fn_order_items_snapshot_product()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.fn_order_items_snapshot_product() FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.fn_order_items_snapshot_product() TO authenticated;
  END IF;
  -- Drop legacy unguarded 7-arg record_stock_transaction overload if present
  IF to_regprocedure('public.record_stock_transaction(uuid,uuid,numeric,text,uuid,text,uuid)') IS NOT NULL THEN
    DROP FUNCTION public.record_stock_transaction(uuid, uuid, numeric, text, uuid, text, uuid);
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.current_erp_user_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_erp_user_id() TO authenticated;
REVOKE ALL ON FUNCTION public.can_manage_categories() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_manage_categories() TO authenticated;

-- -----------------------------------------------------------------------------
-- 3. Purge ALL Legacy Permissive / `anon` / Duplicate Policies & Enforce Strict RBAC
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_tables text[] := ARRAY[
    'users', 'roles', 'territories', 'categories', 'products',
    'customers', 'orders', 'order_items', 'inventory', 'stock_transactions',
    'collections', 'expenses', 'visits', 'sales_targets', 'notifications',
    'suppliers', 'purchase_invoices', 'supplier_payments', 'route_plan',
    'handovers', 'app_versions'
  ];
  v_tbl text;
  v_pol record;
BEGIN
  FOREACH v_tbl IN ARRAY v_tables LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', v_tbl);
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon;', v_tbl);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO authenticated;', v_tbl);
      FOR v_pol IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_tbl
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', v_pol.policyname, v_tbl);
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- 3a. public.users (strict self-read across legacy UUIDs + anti-self-escalation + pin email/auth_user_id)
CREATE POLICY users_select_policy ON public.users
  FOR SELECT TO authenticated
  USING (
    public.is_active_staff()
    OR id = (SELECT auth.uid())
    OR auth_user_id = (SELECT auth.uid())
    OR (
      COALESCE(NULLIF(lower(trim((SELECT auth.jwt()) ->> 'email')), ''), '') <> ''
      AND lower(trim(email)) = lower(trim((SELECT auth.jwt()) ->> 'email'))
    )
  );

CREATE POLICY users_insert_policy ON public.users
  FOR INSERT TO authenticated
  WITH CHECK (public.is_super_admin());

CREATE POLICY users_update_policy ON public.users
  FOR UPDATE TO authenticated
  USING (
    public.is_super_admin()
    OR ((id = (SELECT auth.uid()) OR auth_user_id = (SELECT auth.uid())) AND COALESCE(is_active, true) = true)
  )
  WITH CHECK (
    public.is_super_admin()
    OR (
      (id = (SELECT auth.uid()) OR auth_user_id = (SELECT auth.uid()))
      AND COALESCE(is_active, true) = true
      AND role_name = (
        SELECT u.role_name FROM public.users u
        WHERE u.id = (SELECT auth.uid()) OR u.auth_user_id = (SELECT auth.uid())
        ORDER BY CASE WHEN u.id = (SELECT auth.uid()) THEN 0 ELSE 1 END
        LIMIT 1
      )
      AND COALESCE(is_active, true) = COALESCE((
        SELECT u.is_active FROM public.users u
        WHERE u.id = (SELECT auth.uid()) OR u.auth_user_id = (SELECT auth.uid())
        ORDER BY CASE WHEN u.id = (SELECT auth.uid()) THEN 0 ELSE 1 END
        LIMIT 1
      ), true)
      AND lower(trim(email)) = lower(trim((
        SELECT u.email FROM public.users u
        WHERE u.id = (SELECT auth.uid()) OR u.auth_user_id = (SELECT auth.uid())
        ORDER BY CASE WHEN u.id = (SELECT auth.uid()) THEN 0 ELSE 1 END
        LIMIT 1
      )))
      AND auth_user_id IS NOT DISTINCT FROM (
        SELECT u.auth_user_id FROM public.users u
        WHERE u.id = (SELECT auth.uid()) OR u.auth_user_id = (SELECT auth.uid())
        ORDER BY CASE WHEN u.id = (SELECT auth.uid()) THEN 0 ELSE 1 END
        LIMIT 1
      )
    )
  );

CREATE POLICY users_delete_policy ON public.users
  FOR DELETE TO authenticated
  USING (
    public.is_super_admin()
    AND id <> (SELECT auth.uid())
    AND COALESCE(auth_user_id, '00000000-0000-0000-0000-000000000000'::uuid) <> (SELECT auth.uid())
  );

-- 3b. public.roles
CREATE POLICY roles_select_policy ON public.roles
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY roles_insert_policy ON public.roles
  FOR INSERT TO authenticated WITH CHECK (public.is_super_admin());
CREATE POLICY roles_update_policy ON public.roles
  FOR UPDATE TO authenticated USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());
CREATE POLICY roles_delete_policy ON public.roles
  FOR DELETE TO authenticated USING (public.is_super_admin());

-- 3c. public.territories
CREATE POLICY territories_select_policy ON public.territories
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY territories_insert_policy ON public.territories
  FOR INSERT TO authenticated WITH CHECK (public.is_manager_or_admin());
CREATE POLICY territories_update_policy ON public.territories
  FOR UPDATE TO authenticated USING (public.is_manager_or_admin()) WITH CHECK (public.is_manager_or_admin());
CREATE POLICY territories_delete_policy ON public.territories
  FOR DELETE TO authenticated USING (public.is_super_admin());

-- 3d. public.categories
CREATE POLICY categories_select_policy ON public.categories
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY categories_insert_policy ON public.categories
  FOR INSERT TO authenticated WITH CHECK (public.is_manager_or_admin());
CREATE POLICY categories_update_policy ON public.categories
  FOR UPDATE TO authenticated USING (public.is_manager_or_admin()) WITH CHECK (public.is_manager_or_admin());
CREATE POLICY categories_delete_policy ON public.categories
  FOR DELETE TO authenticated USING (public.is_manager_or_admin());

-- 3e. public.products
CREATE POLICY products_select_policy ON public.products
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY products_insert_policy ON public.products
  FOR INSERT TO authenticated WITH CHECK (public.is_manager_or_admin());
CREATE POLICY products_update_policy ON public.products
  FOR UPDATE TO authenticated USING (public.is_manager_or_admin()) WITH CHECK (public.is_manager_or_admin());
CREATE POLICY products_delete_policy ON public.products
  FOR DELETE TO authenticated USING (public.is_manager_or_admin());

-- 3f. public.inventory
CREATE POLICY inventory_select_policy ON public.inventory
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY inventory_insert_policy ON public.inventory
  FOR INSERT TO authenticated WITH CHECK (public.is_manager_or_admin());
CREATE POLICY inventory_update_policy ON public.inventory
  FOR UPDATE TO authenticated USING (public.is_manager_or_admin()) WITH CHECK (public.is_manager_or_admin());
CREATE POLICY inventory_delete_policy ON public.inventory
  FOR DELETE TO authenticated USING (public.is_manager_or_admin());

-- 3g. public.customers (+ trigger blocking non-manager tampering of opening_balance/is_active)
CREATE POLICY customers_select_policy ON public.customers
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY customers_insert_policy ON public.customers
  FOR INSERT TO authenticated WITH CHECK (public.is_active_staff());
CREATE POLICY customers_update_policy ON public.customers
  FOR UPDATE TO authenticated
  USING (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND (assigned_to IS NULL OR assigned_to IN (public.current_erp_user_id(), (SELECT auth.uid())))
    )
  )
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND (assigned_to IS NULL OR assigned_to IN (public.current_erp_user_id(), (SELECT auth.uid())))
    )
  );
CREATE POLICY customers_delete_policy ON public.customers
  FOR DELETE TO authenticated USING (public.is_manager_or_admin());

CREATE OR REPLACE FUNCTION public.fn_guard_customer_financial_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Allow server/trigger/RPC contexts (when auth.uid() is null) and Managers/Admins/Auditors
  IF (SELECT auth.uid()) IS NULL OR public.is_financial_auditor() THEN
    RETURN NEW;
  END IF;

  -- Non-managers cannot tamper with opening_balance or deactivate customers directly
  IF NEW.opening_balance IS DISTINCT FROM OLD.opening_balance THEN
    RAISE EXCEPTION 'Only Managers or Super Admins may modify customer opening balances' USING ERRCODE = '42501';
  END IF;
  IF NEW.is_active IS DISTINCT FROM OLD.is_active THEN
    RAISE EXCEPTION 'Only Managers or Super Admins may change customer active status' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_guard_customer_financial_fields() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_guard_customer_financial_fields() TO authenticated;

DROP TRIGGER IF EXISTS trg_guard_customer_financial_fields ON public.customers;
CREATE TRIGGER trg_guard_customer_financial_fields
  BEFORE UPDATE ON public.customers
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_customer_financial_fields();

-- 3h. public.orders
CREATE POLICY orders_select_policy ON public.orders
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY orders_insert_policy ON public.orders
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND COALESCE(status, 'Pending') IN ('Draft', 'Pending')
    )
  );
CREATE POLICY orders_update_policy ON public.orders
  FOR UPDATE TO authenticated
  USING (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND (
        sales_rep_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
        OR sales_officer_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
      )
    )
  )
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND COALESCE(status, 'Pending') IN ('Draft', 'Pending', 'Cancelled')
      AND (
        sales_rep_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
        OR sales_officer_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
      )
    )
  );
CREATE POLICY orders_delete_policy ON public.orders
  FOR DELETE TO authenticated USING (public.is_manager_or_admin());

-- 3i. public.order_items (no sales_rep_id IS NULL loophole)
CREATE POLICY order_items_select_policy ON public.order_items
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY order_items_insert_policy ON public.order_items
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND EXISTS (
        SELECT 1 FROM public.orders o
        WHERE o.id = order_items.order_id
          AND (
            o.sales_rep_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
            OR o.sales_officer_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
          )
      )
    )
  );
CREATE POLICY order_items_update_policy ON public.order_items
  FOR UPDATE TO authenticated
  USING (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND EXISTS (
        SELECT 1 FROM public.orders o
        WHERE o.id = order_items.order_id
          AND (
            o.sales_rep_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
            OR o.sales_officer_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
          )
      )
    )
  )
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND EXISTS (
        SELECT 1 FROM public.orders o
        WHERE o.id = order_items.order_id
          AND (
            o.sales_rep_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
            OR o.sales_officer_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
          )
      )
    )
  );
CREATE POLICY order_items_delete_policy ON public.order_items
  FOR DELETE TO authenticated
  USING (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND EXISTS (
        SELECT 1 FROM public.orders o
        WHERE o.id = order_items.order_id
          AND COALESCE(o.status, 'Pending') IN ('Draft', 'Pending')
          AND (
            o.sales_rep_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
            OR o.sales_officer_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
          )
      )
    )
  );

-- 3j. public.stock_transactions
CREATE POLICY stock_tx_select_policy ON public.stock_transactions
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY stock_tx_insert_policy ON public.stock_transactions
  FOR INSERT TO authenticated WITH CHECK (public.is_active_staff());
CREATE POLICY stock_tx_update_policy ON public.stock_transactions
  FOR UPDATE TO authenticated USING (public.is_manager_or_admin()) WITH CHECK (public.is_manager_or_admin());
CREATE POLICY stock_tx_delete_policy ON public.stock_transactions
  FOR DELETE TO authenticated USING (public.is_manager_or_admin());

-- 3k. public.collections (blocks settlement_discount bypass by non-managers!)
CREATE POLICY collections_select_policy ON public.collections
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY collections_insert_policy ON public.collections
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND COALESCE(settlement_discount, 0) = 0
      AND settlement_reason IS NULL
    )
  );
CREATE POLICY collections_update_policy ON public.collections
  FOR UPDATE TO authenticated
  USING (
    public.is_financial_auditor()
    OR (
      public.is_active_staff()
      AND (
        collected_by IN (public.current_erp_user_id(), (SELECT auth.uid()))
        OR sales_officer_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
      )
    )
  )
  WITH CHECK (
    public.is_financial_auditor()
    OR (
      public.is_active_staff()
      AND COALESCE(settlement_discount, 0) = 0
      AND settlement_reason IS NULL
      AND (
        collected_by IN (public.current_erp_user_id(), (SELECT auth.uid()))
        OR sales_officer_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
      )
    )
  );
CREATE POLICY collections_delete_policy ON public.collections
  FOR DELETE TO authenticated USING (public.is_financial_auditor());

-- 3l. public.expenses
CREATE POLICY expenses_select_policy ON public.expenses
  FOR SELECT TO authenticated
  USING (
    public.is_financial_auditor()
    OR (
      public.is_active_staff()
      AND (
        user_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
        OR recorded_by IN (public.current_erp_user_id(), (SELECT auth.uid()))
      )
    )
  );
CREATE POLICY expenses_insert_policy ON public.expenses
  FOR INSERT TO authenticated WITH CHECK (public.is_financial_auditor());
CREATE POLICY expenses_update_policy ON public.expenses
  FOR UPDATE TO authenticated USING (public.is_financial_auditor()) WITH CHECK (public.is_financial_auditor());
CREATE POLICY expenses_delete_policy ON public.expenses
  FOR DELETE TO authenticated USING (public.is_financial_auditor());

-- 3m. public.visits
CREATE POLICY visits_select_policy ON public.visits
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY visits_insert_policy ON public.visits
  FOR INSERT TO authenticated WITH CHECK (public.is_active_staff());
CREATE POLICY visits_update_policy ON public.visits
  FOR UPDATE TO authenticated
  USING (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND (
        visited_by IN (public.current_erp_user_id(), (SELECT auth.uid()))
        OR sales_officer_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
      )
    )
  )
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND (
        visited_by IN (public.current_erp_user_id(), (SELECT auth.uid()))
        OR sales_officer_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
      )
    )
  );
CREATE POLICY visits_delete_policy ON public.visits
  FOR DELETE TO authenticated
  USING (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND (
        visited_by IN (public.current_erp_user_id(), (SELECT auth.uid()))
        OR sales_officer_id IN (public.current_erp_user_id(), (SELECT auth.uid()))
      )
    )
  );

-- 3n. public.sales_targets
CREATE POLICY sales_targets_select_policy ON public.sales_targets
  FOR SELECT TO authenticated
  USING (
    public.is_manager_or_admin()
    OR (public.is_active_staff() AND user_id IN (public.current_erp_user_id(), (SELECT auth.uid())))
  );
CREATE POLICY sales_targets_insert_policy ON public.sales_targets
  FOR INSERT TO authenticated WITH CHECK (public.is_manager_or_admin());
CREATE POLICY sales_targets_update_policy ON public.sales_targets
  FOR UPDATE TO authenticated USING (public.is_manager_or_admin()) WITH CHECK (public.is_manager_or_admin());
CREATE POLICY sales_targets_delete_policy ON public.sales_targets
  FOR DELETE TO authenticated USING (public.is_super_admin());

-- 3o. public.notifications
CREATE POLICY notifications_select_policy ON public.notifications
  FOR SELECT TO authenticated
  USING (
    public.is_super_admin()
    OR (
      public.is_active_staff()
      AND (user_id IS NULL OR user_id IN (public.current_erp_user_id(), (SELECT auth.uid())))
    )
  );
CREATE POLICY notifications_insert_policy ON public.notifications
  FOR INSERT TO authenticated WITH CHECK (public.is_active_staff());
CREATE POLICY notifications_update_policy ON public.notifications
  FOR UPDATE TO authenticated
  USING (
    public.is_super_admin()
    OR (public.is_active_staff() AND user_id IN (public.current_erp_user_id(), (SELECT auth.uid())))
  )
  WITH CHECK (
    public.is_super_admin()
    OR (public.is_active_staff() AND user_id IN (public.current_erp_user_id(), (SELECT auth.uid())))
  );
CREATE POLICY notifications_delete_policy ON public.notifications
  FOR DELETE TO authenticated
  USING (
    public.is_super_admin()
    OR (public.is_active_staff() AND user_id IN (public.current_erp_user_id(), (SELECT auth.uid())))
  );

-- 3p. Procurement tables (suppliers, purchase_invoices, supplier_payments)
CREATE POLICY suppliers_select_policy ON public.suppliers
  FOR SELECT TO authenticated USING (public.is_financial_auditor());
CREATE POLICY suppliers_insert_policy ON public.suppliers
  FOR INSERT TO authenticated WITH CHECK (public.is_financial_auditor());
CREATE POLICY suppliers_update_policy ON public.suppliers
  FOR UPDATE TO authenticated USING (public.is_financial_auditor()) WITH CHECK (public.is_financial_auditor());
CREATE POLICY suppliers_delete_policy ON public.suppliers
  FOR DELETE TO authenticated USING (public.is_super_admin());

CREATE POLICY purchase_invoices_select_policy ON public.purchase_invoices
  FOR SELECT TO authenticated USING (public.is_financial_auditor());
CREATE POLICY purchase_invoices_insert_policy ON public.purchase_invoices
  FOR INSERT TO authenticated WITH CHECK (public.is_financial_auditor());
CREATE POLICY purchase_invoices_update_policy ON public.purchase_invoices
  FOR UPDATE TO authenticated USING (public.is_financial_auditor()) WITH CHECK (public.is_financial_auditor());
CREATE POLICY purchase_invoices_delete_policy ON public.purchase_invoices
  FOR DELETE TO authenticated USING (public.is_super_admin());

CREATE POLICY supplier_payments_select_policy ON public.supplier_payments
  FOR SELECT TO authenticated USING (public.is_financial_auditor());
CREATE POLICY supplier_payments_insert_policy ON public.supplier_payments
  FOR INSERT TO authenticated WITH CHECK (public.is_financial_auditor());
CREATE POLICY supplier_payments_update_policy ON public.supplier_payments
  FOR UPDATE TO authenticated USING (public.is_financial_auditor()) WITH CHECK (public.is_financial_auditor());
CREATE POLICY supplier_payments_delete_policy ON public.supplier_payments
  FOR DELETE TO authenticated USING (public.is_super_admin());

-- 3q. public.route_plan
CREATE POLICY route_plan_select_policy ON public.route_plan
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY route_plan_insert_policy ON public.route_plan
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND EXISTS (
        SELECT 1 FROM public.customers c
        WHERE c.id = route_plan.customer_id
          AND c.assigned_to IN (public.current_erp_user_id(), (SELECT auth.uid()))
      )
    )
  );
CREATE POLICY route_plan_update_policy ON public.route_plan
  FOR UPDATE TO authenticated
  USING (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND EXISTS (
        SELECT 1 FROM public.customers c
        WHERE c.id = route_plan.customer_id
          AND c.assigned_to IN (public.current_erp_user_id(), (SELECT auth.uid()))
      )
    )
  )
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND EXISTS (
        SELECT 1 FROM public.customers c
        WHERE c.id = route_plan.customer_id
          AND c.assigned_to IN (public.current_erp_user_id(), (SELECT auth.uid()))
      )
    )
  );
CREATE POLICY route_plan_delete_policy ON public.route_plan
  FOR DELETE TO authenticated USING (public.is_manager_or_admin());

-- 3r. public.handovers (verified column: sales_rep_id)
CREATE POLICY handovers_select_policy ON public.handovers
  FOR SELECT TO authenticated
  USING (
    public.is_financial_auditor()
    OR (public.is_active_staff() AND sales_rep_id IN (public.current_erp_user_id(), (SELECT auth.uid())))
  );
CREATE POLICY handovers_insert_policy ON public.handovers
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_financial_auditor()
    OR (public.is_active_staff() AND sales_rep_id IN (public.current_erp_user_id(), (SELECT auth.uid())))
  );
CREATE POLICY handovers_update_policy ON public.handovers
  FOR UPDATE TO authenticated USING (public.is_financial_auditor()) WITH CHECK (public.is_financial_auditor());
CREATE POLICY handovers_delete_policy ON public.handovers
  FOR DELETE TO authenticated USING (public.is_super_admin());

-- 3s. public.app_versions (fixes rls_enabled_no_policy advisor)
CREATE POLICY app_versions_select_policy ON public.app_versions
  FOR SELECT TO authenticated USING (public.is_active_staff());
CREATE POLICY app_versions_insert_policy ON public.app_versions
  FOR INSERT TO authenticated WITH CHECK (public.is_super_admin());
CREATE POLICY app_versions_update_policy ON public.app_versions
  FOR UPDATE TO authenticated USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());
CREATE POLICY app_versions_delete_policy ON public.app_versions
  FOR DELETE TO authenticated USING (public.is_super_admin());

-- -----------------------------------------------------------------------------
-- 4. Atomic Transactional RPCs (Ledger-Accurate, Row-Locked, auth_user_id-Safe)
-- -----------------------------------------------------------------------------

-- Internal helper: recalculate a customer's authoritative due & due_status from full ledger
CREATE OR REPLACE FUNCTION public.recalculate_customer_balance_internal(p_customer_id uuid)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_opening numeric;
  v_orders numeric;
  v_credits numeric;
  v_signed_due numeric;
  v_due_status text;
BEGIN
  SELECT COALESCE(opening_balance, 0) INTO v_opening
  FROM public.customers
  WHERE id = p_customer_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  SELECT COALESCE(SUM(COALESCE(total_amount, 0)), 0) INTO v_orders
  FROM public.orders
  WHERE customer_id = p_customer_id
    AND COALESCE(status, 'Pending') NOT IN ('Cancelled', 'Draft');

  SELECT COALESCE(SUM(COALESCE(amount, 0) + COALESCE(settlement_discount, 0)), 0) INTO v_credits
  FROM public.collections
  WHERE customer_id = p_customer_id;

  v_signed_due := ROUND(v_opening + v_orders - v_credits, 2);
  v_due_status := CASE
    WHEN v_signed_due > 0.01 THEN 'Due'
    WHEN v_signed_due < -0.01 THEN 'Advance'
    ELSE 'Clear'
  END;

  UPDATE public.customers
  SET current_due = GREATEST(0, v_signed_due),
      due_status = v_due_status,
      updated_at = now()
  WHERE id = p_customer_id;

  RETURN v_signed_due;
END;
$$;

REVOKE ALL ON FUNCTION public.recalculate_customer_balance_internal(uuid) FROM PUBLIC, anon, authenticated;

-- 4a. record_collection (atomic payment + optional settlement discount + order/customer balance)
CREATE OR REPLACE FUNCTION public.record_collection(
  p_customer_id uuid,
  p_order_id uuid,
  p_amount numeric,
  p_payment_method text,
  p_collection_date date,
  p_collected_by uuid,
  p_notes text DEFAULT NULL,
  p_collection_number text DEFAULT NULL,
  p_settlement_discount numeric DEFAULT 0,
  p_settlement_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id uuid;
  v_col_num text;
  v_settlement numeric := ROUND(GREATEST(0, COALESCE(p_settlement_discount, 0)), 2);
  v_amount numeric := ROUND(COALESCE(p_amount, 0), 2);
  v_credit numeric;
  v_order_row record;
  v_new_paid numeric;
  v_new_due numeric;
  v_pay_status text;
  v_col_row public.collections%ROWTYPE;
  v_signed_due numeric;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active ERP staff session required' USING ERRCODE = '42501';
  END IF;

  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'Collection amount must be greater than zero' USING ERRCODE = '22023';
  END IF;

  IF COALESCE(p_settlement_discount, 0) < 0 THEN
    RAISE EXCEPTION 'Settlement discount cannot be negative' USING ERRCODE = '22023';
  END IF;

  IF v_settlement > 0 AND NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Managers or Super Admins may grant settlement discounts' USING ERRCODE = '42501';
  END IF;

  v_actor_id := COALESCE(
    CASE WHEN public.is_manager_or_admin() THEN p_collected_by ELSE NULL END,
    public.current_erp_user_id()
  );

  -- Lock customer first to serialize concurrent financial mutations
  PERFORM 1 FROM public.customers WHERE id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found' USING ERRCODE = 'P0002';
  END IF;

  v_credit := ROUND(v_amount + v_settlement, 2);

  IF p_order_id IS NOT NULL THEN
    SELECT id, customer_id, total_amount, paid_amount, due_amount, status
    INTO v_order_row
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked order not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_order_row.customer_id <> p_customer_id THEN
      RAISE EXCEPTION 'Order does not belong to the specified customer' USING ERRCODE = '22023';
    END IF;
    IF v_settlement > GREATEST(0, ROUND(COALESCE(v_order_row.total_amount, 0) - COALESCE(v_order_row.paid_amount, 0) - v_amount, 2)) + 0.01 THEN
      RAISE EXCEPTION 'Settlement discount cannot exceed remaining order due' USING ERRCODE = '22023';
    END IF;
  END IF;

  v_col_num := COALESCE(NULLIF(trim(p_collection_number), ''), 'COL-' || to_char(now(), 'YYYYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));

  INSERT INTO public.collections (
    collection_number, customer_id, order_id, amount,
    settlement_discount, settlement_reason, payment_method,
    collection_date, collected_by, sales_officer_id, notes
  )
  VALUES (
    v_col_num, p_customer_id, p_order_id, v_amount,
    v_settlement, NULLIF(trim(COALESCE(p_settlement_reason, '')), ''),
    COALESCE(NULLIF(trim(p_payment_method), ''), 'Cash'),
    COALESCE(p_collection_date, current_date),
    v_actor_id, v_actor_id, NULLIF(trim(COALESCE(p_notes, '')), '')
  )
  RETURNING * INTO v_col_row;

  IF p_order_id IS NOT NULL THEN
    v_new_paid := ROUND(LEAST(COALESCE(v_order_row.total_amount, 0), COALESCE(v_order_row.paid_amount, 0) + v_credit), 2);
    v_new_due := ROUND(GREATEST(0, COALESCE(v_order_row.total_amount, 0) - v_new_paid), 2);
    v_pay_status := CASE
      WHEN v_new_due <= 0.01 AND COALESCE(v_order_row.total_amount, 0) > 0 THEN 'Paid'
      WHEN v_new_paid > 0.01 THEN 'Partial'
      ELSE 'Unpaid'
    END;

    UPDATE public.orders
    SET paid_amount = v_new_paid,
        due_amount = v_new_due,
        payment_status = v_pay_status,
        updated_at = now()
    WHERE id = p_order_id;
  END IF;

  v_signed_due := public.recalculate_customer_balance_internal(p_customer_id);

  RETURN jsonb_build_object(
    'collection', to_jsonb(v_col_row),
    'customer_signed_due', v_signed_due,
    'customer_current_due', GREATEST(0, v_signed_due)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_collection(uuid, uuid, numeric, text, date, uuid, text, text, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_collection(uuid, uuid, numeric, text, date, uuid, text, text, numeric, text) TO authenticated;

-- 4b. create_order_with_items (atomic order + items + stock deduction + optional upfront collection + customer ledger)
CREATE OR REPLACE FUNCTION public.create_order_with_items(
  p_order jsonb,
  p_items jsonb,
  p_collection jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id uuid;
  v_customer_id uuid;
  v_status text;
  v_order_num text;
  v_order_date date;
  v_delivery_date date;
  v_order_discount numeric := ROUND(GREATEST(0, COALESCE((p_order ->> 'discount')::numeric, 0)), 2);
  v_computed_subtotal numeric := 0;
  v_computed_total numeric := 0;
  v_paid_amount numeric := ROUND(GREATEST(0, COALESCE((p_order ->> 'paid_amount')::numeric, 0)), 2);
  v_due_amount numeric := 0;
  v_pay_status text;
  v_order_row public.orders%ROWTYPE;
  v_col_row public.collections%ROWTYPE;
  v_item jsonb;
  v_prod record;
  v_qty integer;
  v_unit_price numeric;
  v_line_disc numeric;
  v_line_sub numeric;
  v_reserved numeric;
  v_avail numeric;
  v_col_amount numeric := 0;
  v_col_num text;
  v_signed_due numeric;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active ERP staff session required' USING ERRCODE = '42501';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Order must contain at least one item' USING ERRCODE = '22023';
  END IF;

  v_customer_id := (p_order ->> 'customer_id')::uuid;
  IF v_customer_id IS NULL THEN
    RAISE EXCEPTION 'Customer is required' USING ERRCODE = '22023';
  END IF;

  v_status := COALESCE(NULLIF(trim(p_order ->> 'status'), ''), 'Pending');
  IF v_status NOT IN ('Draft', 'Pending', 'Approved', 'Delivered', 'Cancelled') THEN
    RAISE EXCEPTION 'Invalid order status: %', v_status USING ERRCODE = '22023';
  END IF;

  IF v_status IN ('Approved', 'Delivered') AND NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Managers or Super Admins may create Approved or Delivered orders directly' USING ERRCODE = '42501';
  END IF;

  v_actor_id := COALESCE(
    CASE WHEN public.is_manager_or_admin() AND NULLIF(trim(COALESCE(p_order ->> 'sales_rep_id', '')), '') IS NOT NULL
      THEN (p_order ->> 'sales_rep_id')::uuid
      ELSE NULL
    END,
    public.current_erp_user_id()
  );

  -- Lock customer row
  PERFORM 1 FROM public.customers WHERE id = v_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found' USING ERRCODE = 'P0002';
  END IF;

  -- Pass 1: Validate items, lock products FOR UPDATE, recompute server-side subtotal
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := COALESCE((v_item ->> 'quantity')::integer, 0);
    v_unit_price := ROUND(COALESCE((v_item ->> 'unit_price')::numeric, 0), 2);
    v_line_disc := ROUND(GREATEST(0, COALESCE((v_item ->> 'discount')::numeric, 0)), 2);

    IF v_qty <= 0 OR v_unit_price < 0 THEN
      RAISE EXCEPTION 'Invalid item quantity or unit price' USING ERRCODE = '22023';
    END IF;

    SELECT id, name, sku_code, stock_quantity, distributor_price, unit_price, dealer_price
    INTO v_prod
    FROM public.products
    WHERE id = (v_item ->> 'product_id')::uuid
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Product % not found', v_item ->> 'product_id' USING ERRCODE = 'P0002';
    END IF;

    IF v_status IN ('Pending', 'Approved', 'Delivered') THEN
      SELECT COALESCE(SUM(oi.quantity), 0) INTO v_reserved
      FROM public.order_items oi
      JOIN public.orders o ON o.id = oi.order_id
      WHERE oi.product_id = v_prod.id
        AND o.status IN ('Pending', 'Approved');

      v_avail := GREATEST(0, COALESCE(v_prod.stock_quantity, 0) - v_reserved);
      IF v_qty > v_avail THEN
        RAISE EXCEPTION 'Insufficient available stock for % (available: %, requested: %)', v_prod.name, v_avail, v_qty USING ERRCODE = '22023';
      END IF;
    END IF;

    v_line_sub := ROUND(GREATEST(0, (v_qty * v_unit_price) - v_line_disc), 2);
    v_computed_subtotal := ROUND(v_computed_subtotal + v_line_sub, 2);
  END LOOP;

  v_computed_total := ROUND(GREATEST(0, v_computed_subtotal - v_order_discount), 2);
  IF v_status = 'Cancelled' THEN
    v_paid_amount := 0;
    v_due_amount := 0;
    v_pay_status := 'Unpaid';
  ELSE
    v_paid_amount := ROUND(LEAST(v_computed_total, v_paid_amount), 2);
    v_due_amount := ROUND(GREATEST(0, v_computed_total - v_paid_amount), 2);
    v_pay_status := CASE
      WHEN v_due_amount <= 0.01 AND v_computed_total > 0 THEN 'Paid'
      WHEN v_paid_amount > 0.01 THEN 'Partial'
      ELSE 'Unpaid'
    END;
  END IF;

  v_order_num := COALESCE(NULLIF(trim(COALESCE(p_order ->> 'order_number', '')), ''), 'ORD-' || to_char(now(), 'YYYYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
  v_order_date := COALESCE(NULLIF(trim(COALESCE(p_order ->> 'order_date', '')), '')::date, current_date);
  v_delivery_date := NULLIF(trim(COALESCE(p_order ->> 'delivery_date', '')), '')::date;

  INSERT INTO public.orders (
    order_number, customer_id, sales_rep_id, sales_officer_id,
    order_date, delivery_date, status,
    subtotal, discount, discount_amount, total_amount, net_amount,
    paid_amount, due_amount, payment_status, notes
  )
  VALUES (
    v_order_num, v_customer_id, v_actor_id, v_actor_id,
    v_order_date, v_delivery_date, v_status,
    v_computed_subtotal, v_order_discount, v_order_discount, v_computed_total, v_computed_total,
    v_paid_amount, v_due_amount, v_pay_status, NULLIF(trim(COALESCE(p_order ->> 'notes', '')), '')
  )
  RETURNING * INTO v_order_row;

  -- Pass 2: Insert order_items + deduct stock if Delivered
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := (v_item ->> 'quantity')::integer;
    v_unit_price := ROUND((v_item ->> 'unit_price')::numeric, 2);
    v_line_disc := ROUND(GREATEST(0, COALESCE((v_item ->> 'discount')::numeric, 0)), 2);
    v_line_sub := ROUND(GREATEST(0, (v_qty * v_unit_price) - v_line_disc), 2);

    SELECT id, name, sku_code, distributor_price, stock_quantity
    INTO v_prod
    FROM public.products
    WHERE id = (v_item ->> 'product_id')::uuid;

    INSERT INTO public.order_items (
      order_id, product_id, product_name, sku_code,
      purchase_cost, quantity, unit_price, discount, subtotal, total_price, price_tier
    )
    VALUES (
      v_order_row.id, v_prod.id, v_prod.name, v_prod.sku_code,
      COALESCE(v_prod.distributor_price, 0), v_qty, v_unit_price, v_line_disc, v_line_sub, v_line_sub,
      COALESCE(NULLIF(trim(COALESCE(v_item ->> 'price_tier', '')), ''), 'DP')
    );

    IF v_status = 'Delivered' THEN
      UPDATE public.products
      SET stock_quantity = GREATEST(0, COALESCE(stock_quantity, 0) - v_qty),
          updated_at = now()
      WHERE id = v_prod.id;

      INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
      VALUES (v_prod.id, 'Main', GREATEST(0, COALESCE(v_prod.stock_quantity, 0) - v_qty), now())
      ON CONFLICT (product_id, warehouse) DO UPDATE
        SET quantity = GREATEST(0, public.inventory.quantity - v_qty),
            updated_at = now();

      INSERT INTO public.stock_transactions (
        product_id, change_quantity, quantity, transaction_type,
        reference_id, reference, reference_type, from_warehouse,
        transaction_date, performed_by, notes
      )
      VALUES (
        v_prod.id, -v_qty, v_qty, 'Stock Out',
        v_order_row.id, v_order_row.order_number, 'order', 'Main',
        v_order_date, v_actor_id, 'Auto-deducted for Delivered Order ' || v_order_row.order_number
      );
    END IF;
  END LOOP;

  -- Optional atomic upfront collection row
  IF p_collection IS NOT NULL AND v_status <> 'Cancelled' THEN
    v_col_amount := ROUND(GREATEST(0, COALESCE((p_collection ->> 'amount')::numeric, 0)), 2);
    IF v_col_amount > 0 THEN
      v_col_num := COALESCE(NULLIF(trim(COALESCE(p_collection ->> 'collection_number', '')), ''), 'COL-' || to_char(now(), 'YYYYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
      INSERT INTO public.collections (
        collection_number, customer_id, order_id, amount,
        settlement_discount, payment_method, collection_date,
        collected_by, sales_officer_id, notes
      )
      VALUES (
        v_col_num, v_customer_id, v_order_row.id, v_col_amount,
        0, COALESCE(NULLIF(trim(COALESCE(p_collection ->> 'payment_method', '')), ''), 'Cash'),
        COALESCE(NULLIF(trim(COALESCE(p_collection ->> 'collection_date', '')), '')::date, v_order_date),
        v_actor_id, v_actor_id,
        COALESCE(NULLIF(trim(COALESCE(p_collection ->> 'notes', '')), ''), 'Payment received with Order ' || v_order_row.order_number)
      )
      RETURNING * INTO v_col_row;
    END IF;
  END IF;

  v_signed_due := public.recalculate_customer_balance_internal(v_customer_id);

  RETURN jsonb_build_object(
    'order', to_jsonb(v_order_row),
    'collection', CASE WHEN v_col_row.id IS NOT NULL THEN to_jsonb(v_col_row) ELSE NULL END,
    'customer_signed_due', v_signed_due,
    'customer_current_due', GREATEST(0, v_signed_due)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_order_with_items(jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_order_with_items(jsonb, jsonb, jsonb) TO authenticated;

-- 4c. update_order_with_items (atomic edit — eliminates partial item wipe on error!)
CREATE OR REPLACE FUNCTION public.update_order_with_items(
  p_order_id uuid,
  p_order jsonb,
  p_items jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id uuid;
  v_existing public.orders%ROWTYPE;
  v_updated public.orders%ROWTYPE;
  v_next_customer_id uuid;
  v_next_status text;
  v_order_discount numeric;
  v_computed_subtotal numeric := 0;
  v_computed_total numeric := 0;
  v_paid_amount numeric;
  v_due_amount numeric;
  v_pay_status text;
  v_item jsonb;
  v_old_item record;
  v_prod record;
  v_qty integer;
  v_unit_price numeric;
  v_line_disc numeric;
  v_line_sub numeric;
  v_signed_due numeric;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active ERP staff session required' USING ERRCODE = '42501';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Order must contain at least one item' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_existing FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found' USING ERRCODE = 'P0002';
  END IF;

  v_actor_id := public.current_erp_user_id();
  IF NOT public.is_manager_or_admin()
     AND v_existing.sales_rep_id IS DISTINCT FROM v_actor_id
     AND v_existing.sales_officer_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'Forbidden: you do not have permission to edit this order' USING ERRCODE = '42501';
  END IF;

  v_next_customer_id := COALESCE(NULLIF(trim(COALESCE(p_order ->> 'customer_id', '')), '')::uuid, v_existing.customer_id);
  v_next_status := COALESCE(NULLIF(trim(COALESCE(p_order ->> 'status', '')), ''), v_existing.status);
  IF v_next_status IN ('Approved', 'Delivered') AND v_existing.status <> v_next_status AND NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Managers or Super Admins may approve or deliver orders' USING ERRCODE = '42501';
  END IF;

  -- If previously Delivered, restore old stock first inside this atomic transaction
  IF v_existing.status = 'Delivered' THEN
    FOR v_old_item IN
      SELECT product_id, quantity FROM public.order_items WHERE order_id = p_order_id
    LOOP
      UPDATE public.products
      SET stock_quantity = COALESCE(stock_quantity, 0) + v_old_item.quantity,
          updated_at = now()
      WHERE id = v_old_item.product_id;

      INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
      VALUES (v_old_item.product_id, 'Main', v_old_item.quantity, now())
      ON CONFLICT (product_id, warehouse) DO UPDATE
        SET quantity = public.inventory.quantity + v_old_item.quantity,
            updated_at = now();
    END LOOP;
  END IF;

  -- Recompute totals from validated new items
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := COALESCE((v_item ->> 'quantity')::integer, 0);
    v_unit_price := ROUND(COALESCE((v_item ->> 'unit_price')::numeric, 0), 2);
    v_line_disc := ROUND(GREATEST(0, COALESCE((v_item ->> 'discount')::numeric, 0)), 2);
    IF v_qty <= 0 OR v_unit_price < 0 THEN
      RAISE EXCEPTION 'Invalid item quantity or unit price' USING ERRCODE = '22023';
    END IF;
    SELECT id, name, stock_quantity INTO v_prod FROM public.products WHERE id = (v_item ->> 'product_id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Product % not found', v_item ->> 'product_id' USING ERRCODE = 'P0002';
    END IF;
    IF v_next_status = 'Delivered' AND v_qty > COALESCE(v_prod.stock_quantity, 0) THEN
      RAISE EXCEPTION 'Insufficient stock for % (available: %, requested: %)', v_prod.name, COALESCE(v_prod.stock_quantity, 0), v_qty USING ERRCODE = '22023';
    END IF;
    v_line_sub := ROUND(GREATEST(0, (v_qty * v_unit_price) - v_line_disc), 2);
    v_computed_subtotal := ROUND(v_computed_subtotal + v_line_sub, 2);
  END LOOP;

  v_order_discount := ROUND(GREATEST(0, COALESCE((p_order ->> 'discount')::numeric, v_existing.discount, 0)), 2);
  v_computed_total := ROUND(GREATEST(0, v_computed_subtotal - v_order_discount), 2);

  IF v_next_status = 'Cancelled' THEN
    DELETE FROM public.collections WHERE order_id = p_order_id;
    v_paid_amount := 0;
    v_due_amount := 0;
    v_pay_status := 'Unpaid';
  ELSE
    v_paid_amount := ROUND(LEAST(v_computed_total, GREATEST(0, COALESCE((p_order ->> 'paid_amount')::numeric, v_existing.paid_amount, 0))), 2);
    v_due_amount := ROUND(GREATEST(0, v_computed_total - v_paid_amount), 2);
    v_pay_status := CASE
      WHEN v_due_amount <= 0.01 AND v_computed_total > 0 THEN 'Paid'
      WHEN v_paid_amount > 0.01 THEN 'Partial'
      ELSE 'Unpaid'
    END;
  END IF;

  -- Replace line items atomically inside the same transaction
  DELETE FROM public.order_items WHERE order_id = p_order_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := (v_item ->> 'quantity')::integer;
    v_unit_price := ROUND((v_item ->> 'unit_price')::numeric, 2);
    v_line_disc := ROUND(GREATEST(0, COALESCE((v_item ->> 'discount')::numeric, 0)), 2);
    v_line_sub := ROUND(GREATEST(0, (v_qty * v_unit_price) - v_line_disc), 2);

    SELECT id, name, sku_code, distributor_price, stock_quantity INTO v_prod
    FROM public.products WHERE id = (v_item ->> 'product_id')::uuid;

    INSERT INTO public.order_items (
      order_id, product_id, product_name, sku_code,
      purchase_cost, quantity, unit_price, discount, subtotal, total_price, price_tier
    )
    VALUES (
      p_order_id, v_prod.id, v_prod.name, v_prod.sku_code,
      COALESCE(v_prod.distributor_price, 0), v_qty, v_unit_price, v_line_disc, v_line_sub, v_line_sub,
      COALESCE(NULLIF(trim(COALESCE(v_item ->> 'price_tier', '')), ''), 'DP')
    );

    IF v_next_status = 'Delivered' THEN
      UPDATE public.products
      SET stock_quantity = GREATEST(0, COALESCE(stock_quantity, 0) - v_qty),
          updated_at = now()
      WHERE id = v_prod.id;

      INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
      VALUES (v_prod.id, 'Main', GREATEST(0, COALESCE(v_prod.stock_quantity, 0) - v_qty), now())
      ON CONFLICT (product_id, warehouse) DO UPDATE
        SET quantity = GREATEST(0, public.inventory.quantity - v_qty),
            updated_at = now();
    END IF;
  END LOOP;

  UPDATE public.orders
  SET customer_id = v_next_customer_id,
      order_date = COALESCE(NULLIF(trim(COALESCE(p_order ->> 'order_date', '')), '')::date, v_existing.order_date),
      delivery_date = COALESCE(NULLIF(trim(COALESCE(p_order ->> 'delivery_date', '')), '')::date, v_existing.delivery_date),
      status = v_next_status,
      subtotal = v_computed_subtotal,
      discount = v_order_discount,
      discount_amount = v_order_discount,
      total_amount = v_computed_total,
      net_amount = v_computed_total,
      paid_amount = v_paid_amount,
      due_amount = v_due_amount,
      payment_status = v_pay_status,
      notes = CASE WHEN p_order ? 'notes' THEN NULLIF(trim(COALESCE(p_order ->> 'notes', '')), '') ELSE v_existing.notes END,
      updated_at = now()
  WHERE id = p_order_id
  RETURNING * INTO v_updated;

  -- Recalculate balances for both old and new customer if customer changed
  IF v_existing.customer_id IS DISTINCT FROM v_next_customer_id THEN
    PERFORM public.recalculate_customer_balance_internal(v_existing.customer_id);
  END IF;
  v_signed_due := public.recalculate_customer_balance_internal(v_next_customer_id);

  RETURN jsonb_build_object(
    'order', to_jsonb(v_updated),
    'customer_signed_due', v_signed_due,
    'customer_current_due', GREATEST(0, v_signed_due)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_order_with_items(uuid, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_order_with_items(uuid, jsonb, jsonb) TO authenticated;

-- 4d. record_stock_transaction (multi-warehouse safe, keeps products.stock_quantity = SUM(inventory))
CREATE OR REPLACE FUNCTION public.record_stock_transaction(p_tx jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id uuid;
  v_product_id uuid;
  v_tx_type text;
  v_qty integer;
  v_from_wh text;
  v_to_wh text;
  v_prod record;
  v_wh_qty numeric;
  v_total_stock integer;
  v_change_qty integer;
  v_tx_row public.stock_transactions%ROWTYPE;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Managers or Super Admins may record stock adjustments' USING ERRCODE = '42501';
  END IF;

  v_product_id := (p_tx ->> 'product_id')::uuid;
  v_tx_type := COALESCE(NULLIF(trim(p_tx ->> 'transaction_type'), ''), 'Stock In');
  v_qty := COALESCE((p_tx ->> 'quantity')::integer, 0);
  v_from_wh := COALESCE(NULLIF(trim(p_tx ->> 'from_warehouse'), ''), 'Main');
  v_to_wh := COALESCE(NULLIF(trim(p_tx ->> 'to_warehouse'), ''), 'Main');
  v_actor_id := public.current_erp_user_id();

  IF v_product_id IS NULL THEN
    RAISE EXCEPTION 'Product is required' USING ERRCODE = '22023';
  END IF;
  IF v_tx_type NOT IN ('Stock In', 'Stock Out', 'Transfer', 'Adjustment', 'Damage') THEN
    RAISE EXCEPTION 'Invalid transaction type: %', v_tx_type USING ERRCODE = '22023';
  END IF;
  IF v_tx_type <> 'Adjustment' AND v_qty <= 0 THEN
    RAISE EXCEPTION 'Quantity must be greater than zero' USING ERRCODE = '22023';
  END IF;
  IF v_tx_type = 'Adjustment' AND v_qty < 0 THEN
    RAISE EXCEPTION 'Adjusted stock quantity cannot be negative' USING ERRCODE = '22023';
  END IF;

  SELECT id, name, stock_quantity INTO v_prod FROM public.products WHERE id = v_product_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found' USING ERRCODE = 'P0002';
  END IF;

  -- Ensure a Main warehouse row exists if inventory table has zero rows for this product
  IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_product_id) THEN
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, 'Main', COALESCE(v_prod.stock_quantity, 0), now())
    ON CONFLICT (product_id, warehouse) DO NOTHING;
  END IF;

  IF v_tx_type = 'Stock In' THEN
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_to_wh, v_qty, now())
    ON CONFLICT (product_id, warehouse) DO UPDATE
      SET quantity = public.inventory.quantity + v_qty, updated_at = now();
    v_change_qty := v_qty;
  ELSIF v_tx_type IN ('Stock Out', 'Damage') THEN
    SELECT COALESCE(quantity, 0) INTO v_wh_qty
    FROM public.inventory WHERE product_id = v_product_id AND warehouse = v_from_wh FOR UPDATE;
    IF COALESCE(v_wh_qty, 0) < v_qty THEN
      RAISE EXCEPTION 'Insufficient stock in warehouse % (available: %, requested: %)', v_from_wh, COALESCE(v_wh_qty, 0), v_qty USING ERRCODE = '22023';
    END IF;
    UPDATE public.inventory
    SET quantity = GREATEST(0, quantity - v_qty), updated_at = now()
    WHERE product_id = v_product_id AND warehouse = v_from_wh;
    v_change_qty := -v_qty;
  ELSIF v_tx_type = 'Transfer' THEN
    IF v_from_wh = v_to_wh THEN
      RAISE EXCEPTION 'Source and destination warehouses must differ' USING ERRCODE = '22023';
    END IF;
    SELECT COALESCE(quantity, 0) INTO v_wh_qty
    FROM public.inventory WHERE product_id = v_product_id AND warehouse = v_from_wh FOR UPDATE;
    IF COALESCE(v_wh_qty, 0) < v_qty THEN
      RAISE EXCEPTION 'Insufficient stock in warehouse % for transfer (available: %, requested: %)', v_from_wh, COALESCE(v_wh_qty, 0), v_qty USING ERRCODE = '22023';
    END IF;
    UPDATE public.inventory
    SET quantity = GREATEST(0, quantity - v_qty), updated_at = now()
    WHERE product_id = v_product_id AND warehouse = v_from_wh;
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_to_wh, v_qty, now())
    ON CONFLICT (product_id, warehouse) DO UPDATE
      SET quantity = public.inventory.quantity + v_qty, updated_at = now();
    v_change_qty := 0;
  ELSE -- Adjustment sets exact warehouse quantity without wiping other warehouses
    SELECT COALESCE(quantity, 0) INTO v_wh_qty
    FROM public.inventory WHERE product_id = v_product_id AND warehouse = v_to_wh;
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_to_wh, v_qty, now())
    ON CONFLICT (product_id, warehouse) DO UPDATE
      SET quantity = v_qty, updated_at = now();
    v_change_qty := v_qty - COALESCE(v_wh_qty, 0)::integer;
  END IF;

  -- Recompute authoritative total stock across ALL warehouses
  SELECT COALESCE(SUM(GREATEST(0, quantity)), 0)::integer INTO v_total_stock
  FROM public.inventory
  WHERE product_id = v_product_id;

  UPDATE public.products
  SET stock_quantity = v_total_stock, updated_at = now()
  WHERE id = v_product_id;

  INSERT INTO public.stock_transactions (
    product_id, change_quantity, quantity, transaction_type,
    from_warehouse, to_warehouse, reference, reference_type,
    transaction_date, performed_by, notes
  )
  VALUES (
    v_product_id, v_change_qty, v_qty, v_tx_type,
    CASE WHEN v_tx_type IN ('Stock Out', 'Damage', 'Transfer') THEN v_from_wh ELSE NULL END,
    CASE WHEN v_tx_type IN ('Stock In', 'Transfer', 'Adjustment') THEN v_to_wh ELSE NULL END,
    NULLIF(trim(COALESCE(p_tx ->> 'reference', '')), ''),
    COALESCE(NULLIF(trim(COALESCE(p_tx ->> 'reference_type', '')), ''), 'manual'),
    COALESCE(NULLIF(trim(COALESCE(p_tx ->> 'transaction_date', '')), '')::date, current_date),
    v_actor_id,
    NULLIF(trim(COALESCE(p_tx ->> 'notes', '')), '')
  )
  RETURNING * INTO v_tx_row;

  RETURN jsonb_build_object(
    'transaction', to_jsonb(v_tx_row),
    'stock_quantity', v_total_stock
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_stock_transaction(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_stock_transaction(jsonb) TO authenticated;

-- 4e. reset_all_customer_balances (Super Admin only)
CREATE OR REPLACE FUNCTION public.reset_all_customer_balances()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer := 0;
  v_cid uuid;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Forbidden: Super Admin only' USING ERRCODE = '42501';
  END IF;
  FOR v_cid IN SELECT id FROM public.customers LOOP
    PERFORM public.recalculate_customer_balance_internal(v_cid);
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.reset_all_customer_balances() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_all_customer_balances() TO authenticated;

-- -----------------------------------------------------------------------------
-- 5. Immutable Database Audit Log (`public.audit_logs` + Automatic Triggers)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  table_name text NOT NULL,
  record_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('INSERT', 'UPDATE', 'DELETE')),
  actor_id uuid,
  actor_email text,
  actor_role text,
  changed_fields text[],
  old_data jsonb,
  new_data jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.audit_logs FROM anon;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.audit_logs FROM authenticated;
GRANT SELECT ON TABLE public.audit_logs TO authenticated;

DROP POLICY IF EXISTS audit_logs_select_policy ON public.audit_logs;
CREATE POLICY audit_logs_select_policy ON public.audit_logs
  FOR SELECT TO authenticated
  USING (public.is_financial_auditor());

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
  ON public.audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_table_created
  ON public.audit_logs (table_name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor
  ON public.audit_logs (actor_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.fn_audit_erp_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id uuid;
  v_actor_email text;
  v_actor_role text;
  v_record_id text;
  v_old jsonb;
  v_new jsonb;
  v_changed text[];
BEGIN
  v_actor_id := COALESCE(public.current_erp_user_id(), (SELECT auth.uid()));
  v_actor_email := NULLIF(lower(trim(COALESCE((SELECT auth.jwt()) ->> 'email', ''))), '');
  v_actor_role := public.auth_user_role();

  IF TG_OP = 'INSERT' THEN
    v_new := to_jsonb(NEW);
    v_record_id := COALESCE(v_new ->> 'id', '');
    INSERT INTO public.audit_logs (table_name, record_id, action, actor_id, actor_email, actor_role, new_data)
    VALUES (TG_TABLE_NAME, v_record_id, 'INSERT', v_actor_id, v_actor_email, v_actor_role, v_new);
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    SELECT array_agg(k) INTO v_changed
    FROM jsonb_object_keys(v_new) AS k
    WHERE (v_old -> k) IS DISTINCT FROM (v_new -> k)
      AND k <> 'updated_at';
    -- Skip no-op timestamp-only updates
    IF v_changed IS NULL OR array_length(v_changed, 1) IS NULL THEN
      RETURN NEW;
    END IF;
    v_record_id := COALESCE(v_new ->> 'id', v_old ->> 'id', '');
    INSERT INTO public.audit_logs (table_name, record_id, action, actor_id, actor_email, actor_role, changed_fields, old_data, new_data)
    VALUES (TG_TABLE_NAME, v_record_id, 'UPDATE', v_actor_id, v_actor_email, v_actor_role, v_changed, v_old, v_new);
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    v_old := to_jsonb(OLD);
    v_record_id := COALESCE(v_old ->> 'id', '');
    INSERT INTO public.audit_logs (table_name, record_id, action, actor_id, actor_email, actor_role, old_data)
    VALUES (TG_TABLE_NAME, v_record_id, 'DELETE', v_actor_id, v_actor_email, v_actor_role, v_old);
    RETURN OLD;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_audit_erp_mutation() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  v_audited_tables text[] := ARRAY[
    'orders', 'collections', 'stock_transactions', 'users',
    'purchase_invoices', 'supplier_payments', 'expenses',
    'products', 'customers', 'handovers'
  ];
  v_tbl text;
BEGIN
  FOREACH v_tbl IN ARRAY v_audited_tables LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_audit_%I ON public.%I;', v_tbl, v_tbl);
      EXECUTE format(
        'CREATE TRIGGER trg_audit_%I AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.fn_audit_erp_mutation();',
        v_tbl, v_tbl
      );
    END IF;
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 6. Performance Indexes (Cover All Unindexed FKs & Drop Exact Duplicates)
-- -----------------------------------------------------------------------------
-- Drop redundant exact duplicate indexes flagged in audit
DROP INDEX IF EXISTS public.idx_collections_cust;
DROP INDEX IF EXISTS public.idx_collections_customer;
DROP INDEX IF EXISTS public.idx_collections_date;
DROP INDEX IF EXISTS public.idx_order_items_order;
DROP INDEX IF EXISTS public.idx_orders_customer;
DROP INDEX IF EXISTS public.idx_orders_date;
DROP INDEX IF EXISTS public.idx_products_sku;

-- Add covering indexes for all 6 unindexed FKs + high-frequency ERP queries
CREATE INDEX IF NOT EXISTS idx_collections_sales_officer_id ON public.collections (sales_officer_id);
CREATE INDEX IF NOT EXISTS idx_collections_order_id ON public.collections (order_id);
CREATE INDEX IF NOT EXISTS idx_expenses_user_id ON public.expenses (user_id);
CREATE INDEX IF NOT EXISTS idx_orders_sales_officer_id ON public.orders (sales_officer_id);
CREATE INDEX IF NOT EXISTS idx_territories_manager_id ON public.territories (manager_id);
CREATE INDEX IF NOT EXISTS idx_users_role_id ON public.users (role_id);
CREATE INDEX IF NOT EXISTS idx_visits_sales_officer_id ON public.visits (sales_officer_id);
CREATE INDEX IF NOT EXISTS idx_customers_assigned_to ON public.customers (assigned_to);
CREATE INDEX IF NOT EXISTS idx_handovers_sales_rep_id ON public.handovers (sales_rep_id);
CREATE INDEX IF NOT EXISTS idx_stock_transactions_performed_by ON public.stock_transactions (performed_by);

NOTIFY pgrst, 'reload schema';

COMMIT;
