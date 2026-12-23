-- Batch-5 Security & Governance Hardening Migration
-- Addresses:
--   [AUTH-04] Territory & assigned-officer isolation on customers, visits, and route_plan
--             (preserving ORD-03 order edit/status permissions untouched)
--   [AUTH-08] Database-level guard blocking self-deletion, self-demotion/deactivation,
--             or deleting/demoting/deactivating the last active Super Admin account
--   [AUTH-09] Add actor_name to public.audit_logs and ensure trigger always records
--             authoritative actor_id + actor_name (including service-role Edge Function calls)

BEGIN;

-- =============================================================================
-- 1. [AUTH-09] Ensure public.audit_logs records actor_name & authoritative actor_id
-- =============================================================================
ALTER TABLE public.audit_logs
  ADD COLUMN IF NOT EXISTS actor_name text;

-- Backfill actor_name on historical audit_logs rows from public.users
UPDATE public.audit_logs al
SET actor_name = COALESCE(
  NULLIF(trim(u.full_name), ''),
  NULLIF(trim(al.actor_email), ''),
  'System / Trigger'
)
FROM public.users u
WHERE al.actor_name IS NULL
  AND (
    (al.actor_id IS NOT NULL AND (u.id = al.actor_id OR u.auth_user_id = al.actor_id))
    OR (
      al.actor_id IS NULL
      AND al.actor_email IS NOT NULL
      AND lower(trim(u.email)) = lower(trim(al.actor_email))
    )
  );

CREATE OR REPLACE FUNCTION public.fn_audit_erp_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_actor_id uuid;
  v_actor_name text;
  v_actor_email text;
  v_actor_role text;
  v_jwt_role text;
  v_headers_raw text;
  v_header_actor text;
  v_record_id text;
  v_old jsonb;
  v_new jsonb;
  v_changed text[];
BEGIN
  v_actor_id := COALESCE(public.current_erp_user_id(), (SELECT auth.uid()));
  v_actor_email := NULLIF(lower(trim(COALESCE((SELECT auth.jwt()) ->> 'email', ''))), '');
  v_actor_role := NULLIF(trim(COALESCE(public.auth_user_role(), '')), '');

  -- For authenticated Edge Functions executing via service_role (where auth.uid() is NULL),
  -- allow resolving the verified caller UUID passed via internal `x-audit-actor-id` header.
  -- Regular authenticated users always have auth.uid() IS NOT NULL and cannot spoof this header.
  IF v_actor_id IS NULL THEN
    v_jwt_role := lower(COALESCE(
      NULLIF(current_setting('request.jwt.claim.role', true), ''),
      NULLIF(((SELECT auth.jwt()) ->> 'role'), ''),
      ''
    ));
    IF v_jwt_role = 'service_role' THEN
      BEGIN
        v_headers_raw := current_setting('request.headers', true);
        IF v_headers_raw IS NOT NULL AND length(v_headers_raw) > 2 THEN
          v_header_actor := NULLIF(trim(COALESCE((v_headers_raw::jsonb) ->> 'x-audit-actor-id', '')), '');
          IF v_header_actor IS NOT NULL AND v_header_actor ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            v_actor_id := v_header_actor::uuid;
          END IF;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        -- Ignore malformed headers safely
        v_actor_id := NULL;
      END;
    END IF;
  END IF;

  -- Resolve authoritative actor_name, actor_email, and actor_role from public.users
  IF v_actor_id IS NOT NULL THEN
    SELECT
      NULLIF(trim(u.full_name), ''),
      COALESCE(v_actor_email, NULLIF(lower(trim(u.email)), '')),
      COALESCE(v_actor_role, NULLIF(trim(u.role_name), ''))
    INTO v_actor_name, v_actor_email, v_actor_role
    FROM public.users u
    WHERE u.id = v_actor_id OR u.auth_user_id = v_actor_id
    ORDER BY CASE WHEN u.id = v_actor_id THEN 0 ELSE 1 END
    LIMIT 1;
  ELSIF v_actor_email IS NOT NULL THEN
    SELECT
      u.id,
      NULLIF(trim(u.full_name), ''),
      COALESCE(v_actor_role, NULLIF(trim(u.role_name), ''))
    INTO v_actor_id, v_actor_name, v_actor_role
    FROM public.users u
    WHERE lower(trim(u.email)) = v_actor_email
    LIMIT 1;
  END IF;

  v_actor_name := COALESCE(v_actor_name, v_actor_email, 'System / Trigger');

  IF TG_OP = 'INSERT' THEN
    v_new := to_jsonb(NEW);
    IF TG_TABLE_NAME = 'handovers' THEN
      v_new := v_new - 'verification_pin' - 'verification_pin_hash';
    END IF;
    v_record_id := COALESCE(v_new ->> 'id', '');
    INSERT INTO public.audit_logs (
      table_name, record_id, action, actor_id, actor_name, actor_email, actor_role, new_data
    )
    VALUES (
      TG_TABLE_NAME, v_record_id, 'INSERT', v_actor_id, v_actor_name, v_actor_email, v_actor_role, v_new
    );
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    IF TG_TABLE_NAME = 'handovers' THEN
      v_old := v_old - 'verification_pin' - 'verification_pin_hash';
      v_new := v_new - 'verification_pin' - 'verification_pin_hash';
    END IF;
    SELECT array_agg(k) INTO v_changed
    FROM jsonb_object_keys(v_new) AS k
    WHERE (v_old -> k) IS DISTINCT FROM (v_new -> k)
      AND k <> 'updated_at';
    -- Skip no-op timestamp-only updates
    IF v_changed IS NULL OR array_length(v_changed, 1) IS NULL THEN
      RETURN NEW;
    END IF;
    v_record_id := COALESCE(v_new ->> 'id', v_old ->> 'id', '');
    INSERT INTO public.audit_logs (
      table_name, record_id, action, actor_id, actor_name, actor_email, actor_role, changed_fields, old_data, new_data
    )
    VALUES (
      TG_TABLE_NAME, v_record_id, 'UPDATE', v_actor_id, v_actor_name, v_actor_email, v_actor_role, v_changed, v_old, v_new
    );
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    v_old := to_jsonb(OLD);
    IF TG_TABLE_NAME = 'handovers' THEN
      v_old := v_old - 'verification_pin' - 'verification_pin_hash';
    END IF;
    v_record_id := COALESCE(v_old ->> 'id', '');
    INSERT INTO public.audit_logs (
      table_name, record_id, action, actor_id, actor_name, actor_email, actor_role, old_data
    )
    VALUES (
      TG_TABLE_NAME, v_record_id, 'DELETE', v_actor_id, v_actor_name, v_actor_email, v_actor_role, v_old
    );
    RETURN OLD;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_audit_erp_mutation() FROM PUBLIC, anon, authenticated;

-- =============================================================================
-- 2. [AUTH-08] Prevent self-deletion, self-demotion, or losing the last Super Admin
-- =============================================================================
CREATE OR REPLACE FUNCTION public.fn_guard_last_super_admin()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_caller_uid uuid;
  v_old_is_super_admin boolean;
  v_new_is_super_admin boolean;
  v_remaining_super_admins integer;
BEGIN
  v_caller_uid := (SELECT auth.uid());

  v_old_is_super_admin :=
    COALESCE(OLD.is_active, true) = true
    AND regexp_replace(lower(COALESCE(OLD.role_name, '')), '[\s_-]+', '', 'g') = 'superadmin';

  IF TG_OP = 'DELETE' THEN
    -- Block authenticated self-deletion
    IF v_caller_uid IS NOT NULL AND (OLD.id = v_caller_uid OR OLD.auth_user_id = v_caller_uid) THEN
      RAISE EXCEPTION 'Safety Guard: You cannot delete your own active account.'
        USING ERRCODE = 'P0001';
    END IF;

    IF v_old_is_super_admin THEN
      PERFORM pg_advisory_xact_lock(hashtext('hamko_guard_last_super_admin'));
      SELECT COUNT(*) INTO v_remaining_super_admins
      FROM public.users u
      WHERE u.id <> OLD.id
        AND COALESCE(u.is_active, true) = true
        AND regexp_replace(lower(COALESCE(u.role_name, '')), '[\s_-]+', '', 'g') = 'superadmin';

      IF v_remaining_super_admins < 1 THEN
        RAISE EXCEPTION 'Safety Guard: Cannot delete the last active Super Admin account.'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_new_is_super_admin :=
      COALESCE(NEW.is_active, true) = true
      AND regexp_replace(lower(COALESCE(NEW.role_name, '')), '[\s_-]+', '', 'g') = 'superadmin';

    -- Block authenticated self-demotion or self-deactivation
    IF v_caller_uid IS NOT NULL AND (OLD.id = v_caller_uid OR OLD.auth_user_id = v_caller_uid) THEN
      IF COALESCE(NEW.is_active, true) = false THEN
        RAISE EXCEPTION 'Safety Guard: You cannot deactivate your own active account.'
          USING ERRCODE = 'P0001';
      END IF;
      IF regexp_replace(lower(COALESCE(NEW.role_name, '')), '[\s_-]+', '', 'g')
         IS DISTINCT FROM regexp_replace(lower(COALESCE(OLD.role_name, '')), '[\s_-]+', '', 'g') THEN
        RAISE EXCEPTION 'Safety Guard: You cannot change or demote your own system role.'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    -- Block demoting or deactivating the last active Super Admin
    IF v_old_is_super_admin AND NOT v_new_is_super_admin THEN
      PERFORM pg_advisory_xact_lock(hashtext('hamko_guard_last_super_admin'));
      SELECT COUNT(*) INTO v_remaining_super_admins
      FROM public.users u
      WHERE u.id <> OLD.id
        AND COALESCE(u.is_active, true) = true
        AND regexp_replace(lower(COALESCE(u.role_name, '')), '[\s_-]+', '', 'g') = 'superadmin';

      IF v_remaining_super_admins < 1 THEN
        RAISE EXCEPTION 'Safety Guard: Cannot demote or deactivate the last active Super Admin account.'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_guard_last_super_admin() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_last_super_admin ON public.users;
CREATE TRIGGER trg_guard_last_super_admin
  BEFORE UPDATE OR DELETE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_last_super_admin();

-- =============================================================================
-- 3. [AUTH-04] Territory & Officer Isolation on customers, visits & route_plan
--    (Orders RLS / ORD-03 edit & status permissions remain completely untouched)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.current_user_territory_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT u.territory_id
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

REVOKE ALL ON FUNCTION public.current_user_territory_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_user_territory_id() TO authenticated;

-- Customers: Sales Officers only view/create/update customers within their own assignment/territory
-- (Unassigned customers remain accessible when territory matches or is unassigned; Managers/Admins/Auditors see all)
DROP POLICY IF EXISTS customers_select_policy ON public.customers;
CREATE POLICY customers_select_policy ON public.customers
  FOR SELECT
  TO authenticated
  USING (
    public.is_manager_or_admin()
    OR public.is_financial_auditor()
    OR (
      public.is_active_staff()
      AND (
        assigned_to IS NULL
        OR assigned_to = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
      )
      AND (
        public.current_user_territory_id() IS NULL
        OR territory_id IS NULL
        OR territory_id = public.current_user_territory_id()
      )
    )
  );

DROP POLICY IF EXISTS customers_insert_policy ON public.customers;
CREATE POLICY customers_insert_policy ON public.customers
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND (
        assigned_to IS NULL
        OR assigned_to = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
      )
      AND (
        public.current_user_territory_id() IS NULL
        OR territory_id IS NULL
        OR territory_id = public.current_user_territory_id()
      )
    )
  );

DROP POLICY IF EXISTS customers_update_policy ON public.customers;
CREATE POLICY customers_update_policy ON public.customers
  FOR UPDATE
  TO authenticated
  USING (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND (
        assigned_to IS NULL
        OR assigned_to = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
      )
      AND (
        public.current_user_territory_id() IS NULL
        OR territory_id IS NULL
        OR territory_id = public.current_user_territory_id()
      )
    )
  )
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND (
        assigned_to IS NULL
        OR assigned_to = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
      )
      AND (
        public.current_user_territory_id() IS NULL
        OR territory_id IS NULL
        OR territory_id = public.current_user_territory_id()
      )
    )
  );

-- Visits: Sales Officers can only view/insert/modify their own visits
DROP POLICY IF EXISTS visits_select_policy ON public.visits;
CREATE POLICY visits_select_policy ON public.visits
  FOR SELECT
  TO authenticated
  USING (
    public.is_manager_or_admin()
    OR public.is_financial_auditor()
    OR (
      public.is_active_staff()
      AND (
        visited_by = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
        OR sales_officer_id = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
      )
    )
  );

DROP POLICY IF EXISTS visits_insert_policy ON public.visits;
CREATE POLICY visits_insert_policy ON public.visits
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_manager_or_admin()
    OR (
      public.is_active_staff()
      AND (
        visited_by IS NULL
        OR visited_by = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
      )
      AND (
        sales_officer_id IS NULL
        OR sales_officer_id = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
      )
    )
  );

-- Route Plan: Sales Officers only view routes for themselves or their own assigned/territory customers
DROP POLICY IF EXISTS route_plan_select_policy ON public.route_plan;
CREATE POLICY route_plan_select_policy ON public.route_plan
  FOR SELECT
  TO authenticated
  USING (
    public.is_manager_or_admin()
    OR public.is_financial_auditor()
    OR (
      public.is_active_staff()
      AND (
        sales_rep_id = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
        OR (
          sales_rep_id IS NULL
          AND EXISTS (
            SELECT 1
            FROM public.customers c
            WHERE c.id = route_plan.customer_id
              AND (
                c.assigned_to IS NULL
                OR c.assigned_to = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
              )
              AND (
                public.current_user_territory_id() IS NULL
                OR c.territory_id IS NULL
                OR c.territory_id = public.current_user_territory_id()
              )
          )
        )
      )
    )
  );

COMMIT;
