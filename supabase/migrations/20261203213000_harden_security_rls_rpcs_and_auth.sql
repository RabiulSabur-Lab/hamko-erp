-- =============================================================================
-- Migration: 20261203213000_harden_security_rls_rpcs_and_auth.sql
-- Purpose (Step 1 Security Hardening — SEC-01, SEC-02, SEC-03, SEC-04, SEC-07, DEL-04):
--   1. Preserve real Super Admin accounts in public.users (aligned to auth.users.id)
--      and permanently disable legacy hardcoded demo accounts
--      (admin@saleserppro.com / officer@saleserppro.com) in both public.users and auth.users.
--   2. Remove all hardcoded personal email backdoors from database RLS helper functions.
--   3. Revoke dangerous anonymous (anon) table/function grants and re-enable strict
--      Row Level Security (RLS) across ALL operational tables, dynamically purging
--      all legacy permissive/broken policies (including 0001 admin_or_self_update_users
--      self-escalation and broken 20261005220000 column references).
--   4. Restrict app_versions writes strictly to Super Admins and handover PIN
--      verification/updates strictly to Financial Auditors / Admins / Managers.
--   5. Harden all SECURITY DEFINER RPCs (record_collection, create_order_with_items,
--      record_stock_transaction, reset_all_customer_balances) with strict auth.uid(),
--      active-staff/role verification, row locking, and REVOKE EXECUTE FROM anon/PUBLIC.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- STEP 1: Sync Real Auth Admins to public.users & Revoke Legacy Demo Accounts
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_demo_emails text[] := ARRAY['admin@saleserppro.com', 'officer@saleserppro.com'];
BEGIN
  -- 1a. Align any existing non-demo public.users row whose email matches auth.users
  --     (ensures auth.uid() = public.users.id so strict UID RLS checks never lock out real staff)
  IF to_regclass('auth.users') IS NOT NULL THEN
    INSERT INTO public.users (id, email, full_name, role_name, is_active)
    SELECT
      au.id,
      lower(au.email),
      COALESCE(
        NULLIF(trim(au.raw_user_meta_data ->> 'full_name'), ''),
        NULLIF(trim(au.raw_user_meta_data ->> 'name'), ''),
        split_part(au.email, '@', 1)
      ),
      CASE
        WHEN lower(COALESCE(au.raw_app_meta_data ->> 'role', '')) IN ('super admin', 'super_admin', 'admin')
          THEN 'Super Admin'
        WHEN lower(COALESCE(au.raw_app_meta_data ->> 'role', '')) IN ('sales manager', 'sales_manager', 'manager')
          THEN 'Sales Manager'
        WHEN lower(COALESCE(au.raw_app_meta_data ->> 'role', '')) = 'accountant'
          THEN 'Accountant'
        ELSE 'Sales Officer'
      END,
      true
    FROM auth.users au
    WHERE au.email IS NOT NULL
      AND lower(au.email) <> ALL(v_demo_emails)
      AND lower(COALESCE(au.raw_app_meta_data ->> 'role', '')) IN (
        'super admin', 'super_admin', 'admin', 'sales manager', 'sales_manager', 'manager', 'accountant'
      )
      AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = au.id)
      AND NOT EXISTS (SELECT 1 FROM public.users u WHERE lower(u.email) = lower(au.email))
    ON CONFLICT (id) DO NOTHING;

    -- 1b. Permanently ban legacy demo accounts in auth.users and kill any active sessions
    UPDATE auth.users
    SET
      banned_until = '2999-12-31 00:00:00+00'::timestamptz,
      updated_at = now()
    WHERE lower(email) = ANY(v_demo_emails);

    IF to_regclass('auth.sessions') IS NOT NULL THEN
      DELETE FROM auth.sessions
      WHERE user_id IN (SELECT id FROM auth.users WHERE lower(email) = ANY(v_demo_emails));
    END IF;

    IF to_regclass('auth.refresh_tokens') IS NOT NULL THEN
      DELETE FROM auth.refresh_tokens
      WHERE user_id::text IN (SELECT id::text FROM auth.users WHERE lower(email) = ANY(v_demo_emails));
    END IF;
  END IF;

  -- 1c. Deactivate legacy demo accounts in public.users (retains FK audit history safely)
  UPDATE public.users
  SET is_active = false, updated_at = now()
  WHERE lower(email) = ANY(v_demo_emails)
     OR id IN (
       '00000000-0000-0000-0000-000000000001'::uuid,
       '00000000-0000-0000-0000-000000000002'::uuid
     );
END $$;

-- -----------------------------------------------------------------------------
-- STEP 2: Secure Database-Driven RBAC Helper Functions (Zero Email Backdoors)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.auth_user_role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT u.role_name
  FROM public.users u
  WHERE u.id = auth.uid()
    AND u.is_active = true
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_active_staff()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = auth.uid()
        AND u.is_active = true
    );
$$;

CREATE OR REPLACE FUNCTION public.is_super_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = auth.uid()
        AND u.is_active = true
        AND lower(coalesce(u.role_name, '')) IN ('super admin', 'super_admin', 'admin')
    );
$$;

CREATE OR REPLACE FUNCTION public.is_manager_or_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = auth.uid()
        AND u.is_active = true
        AND lower(coalesce(u.role_name, '')) IN (
          'super admin', 'super_admin', 'admin', 'sales manager', 'sales_manager', 'manager'
        )
    );
$$;

CREATE OR REPLACE FUNCTION public.is_financial_auditor()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = auth.uid()
        AND u.is_active = true
        AND lower(coalesce(u.role_name, '')) IN (
          'super admin', 'super_admin', 'admin', 'sales manager', 'sales_manager', 'manager', 'accountant'
        )
    );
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

REVOKE ALL ON FUNCTION public.auth_user_role() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_active_staff() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_super_admin() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_manager_or_admin() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_financial_auditor() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.can_manage_categories() FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.auth_user_role() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_active_staff() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_super_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_manager_or_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_financial_auditor() TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_manage_categories() TO authenticated;

-- -----------------------------------------------------------------------------
-- STEP 3: Revoke Dangerous Anon Privileges & Purge ALL Legacy Policies
-- -----------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

-- Allow pre-login Android app version check (read-only) on app_versions
DO $$
BEGIN
  IF to_regclass('public.app_versions') IS NOT NULL THEN
    GRANT SELECT ON TABLE public.app_versions TO anon, authenticated;
  END IF;
END $$;

-- Dynamically enable RLS and drop EVERY existing policy across all operational tables
-- so zero legacy permissive/conflicting policies (e.g. 0001 admin_or_self_update_users,
-- demo_*, "Allow all insert for *", "Allow admins to manage app_versions") survive.
DO $$
DECLARE
  v_tables text[] := ARRAY[
    'roles', 'territories', 'users', 'categories', 'products', 'customers',
    'orders', 'order_items', 'inventory', 'stock_transactions', 'collections',
    'expenses', 'visits', 'sales_targets', 'notifications', 'suppliers',
    'purchase_invoices', 'supplier_payments', 'route_plan', 'handovers',
    'app_versions'
  ];
  v_tbl text;
  v_pol record;
BEGIN
  FOREACH v_tbl IN ARRAY v_tables LOOP
    IF to_regclass(format('public.%I', v_tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
      FOR v_pol IN
        SELECT policyname
        FROM pg_policies
        WHERE schemaname = 'public' AND tablename = v_tbl
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_pol.policyname, v_tbl);
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- STEP 4: Strict, Verified Production RLS Policies for Every Operational Table
-- -----------------------------------------------------------------------------

-- 4.1 USERS (prevents self-escalation of role_name or is_active!)
CREATE POLICY users_select_policy ON public.users
  FOR SELECT TO authenticated
  USING (public.is_active_staff() OR id = auth.uid());

CREATE POLICY users_insert_policy ON public.users
  FOR INSERT TO authenticated
  WITH CHECK (public.is_super_admin());

CREATE POLICY users_update_policy ON public.users
  FOR UPDATE TO authenticated
  USING (
    public.is_super_admin()
    OR (id = auth.uid() AND is_active = true)
  )
  WITH CHECK (
    public.is_super_admin()
    OR (
      id = auth.uid()
      AND is_active = true
      AND role_name = (SELECT u.role_name FROM public.users u WHERE u.id = auth.uid())
      AND is_active = (SELECT u.is_active FROM public.users u WHERE u.id = auth.uid())
    )
  );

CREATE POLICY users_delete_policy ON public.users
  FOR DELETE TO authenticated
  USING (public.is_super_admin() AND id <> auth.uid());

-- 4.2 ROLES
CREATE POLICY roles_select_policy ON public.roles
  FOR SELECT TO authenticated
  USING (public.is_active_staff());

CREATE POLICY roles_modify_policy ON public.roles
  FOR ALL TO authenticated
  USING (public.is_super_admin())
  WITH CHECK (public.is_super_admin());

-- 4.3 TERRITORIES
CREATE POLICY territories_select_policy ON public.territories
  FOR SELECT TO authenticated
  USING (public.is_active_staff());

CREATE POLICY territories_insert_policy ON public.territories
  FOR INSERT TO authenticated
  WITH CHECK (public.is_manager_or_admin());

CREATE POLICY territories_update_policy ON public.territories
  FOR UPDATE TO authenticated
  USING (public.is_manager_or_admin())
  WITH CHECK (public.is_manager_or_admin());

CREATE POLICY territories_delete_policy ON public.territories
  FOR DELETE TO authenticated
  USING (public.is_super_admin());

-- 4.4 CATEGORIES
CREATE POLICY categories_select_policy ON public.categories
  FOR SELECT TO authenticated
  USING (public.is_active_staff());

CREATE POLICY categories_insert_policy ON public.categories
  FOR INSERT TO authenticated
  WITH CHECK (public.can_manage_categories());

CREATE POLICY categories_update_policy ON public.categories
  FOR UPDATE TO authenticated
  USING (public.can_manage_categories())
  WITH CHECK (public.can_manage_categories());

CREATE POLICY categories_delete_policy ON public.categories
  FOR DELETE TO authenticated
  USING (public.can_manage_categories());

-- 4.5 PRODUCTS
CREATE POLICY products_select_policy ON public.products
  FOR SELECT TO authenticated
  USING (public.is_active_staff());

CREATE POLICY products_insert_policy ON public.products
  FOR INSERT TO authenticated
  WITH CHECK (public.is_manager_or_admin());

CREATE POLICY products_update_policy ON public.products
  FOR UPDATE TO authenticated
  USING (public.is_manager_or_admin())
  WITH CHECK (public.is_manager_or_admin());

CREATE POLICY products_delete_policy ON public.products
  FOR DELETE TO authenticated
  USING (public.is_super_admin());

-- 4.6 INVENTORY
CREATE POLICY inventory_select_policy ON public.inventory
  FOR SELECT TO authenticated
  USING (public.is_active_staff());

CREATE POLICY inventory_modify_policy ON public.inventory
  FOR ALL TO authenticated
  USING (public.is_manager_or_admin())
  WITH CHECK (public.is_manager_or_admin());

-- 4.7 STOCK_TRANSACTIONS (uses actual column performed_by, fixing 20261005220000)
CREATE POLICY stock_tx_select_policy ON public.stock_transactions
  FOR SELECT TO authenticated
  USING (public.is_active_staff());

CREATE POLICY stock_tx_insert_policy ON public.stock_transactions
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_manager_or_admin()
    OR (public.is_active_staff() AND performed_by = auth.uid())
  );

CREATE POLICY stock_tx_update_policy ON public.stock_transactions
  FOR UPDATE TO authenticated
  USING (public.is_super_admin())
  WITH CHECK (public.is_super_admin());

CREATE POLICY stock_tx_delete_policy ON public.stock_transactions
  FOR DELETE TO authenticated
  USING (public.is_super_admin());

-- 4.8 CUSTOMERS
CREATE POLICY customers_select_policy ON public.customers
  FOR SELECT TO authenticated
  USING (public.is_active_staff());

CREATE POLICY customers_insert_policy ON public.customers
  FOR INSERT TO authenticated
  WITH CHECK (public.is_active_staff());

CREATE POLICY customers_update_policy ON public.customers
  FOR UPDATE TO authenticated
  USING (public.is_manager_or_admin() OR (public.is_active_staff() AND assigned_to = auth.uid()))
  WITH CHECK (public.is_manager_or_admin() OR (public.is_active_staff() AND assigned_to = auth.uid()));

CREATE POLICY customers_delete_policy ON public.customers
  FOR DELETE TO authenticated
  USING (public.is_manager_or_admin() OR (public.is_active_staff() AND assigned_to = auth.uid()));

-- 4.9 ORDERS
CREATE POLICY orders_select_policy ON public.orders
  FOR SELECT TO authenticated
  USING (public.is_active_staff());

CREATE POLICY orders_insert_policy ON public.orders
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_manager_or_admin()
    OR (public.is_active_staff() AND (sales_rep_id = auth.uid() OR sales_rep_id IS NULL))
  );

CREATE POLICY orders_update_policy ON public.orders
  FOR UPDATE TO authenticated
  USING (public.is_manager_or_admin() OR (public.is_active_staff() AND sales_rep_id = auth.uid()))
  WITH CHECK (public.is_manager_or_admin() OR (public.is_active_staff() AND sales_rep_id = auth.uid()));

CREATE POLICY orders_delete_policy ON public.orders
  FOR DELETE TO authenticated
  USING (public.is_manager_or_admin() OR (public.is_active_staff() AND sales_rep_id = auth.uid()));

-- 4.10 ORDER_ITEMS
CREATE POLICY order_items_select_policy ON public.order_items
  FOR SELECT TO authenticated
  USING (public.is_active_staff());

CREATE POLICY order_items_modify_policy ON public.order_items
  FOR ALL TO authenticated
  USING (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND EXISTS (
        SELECT 1 FROM public.orders o
        WHERE o.id = order_items.order_id
          AND (o.sales_rep_id = auth.uid() OR o.sales_rep_id IS NULL)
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
          AND (o.sales_rep_id = auth.uid() OR o.sales_rep_id IS NULL)
      )
    )
  );

-- 4.11 COLLECTIONS
CREATE POLICY collections_select_policy ON public.collections
  FOR SELECT TO authenticated
  USING (public.is_active_staff());

CREATE POLICY collections_insert_policy ON public.collections
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_financial_auditor()
    OR (public.is_active_staff() AND (collected_by = auth.uid() OR collected_by IS NULL))
  );

CREATE POLICY collections_update_policy ON public.collections
  FOR UPDATE TO authenticated
  USING (public.is_financial_auditor() OR (public.is_active_staff() AND collected_by = auth.uid()))
  WITH CHECK (public.is_financial_auditor() OR (public.is_active_staff() AND collected_by = auth.uid()));

CREATE POLICY collections_delete_policy ON public.collections
  FOR DELETE TO authenticated
  USING (public.is_financial_auditor() OR (public.is_active_staff() AND collected_by = auth.uid()));

-- 4.12 EXPENSES (uses actual column recorded_by, fixing 20261005220000)
CREATE POLICY expenses_select_policy ON public.expenses
  FOR SELECT TO authenticated
  USING (public.is_financial_auditor() OR (public.is_active_staff() AND recorded_by = auth.uid()));

CREATE POLICY expenses_insert_policy ON public.expenses
  FOR INSERT TO authenticated
  WITH CHECK (public.is_financial_auditor());

CREATE POLICY expenses_update_policy ON public.expenses
  FOR UPDATE TO authenticated
  USING (public.is_financial_auditor())
  WITH CHECK (public.is_financial_auditor());

CREATE POLICY expenses_delete_policy ON public.expenses
  FOR DELETE TO authenticated
  USING (public.is_super_admin());

-- 4.13 VISITS
CREATE POLICY visits_select_policy ON public.visits
  FOR SELECT TO authenticated
  USING (public.is_active_staff());

CREATE POLICY visits_insert_policy ON public.visits
  FOR INSERT TO authenticated
  WITH CHECK (
    public.is_manager_or_admin()
    OR (public.is_active_staff() AND (visited_by = auth.uid() OR visited_by IS NULL))
  );

CREATE POLICY visits_update_policy ON public.visits
  FOR UPDATE TO authenticated
  USING (public.is_manager_or_admin() OR (public.is_active_staff() AND visited_by = auth.uid()))
  WITH CHECK (public.is_manager_or_admin() OR (public.is_active_staff() AND visited_by = auth.uid()));

CREATE POLICY visits_delete_policy ON public.visits
  FOR DELETE TO authenticated
  USING (public.is_manager_or_admin() OR (public.is_active_staff() AND visited_by = auth.uid()));

-- 4.14 SALES_TARGETS
CREATE POLICY sales_targets_select_policy ON public.sales_targets
  FOR SELECT TO authenticated
  USING (public.is_manager_or_admin() OR (public.is_active_staff() AND user_id = auth.uid()));

CREATE POLICY sales_targets_modify_policy ON public.sales_targets
  FOR ALL TO authenticated
  USING (public.is_manager_or_admin())
  WITH CHECK (public.is_manager_or_admin());

-- 4.15 NOTIFICATIONS
CREATE POLICY notifications_select_policy ON public.notifications
  FOR SELECT TO authenticated
  USING (
    public.is_super_admin()
    OR (public.is_active_staff() AND (user_id = auth.uid() OR user_id IS NULL))
  );

CREATE POLICY notifications_insert_policy ON public.notifications
  FOR INSERT TO authenticated
  WITH CHECK (public.is_active_staff());

CREATE POLICY notifications_update_policy ON public.notifications
  FOR UPDATE TO authenticated
  USING (public.is_super_admin() OR (public.is_active_staff() AND user_id = auth.uid()))
  WITH CHECK (public.is_super_admin() OR (public.is_active_staff() AND user_id = auth.uid()));

CREATE POLICY notifications_delete_policy ON public.notifications
  FOR DELETE TO authenticated
  USING (public.is_super_admin() OR (public.is_active_staff() AND user_id = auth.uid()));

-- 4.16 OPTIONAL TABLES (Procurement, Route Plan, Handovers, App Versions)
DO $$
BEGIN
  IF to_regclass('public.suppliers') IS NOT NULL THEN
    CREATE POLICY suppliers_select_policy ON public.suppliers
      FOR SELECT TO authenticated USING (public.is_financial_auditor());
    CREATE POLICY suppliers_insert_policy ON public.suppliers
      FOR INSERT TO authenticated WITH CHECK (public.is_financial_auditor());
    CREATE POLICY suppliers_update_policy ON public.suppliers
      FOR UPDATE TO authenticated USING (public.is_financial_auditor()) WITH CHECK (public.is_financial_auditor());
    CREATE POLICY suppliers_delete_policy ON public.suppliers
      FOR DELETE TO authenticated USING (public.is_super_admin());
  END IF;

  IF to_regclass('public.purchase_invoices') IS NOT NULL THEN
    CREATE POLICY purchase_invoices_select_policy ON public.purchase_invoices
      FOR SELECT TO authenticated USING (public.is_financial_auditor());
    CREATE POLICY purchase_invoices_insert_policy ON public.purchase_invoices
      FOR INSERT TO authenticated WITH CHECK (public.is_financial_auditor());
    CREATE POLICY purchase_invoices_update_policy ON public.purchase_invoices
      FOR UPDATE TO authenticated USING (public.is_financial_auditor()) WITH CHECK (public.is_financial_auditor());
    CREATE POLICY purchase_invoices_delete_policy ON public.purchase_invoices
      FOR DELETE TO authenticated USING (public.is_super_admin());
  END IF;

  IF to_regclass('public.supplier_payments') IS NOT NULL THEN
    CREATE POLICY supplier_payments_select_policy ON public.supplier_payments
      FOR SELECT TO authenticated USING (public.is_financial_auditor());
    CREATE POLICY supplier_payments_insert_policy ON public.supplier_payments
      FOR INSERT TO authenticated WITH CHECK (public.is_financial_auditor());
    CREATE POLICY supplier_payments_update_policy ON public.supplier_payments
      FOR UPDATE TO authenticated USING (public.is_financial_auditor()) WITH CHECK (public.is_financial_auditor());
    CREATE POLICY supplier_payments_delete_policy ON public.supplier_payments
      FOR DELETE TO authenticated USING (public.is_super_admin());
  END IF;

  IF to_regclass('public.route_plan') IS NOT NULL THEN
    CREATE POLICY route_plan_select_policy ON public.route_plan
      FOR SELECT TO authenticated USING (public.is_active_staff());
    CREATE POLICY route_plan_modify_policy ON public.route_plan
      FOR ALL TO authenticated
      USING (
        public.is_manager_or_admin()
        OR (
          public.is_active_staff()
          AND EXISTS (
            SELECT 1 FROM public.customers c
            WHERE c.id = route_plan.customer_id AND c.assigned_to = auth.uid()
          )
        )
      )
      WITH CHECK (
        public.is_manager_or_admin()
        OR (
          public.is_active_staff()
          AND EXISTS (
            SELECT 1 FROM public.customers c
            WHERE c.id = route_plan.customer_id AND c.assigned_to = auth.uid()
          )
        )
      );
  END IF;

  -- HANDOVERS (SEC-08): Officers see only their own slips & cannot self-verify!
  -- Only Financial Auditors / Managers / Super Admins can view all pending slips or UPDATE to VERIFIED.
  IF to_regclass('public.handovers') IS NOT NULL THEN
    CREATE POLICY handovers_select_policy ON public.handovers
      FOR SELECT TO authenticated
      USING (
        public.is_financial_auditor()
        OR (public.is_active_staff() AND officer_id = auth.uid())
      );
    CREATE POLICY handovers_insert_policy ON public.handovers
      FOR INSERT TO authenticated
      WITH CHECK (
        public.is_active_staff()
        AND (public.is_financial_auditor() OR officer_id = auth.uid())
        AND status = 'PENDING_VERIFICATION'
      );
    CREATE POLICY handovers_update_policy ON public.handovers
      FOR UPDATE TO authenticated
      USING (public.is_financial_auditor())
      WITH CHECK (public.is_financial_auditor());
    CREATE POLICY handovers_delete_policy ON public.handovers
      FOR DELETE TO authenticated
      USING (public.is_super_admin());
  END IF;

  -- APP_VERSIONS (SEC-04): Public read for APK version check, Super Admin ONLY for write!
  IF to_regclass('public.app_versions') IS NOT NULL THEN
    CREATE POLICY app_versions_select_policy ON public.app_versions
      FOR SELECT TO anon, authenticated
      USING (true);
    CREATE POLICY app_versions_insert_policy ON public.app_versions
      FOR INSERT TO authenticated
      WITH CHECK (public.is_super_admin());
    CREATE POLICY app_versions_update_policy ON public.app_versions
      FOR UPDATE TO authenticated
      USING (public.is_super_admin())
      WITH CHECK (public.is_super_admin());
    CREATE POLICY app_versions_delete_policy ON public.app_versions
      FOR DELETE TO authenticated
      USING (public.is_super_admin());
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- STEP 5: Harden All SECURITY DEFINER RPCs (SEC-02: Strict auth.uid() & Role Checks)
-- -----------------------------------------------------------------------------

-- 5.1 record_collection: requires active authenticated staff, validates positive amount,
--     preserves signed advance credit (removes GREATEST(0,...) advance wipe).
CREATE OR REPLACE FUNCTION public.record_collection(
  p_collection_number TEXT,
  p_customer_id       TEXT,
  p_order_id          TEXT,
  p_amount            NUMERIC,
  p_payment_method    TEXT,
  p_collection_date   TEXT,
  p_collected_by      TEXT,
  p_notes             TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inserted         JSONB;
  v_new_due          NUMERIC;
  v_order_due        NUMERIC;
  v_order_paid       NUMERIC;
  v_order_total      NUMERIC;
  v_order_status     TEXT;
  v_date_tz          TIMESTAMPTZ;
  v_collector_uuid   uuid;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active authenticated staff session required' USING ERRCODE = '42501';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Collection amount must be greater than zero' USING ERRCODE = '22023';
  END IF;

  -- Non-auditors can only attribute collections to themselves
  IF public.is_financial_auditor() AND p_collected_by IS NOT NULL AND p_collected_by <> '' THEN
    v_collector_uuid := p_collected_by::uuid;
  ELSE
    v_collector_uuid := auth.uid();
  END IF;

  IF p_collection_date IS NULL OR p_collection_date = '' THEN
    v_date_tz := now();
  ELSE
    v_date_tz := p_collection_date::timestamptz;
  END IF;

  INSERT INTO public.collections (
    collection_number, customer_id, order_id, amount,
    payment_method, collection_date, collected_by, notes
  )
  VALUES (
    p_collection_number,
    p_customer_id::uuid,
    CASE WHEN p_order_id IS NULL OR p_order_id = '' THEN NULL ELSE p_order_id::uuid END,
    p_amount,
    p_payment_method,
    v_date_tz,
    v_collector_uuid,
    p_notes
  )
  RETURNING to_jsonb(collections) INTO v_inserted;

  UPDATE public.customers
  SET current_due = COALESCE(current_due, 0) - p_amount,
      due_status = CASE
        WHEN COALESCE(current_due, 0) - p_amount <= 0 THEN 'Clear'
        ELSE 'Partial'
      END,
      updated_at = now()
  WHERE id = p_customer_id::uuid
  RETURNING current_due INTO v_new_due;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found: %', p_customer_id;
  END IF;

  IF p_order_id IS NOT NULL AND p_order_id <> '' THEN
    SELECT total_amount, due_amount, paid_amount
    INTO v_order_total, v_order_due, v_order_paid
    FROM public.orders
    WHERE id = p_order_id::uuid
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Order not found: %', p_order_id;
    END IF;

    v_order_paid := LEAST(COALESCE(v_order_total, COALESCE(v_order_paid, 0) + p_amount), COALESCE(v_order_paid, 0) + p_amount);
    v_order_due  := GREATEST(0, COALESCE(v_order_total, 0) - v_order_paid);
    v_order_status := CASE WHEN v_order_due <= 0 THEN 'Paid' ELSE 'Partial' END;

    UPDATE public.orders
    SET paid_amount = v_order_paid,
        due_amount  = v_order_due,
        payment_status = v_order_status,
        updated_at = now()
    WHERE id = p_order_id::uuid;
  END IF;

  RETURN v_inserted;
END;
$$;

REVOKE ALL ON FUNCTION public.record_collection(text, text, text, numeric, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_collection(text, text, text, numeric, text, text, text, text) TO authenticated;

-- 5.2 create_order_with_items: requires active authenticated staff, uses FOR UPDATE
--     row locks on products, aggregates duplicate product lines, casts delivery_date::date,
--     and excludes Draft/Cancelled from customer current_due.
CREATE OR REPLACE FUNCTION public.create_order_with_items(
  p_order_data JSONB,
  p_items      JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order           JSONB;
  v_order_id        uuid;
  v_due_amount      NUMERIC;
  v_paid_amount     NUMERIC;
  v_customer_id     uuid;
  v_item            JSONB;
  v_agg             RECORD;
  v_status          TEXT;
  v_delivery_date   DATE;
  v_sales_rep_uuid  uuid;
  v_prod_stock      NUMERIC;
  v_prod_name       TEXT;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active authenticated staff session required' USING ERRCODE = '42501';
  END IF;

  v_status := COALESCE(NULLIF(trim(p_order_data->>'status'), ''), 'Pending');

  -- 1. Lock and validate aggregated real-time stock per product_id for non-Draft/non-Cancelled orders
  IF v_status NOT IN ('Draft', 'Cancelled') THEN
    FOR v_agg IN
      SELECT
        (elem->>'product_id')::uuid AS product_id,
        SUM(COALESCE((elem->>'quantity')::numeric, 0)) AS total_qty
      FROM jsonb_array_elements(p_items) elem
      GROUP BY (elem->>'product_id')::uuid
      ORDER BY (elem->>'product_id')::uuid
    LOOP
      SELECT stock_quantity, name INTO v_prod_stock, v_prod_name
      FROM public.products
      WHERE id = v_agg.product_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Product not found: %', v_agg.product_id;
      END IF;

      IF v_agg.total_qty <= 0 THEN
        RAISE EXCEPTION 'Invalid quantity for %', v_prod_name;
      END IF;

      IF v_prod_stock IS NULL OR v_prod_stock <= 0 OR v_agg.total_qty > v_prod_stock THEN
        RAISE EXCEPTION 'Insufficient stock available for %', v_prod_name;
      END IF;
    END LOOP;
  END IF;

  v_delivery_date := CASE
    WHEN NULLIF(trim(p_order_data->>'delivery_date'), '') IS NULL THEN NULL
    ELSE (p_order_data->>'delivery_date')::date
  END;

  IF public.is_manager_or_admin() AND NULLIF(trim(p_order_data->>'sales_rep_id'), '') IS NOT NULL THEN
    v_sales_rep_uuid := (p_order_data->>'sales_rep_id')::uuid;
  ELSE
    v_sales_rep_uuid := auth.uid();
  END IF;

  v_paid_amount := GREATEST(0, COALESCE((p_order_data->>'paid_amount')::numeric, 0));
  v_due_amount  := GREATEST(0, COALESCE((p_order_data->>'due_amount')::numeric, 0));
  v_customer_id := (p_order_data->>'customer_id')::uuid;

  INSERT INTO public.orders (
    order_number, customer_id, sales_rep_id, status,
    subtotal, discount, total_amount, paid_amount, due_amount,
    payment_status, notes, delivery_date
  )
  VALUES (
    p_order_data->>'order_number',
    v_customer_id,
    v_sales_rep_uuid,
    v_status,
    COALESCE((p_order_data->>'subtotal')::numeric, 0),
    COALESCE((p_order_data->>'discount')::numeric, 0),
    COALESCE((p_order_data->>'total_amount')::numeric, 0),
    v_paid_amount,
    v_due_amount,
    COALESCE(p_order_data->>'payment_status', 'Unpaid'),
    p_order_data->>'notes',
    v_delivery_date
  )
  RETURNING id, to_jsonb(orders) INTO v_order_id, v_order;

  FOR v_item IN SELECT jsonb_array_elements(p_items)
  LOOP
    INSERT INTO public.order_items (
      order_id, product_id, quantity, unit_price,
      discount, subtotal, price_tier
    )
    VALUES (
      v_order_id,
      (v_item->>'product_id')::uuid,
      COALESCE((v_item->>'quantity')::numeric, 0),
      COALESCE((v_item->>'unit_price')::numeric, 0),
      COALESCE((v_item->>'discount')::numeric, 0),
      COALESCE((v_item->>'subtotal')::numeric, 0),
      COALESCE(v_item->>'price_tier', 'DP')
    );
  END LOOP;

  IF v_due_amount > 0 AND v_status NOT IN ('Draft', 'Cancelled') THEN
    UPDATE public.customers
    SET current_due = COALESCE(current_due, 0) + v_due_amount,
        due_status = CASE
          WHEN COALESCE(current_due, 0) + v_due_amount <= 0 THEN 'Clear'
          ELSE 'Partial'
        END,
        updated_at = now()
    WHERE id = v_customer_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Customer not found: %', v_customer_id;
    END IF;
  END IF;

  RETURN v_order;
END;
$$;

REVOKE ALL ON FUNCTION public.create_order_with_items(JSONB, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_order_with_items(JSONB, JSONB) TO authenticated;

-- 5.3 record_stock_transaction: requires Manager/Admin role, locks product row,
--     validates non-negative quantities, and syncs inventory table.
CREATE OR REPLACE FUNCTION public.record_stock_transaction(p_tx JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inserted     JSONB;
  v_product_id   uuid;
  v_qty          NUMERIC;
  v_type         TEXT;
  v_warehouse    TEXT;
  v_current      NUMERIC;
  v_new_qty      NUMERIC;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Administrators or Sales Managers can record stock adjustments' USING ERRCODE = '42501';
  END IF;

  v_product_id := (p_tx->>'product_id')::uuid;
  v_qty        := COALESCE((p_tx->>'quantity')::numeric, 0);
  v_type       := p_tx->>'transaction_type';
  v_warehouse  := COALESCE(NULLIF(trim(p_tx->>'to_warehouse'), ''), NULLIF(trim(p_tx->>'from_warehouse'), ''), 'Main Warehouse');

  IF v_product_id IS NULL THEN
    RAISE EXCEPTION 'product_id is required';
  END IF;

  IF v_type NOT IN ('Stock In', 'Stock Out', 'Damage', 'Adjustment', 'Transfer') THEN
    RAISE EXCEPTION 'Invalid transaction_type: %', v_type;
  END IF;

  IF (v_type = 'Adjustment' AND v_qty < 0) OR (v_type <> 'Adjustment' AND v_qty <= 0) THEN
    RAISE EXCEPTION 'Invalid stock quantity: %', v_qty USING ERRCODE = '22023';
  END IF;

  SELECT stock_quantity INTO v_current
  FROM public.products
  WHERE id = v_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found: %', v_product_id;
  END IF;

  v_new_qty := COALESCE(v_current, 0);
  IF v_type = 'Stock In' THEN
    v_new_qty := v_new_qty + v_qty;
  ELSIF v_type IN ('Stock Out', 'Damage') THEN
    v_new_qty := GREATEST(0, v_new_qty - v_qty);
  ELSIF v_type = 'Adjustment' THEN
    v_new_qty := GREATEST(0, v_qty);
  END IF;

  INSERT INTO public.stock_transactions (
    product_id, transaction_type, quantity,
    from_warehouse, to_warehouse, reference, notes, performed_by
  )
  VALUES (
    v_product_id,
    v_type,
    v_qty,
    p_tx->>'from_warehouse',
    p_tx->>'to_warehouse',
    p_tx->>'reference',
    p_tx->>'notes',
    auth.uid()
  )
  RETURNING to_jsonb(stock_transactions) INTO v_inserted;

  UPDATE public.products
  SET stock_quantity = v_new_qty, updated_at = now()
  WHERE id = v_product_id;

  IF to_regclass('public.inventory') IS NOT NULL THEN
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_warehouse, v_new_qty, now())
    ON CONFLICT (product_id, warehouse)
    DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = now();
  END IF;

  RETURN v_inserted;
END;
$$;

REVOKE ALL ON FUNCTION public.record_stock_transaction(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_stock_transaction(JSONB) TO authenticated;

-- 5.4 reset_all_customer_balances: strictly Super Admin ONLY!
CREATE OR REPLACE FUNCTION public.reset_all_customer_balances()
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Super Admin may reset system balances' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.collections;
  DELETE FROM public.order_items;
  UPDATE public.orders SET status = 'Cancelled', paid_amount = 0, due_amount = 0;
  DELETE FROM public.orders;
  DELETE FROM public.expenses;
  DELETE FROM public.stock_transactions;

  UPDATE public.customers
  SET
    current_due = 0,
    due_status = 'Clear',
    opening_balance = 0,
    updated_at = now();

  UPDATE public.products
  SET
    stock_quantity = 100,
    updated_at = now();

  INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
  SELECT id, 'Main Warehouse', 100, now()
  FROM public.products
  ON CONFLICT (product_id, warehouse)
  DO UPDATE SET quantity = 100, updated_at = now();

  RETURN json_build_object(
    'success', true,
    'message', 'All orders, sales, collections, and expenses cleared by Super Admin.'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reset_all_customer_balances() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_all_customer_balances() TO authenticated;

COMMIT;

-- Reload PostgREST schema cache so new RLS policies and RPC signatures take effect immediately
NOTIFY pgrst, 'reload schema';
