import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

type CanonicalRole =
  | "super_admin"
  | "admin"
  | "sales_manager"
  | "accountant"
  | "distributor"
  | "sales_officer";

function normalizeRole(raw?: string | null): { role: CanonicalRole; role_name: string } {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");

  if (clean === "superadmin" || clean.includes("superadmin")) {
    return { role: "super_admin", role_name: "Super Admin" };
  }
  if (clean === "admin") {
    return { role: "admin", role_name: "Admin" };
  }
  if (clean === "salesmanager" || clean.includes("manager")) {
    return { role: "sales_manager", role_name: "Sales Manager" };
  }
  if (clean === "accountant" || clean.includes("account")) {
    return { role: "accountant", role_name: "Accountant" };
  }
  if (clean === "distributor" || clean.includes("distribut")) {
    return { role: "distributor", role_name: "Distributor" };
  }
  if (clean.includes("admin")) {
    return { role: "super_admin", role_name: "Super Admin" };
  }
  return { role: "sales_officer", role_name: "Sales Officer" };
}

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
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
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

    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse(
        { error: "Server configuration error: missing Supabase admin credentials.", code: "MISSING_ENV" },
        500,
        corsHeaders,
      );
    }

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

    // 1. Validate caller JWT with Supabase Auth
    const { data: callerAuthData, error: callerAuthError } = await adminClient.auth.getUser(token);
    if (callerAuthError || !callerAuthData?.user) {
      return jsonResponse(
        { error: "Invalid or expired session token. Please sign in again.", code: "UNAUTHORIZED" },
        401,
        corsHeaders,
      );
    }

    const caller = callerAuthData.user;
    const callerEmail = (caller.email || "").trim().toLowerCase();

    // 2. Authorize strictly from public.users (never user_metadata)
    let callerProfile: { id: string; role_name: string | null; is_active: boolean | null } | null = null;
    const { data: byIdOrAuth } = await adminClient
      .from("users")
      .select("id, role_name, is_active")
      .or(`id.eq.${caller.id},auth_user_id.eq.${caller.id}`)
      .limit(1)
      .maybeSingle();

    if (byIdOrAuth) {
      callerProfile = byIdOrAuth;
    } else if (callerEmail) {
      const { data: byEmail } = await adminClient
        .from("users")
        .select("id, role_name, is_active")
        .ilike("email", callerEmail)
        .limit(1)
        .maybeSingle();
      callerProfile = byEmail;
    }

    if (!callerProfile || callerProfile.is_active === false) {
      return jsonResponse(
        { error: "Your account is inactive or not registered in this ERP.", code: "FORBIDDEN" },
        403,
        corsHeaders,
      );
    }

    const callerNormRole = String(callerProfile.role_name || "")
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, "");
    if (callerNormRole !== "superadmin" && callerNormRole !== "admin") {
      return jsonResponse(
        { error: "Only active Super Admin or Admin users can create accounts.", code: "FORBIDDEN" },
        403,
        corsHeaders,
      );
    }

    // 3. Parse & validate request body
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ error: "Invalid JSON payload.", code: "INVALID_PAYLOAD" }, 400, corsHeaders);
    }

    const fullName = String((body as any).fullName || "").trim();
    const email = String((body as any).email || "").trim().toLowerCase();
    const phoneRaw = String((body as any).phone || "").trim();
    const phone = phoneRaw ? phoneRaw.slice(0, 40) : null;
    const password = String((body as any).password || "").trim();
    const isActive = (body as any).is_active !== false;
    const { role, role_name: roleLabel } = normalizeRole((body as any).role);

    if (!fullName || fullName.length > 160) {
      return jsonResponse({ error: "Please provide a valid Full Name (1-160 characters).", code: "INVALID_NAME" }, 400, corsHeaders);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonResponse({ error: "Please provide a valid email address.", code: "INVALID_EMAIL" }, 400, corsHeaders);
    }
    if (password.length < 6 || password.length > 256) {
      return jsonResponse({ error: "Password must be at least 6 characters long.", code: "INVALID_PASSWORD" }, 400, corsHeaders);
    }

    // 4. Reject if email already exists in public.users
    const { data: existingErpUser } = await adminClient
      .from("users")
      .select("id")
      .ilike("email", email)
      .limit(1)
      .maybeSingle();

    if (existingErpUser) {
      return jsonResponse(
        { error: "A user with this email address already exists in the ERP.", code: "EMAIL_EXISTS" },
        409,
        corsHeaders,
      );
    }

    // 5. Create Auth user via Admin API (email_confirm: true sends ZERO confirmation emails)
    let targetUserId: string | null = null;
    let createdNewAuthUser = false;

    const { data: createdData, error: createErr } = await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: {
        full_name: fullName,
        phone,
      },
      app_metadata: {
        role,
        role_name: roleLabel,
      },
    });

    if (createErr) {
      const errMsgLower = String(createErr.message || "").toLowerCase();
      const errCode = String((createErr as any).code || "").toLowerCase();
      const isDuplicate =
        errCode.includes("email_exists") ||
        errMsgLower.includes("already been registered") ||
        errMsgLower.includes("already registered") ||
        errMsgLower.includes("already exists");

      if (!isDuplicate) {
        return jsonResponse(
          { error: `Failed to create Auth account: ${createErr.message}`, code: errCode || "AUTH_CREATE_FAILED" },
          400,
          corsHeaders,
        );
      }

      // Recover an orphaned, UNCONFIRMED auth.users row left by a prior failed client signUp
      let matchedOrphan: { id: string; email?: string; email_confirmed_at?: string | null } | null = null;
      for (let page = 1; page <= 5; page++) {
        const { data: pageData, error: listErr } = await adminClient.auth.admin.listUsers({
          page,
          perPage: 200,
        });
        if (listErr || !pageData?.users?.length) break;
        const found = pageData.users.find((u) => (u.email || "").trim().toLowerCase() === email);
        if (found) {
          matchedOrphan = found;
          break;
        }
        if (pageData.users.length < 200) break;
      }

      if (!matchedOrphan) {
        return jsonResponse(
          { error: "This email is already registered in Supabase Auth.", code: "EMAIL_EXISTS" },
          409,
          corsHeaders,
        );
      }

      if (matchedOrphan.email_confirmed_at) {
        return jsonResponse(
          {
            error: "This email is already registered and confirmed in Supabase Auth. Please use a different email or edit the existing user.",
            code: "EMAIL_EXISTS",
          },
          409,
          corsHeaders,
        );
      }

      const { error: updateOrphanErr } = await adminClient.auth.admin.updateUserById(matchedOrphan.id, {
        password,
        email_confirm: true,
        user_metadata: {
          full_name: fullName,
          phone,
        },
        app_metadata: {
          role,
          role_name: roleLabel,
        },
      });

      if (updateOrphanErr) {
        return jsonResponse(
          { error: `Failed to activate existing unconfirmed Auth account: ${updateOrphanErr.message}`, code: "ORPHAN_ACTIVATE_FAILED" },
          400,
          corsHeaders,
        );
      }

      targetUserId = matchedOrphan.id;
      createdNewAuthUser = false;
    } else if (createdData?.user?.id) {
      targetUserId = createdData.user.id;
      createdNewAuthUser = true;
    } else {
      return jsonResponse(
        { error: "Auth user creation returned no user ID.", code: "AUTH_CREATE_FAILED" },
        500,
        corsHeaders,
      );
    }

    // 6. Insert linked row into public.users atomically (rollback newly created Auth user on DB failure)
    const nowIso = new Date().toISOString();
    const { data: insertedUser, error: insertErr } = await adminClient
      .from("users")
      .insert({
        id: targetUserId,
        auth_user_id: targetUserId,
        email,
        full_name: fullName,
        phone,
        role_name: roleLabel,
        is_active: isActive,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select("id, auth_user_id, email, full_name, phone, role_name, territory_id, is_active, created_at, updated_at")
      .single();

    if (insertErr) {
      if (createdNewAuthUser && targetUserId) {
        try {
          await adminClient.auth.admin.deleteUser(targetUserId);
        } catch {
          // Best-effort rollback
        }
      }
      return jsonResponse(
        { error: `Failed to save ERP user profile: ${insertErr.message}`, code: insertErr.code || "DB_INSERT_FAILED" },
        500,
        corsHeaders,
      );
    }

    return jsonResponse(
      {
        success: true,
        recoveredOrphan: !createdNewAuthUser,
        user: {
          ...insertedUser,
          role,
        },
      },
      201,
      corsHeaders,
    );
  } catch (err: any) {
    return jsonResponse(
      { error: err?.message || "Unexpected server error while creating ERP user.", code: "INTERNAL_ERROR" },
      500,
      corsHeaders,
    );
  }
});
