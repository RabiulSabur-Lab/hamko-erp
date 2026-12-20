-- =============================================================================
-- Migration: 20261220174000_fix_users_rls_infinite_recursion.sql
-- Purpose:
--   Eliminate PostgreSQL RLS infinite recursion (42P17) on `public.users`:
--   1. Create unexposed `private` schema and `private.can_self_update_user_row(...)`
--      SECURITY DEFINER helper (`SET search_path = public`, `SET row_security = off`)
--      so `users_update_policy` WITH CHECK never runs direct subqueries against
--      `public.users`.
--   2. Harden existing RBAC helper functions with `SET row_security = off` as
--      defense-in-depth so cross-policy evaluation can never recurse.
--   3. Recreate non-recursive, initplan-optimized SELECT/INSERT/UPDATE/DELETE
--      policies on `public.users` preserving strict RBAC and anti-self-escalation.
--   4. Reload PostgREST schema cache.
-- =============================================================================

BEGIN;

-- 1. Unexposed internal schema for RLS helper functions
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated;

-- 2. Non-recursive self-update immutability guard (runs outside public PostgREST API)
CREATE OR REPLACE FUNCTION private.can_self_update_user_row(
  p_target_id uuid,
  p_new_role_name text,
  p_new_is_active boolean,
  p_new_email text,
  p_new_auth_user_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT (SELECT auth.uid()) IS NOT NULL
    AND (
      p_target_id = (SELECT auth.uid())
      OR p_new_auth_user_id = (SELECT auth.uid())
    )
    AND COALESCE(p_new_is_active, true) = true
    AND EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = p_target_id
        AND (
          u.id = (SELECT auth.uid())
          OR u.auth_user_id = (SELECT auth.uid())
        )
        AND COALESCE(u.is_active, true) = true
        AND p_new_role_name IS NOT DISTINCT FROM u.role_name
        AND COALESCE(p_new_is_active, true) = COALESCE(u.is_active, true)
        AND lower(trim(COALESCE(p_new_email, ''))) = lower(trim(COALESCE(u.email, '')))
        AND p_new_auth_user_id IS NOT DISTINCT FROM u.auth_user_id
    );
$$;

REVOKE ALL ON FUNCTION private.can_self_update_user_row(uuid, text, boolean, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.can_self_update_user_row(uuid, text, boolean, text, uuid) TO authenticated;

-- 3. Defense-in-depth: ensure all RBAC helpers bypass RLS explicitly (`row_security = off`)
DO $$
BEGIN
  IF to_regprocedure('public.auth_user_role()') IS NOT NULL THEN
    ALTER FUNCTION public.auth_user_role() SET search_path = public SET row_security = off;
  END IF;
  IF to_regprocedure('public.is_active_staff()') IS NOT NULL THEN
    ALTER FUNCTION public.is_active_staff() SET search_path = public SET row_security = off;
  END IF;
  IF to_regprocedure('public.is_super_admin()') IS NOT NULL THEN
    ALTER FUNCTION public.is_super_admin() SET search_path = public SET row_security = off;
  END IF;
  IF to_regprocedure('public.is_manager_or_admin()') IS NOT NULL THEN
    ALTER FUNCTION public.is_manager_or_admin() SET search_path = public SET row_security = off;
  END IF;
  IF to_regprocedure('public.is_financial_auditor()') IS NOT NULL THEN
    ALTER FUNCTION public.is_financial_auditor() SET search_path = public SET row_security = off;
  END IF;
  IF to_regprocedure('public.current_erp_user_id()') IS NOT NULL THEN
    ALTER FUNCTION public.current_erp_user_id() SET search_path = public SET row_security = off;
  END IF;
  IF to_regprocedure('public.resolve_my_erp_profile()') IS NOT NULL THEN
    ALTER FUNCTION public.resolve_my_erp_profile() SET search_path = public SET row_security = off;
  END IF;
END $$;

-- 4. Recreate non-recursive policies on `public.users`
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS users_select_policy ON public.users;
DROP POLICY IF EXISTS users_insert_policy ON public.users;
DROP POLICY IF EXISTS users_update_policy ON public.users;
DROP POLICY IF EXISTS users_delete_policy ON public.users;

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
    OR (
      (id = (SELECT auth.uid()) OR auth_user_id = (SELECT auth.uid()))
      AND COALESCE(is_active, true) = true
    )
  )
  WITH CHECK (
    public.is_super_admin()
    OR private.can_self_update_user_row(id, role_name, is_active, email, auth_user_id)
  );

CREATE POLICY users_delete_policy ON public.users
  FOR DELETE TO authenticated
  USING (
    public.is_super_admin()
    AND id <> (SELECT auth.uid())
    AND COALESCE(auth_user_id, '00000000-0000-0000-0000-000000000000'::uuid) <> (SELECT auth.uid())
  );

NOTIFY pgrst, 'reload schema';

COMMIT;
