-- =============================================================================
-- Migration: 20261204191000_fix_user_auth_uid_linking_and_rls.sql
-- Purpose:
--   Eliminate false-positive "Your account is inactive, deleted, or not
--   authorized in this ERP" lockouts for legitimate Super Admins & active staff
--   whose `public.users.id` differs from `auth.users.id` (legacy/migrated UUIDs)
--   while preserving 100% strict blocking for deactivated, hard-deleted, and
--   disabled demo accounts.
--
-- Changes:
--   1. Add `auth_user_id uuid` to `public.users` and safely backfill links from
--      `auth.users` by UID or exact lowercase email (duplicate-email safe via
--      DISTINCT ON) for all non-demo staff.
--   2. Update RBAC helpers (`auth_user_role`, `is_active_staff`,
--      `is_super_admin`, `is_manager_or_admin`, `is_financial_auditor`) to
--      resolve the caller's active `public.users` row by `id = auth.uid()`,
--      `auth_user_id = auth.uid()`, OR signed JWT email (`auth.jwt() ->> 'email'`),
--      with normalized role-name matching and NULL-safe active checks.
--   3. Update `users_select_policy`, `users_update_policy`, and `users_delete_policy`
--      so authenticated users can always read their own row by UID, `auth_user_id`,
--      or verified JWT email while still blocking self-escalation and self-deletion.
--   4. Add SECURITY DEFINER RPC `public.resolve_my_erp_profile()` that cleanly
--      resolves the caller's profile, auto-links `auth_user_id = auth.uid()`,
--      and bootstraps missing `public.users` rows for server-verified
--      `app_metadata.role` Super Admins.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Add `auth_user_id` column to `public.users` & safely backfill from `auth.users`
-- -----------------------------------------------------------------------------
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS auth_user_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_auth_user_id_unique
  ON public.users (auth_user_id)
  WHERE auth_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_lower_email
  ON public.users (lower(trim(email)));

DO $$
DECLARE
  v_demo_emails text[] := ARRAY['admin@saleserppro.com', 'officer@saleserppro.com'];
  v_has_active_super_admin boolean := false;
BEGIN
  IF to_regclass('auth.users') IS NOT NULL THEN
    -- 1a. Link existing `public.users` rows where `id = auth.users.id`
    UPDATE public.users u
    SET auth_user_id = au.id,
        updated_at = now()
    FROM auth.users au
    WHERE u.id = au.id
      AND u.auth_user_id IS DISTINCT FROM au.id
      AND lower(trim(COALESCE(u.email, ''))) <> ALL(v_demo_emails)
      AND NOT EXISTS (
        SELECT 1 FROM public.users u2
        WHERE u2.auth_user_id = au.id AND u2.id <> u.id
      );

    -- 1b. Link existing `public.users` rows where email matches `auth.users.email`
    --     Uses DISTINCT ON (au.id) so duplicate email rows NEVER violate idx_users_auth_user_id_unique!
    WITH ranked_matches AS (
      SELECT DISTINCT ON (au.id)
        u.id AS target_user_id,
        au.id AS target_auth_id
      FROM public.users u
      JOIN auth.users au
        ON au.email IS NOT NULL
       AND lower(trim(u.email)) = lower(trim(au.email))
      WHERE u.auth_user_id IS NULL
        AND lower(trim(au.email)) <> ALL(v_demo_emails)
        AND NOT EXISTS (
          SELECT 1 FROM public.users u2 WHERE u2.auth_user_id = au.id
        )
      ORDER BY
        au.id,
        CASE WHEN COALESCE(u.is_active, true) = true THEN 0 ELSE 1 END,
        CASE WHEN u.id = au.id THEN 0 ELSE 1 END,
        u.updated_at DESC NULLS LAST,
        u.created_at DESC NULLS LAST
    )
    UPDATE public.users u
    SET auth_user_id = rm.target_auth_id,
        updated_at = now()
    FROM ranked_matches rm
    WHERE u.id = rm.target_user_id;

    -- 1c. Rescue guard: if a real non-demo Super Admin repurposed the initial seeded row
    --     (`00000000-0000-0000-0000-000000000001`) with a real email and got deactivated by
    --     migration 20261203213000 leaving ZERO active Super Admins in `public.users`,
    --     restore it ONLY when it matches an active, unbanned `auth.users` account.
    SELECT EXISTS (
      SELECT 1 FROM public.users u
      WHERE COALESCE(u.is_active, true) = true
        AND lower(trim(COALESCE(u.email, ''))) <> ALL(v_demo_emails)
        AND regexp_replace(lower(COALESCE(u.role_name, '')), '[\s_-]+', '', 'g') IN ('superadmin', 'admin')
    ) INTO v_has_active_super_admin;

    IF NOT v_has_active_super_admin THEN
      UPDATE public.users u
      SET is_active = true,
          auth_user_id = COALESCE(u.auth_user_id, au.id),
          updated_at = now()
      FROM auth.users au
      WHERE u.id = '00000000-0000-0000-0000-000000000001'::uuid
        AND au.email IS NOT NULL
        AND lower(trim(u.email)) = lower(trim(au.email))
        AND lower(trim(u.email)) <> ALL(v_demo_emails)
        AND COALESCE(au.banned_until, '1970-01-01'::timestamptz) <= now()
        AND regexp_replace(lower(COALESCE(u.role_name, '')), '[\s_-]+', '', 'g') IN ('superadmin', 'admin')
        AND NOT EXISTS (
          SELECT 1 FROM public.users u2
          WHERE u2.auth_user_id = au.id AND u2.id <> u.id
        );
    END IF;

    -- 1d. Ensure any server-verified non-demo Super Admin / Manager / Accountant in `auth.users`
    --     who has no `public.users` row yet is provisioned with `id = au.id` and `auth_user_id = au.id`
    INSERT INTO public.users (id, auth_user_id, email, full_name, role_name, is_active)
    SELECT
      au.id,
      au.id,
      lower(trim(au.email)),
      COALESCE(
        NULLIF(trim(au.raw_user_meta_data ->> 'full_name'), ''),
        NULLIF(trim(au.raw_user_meta_data ->> 'name'), ''),
        split_part(au.email, '@', 1)
      ),
      CASE
        WHEN regexp_replace(lower(COALESCE(au.raw_app_meta_data ->> 'role', '')), '[\s_-]+', '', 'g') IN ('superadmin', 'admin')
          THEN 'Super Admin'
        WHEN regexp_replace(lower(COALESCE(au.raw_app_meta_data ->> 'role', '')), '[\s_-]+', '', 'g') IN ('salesmanager', 'manager')
          THEN 'Sales Manager'
        WHEN regexp_replace(lower(COALESCE(au.raw_app_meta_data ->> 'role', '')), '[\s_-]+', '', 'g') = 'accountant'
          THEN 'Accountant'
        ELSE 'Sales Officer'
      END,
      true
    FROM auth.users au
    WHERE au.email IS NOT NULL
      AND lower(trim(au.email)) <> ALL(v_demo_emails)
      AND COALESCE(au.banned_until, '1970-01-01'::timestamptz) <= now()
      AND regexp_replace(lower(COALESCE(au.raw_app_meta_data ->> 'role', '')), '[\s_-]+', '', 'g') IN (
        'superadmin', 'admin', 'salesmanager', 'manager', 'accountant'
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = au.id
           OR u.auth_user_id = au.id
           OR lower(trim(u.email)) = lower(trim(au.email))
      )
    ON CONFLICT DO NOTHING;
  END IF;
END $$;

-- -----------------------------------------------------------------------------
-- 2. Upgrade RBAC Helper Functions to Match `id`, `auth_user_id`, OR Signed JWT Email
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
  WHERE COALESCE(u.is_active, true) = true
    AND (
      u.id = auth.uid()
      OR u.auth_user_id = auth.uid()
      OR (
        COALESCE(NULLIF(lower(trim(auth.jwt() ->> 'email')), ''), '') <> ''
        AND lower(trim(u.email)) = lower(trim(auth.jwt() ->> 'email'))
      )
    )
  ORDER BY
    CASE
      WHEN u.id = auth.uid() THEN 0
      WHEN u.auth_user_id = auth.uid() THEN 1
      ELSE 2
    END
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
      WHERE COALESCE(u.is_active, true) = true
        AND (
          u.id = auth.uid()
          OR u.auth_user_id = auth.uid()
          OR (
            COALESCE(NULLIF(lower(trim(auth.jwt() ->> 'email')), ''), '') <> ''
            AND lower(trim(u.email)) = lower(trim(auth.jwt() ->> 'email'))
          )
        )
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
      WHERE COALESCE(u.is_active, true) = true
        AND (
          u.id = auth.uid()
          OR u.auth_user_id = auth.uid()
          OR (
            COALESCE(NULLIF(lower(trim(auth.jwt() ->> 'email')), ''), '') <> ''
            AND lower(trim(u.email)) = lower(trim(auth.jwt() ->> 'email'))
          )
        )
        AND regexp_replace(lower(COALESCE(u.role_name, '')), '[\s_-]+', '', 'g') IN ('superadmin', 'admin')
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
      WHERE COALESCE(u.is_active, true) = true
        AND (
          u.id = auth.uid()
          OR u.auth_user_id = auth.uid()
          OR (
            COALESCE(NULLIF(lower(trim(auth.jwt() ->> 'email')), ''), '') <> ''
            AND lower(trim(u.email)) = lower(trim(auth.jwt() ->> 'email'))
          )
        )
        AND regexp_replace(lower(COALESCE(u.role_name, '')), '[\s_-]+', '', 'g') IN (
          'superadmin', 'admin', 'salesmanager', 'manager'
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
      WHERE COALESCE(u.is_active, true) = true
        AND (
          u.id = auth.uid()
          OR u.auth_user_id = auth.uid()
          OR (
            COALESCE(NULLIF(lower(trim(auth.jwt() ->> 'email')), ''), '') <> ''
            AND lower(trim(u.email)) = lower(trim(auth.jwt() ->> 'email'))
          )
        )
        AND regexp_replace(lower(COALESCE(u.role_name, '')), '[\s_-]+', '', 'g') IN (
          'superadmin', 'admin', 'salesmanager', 'manager', 'accountant'
        )
    );
$$;

-- -----------------------------------------------------------------------------
-- 3. Update `public.users` RLS Policies so Self-Read Always Works Across Legacy UUIDs
-- -----------------------------------------------------------------------------
DROP POLICY IF EXISTS users_select_policy ON public.users;
CREATE POLICY users_select_policy ON public.users
  FOR SELECT TO authenticated
  USING (
    public.is_active_staff()
    OR id = auth.uid()
    OR auth_user_id = auth.uid()
    OR (
      COALESCE(NULLIF(lower(trim(auth.jwt() ->> 'email')), ''), '') <> ''
      AND lower(trim(email)) = lower(trim(auth.jwt() ->> 'email'))
    )
  );

DROP POLICY IF EXISTS users_update_policy ON public.users;
CREATE POLICY users_update_policy ON public.users
  FOR UPDATE TO authenticated
  USING (
    public.is_super_admin()
    OR ((id = auth.uid() OR auth_user_id = auth.uid()) AND COALESCE(is_active, true) = true)
  )
  WITH CHECK (
    public.is_super_admin()
    OR (
      (id = auth.uid() OR auth_user_id = auth.uid())
      AND COALESCE(is_active, true) = true
      AND role_name = (
        SELECT u.role_name
        FROM public.users u
        WHERE u.id = auth.uid() OR u.auth_user_id = auth.uid()
        ORDER BY CASE WHEN u.id = auth.uid() THEN 0 ELSE 1 END
        LIMIT 1
      )
      AND COALESCE(is_active, true) = COALESCE((
        SELECT u.is_active
        FROM public.users u
        WHERE u.id = auth.uid() OR u.auth_user_id = auth.uid()
        ORDER BY CASE WHEN u.id = auth.uid() THEN 0 ELSE 1 END
        LIMIT 1
      ), true)
    )
  );

DROP POLICY IF EXISTS users_delete_policy ON public.users;
CREATE POLICY users_delete_policy ON public.users
  FOR DELETE TO authenticated
  USING (
    public.is_super_admin()
    AND id <> auth.uid()
    AND COALESCE(auth_user_id, '00000000-0000-0000-0000-000000000000'::uuid) <> auth.uid()
  );

-- -----------------------------------------------------------------------------
-- 4. Authoritative Self-Profile Resolver RPC (`resolve_my_erp_profile`)
--    Resolves the authenticated caller's `public.users` row by `id`,
--    `auth_user_id`, or signed email, auto-links `auth_user_id = auth.uid()` on
--    matched active rows, and strictly preserves inactive/deleted/demo blocks.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_my_erp_profile()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_email text;
  v_app_role text;
  v_meta_name text;
  v_row public.users%ROWTYPE;
  v_demo_emails text[] := ARRAY['admin@saleserppro.com', 'officer@saleserppro.com'];
  v_resolved_role text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN NULL;
  END IF;

  -- Prefer authoritative auth.users email & server-controlled app_metadata.role
  IF to_regclass('auth.users') IS NOT NULL THEN
    SELECT
      lower(trim(COALESCE(au.email, ''))),
      regexp_replace(lower(trim(COALESCE(au.raw_app_meta_data ->> 'role', ''))), '[\s_-]+', '', 'g'),
      COALESCE(
        NULLIF(trim(au.raw_user_meta_data ->> 'full_name'), ''),
        NULLIF(trim(au.raw_user_meta_data ->> 'name'), '')
      )
    INTO v_email, v_app_role, v_meta_name
    FROM auth.users au
    WHERE au.id = v_uid
    LIMIT 1;
  END IF;

  IF v_email IS NULL OR v_email = '' THEN
    v_email := lower(trim(COALESCE(auth.jwt() ->> 'email', '')));
  END IF;

  -- Hard-block disabled demo accounts
  IF v_email = ANY(v_demo_emails) THEN
    RETURN NULL;
  END IF;

  -- 1. Match existing public.users row (prefer active rows first, then exact UID -> auth_user_id -> email)
  SELECT u.*
  INTO v_row
  FROM public.users u
  WHERE u.id = v_uid
     OR u.auth_user_id = v_uid
     OR (v_email <> '' AND lower(trim(u.email)) = v_email)
  ORDER BY
    CASE WHEN COALESCE(u.is_active, true) = true THEN 0 ELSE 1 END,
    CASE
      WHEN u.id = v_uid THEN 0
      WHEN u.auth_user_id = v_uid THEN 1
      ELSE 2
    END,
    u.updated_at DESC NULLS LAST,
    u.created_at DESC NULLS LAST
  LIMIT 1;

  IF FOUND THEN
    -- Auto-link auth_user_id for active matched rows so all future lookups & RLS match instantly
    IF COALESCE(v_row.is_active, true) = true AND v_row.auth_user_id IS DISTINCT FROM v_uid THEN
      BEGIN
        UPDATE public.users
        SET auth_user_id = v_uid,
            updated_at = now()
        WHERE id = v_row.id
          AND NOT EXISTS (
            SELECT 1 FROM public.users u2
            WHERE u2.auth_user_id = v_uid AND u2.id <> v_row.id
          );
        v_row.auth_user_id := v_uid;
      EXCEPTION WHEN unique_violation THEN
        -- Ignore if another row already claimed this auth_user_id
        NULL;
      END;
    END IF;
    RETURN to_jsonb(v_row);
  END IF;

  -- 2. Bootstrap guard: if no public.users row exists yet, ONLY auto-provision when
  --    server-controlled `auth.users.raw_app_meta_data ->> 'role'` explicitly grants an ERP admin/staff role
  IF v_app_role IN ('superadmin', 'admin', 'salesmanager', 'manager', 'accountant')
     AND v_email <> '' THEN
    v_resolved_role := CASE
      WHEN v_app_role IN ('superadmin', 'admin') THEN 'Super Admin'
      WHEN v_app_role IN ('salesmanager', 'manager') THEN 'Sales Manager'
      ELSE 'Accountant'
    END;

    INSERT INTO public.users (id, auth_user_id, email, full_name, role_name, is_active)
    VALUES (
      v_uid,
      v_uid,
      v_email,
      COALESCE(v_meta_name, split_part(v_email, '@', 1)),
      v_resolved_role,
      true
    )
    ON CONFLICT (id) DO UPDATE
      SET auth_user_id = EXCLUDED.auth_user_id,
          updated_at = now()
    RETURNING * INTO v_row;

    RETURN to_jsonb(v_row);
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_my_erp_profile() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_my_erp_profile() TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
