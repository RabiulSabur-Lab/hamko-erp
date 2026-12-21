import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const ALLOWED_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.0-flash",
  "gemini-flash-latest",
] as const;

const RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute sliding window
const RATE_LIMIT_MAX_REQUESTS = 20;  // 20 AI requests/minute per authenticated user
const MAX_PROMPT_CHARS = 32_000;
const MAX_SYSTEM_INSTRUCTION_CHARS = 8_000;
const UPSTREAM_TIMEOUT_MS = 10_000;

const userRequestTimestamps = new Map<string, number[]>();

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
    },
  });
}

function checkRateLimit(userId: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const recent = (userRequestTimestamps.get(userId) || []).filter((ts) => ts > windowStart);

  // Periodic cleanup of stale buckets to keep isolate memory bounded
  if (userRequestTimestamps.size > 500) {
    for (const [uid, timestamps] of userRequestTimestamps.entries()) {
      if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= windowStart) {
        userRequestTimestamps.delete(uid);
      }
    }
  }

  if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
    const oldest = recent[0] || now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000));
    userRequestTimestamps.set(userId, recent);
    return { allowed: false, retryAfterSec };
  }

  recent.push(now);
  userRequestTimestamps.set(userId, recent);
  return { allowed: true, retryAfterSec: 0 };
}

Deno.serve(async (req: Request) => {
  const corsHeaders = buildCorsHeaders(req);

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" }, 405, corsHeaders);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim() || "";
    const serviceRoleKey =
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim() ||
      Deno.env.get("SUPABASE_SECRET_KEY")?.trim() ||
      "";
    const geminiApiKey = Deno.env.get("GEMINI_API_KEY")?.trim() || "";

    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse(
        { error: "Server configuration error: missing Supabase credentials.", code: "MISSING_ENV" },
        500,
        corsHeaders,
      );
    }

    if (!geminiApiKey) {
      return jsonResponse(
        { error: "AI service is not configured on the server.", code: "GEMINI_NOT_CONFIGURED" },
        503,
        corsHeaders,
      );
    }

    // 1. Validate caller JWT
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      return jsonResponse(
        { error: "Missing authorization token.", code: "UNAUTHORIZED" },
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

    const { data: callerAuthData, error: callerAuthError } = await adminClient.auth.getUser(token);
    if (callerAuthError || !callerAuthData?.user) {
      return jsonResponse(
        { error: "Invalid or expired session token.", code: "UNAUTHORIZED" },
        401,
        corsHeaders,
      );
    }

    const caller = callerAuthData.user;
    const callerEmail = (caller.email || "").trim().toLowerCase();

    // 2. Verify active ERP user membership in public.users
    let callerProfile: { id: string; is_active: boolean | null } | null = null;
    const { data: byIdOrAuth } = await adminClient
      .from("users")
      .select("id, is_active")
      .or(`id.eq.${caller.id},auth_user_id.eq.${caller.id}`)
      .limit(1)
      .maybeSingle();

    if (byIdOrAuth) {
      callerProfile = byIdOrAuth;
    } else if (callerEmail) {
      const { data: byEmail } = await adminClient
        .from("users")
        .select("id, is_active")
        .eq("email", callerEmail)
        .limit(1)
        .maybeSingle();
      callerProfile = byEmail;
    }

    if (!callerProfile || callerProfile.is_active === false) {
      return jsonResponse(
        { error: "Your account is inactive or not authorized to access AI services.", code: "FORBIDDEN" },
        403,
        corsHeaders,
      );
    }

    // 3. Enforce per-user sliding-window rate limit
    const rateCheck = checkRateLimit(caller.id);
    if (!rateCheck.allowed) {
      return jsonResponse(
        {
          error: `AI request rate limit exceeded. Please wait ${rateCheck.retryAfterSec}s before retrying.`,
          code: "RATE_LIMITED",
          retryAfterSeconds: rateCheck.retryAfterSec,
        },
        429,
        corsHeaders,
        { "Retry-After": String(rateCheck.retryAfterSec) },
      );
    }

    // 4. Parse & strictly validate request body
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ error: "Invalid JSON payload.", code: "INVALID_PAYLOAD" }, 400, corsHeaders);
    }

    const prompt = typeof (body as any).prompt === "string" ? (body as any).prompt.trim() : "";
    const systemInstruction =
      typeof (body as any).systemInstruction === "string"
        ? (body as any).systemInstruction.trim()
        : "";

    if (!prompt) {
      return jsonResponse({ error: "Prompt is required.", code: "INVALID_PROMPT" }, 400, corsHeaders);
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      return jsonResponse(
        { error: `Prompt exceeds maximum length (${MAX_PROMPT_CHARS} chars).`, code: "PROMPT_TOO_LARGE" },
        413,
        corsHeaders,
      );
    }
    if (systemInstruction.length > MAX_SYSTEM_INSTRUCTION_CHARS) {
      return jsonResponse(
        { error: `System instruction exceeds maximum length (${MAX_SYSTEM_INSTRUCTION_CHARS} chars).`, code: "SYSTEM_INSTRUCTION_TOO_LARGE" },
        413,
        corsHeaders,
      );
    }

    const rawTemp = Number((body as any).temperature);
    const temperature = Number.isFinite(rawTemp) ? Math.min(1, Math.max(0, rawTemp)) : 0.2;
    const rawMaxTokens = Number((body as any).maxOutputTokens);
    const maxOutputTokens = Number.isFinite(rawMaxTokens)
      ? Math.min(2048, Math.max(64, Math.round(rawMaxTokens)))
      : 1500;

    const payload: Record<string, unknown> = {
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }],
        },
      ],
      generationConfig: {
        temperature,
        maxOutputTokens,
      },
    };

    if (systemInstruction) {
      payload.systemInstruction = {
        parts: [{ text: systemInstruction }],
      };
    }

    // 5. Call Gemini API server-side across allowlisted flash models
    let lastStatus = 502;
    let lastErrorMessage = "Failed to contact Gemini upstream service.";

    for (const model of ALLOWED_MODELS) {
      const upstreamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

      try {
        const res = await fetch(upstreamUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": geminiApiKey,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        if (!res.ok) {
          lastStatus = res.status;
          const errJson = await res.json().catch(() => ({}));
          lastErrorMessage = String(errJson?.error?.message || `Upstream HTTP ${res.status}`);
          if (res.status === 400 || res.status === 401 || res.status === 403) {
            break;
          }
          continue;
        }

        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (typeof text === "string" && text.trim().length > 0) {
          return jsonResponse(
            {
              success: true,
              model,
              text: text.trim(),
            },
            200,
            corsHeaders,
          );
        }
        lastErrorMessage = `Empty AI output returned by ${model}.`;
      } catch (err: any) {
        lastErrorMessage = err?.name === "AbortError" ? "AI upstream request timed out." : String(err?.message || err);
      } finally {
        clearTimeout(timer);
      }
    }

    return jsonResponse(
      {
        error: lastErrorMessage,
        code: "UPSTREAM_AI_ERROR",
      },
      lastStatus === 429 ? 429 : 502,
      corsHeaders,
    );
  } catch (err: any) {
    return jsonResponse(
      { error: err?.message || "Unexpected server error in AI proxy.", code: "INTERNAL_ERROR" },
      500,
      corsHeaders,
    );
  }
});
