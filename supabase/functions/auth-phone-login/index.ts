import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const MIN_FAILURE_FLOOR_MS = 220;

function isAllowedOrigin(origin: string): boolean {
  if (!origin) return false;
  if (
    origin === "https://hamko-erp.vercel.app" ||
    origin === "https://localhost" ||
    origin === "http://localhost" ||
    origin === "capacitor://localhost"
  ) {
    return true;
  }
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

function buildCorsHeaders(req: Request): Record<string, string> {
  const reqOrigin = req.headers.get("origin") || "";
  const allowedOrigin = isAllowedOrigin(reqOrigin)
    ? reqOrigin
    : "https://hamko-erp.vercel.app";

  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  corsHeaders: Record<string, string>,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      ...(extraHeaders || {}),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function convertBengaliDigits(input: string): string {
  return input.replace(/[০-৯]/g, (ch) => String(ch.charCodeAt(0) - 0x09e6));
}

/**
 * Canonical Bangladeshi phone normalizer matching `public.normalize_bd_phone(text)`.
 */
function normalizePhone(raw: unknown): string | null {
  const cleaned = convertBengaliDigits(String(raw ?? ""))
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\uFEFF]/g, "")
    .trim();

  if (!cleaned) return null;
  const digits = cleaned.replace(/\D/g, "");
  if (!digits) return null;

  if (/^008801[3-9]\d{8}$/.test(digits)) return digits.slice(4);
  if (/^8801[3-9]\d{8}$/.test(digits)) return digits.slice(2);
  if (/^01[3-9]\d{8}$/.test(digits)) return digits;
  if (/^1[3-9]\d{8}$/.test(digits)) return `0${digits}`;

  return cleaned.startsWith("+") ? `+${digits}` : digits;
}

async function sha256Hex(value: string): Promise<string> {
  const encoded = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function extractClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  return "unknown";
}

async function enforceFailureFloor(startedAtMs: number): Promise<void> {
  const elapsed = Date.now() - startedAtMs;
  const remaining = MIN_FAILURE_FLOOR_MS - elapsed;
  if (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

Deno.serve(async (req: Request) => {
  const corsHeaders = buildCorsHeaders(req);

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" },
      405,
      corsHeaders,
    );
  }

  const startedAtMs = Date.now();

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim() || "";
    const serviceRoleKey =
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim() ||
      Deno.env.get("SUPABASE_SECRET_KEY")?.trim() ||
      "";
    const anonKey =
      Deno.env.get("SUPABASE_ANON_KEY")?.trim() ||
      Deno.env.get("SUPABASE_PUBLISHABLE_KEY")?.trim() ||
      req.headers.get("apikey")?.trim() ||
      "";

    if (!supabaseUrl || !serviceRoleKey || !anonKey) {
      return jsonResponse(
        { error: "Server configuration error.", code: "MISSING_ENV" },
        500,
        corsHeaders,
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse(
        { error: "Invalid request payload.", code: "INVALID_PAYLOAD" },
        400,
        corsHeaders,
      );
    }

    const normalizedPhone = normalizePhone((body as Record<string, unknown>).phone);
    const password = String((body as Record<string, unknown>).password ?? "").trim();

    if (!normalizedPhone || normalizedPhone.length < 7 || normalizedPhone.length > 20 || !password || password.length > 256) {
      await enforceFailureFloor(startedAtMs);
      return jsonResponse(
        { error: "Invalid login credentials", code: "INVALID_CREDENTIALS" },
        401,
        corsHeaders,
      );
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    const clientIp = extractClientIp(req);
    const [ipHash, phoneHash] = await Promise.all([
      sha256Hex(`ip:${clientIp}`),
      sha256Hex(`phone:${normalizedPhone}`),
    ]);

    // 1. Check persistent Postgres rate limits before touching user directory or Auth
    const { data: rateCheckData, error: rateCheckErr } = await adminClient.rpc(
      "check_and_record_phone_login_attempt",
      {
        p_ip_hash: ipHash,
        p_phone_hash: phoneHash,
        p_action: "check",
      },
    );

    if (!rateCheckErr && rateCheckData && rateCheckData.allowed === false) {
      const retryAfterSeconds = Math.max(1, Number(rateCheckData.retry_after_seconds) || 60);
      return jsonResponse(
        {
          error: `Too many failed sign-in attempts. Please wait ${retryAfterSeconds} seconds before trying again.`,
          code: "RATE_LIMITED",
          retryAfterSeconds,
        },
        429,
        corsHeaders,
        { "Retry-After": String(retryAfterSeconds) },
      );
    }

    // 2. Resolve normalized phone -> active, unbanned user's email (service_role only; zero unauthenticated SELECT)
    const { data: resolvedEmailRaw, error: resolveErr } = await adminClient.rpc(
      "resolve_active_user_email_by_phone",
      {
        p_phone: normalizedPhone,
      },
    );

    const resolvedEmail =
      !resolveErr && typeof resolvedEmailRaw === "string"
        ? resolvedEmailRaw.trim().toLowerCase()
        : "";

    if (!resolvedEmail) {
      const { data: failRate } = await adminClient.rpc("check_and_record_phone_login_attempt", {
        p_ip_hash: ipHash,
        p_phone_hash: phoneHash,
        p_action: "fail",
      });

      if (failRate && failRate.allowed === false) {
        const retryAfterSeconds = Math.max(1, Number(failRate.retry_after_seconds) || 60);
        return jsonResponse(
          {
            error: `Too many failed sign-in attempts. Please wait ${retryAfterSeconds} seconds before trying again.`,
            code: "RATE_LIMITED",
            retryAfterSeconds,
          },
          429,
          corsHeaders,
          { "Retry-After": String(retryAfterSeconds) },
        );
      }

      await enforceFailureFloor(startedAtMs);
      return jsonResponse(
        { error: "Invalid login credentials", code: "INVALID_CREDENTIALS" },
        401,
        corsHeaders,
      );
    }

    // 3. Authenticate with Supabase Auth server-side so the email address is NEVER exposed on wrong passwords
    const anonClient = createClient(supabaseUrl, anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    const { data: authData, error: authErr } = await anonClient.auth.signInWithPassword({
      email: resolvedEmail,
      password,
    });

    if (authErr || !authData?.session?.access_token || !authData?.session?.refresh_token) {
      const { data: failRate } = await adminClient.rpc("check_and_record_phone_login_attempt", {
        p_ip_hash: ipHash,
        p_phone_hash: phoneHash,
        p_action: "fail",
      });

      if (failRate && failRate.allowed === false) {
        const retryAfterSeconds = Math.max(1, Number(failRate.retry_after_seconds) || 60);
        return jsonResponse(
          {
            error: `Too many failed sign-in attempts. Please wait ${retryAfterSeconds} seconds before trying again.`,
            code: "RATE_LIMITED",
            retryAfterSeconds,
          },
          429,
          corsHeaders,
          { "Retry-After": String(retryAfterSeconds) },
        );
      }

      await enforceFailureFloor(startedAtMs);
      return jsonResponse(
        { error: "Invalid login credentials", code: "INVALID_CREDENTIALS" },
        401,
        corsHeaders,
      );
    }

    // 4. Success — clear phone failure bucket and return the verified Supabase session tokens
    await adminClient.rpc("check_and_record_phone_login_attempt", {
      p_ip_hash: ipHash,
      p_phone_hash: phoneHash,
      p_action: "success",
    });

    return jsonResponse(
      {
        success: true,
        session: {
          access_token: authData.session.access_token,
          refresh_token: authData.session.refresh_token,
        },
      },
      200,
      corsHeaders,
    );
  } catch (err: any) {
    console.error("[auth-phone-login] Unexpected error:", err?.message || err);
    await enforceFailureFloor(startedAtMs);
    return jsonResponse(
      { error: "Unable to complete sign-in right now. Please try again.", code: "INTERNAL_ERROR" },
      500,
      corsHeaders,
    );
  }
});
