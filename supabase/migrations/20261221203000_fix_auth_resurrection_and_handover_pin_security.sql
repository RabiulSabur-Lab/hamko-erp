-- =============================================================================
-- Migration: 20261221203000_fix_auth_resurrection_and_handover_pin_security.sql
-- Purpose:
--   1. [AUTH-01] Prevent deleted or deactivated users from regaining access:
--      - Remove auto-reprovisioning from `public.resolve_my_erp_profile()` so
--        hard-deleted users are NEVER re-inserted into `public.users` from
--        `auth.users.raw_app_meta_data`.
--      - Reject banned auth accounts inside `resolve_my_erp_profile()`.
--      - Add service-role-only `public.admin_revoke_user_sessions(uuid)` helper
--        for server-side session revocation on role demotion, deactivation,
--        password reset, or deletion.
--   2. [SFA-01] Secure Evening Handover PIN & server-side verification:
--      - Store salted bcrypt PIN hashes & brute-force lockout counters strictly
--        in unexposed `private.handover_pin_secrets` (never exposed via PostgREST,
--        Realtime, localStorage, or audit_logs).
--      - Backfill any pending plaintext PINs to bcrypt hashes, NULL out all
--        `public.handovers.verification_pin` values, enforce
--        `CHECK (verification_pin IS NULL)`, and scrub existing/future
--        `public.audit_logs` handover rows.
--      - Enforce `status = 'PENDING_VERIFICATION'` (and NULL verification fields)
--        in `handovers_insert_policy` and block direct client UPDATEs in
--        `handovers_update_policy`.
--      - Provide `public.create_handover_with_pin(jsonb)` (6-digit CSPRNG PIN
--        returned once, hashed server-side) and
--        `public.verify_handover_pin_atomic(uuid, text)` (rate-limited bcrypt
--        verification with strict server-side non-self-verification enforcement).
--   Note: Preserves all existing order edit/status permissions (ORD-03) intact.
-- =============================================================================

BEGIN;

-- Ensure pgcrypto is available for CSPRNG (`gen_random_bytes`) and bcrypt (`crypt`, `gen_salt`)
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Ensure unexposed private schema exists and is locked down
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated;

-- =============================================================================
-- PART 1: [AUTH-01] Prevent Deleted / Deactivated User Resurrection
-- =============================================================================

CREATE OR REPLACE FUNCTION public.resolve_my_erp_profile()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_email text;
  v_banned_until timestamptz;
  v_row public.users%ROWTYPE;
  v_demo_emails text[] := ARRAY['admin@saleserppro.com', 'officer@saleserppro.com'];
BEGIN
  IF v_uid IS NULL THEN
    RETURN NULL;
  END IF;

  -- Check authoritative auth.users record for email & active ban status
  IF to_regclass('auth.users') IS NOT NULL THEN
    SELECT
      lower(trim(COALESCE(au.email, ''))),
      au.banned_until
    INTO v_email, v_banned_until
    FROM auth.users au
    WHERE au.id = v_uid
    LIMIT 1;

    -- Reject banned / revoked auth accounts immediately
    IF v_banned_until IS NOT NULL AND v_banned_until > now() THEN
      RETURN NULL;
    END IF;
  END IF;

  IF v_email IS NULL OR v_email = '' THEN
    v_email := lower(trim(COALESCE((SELECT auth.jwt()) ->> 'email', '')));
  END IF;

  -- Hard-block disabled demo accounts
  IF v_email = ANY(v_demo_emails) THEN
    RETURN NULL;
  END IF;

  -- Match existing public.users row strictly by exact UID -> auth_user_id -> verified email.
  -- Never prefer another active row over an explicitly deactivated row matching the caller's UID.
  SELECT u.*
  INTO v_row
  FROM public.users u
  WHERE u.id = v_uid
     OR u.auth_user_id = v_uid
     OR (v_email <> '' AND lower(trim(u.email)) = v_email)
  ORDER BY
    CASE
      WHEN u.id = v_uid THEN 0
      WHEN u.auth_user_id = v_uid THEN 1
      ELSE 2
    END,
    CASE WHEN COALESCE(u.is_active, true) = false THEN 0 ELSE 1 END,
    u.updated_at DESC NULLS LAST,
    u.created_at DESC NULLS LAST
  LIMIT 1;

  IF NOT FOUND THEN
    -- CRITICAL [AUTH-01]: NEVER auto-provision or resurrect deleted users from app_metadata.role
    RETURN NULL;
  END IF;

  -- Auto-link auth_user_id ONLY for active matched rows (never touch deactivated rows)
  IF COALESCE(v_row.is_active, true) = true AND v_row.auth_user_id IS DISTINCT FROM v_uid THEN
    BEGIN
      UPDATE public.users
      SET auth_user_id = v_uid,
          updated_at = now()
      WHERE id = v_row.id
        AND COALESCE(is_active, true) = true
        AND NOT EXISTS (
          SELECT 1 FROM public.users u2
          WHERE u2.auth_user_id = v_uid AND u2.id <> v_row.id
        );
      v_row.auth_user_id := v_uid;
    EXCEPTION WHEN unique_violation THEN
      NULL;
    END;
  END IF;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_my_erp_profile() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_my_erp_profile() TO authenticated;

-- Service-role-only helper to immediately revoke active Auth sessions & refresh tokens
-- when an Admin demotes, deactivates, deletes, or resets a user's password via Edge Function.
CREATE OR REPLACE FUNCTION public.admin_revoke_user_sessions(p_auth_user_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
SET row_security = off
AS $$
DECLARE
  v_revoked integer := 0;
  v_rows integer := 0;
BEGIN
  IF p_auth_user_id IS NULL THEN
    RETURN 0;
  END IF;

  IF to_regclass('auth.sessions') IS NOT NULL THEN
    DELETE FROM auth.sessions WHERE user_id = p_auth_user_id;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_revoked := v_revoked + COALESCE(v_rows, 0);
  END IF;

  IF to_regclass('auth.refresh_tokens') IS NOT NULL THEN
    DELETE FROM auth.refresh_tokens WHERE user_id::text = p_auth_user_id::text;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_revoked := v_revoked + COALESCE(v_rows, 0);
  END IF;

  RETURN v_revoked;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_revoke_user_sessions(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_revoke_user_sessions(uuid) TO service_role;

-- =============================================================================
-- PART 2: [SFA-01] Secure Evening Handover PIN Storage, Audit Scrubbing & RPCs
-- =============================================================================

-- Private table storing ONLY salted bcrypt hashes & lockout state (never exposed to API/Realtime)
CREATE TABLE IF NOT EXISTS private.handover_pin_secrets (
  handover_id uuid PRIMARY KEY REFERENCES public.handovers(id) ON DELETE CASCADE,
  pin_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE private.handover_pin_secrets FROM PUBLIC, anon, authenticated;

-- Migrate any existing PENDING_VERIFICATION plaintext PINs into salted bcrypt hashes,
-- then wipe ALL plaintext `verification_pin` values from `public.handovers` and `public.audit_logs`.
DO $$
DECLARE
  v_rec record;
BEGIN
  PERFORM set_config('search_path', 'public, private, extensions', true);

  IF to_regclass('public.handovers') IS NOT NULL THEN
    FOR v_rec IN
      SELECT h.id, trim(h.verification_pin) AS raw_pin, h.created_at
      FROM public.handovers h
      WHERE upper(trim(COALESCE(h.status, ''))) = 'PENDING_VERIFICATION'
        AND h.verification_pin IS NOT NULL
        AND trim(h.verification_pin) <> ''
    LOOP
      INSERT INTO private.handover_pin_secrets (handover_id, pin_hash, attempts, max_attempts, expires_at)
      VALUES (
        v_rec.id,
        crypt(v_rec.raw_pin, gen_salt('bf', 10)),
        0,
        5,
        GREATEST(now() + interval '24 hours', COALESCE(v_rec.created_at, now()) + interval '24 hours')
      )
      ON CONFLICT (handover_id) DO NOTHING;
    END LOOP;

    -- Scrub ALL plaintext verification_pin values from public.handovers
    UPDATE public.handovers
    SET verification_pin = NULL
    WHERE verification_pin IS NOT NULL;
  END IF;

  -- Scrub historic plaintext verification_pin values from public.audit_logs
  IF to_regclass('public.audit_logs') IS NOT NULL THEN
    UPDATE public.audit_logs
    SET
      old_data = CASE
        WHEN old_data IS NOT NULL THEN old_data - 'verification_pin' - 'verification_pin_hash'
        ELSE NULL
      END,
      new_data = CASE
        WHEN new_data IS NOT NULL THEN new_data - 'verification_pin' - 'verification_pin_hash'
        ELSE NULL
      END,
      changed_fields = CASE
        WHEN changed_fields IS NOT NULL THEN array_remove(array_remove(changed_fields, 'verification_pin'), 'verification_pin_hash')
        ELSE NULL
      END
    WHERE table_name = 'handovers'
      AND (
        (old_data IS NOT NULL AND (old_data ? 'verification_pin' OR old_data ? 'verification_pin_hash'))
        OR (new_data IS NOT NULL AND (new_data ? 'verification_pin' OR new_data ? 'verification_pin_hash'))
      );
  END IF;
END $$;

-- Enforce structurally that plaintext `verification_pin` can NEVER be persisted in `public.handovers`
ALTER TABLE public.handovers
  DROP CONSTRAINT IF EXISTS handovers_no_plaintext_pin;
ALTER TABLE public.handovers
  ADD CONSTRAINT handovers_no_plaintext_pin CHECK (verification_pin IS NULL);

-- Harden audit trigger function so sensitive handover PIN fields are never written to `public.audit_logs`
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
    IF TG_TABLE_NAME = 'handovers' THEN
      v_new := v_new - 'verification_pin' - 'verification_pin_hash';
    END IF;
    v_record_id := COALESCE(v_new ->> 'id', '');
    INSERT INTO public.audit_logs (table_name, record_id, action, actor_id, actor_email, actor_role, new_data)
    VALUES (TG_TABLE_NAME, v_record_id, 'INSERT', v_actor_id, v_actor_email, v_actor_role, v_new);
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
    INSERT INTO public.audit_logs (table_name, record_id, action, actor_id, actor_email, actor_role, changed_fields, old_data, new_data)
    VALUES (TG_TABLE_NAME, v_record_id, 'UPDATE', v_actor_id, v_actor_email, v_actor_role, v_changed, v_old, v_new);
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    v_old := to_jsonb(OLD);
    IF TG_TABLE_NAME = 'handovers' THEN
      v_old := v_old - 'verification_pin' - 'verification_pin_hash';
    END IF;
    v_record_id := COALESCE(v_old ->> 'id', '');
    INSERT INTO public.audit_logs (table_name, record_id, action, actor_id, actor_email, actor_role, old_data)
    VALUES (TG_TABLE_NAME, v_record_id, 'DELETE', v_actor_id, v_actor_email, v_actor_role, v_old);
    RETURN OLD;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_audit_erp_mutation() FROM PUBLIC, anon, authenticated;

-- Harden RLS policies on `public.handovers`:
-- 1. INSERT must always start as `PENDING_VERIFICATION` with NULL verification fields & NULL plaintext PIN.
-- 2. Direct client UPDATE is strictly blocked — verification MUST go through `verify_handover_pin_atomic`.
DROP POLICY IF EXISTS handovers_insert_policy ON public.handovers;
CREATE POLICY handovers_insert_policy ON public.handovers
  FOR INSERT TO authenticated
  WITH CHECK (
    upper(trim(COALESCE(status, ''))) = 'PENDING_VERIFICATION'
    AND verified_at IS NULL
    AND verified_by IS NULL
    AND verification_pin IS NULL
    AND (
      public.is_financial_auditor()
      OR (
        public.is_active_staff()
        AND (
          sales_rep_id = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
          OR officer_id = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
        )
      )
    )
  );

DROP POLICY IF EXISTS handovers_update_policy ON public.handovers;
CREATE POLICY handovers_update_policy ON public.handovers
  FOR UPDATE TO authenticated
  USING (false)
  WITH CHECK (false);

-- -----------------------------------------------------------------------------
-- RPC 1: `public.create_handover_with_pin(p_payload jsonb)`
--   Generates a cryptographically random 6-digit PIN server-side, stores ONLY
--   a salted bcrypt hash in `private.handover_pin_secrets`, locks collection IDs
--   against duplicate handovers, computes authoritative amounts from live DB
--   collections when present, and returns the one-time PIN ONCE for the slip.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_handover_with_pin(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions
SET row_security = off
AS $$
DECLARE
  v_auth_uid uuid := (SELECT auth.uid());
  v_actor_id uuid;
  v_is_auditor boolean;
  v_officer_id uuid;
  v_officer_name text;
  v_handover_id uuid;
  v_handover_num text;
  v_handover_date date;
  v_session_date timestamptz;
  v_col_ids_json jsonb;
  v_col_uuids uuid[] := ARRAY[]::uuid[];
  v_col_id_text text;
  v_col_uuid uuid;
  v_db_col_count integer := 0;
  v_cash numeric := 0;
  v_mfs numeric := 0;
  v_cheque numeric := 0;
  v_total numeric := 0;
  v_bytes bytea;
  v_rand bigint;
  v_pin text;
  v_pin_hash text;
  v_expires_at timestamptz := now() + interval '24 hours';
  v_row public.handovers%ROWTYPE;
BEGIN
  IF v_auth_uid IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Forbidden: active ERP staff session required to submit a handover.'
      USING ERRCODE = '42501';
  END IF;

  v_actor_id := COALESCE(public.current_erp_user_id(), v_auth_uid);
  v_is_auditor := public.is_financial_auditor();

  -- Resolve officer_id: non-auditors may ONLY submit handovers for themselves
  IF v_is_auditor AND NULLIF(trim(COALESCE(p_payload ->> 'officer_id', p_payload ->> 'sales_rep_id', '')), '') IS NOT NULL THEN
    v_officer_id := NULLIF(trim(COALESCE(p_payload ->> 'officer_id', p_payload ->> 'sales_rep_id', '')), '')::uuid;
  ELSE
    v_officer_id := v_actor_id;
  END IF;

  SELECT COALESCE(NULLIF(trim(u.full_name), ''), NULLIF(trim(p_payload ->> 'officer_name'), ''), 'Sales Officer')
  INTO v_officer_name
  FROM public.users u
  WHERE u.id = v_officer_id OR u.auth_user_id = v_officer_id
  LIMIT 1;

  IF v_officer_name IS NULL OR trim(v_officer_name) = '' THEN
    v_officer_name := COALESCE(NULLIF(trim(p_payload ->> 'officer_name'), ''), 'Sales Officer');
  END IF;

  -- Validate & deduplicate collection_ids
  v_col_ids_json := COALESCE(p_payload -> 'collection_ids', '[]'::jsonb);
  IF jsonb_typeof(v_col_ids_json) <> 'array' THEN
    RAISE EXCEPTION 'collection_ids must be a JSON array.' USING ERRCODE = '22023';
  END IF;

  FOR v_col_id_text IN
    SELECT DISTINCT trim(val)
    FROM jsonb_array_elements_text(v_col_ids_json) AS elem(val)
    WHERE trim(val) <> ''
  LOOP
    IF v_col_id_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      v_col_uuid := v_col_id_text::uuid;
      IF private.is_collection_locked_in_handover(v_col_uuid) THEN
        RAISE EXCEPTION 'One or more selected collections are already included in an active or verified handover.'
          USING ERRCODE = '22023';
      END IF;
      v_col_uuids := array_append(v_col_uuids, v_col_uuid);
    END IF;
  END LOOP;

  -- Compute authoritative totals directly from live `public.collections` when matched
  IF COALESCE(array_length(v_col_uuids, 1), 0) > 0 THEN
    SELECT
      COUNT(*)::integer,
      ROUND(COALESCE(SUM(CASE
        WHEN lower(COALESCE(c.payment_method, '')) LIKE '%cash%' THEN GREATEST(0, COALESCE(c.amount, 0))
        ELSE 0
      END), 0), 2),
      ROUND(COALESCE(SUM(CASE
        WHEN lower(COALESCE(c.payment_method, '')) NOT LIKE '%cash%'
         AND lower(COALESCE(c.payment_method, '')) ~ '(mobile|mfs|nagad|rocket|upay|bkash)' THEN GREATEST(0, COALESCE(c.amount, 0))
        ELSE 0
      END), 0), 2),
      ROUND(COALESCE(SUM(CASE
        WHEN lower(COALESCE(c.payment_method, '')) NOT LIKE '%cash%'
         AND lower(COALESCE(c.payment_method, '')) !~ '(mobile|mfs|nagad|rocket|upay|bkash)' THEN GREATEST(0, COALESCE(c.amount, 0))
        ELSE 0
      END), 0), 2)
    INTO v_db_col_count, v_cash, v_mfs, v_cheque
    FROM public.collections c
    WHERE c.id = ANY(v_col_uuids);

    v_total := ROUND(v_cash + v_mfs + v_cheque, 2);
  END IF;

  IF v_db_col_count = 0 THEN
    v_cash := ROUND(GREATEST(0, COALESCE((p_payload ->> 'cash_amount')::numeric, 0)), 2);
    v_mfs := ROUND(GREATEST(0, COALESCE((p_payload ->> 'mfs_amount')::numeric, 0)), 2);
    v_cheque := ROUND(GREATEST(0, COALESCE((p_payload ->> 'cheque_amount')::numeric, 0)), 2);
    v_total := ROUND(v_cash + v_mfs + v_cheque, 2);
  END IF;

  IF v_total <= 0 AND COALESCE(array_length(v_col_uuids, 1), 0) = 0 THEN
    RAISE EXCEPTION 'Cannot create an empty handover with zero collections and zero amount.'
      USING ERRCODE = '22023';
  END IF;

  -- Generate cryptographically secure, unbiased 6-digit PIN (100000..999999)
  LOOP
    v_bytes := gen_random_bytes(4);
    v_rand := (
      (get_byte(v_bytes, 0)::bigint << 24) |
      (get_byte(v_bytes, 1)::bigint << 16) |
      (get_byte(v_bytes, 2)::bigint << 8)  |
       get_byte(v_bytes, 3)::bigint
    );
    -- Rejection-sample below 4772 * 900000 = 4294800000 to eliminate modulo bias
    EXIT WHEN v_rand < 4294800000;
  END LOOP;
  v_pin := lpad((100000 + (v_rand % 900000))::text, 6, '0');
  v_pin_hash := crypt(v_pin, gen_salt('bf', 10));

  v_handover_id := COALESCE(
    NULLIF(trim(COALESCE(p_payload ->> 'id', '')), '')::uuid,
    gen_random_uuid()
  );
  v_handover_date := COALESCE(
    NULLIF(trim(COALESCE(p_payload ->> 'handover_date', '')), '')::date,
    (now() AT TIME ZONE 'Asia/Dhaka')::date
  );
  v_session_date := COALESCE(
    NULLIF(trim(COALESCE(p_payload ->> 'session_date', '')), '')::timestamptz,
    now()
  );
  v_handover_num := COALESCE(
    NULLIF(trim(COALESCE(p_payload ->> 'handover_number', '')), ''),
    'HO-' || to_char(v_handover_date, 'YYYYMMDD') || '-' || upper(substr(replace(v_handover_id::text, '-', ''), 1, 4))
  );

  INSERT INTO public.handovers (
    id,
    handover_number,
    officer_id,
    sales_rep_id,
    officer_name,
    handover_date,
    session_date,
    total_amount,
    total_collected,
    cash_amount,
    cash_handed_over,
    mfs_amount,
    cheque_amount,
    verification_pin,
    status,
    collection_ids,
    notes,
    verified_at,
    verified_by,
    updated_at
  )
  VALUES (
    v_handover_id,
    v_handover_num,
    v_officer_id,
    v_officer_id,
    v_officer_name,
    v_handover_date,
    v_session_date,
    v_total,
    v_total,
    v_cash,
    v_cash,
    v_mfs,
    v_cheque,
    NULL,
    'PENDING_VERIFICATION',
    CASE
      WHEN COALESCE(array_length(v_col_uuids, 1), 0) > 0 THEN to_jsonb(v_col_uuids)
      ELSE v_col_ids_json
    END,
    NULLIF(trim(COALESCE(p_payload ->> 'notes', '')), ''),
    NULL,
    NULL,
    now()
  )
  RETURNING * INTO v_row;

  INSERT INTO private.handover_pin_secrets (
    handover_id,
    pin_hash,
    attempts,
    max_attempts,
    expires_at,
    locked_until,
    created_at,
    updated_at
  )
  VALUES (
    v_row.id,
    v_pin_hash,
    0,
    5,
    v_expires_at,
    NULL,
    now(),
    now()
  );

  RETURN jsonb_build_object(
    'handover', to_jsonb(v_row) - 'verification_pin',
    'one_time_pin', v_pin,
    'pin_expires_at', v_expires_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_handover_with_pin(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_handover_with_pin(jsonb) TO authenticated;

-- -----------------------------------------------------------------------------
-- RPC 2: `public.verify_handover_pin_atomic(p_handover_id uuid, p_pin text)`
--   Rate-limited server-side handover PIN verifier:
--   - Restricted to active financial auditors (Accountant / Manager / Super Admin).
--   - Strictly blocks self-verification server-side (even for Super Admins).
--   - Locks out after 5 failed attempts for 15 minutes (returns JSONB on wrong
--     PIN so attempt increments commit instead of rolling back).
--   - Deletes the single-use bcrypt hash immediately upon successful verification.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.verify_handover_pin_atomic(
  p_handover_id uuid,
  p_pin text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions
SET row_security = off
AS $$
DECLARE
  v_auth_uid uuid := (SELECT auth.uid());
  v_actor_erp_id uuid;
  v_verifier_name text;
  v_clean_pin text := trim(COALESCE(p_pin, ''));
  v_handover public.handovers%ROWTYPE;
  v_secret private.handover_pin_secrets%ROWTYPE;
  v_officer_auth_uid uuid;
  v_next_attempts integer;
  v_next_lock timestamptz;
  v_updated public.handovers%ROWTYPE;
BEGIN
  IF v_auth_uid IS NULL OR NOT public.is_financial_auditor() THEN
    RETURN jsonb_build_object(
      'verified', false,
      'code', 'FORBIDDEN',
      'error', 'Access Denied: Only authorized Cashiers, Accountants, Managers, or Administrators can verify handovers.'
    );
  END IF;

  IF p_handover_id IS NULL THEN
    RETURN jsonb_build_object(
      'verified', false,
      'code', 'HANDOVER_REQUIRED',
      'error', 'Please select the specific pending handover slip to verify.'
    );
  END IF;

  IF v_clean_pin !~ '^\d{4,8}$' THEN
    RETURN jsonb_build_object(
      'verified', false,
      'code', 'INVALID_PIN_FORMAT',
      'error', 'Please enter a valid numeric verification PIN from the officer''s slip.'
    );
  END IF;

  v_actor_erp_id := public.current_erp_user_id();

  -- Lock handover row atomically
  SELECT * INTO v_handover
  FROM public.handovers
  WHERE id = p_handover_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'verified', false,
      'code', 'NOT_FOUND',
      'error', 'Handover slip not found.'
    );
  END IF;

  IF upper(trim(COALESCE(v_handover.status, ''))) <> 'PENDING_VERIFICATION' THEN
    RETURN jsonb_build_object(
      'verified', false,
      'code', 'ALREADY_VERIFIED',
      'error', 'This handover slip has already been verified or closed.'
    );
  END IF;

  -- Resolve officer's linked auth_user_id as well so legacy UUIDs cannot bypass self-verification guard
  SELECT u.auth_user_id INTO v_officer_auth_uid
  FROM public.users u
  WHERE u.id = COALESCE(v_handover.officer_id, v_handover.sales_rep_id)
     OR u.auth_user_id = COALESCE(v_handover.officer_id, v_handover.sales_rep_id)
  LIMIT 1;

  -- Strict server-side self-verification block
  IF (v_handover.officer_id IS NOT NULL AND v_handover.officer_id IN (v_actor_erp_id, v_auth_uid))
     OR (v_handover.sales_rep_id IS NOT NULL AND v_handover.sales_rep_id IN (v_actor_erp_id, v_auth_uid))
     OR (v_officer_auth_uid IS NOT NULL AND v_officer_auth_uid = v_auth_uid) THEN
    RETURN jsonb_build_object(
      'verified', false,
      'code', 'SELF_VERIFICATION_BLOCKED',
      'error', 'Self-verification is blocked: another authorized Cashier, Accountant, Manager, or Administrator must verify this handover.'
    );
  END IF;

  -- Lock PIN secret row atomically
  SELECT * INTO v_secret
  FROM private.handover_pin_secrets
  WHERE handover_id = v_handover.id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'verified', false,
      'code', 'PIN_UNAVAILABLE',
      'error', 'No active verification PIN is registered for this handover slip.'
    );
  END IF;

  IF v_secret.locked_until IS NOT NULL AND v_secret.locked_until > now() THEN
    RETURN jsonb_build_object(
      'verified', false,
      'code', 'PIN_LOCKED',
      'locked_until', v_secret.locked_until,
      'remaining_attempts', 0,
      'error', 'Too many failed PIN attempts. Verification is locked for 15 minutes.'
    );
  END IF;

  IF v_secret.expires_at IS NOT NULL AND v_secret.expires_at < now() THEN
    RETURN jsonb_build_object(
      'verified', false,
      'code', 'PIN_EXPIRED',
      'error', 'This handover verification PIN has expired.'
    );
  END IF;

  -- Verify salted bcrypt hash
  IF crypt(v_clean_pin, v_secret.pin_hash) <> v_secret.pin_hash THEN
    -- Reset counter if a prior lockout window already elapsed
    IF v_secret.locked_until IS NOT NULL AND v_secret.locked_until <= now() THEN
      v_next_attempts := 1;
    ELSE
      v_next_attempts := COALESCE(v_secret.attempts, 0) + 1;
    END IF;

    IF v_next_attempts >= GREATEST(1, COALESCE(v_secret.max_attempts, 5)) THEN
      v_next_lock := now() + interval '15 minutes';
    ELSE
      v_next_lock := NULL;
    END IF;

    UPDATE private.handover_pin_secrets
    SET attempts = v_next_attempts,
        locked_until = v_next_lock,
        updated_at = now()
    WHERE handover_id = v_handover.id;

    RETURN jsonb_build_object(
      'verified', false,
      'code', CASE WHEN v_next_lock IS NOT NULL THEN 'PIN_LOCKED' ELSE 'INVALID_PIN' END,
      'attempts', v_next_attempts,
      'max_attempts', GREATEST(1, COALESCE(v_secret.max_attempts, 5)),
      'remaining_attempts', GREATEST(0, GREATEST(1, COALESCE(v_secret.max_attempts, 5)) - v_next_attempts),
      'locked_until', v_next_lock,
      'error', CASE
        WHEN v_next_lock IS NOT NULL THEN 'Too many incorrect PIN attempts. Verification is locked for 15 minutes.'
        ELSE format(
          'Invalid verification PIN. %s attempt(s) remaining before temporary lockout.',
          GREATEST(0, GREATEST(1, COALESCE(v_secret.max_attempts, 5)) - v_next_attempts)
        )
      END
    );
  END IF;

  -- PIN matched! Resolve authoritative verifier display name
  SELECT COALESCE(NULLIF(trim(u.full_name), ''), NULLIF(trim(u.email), ''), 'Head Cashier')
  INTO v_verifier_name
  FROM public.users u
  WHERE u.id = v_actor_erp_id OR u.auth_user_id = v_auth_uid
  ORDER BY CASE WHEN u.id = v_actor_erp_id THEN 0 ELSE 1 END
  LIMIT 1;

  v_verifier_name := COALESCE(v_verifier_name, 'Head Cashier');

  UPDATE public.handovers
  SET status = 'VERIFIED',
      verified_at = now(),
      verified_by = v_verifier_name,
      verification_pin = NULL,
      updated_at = now()
  WHERE id = v_handover.id
  RETURNING * INTO v_updated;

  -- Purge single-use secret hash immediately upon settlement
  DELETE FROM private.handover_pin_secrets WHERE handover_id = v_handover.id;

  RETURN jsonb_build_object(
    'verified', true,
    'handover', to_jsonb(v_updated) - 'verification_pin'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.verify_handover_pin_atomic(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_handover_pin_atomic(uuid, text) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
