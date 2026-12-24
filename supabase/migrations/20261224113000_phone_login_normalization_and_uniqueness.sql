-- =============================================================================
-- Migration: 20261224113000_phone_login_normalization_and_uniqueness.sql
-- Purpose:
--   1. Canonical Bangladeshi phone normalization helper (`public.normalize_bd_phone`)
--      handling 017XXXXXXXX, 88017XXXXXXXX, +88017XXXXXXXX, 0088017XXXXXXXX,
--      spaces/dashes/parentheses, and Bengali digits (০-৯).
--   2. Normalize `public.users.phone` on save/update and enforce uniqueness among
--      active users (`COALESCE(is_active, true) = true`) via both a trigger guard
--      and a partial unique functional index (`idx_users_unique_active_phone`) so
--      phone-based login always resolves unambiguously.
--   3. Private rate-limiting table (`private.phone_login_rate_limits`) and
--      strictly `service_role`-only RPCs (`resolve_active_user_email_by_phone`,
--      `check_and_record_phone_login_attempt`) invoked exclusively by the
--      `auth-phone-login` Edge Function — never opening unauthenticated SELECT
--      on `public.users` and never altering ORD-03 / Batch 1-5 RLS policies.
-- =============================================================================

-- Ensure unexposed private schema exists and remains locked down
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon;

-- =============================================================================
-- 1. Canonical Bangladeshi Phone Normalization (IMMUTABLE for functional index)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.normalize_bd_phone(p_raw text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_translated text;
  v_digits text;
BEGIN
  IF p_raw IS NULL THEN
    RETURN NULL;
  END IF;

  -- Convert Bengali digits (০-৯) to ASCII digits (0-9) and strip outer whitespace
  v_translated := translate(trim(p_raw), '০১২৩৪৫৬৭৮৯', '0123456789');
  IF v_translated = '' THEN
    RETURN NULL;
  END IF;

  v_digits := regexp_replace(v_translated, '[^0-9]+', '', 'g');
  IF v_digits = '' THEN
    RETURN NULL;
  END IF;

  -- Normalize all Bangladeshi mobile variants to canonical 11-digit 01XXXXXXXXX
  IF v_digits ~ '^008801[3-9][0-9]{8}$' THEN
    RETURN substring(v_digits FROM 5);
  ELSIF v_digits ~ '^8801[3-9][0-9]{8}$' THEN
    RETURN substring(v_digits FROM 3);
  ELSIF v_digits ~ '^01[3-9][0-9]{8}$' THEN
    RETURN v_digits;
  ELSIF v_digits ~ '^1[3-9][0-9]{8}$' THEN
    RETURN '0' || v_digits;
  END IF;

  -- Non-BD / landline fallback: preserve leading '+' if originally supplied
  IF left(v_translated, 1) = '+' THEN
    RETURN '+' || v_digits;
  END IF;
  RETURN v_digits;
END;
$$;

-- =============================================================================
-- 2. Normalize Existing Phones & Guard Active Phone Uniqueness on public.users
-- =============================================================================
UPDATE public.users
SET phone = public.normalize_bd_phone(phone)
WHERE phone IS NOT NULL
  AND phone IS DISTINCT FROM public.normalize_bd_phone(phone);

CREATE OR REPLACE FUNCTION public.fn_normalize_and_guard_user_phone()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
DECLARE
  v_norm_phone text;
  v_conflict_id uuid;
BEGIN
  v_norm_phone := public.normalize_bd_phone(NEW.phone);
  NEW.phone := v_norm_phone;

  IF v_norm_phone IS NOT NULL AND COALESCE(NEW.is_active, true) = true THEN
    PERFORM pg_advisory_xact_lock(hashtext('hamko_user_phone_' || v_norm_phone));

    SELECT u.id INTO v_conflict_id
    FROM public.users u
    WHERE u.id IS DISTINCT FROM NEW.id
      AND COALESCE(u.is_active, true) = true
      AND public.normalize_bd_phone(u.phone) = v_norm_phone
    LIMIT 1;

    IF v_conflict_id IS NOT NULL THEN
      RAISE EXCEPTION 'Another active ERP user is already registered with this phone number.'
        USING ERRCODE = '23505', CONSTRAINT = 'idx_users_unique_active_phone';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_normalize_and_guard_user_phone() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_normalize_and_guard_user_phone ON public.users;
CREATE TRIGGER trg_normalize_and_guard_user_phone
  BEFORE INSERT OR UPDATE OF phone, is_active ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_normalize_and_guard_user_phone();

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_unique_active_phone
  ON public.users (public.normalize_bd_phone(phone))
  WHERE COALESCE(is_active, true) = true
    AND public.normalize_bd_phone(phone) IS NOT NULL;

-- =============================================================================
-- 3. Private Rate-Limiting Table & service_role-only Phone Login Helpers
-- =============================================================================
CREATE TABLE IF NOT EXISTS private.phone_login_rate_limits (
  bucket_key text PRIMARY KEY,
  attempts integer NOT NULL DEFAULT 0,
  window_started_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE private.phone_login_rate_limits FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.check_and_record_phone_login_attempt(
  p_ip_hash text,
  p_phone_hash text,
  p_action text DEFAULT 'check'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
SET row_security = off
AS $$
DECLARE
  v_now timestamptz := now();
  v_window interval := interval '15 minutes';
  v_lock_duration interval := interval '15 minutes';
  v_max_phone_failures integer := 5;
  v_max_ip_failures integer := 15;
  v_ip_key text := CASE WHEN NULLIF(trim(COALESCE(p_ip_hash, '')), '') IS NOT NULL THEN 'ip:' || trim(p_ip_hash) ELSE NULL END;
  v_phone_key text := CASE WHEN NULLIF(trim(COALESCE(p_phone_hash, '')), '') IS NOT NULL THEN 'phone:' || trim(p_phone_hash) ELSE NULL END;
  v_action text := lower(trim(COALESCE(p_action, 'check')));
  v_locked_until timestamptz;
  v_retry_sec integer := 0;
  v_row private.phone_login_rate_limits%ROWTYPE;
BEGIN
  IF v_action = 'success' THEN
    IF v_phone_key IS NOT NULL THEN
      DELETE FROM private.phone_login_rate_limits WHERE bucket_key = v_phone_key;
    END IF;
    RETURN jsonb_build_object('allowed', true, 'retry_after_seconds', 0);
  END IF;

  IF v_action = 'check' THEN
    SELECT MAX(r.locked_until) INTO v_locked_until
    FROM private.phone_login_rate_limits r
    WHERE r.bucket_key IN (v_ip_key, v_phone_key)
      AND r.locked_until IS NOT NULL
      AND r.locked_until > v_now;

    IF v_locked_until IS NOT NULL THEN
      v_retry_sec := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_locked_until - v_now)))::integer);
      RETURN jsonb_build_object(
        'allowed', false,
        'retry_after_seconds', v_retry_sec,
        'locked_until', v_locked_until
      );
    END IF;

    RETURN jsonb_build_object('allowed', true, 'retry_after_seconds', 0);
  END IF;

  -- Action = 'fail': atomically increment failure counters for phone and IP buckets
  IF v_phone_key IS NOT NULL THEN
    INSERT INTO private.phone_login_rate_limits (bucket_key, attempts, window_started_at, locked_until, updated_at)
    VALUES (v_phone_key, 1, v_now, NULL, v_now)
    ON CONFLICT (bucket_key) DO UPDATE
    SET
      attempts = CASE
        WHEN private.phone_login_rate_limits.window_started_at <= (v_now - v_window)
          OR (private.phone_login_rate_limits.locked_until IS NOT NULL AND private.phone_login_rate_limits.locked_until <= v_now)
        THEN 1
        ELSE private.phone_login_rate_limits.attempts + 1
      END,
      window_started_at = CASE
        WHEN private.phone_login_rate_limits.window_started_at <= (v_now - v_window)
          OR (private.phone_login_rate_limits.locked_until IS NOT NULL AND private.phone_login_rate_limits.locked_until <= v_now)
        THEN v_now
        ELSE private.phone_login_rate_limits.window_started_at
      END,
      locked_until = CASE
        WHEN (
          CASE
            WHEN private.phone_login_rate_limits.window_started_at <= (v_now - v_window)
              OR (private.phone_login_rate_limits.locked_until IS NOT NULL AND private.phone_login_rate_limits.locked_until <= v_now)
            THEN 1
            ELSE private.phone_login_rate_limits.attempts + 1
          END
        ) >= v_max_phone_failures
        THEN GREATEST(COALESCE(private.phone_login_rate_limits.locked_until, v_now), v_now + v_lock_duration)
        ELSE NULL
      END,
      updated_at = v_now
    RETURNING * INTO v_row;

    IF v_row.locked_until IS NOT NULL AND v_row.locked_until > v_now THEN
      v_locked_until := v_row.locked_until;
    END IF;
  END IF;

  IF v_ip_key IS NOT NULL THEN
    INSERT INTO private.phone_login_rate_limits (bucket_key, attempts, window_started_at, locked_until, updated_at)
    VALUES (v_ip_key, 1, v_now, NULL, v_now)
    ON CONFLICT (bucket_key) DO UPDATE
    SET
      attempts = CASE
        WHEN private.phone_login_rate_limits.window_started_at <= (v_now - v_window)
          OR (private.phone_login_rate_limits.locked_until IS NOT NULL AND private.phone_login_rate_limits.locked_until <= v_now)
        THEN 1
        ELSE private.phone_login_rate_limits.attempts + 1
      END,
      window_started_at = CASE
        WHEN private.phone_login_rate_limits.window_started_at <= (v_now - v_window)
          OR (private.phone_login_rate_limits.locked_until IS NOT NULL AND private.phone_login_rate_limits.locked_until <= v_now)
        THEN v_now
        ELSE private.phone_login_rate_limits.window_started_at
      END,
      locked_until = CASE
        WHEN (
          CASE
            WHEN private.phone_login_rate_limits.window_started_at <= (v_now - v_window)
              OR (private.phone_login_rate_limits.locked_until IS NOT NULL AND private.phone_login_rate_limits.locked_until <= v_now)
            THEN 1
            ELSE private.phone_login_rate_limits.attempts + 1
          END
        ) >= v_max_ip_failures
        THEN GREATEST(COALESCE(private.phone_login_rate_limits.locked_until, v_now), v_now + v_lock_duration)
        ELSE NULL
      END,
      updated_at = v_now
    RETURNING * INTO v_row;

    IF v_row.locked_until IS NOT NULL AND v_row.locked_until > v_now THEN
      v_locked_until := GREATEST(COALESCE(v_locked_until, v_row.locked_until), v_row.locked_until);
    END IF;
  END IF;

  -- Prune expired rate-limit entries older than 24h to keep table compact
  DELETE FROM private.phone_login_rate_limits
  WHERE updated_at < (v_now - interval '24 hours');

  IF v_locked_until IS NOT NULL AND v_locked_until > v_now THEN
    v_retry_sec := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_locked_until - v_now)))::integer);
    RETURN jsonb_build_object(
      'allowed', false,
      'retry_after_seconds', v_retry_sec,
      'locked_until', v_locked_until
    );
  END IF;

  RETURN jsonb_build_object('allowed', true, 'retry_after_seconds', 0);
END;
$$;

REVOKE ALL ON FUNCTION public.check_and_record_phone_login_attempt(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_record_phone_login_attempt(text, text, text) TO service_role;

-- Service-role-only lookup resolving a normalized phone number to a single unambiguous
-- active ERP user's login email. Never callable by anon or authenticated roles.
CREATE OR REPLACE FUNCTION public.resolve_active_user_email_by_phone(p_phone text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
SET row_security = off
AS $$
DECLARE
  v_norm_phone text;
  v_match_count integer := 0;
  v_user_id uuid;
  v_auth_uid uuid;
  v_email text;
  v_banned_until timestamptz;
  v_demo_emails text[] := ARRAY['admin@saleserppro.com', 'officer@saleserppro.com'];
BEGIN
  v_norm_phone := public.normalize_bd_phone(p_phone);
  IF v_norm_phone IS NULL OR length(v_norm_phone) < 7 THEN
    RETURN NULL;
  END IF;

  SELECT COUNT(*)::integer
  INTO v_match_count
  FROM public.users u
  WHERE COALESCE(u.is_active, true) = true
    AND public.normalize_bd_phone(u.phone) = v_norm_phone
    AND NULLIF(lower(trim(COALESCE(u.email, ''))), '') IS NOT NULL
    AND lower(trim(u.email)) <> ALL(v_demo_emails);

  -- Strict unambiguous match: reject 0 matches or any unexpected collision
  IF v_match_count <> 1 THEN
    RETURN NULL;
  END IF;

  SELECT u.id, u.auth_user_id, lower(trim(u.email))
  INTO v_user_id, v_auth_uid, v_email
  FROM public.users u
  WHERE COALESCE(u.is_active, true) = true
    AND public.normalize_bd_phone(u.phone) = v_norm_phone
    AND NULLIF(lower(trim(COALESCE(u.email, ''))), '') IS NOT NULL
    AND lower(trim(u.email)) <> ALL(v_demo_emails)
  LIMIT 1;

  IF v_email IS NULL OR v_email = '' THEN
    RETURN NULL;
  END IF;

  -- Verify linked Supabase Auth account is not banned
  IF to_regclass('auth.users') IS NOT NULL THEN
    SELECT au.banned_until
    INTO v_banned_until
    FROM auth.users au
    WHERE au.id = v_auth_uid
       OR au.id = v_user_id
       OR lower(trim(COALESCE(au.email, ''))) = v_email
    ORDER BY
      CASE
        WHEN au.id = v_auth_uid THEN 0
        WHEN au.id = v_user_id THEN 1
        ELSE 2
      END
    LIMIT 1;

    IF v_banned_until IS NOT NULL AND v_banned_until > now() THEN
      RETURN NULL;
    END IF;
  END IF;

  RETURN v_email;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_active_user_email_by_phone(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_active_user_email_by_phone(text) TO service_role;

NOTIFY pgrst, 'reload schema';
