import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

type CanonicalRole =
  | "super_admin"
  | "admin"
  | "sales_manager"
  | "accountant"
  | "distributor"
  | "sales_officer";

type ActionType = "create" | "update" | "delete";

const PERMANENT_BAN_DURATION = "876000h"; // ~100 years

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

function isValidUuid(str: unknown): str is string {
  return (
    typeof str === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str.trim())
  );
}

/**
 * [AUTH-07] Normalizes Unicode text, strips control / zero-width characters, collapses whitespace.
 */
function sanitizeText(raw: unknown, maxLen = 160): string {
  return String(raw ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function convertBengaliDigits(input: string): string {
  return input.replace(/[০-৯]/g, (ch) => String(ch.charCodeAt(0) - 0x09e6));
}

/**
 * Normalizes Bangladeshi mobile numbers (`017XXXXXXXX`, `88017XXXXXXXX`, `+88017XXXXXXXX`,
 * `0088017XXXXXXXX`, spaces/dashes, Bengali digits) to canonical 11-digit `01XXXXXXXXX`,
 * matching `public.normalize_bd_phone(text)` identically.
 */
function sanitizePhone(raw: unknown): string | null {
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

  const fallback = cleaned.startsWith("+") ? `+${digits}` : digits;
  return fallback.slice(0, 40) || null;
}

/**
 * Prevents assigning the same normalized phone number to two different active ERP users
 * so phone-based login always resolves unambiguously.
 */
async function findActiveUserWithPhone(
  client: ReturnType<typeof createClient>,
  normalizedPhone: string | null,
  excludeUserId?: string,
): Promise<{ id: string; full_name?: string | null; email?: string | null } | null> {
  if (!normalizedPhone) return null;
  let query = client
    .from("users")
    .select("id, full_name, email, phone, is_active")
    .not("phone", "is", null);

  if (excludeUserId) {
    query = query.neq("id", excludeUserId);
  }

  const { data } = await query;
  if (!Array.isArray(data)) return null;

  for (const row of data as any[]) {
    if (row?.is_active === false) continue;
    const rowNorm = sanitizePhone(row?.phone);
    if (rowNorm && rowNorm === normalizedPhone) {
      return { id: row.id, full_name: row.full_name, email: row.email };
    }
  }
  return null;
}

/**
 * [AUTH-03] Enforces minimum password strength (8+ chars, at least one letter and one digit).
 */
function validatePasswordStrength(password: string): string | null {
  if (password.length < 8 || password.length > 256) {
    return "Password must be at least 8 characters long.";
  }
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return "Password must include at least one letter and one number.";
  }
  return null;
}

/**
 * [AUTH-08] Counts active Super Admin accounts other than `excludeUserId`.
 */
async function countOtherActiveSuperAdmins(
  client: ReturnType<typeof createClient>,
  excludeUserId: string,
): Promise<number> {
  const { data } = await client
    .from("users")
    .select("id, role_name, is_active")
    .neq("id", excludeUserId);
  if (!Array.isArray(data)) return 0;
  return data.filter(
    (u: any) =>
      u?.is_active !== false &&
      normalizeRole(u?.role_name).role === "super_admin",
  ).length;
}

async function findAuthUserByIdOrEmail(
  adminClient: ReturnType<typeof createClient>,
  candidateIds: Array<string | null | undefined>,
  email?: string | null,
): Promise<{ id: string; email?: string; email_confirmed_at?: string | null; app_metadata?: Record<string, any>; user_metadata?: Record<string, any> } | null> {
  const tried = new Set<string>();
  for (const cid of candidateIds) {
    const cleanId = String(cid || "").trim();
    if (!isValidUuid(cleanId) || tried.has(cleanId)) continue;
    tried.add(cleanId);
    const { data, error } = await adminClient.auth.admin.getUserById(cleanId);
    if (!error && data?.user?.id) {
      return data.user as any;
    }
  }

  const targetEmail = String(email || "").trim().toLowerCase();
  if (!targetEmail) return null;

  for (let page = 1; page <= 10; page++) {
    const { data: pageData, error: listErr } = await adminClient.auth.admin.listUsers({
      page,
      perPage: 200,
    });
    if (listErr || !pageData?.users?.length) break;
    const found = pageData.users.find((u) => (u.email || "").trim().toLowerCase() === targetEmail);
    if (found) return found as any;
    if (pageData.users.length < 200) break;
  }

  return null;
}

async function revokeUserSessionsServerSide(
  adminClient: ReturnType<typeof createClient>,
  authUserId: string | null | undefined,
): Promise<boolean> {
  if (!isValidUuid(authUserId)) return false;
  try {
    const { error } = await adminClient.rpc("admin_revoke_user_sessions", {
      p_auth_user_id: authUserId,
    });
    return !error;
  } catch {
    return false;
  }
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

    // 2. Authorize strictly from public.users (never user_metadata; exact email equality)
    let callerProfile: { id: string; auth_user_id?: string | null; full_name?: string | null; role_name: string | null; is_active: boolean | null } | null = null;
    const { data: byIdOrAuth } = await adminClient
      .from("users")
      .select("id, auth_user_id, full_name, role_name, is_active")
      .or(`id.eq.${caller.id},auth_user_id.eq.${caller.id}`)
      .limit(1)
      .maybeSingle();

    if (byIdOrAuth) {
      callerProfile = byIdOrAuth;
    } else if (callerEmail) {
      const { data: byEmail } = await adminClient
        .from("users")
        .select("id, auth_user_id, full_name, role_name, is_active")
        .eq("email", callerEmail)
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
        { error: "Only active Super Admin or Admin users can manage ERP accounts.", code: "FORBIDDEN" },
        403,
        corsHeaders,
      );
    }

    // [AUTH-09] Request-scoped service client propagating the verified caller's UUID to DB audit triggers
    const auditedAdminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: {
        headers: {
          "x-audit-actor-id": callerProfile.id,
        },
      },
    });

    // 3. Parse & route request action (`create` | `update` | `delete`, defaulting to `create`)
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return jsonResponse({ error: "Invalid JSON payload.", code: "INVALID_PAYLOAD" }, 400, corsHeaders);
    }

    const rawAction = String((body as any).action || "create").trim().toLowerCase();
    const action: ActionType =
      rawAction === "update" || rawAction === "delete" ? rawAction : "create";

    // =========================================================================
    // ACTION: UPDATE USER (Atomically updates public.users + auth.users + revokes sessions)
    // =========================================================================
    if (action === "update") {
      const targetUserId = String((body as any).userId || (body as any).id || "").trim();
      const hintedAuthUserId = String((body as any).authUserId || (body as any).auth_user_id || "").trim();
      const fullName = sanitizeText((body as any).fullName || (body as any).full_name, 160);
      const requestedEmail = sanitizeText((body as any).email, 254).toLowerCase();
      const phone = sanitizePhone((body as any).phone);
      const newPassword = String((body as any).newPassword || (body as any).password || "").trim();
      const requestedIsActive = (body as any).is_active !== false;
      const requestedRoleNorm = normalizeRole((body as any).role || (body as any).role_name);

      if (!isValidUuid(targetUserId)) {
        return jsonResponse(
          { error: "Valid target userId is required.", code: "INVALID_USER_ID", actionHandled: true },
          400,
          corsHeaders,
        );
      }
      if (!fullName || fullName.length > 160) {
        return jsonResponse(
          { error: "Please provide a valid Full Name (1-160 characters).", code: "INVALID_NAME", actionHandled: true },
          400,
          corsHeaders,
        );
      }
      if (requestedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requestedEmail)) {
        return jsonResponse(
          { error: "Please provide a valid email address.", code: "INVALID_EMAIL", actionHandled: true },
          400,
          corsHeaders,
        );
      }
      if (newPassword) {
        const pwErr = validatePasswordStrength(newPassword);
        if (pwErr) {
          return jsonResponse(
            { error: pwErr, code: "INVALID_PASSWORD", actionHandled: true },
            400,
            corsHeaders,
          );
        }
      }

      const { data: targetRow, error: targetFetchErr } = await adminClient
        .from("users")
        .select("id, auth_user_id, email, full_name, phone, role_name, territory_id, is_active, created_at, updated_at")
        .eq("id", targetUserId)
        .maybeSingle();

      if (targetFetchErr || !targetRow) {
        return jsonResponse(
          { error: "Target user profile was not found in the ERP directory.", code: "USER_NOT_FOUND", actionHandled: true },
          404,
          corsHeaders,
        );
      }

      const currentEmail = String(targetRow.email || "").trim().toLowerCase();
      const isSelf =
        targetRow.id === callerProfile.id ||
        targetRow.id === caller.id ||
        (Boolean(targetRow.auth_user_id) && targetRow.auth_user_id === caller.id) ||
        (Boolean(currentEmail) && currentEmail === callerEmail);

      // [AUTH-08] Explicit guard against self-demotion, self-deactivation, and removing last active Super Admin
      const prevRoleNorm = normalizeRole(targetRow.role_name);
      if (isSelf && (requestedRoleNorm.role !== prevRoleNorm.role || !requestedIsActive)) {
        return jsonResponse(
          {
            error: "Safety Guard: You cannot demote or deactivate your own active account.",
            code: "SELF_DEMOTE_BLOCKED",
            actionHandled: true,
          },
          400,
          corsHeaders,
        );
      }

      const finalRole = isSelf ? prevRoleNorm : requestedRoleNorm;
      const finalIsActive = isSelf ? true : requestedIsActive;
      const wasActiveSuperAdmin = targetRow.is_active !== false && prevRoleNorm.role === "super_admin";
      const staysActiveSuperAdmin = finalIsActive && finalRole.role === "super_admin";
      if (wasActiveSuperAdmin && !staysActiveSuperAdmin) {
        const remainingSuperAdmins = await countOtherActiveSuperAdmins(adminClient, targetRow.id);
        if (remainingSuperAdmins < 1) {
          return jsonResponse(
            {
              error: "Safety Guard: Cannot demote or deactivate the last active Super Admin account.",
              code: "LAST_SUPER_ADMIN_PROTECTED",
              actionHandled: true,
            },
            400,
            corsHeaders,
          );
        }
      }

      const effectiveEmail = requestedEmail || currentEmail;
      const emailChanged = Boolean(effectiveEmail && effectiveEmail !== currentEmail);
      const passwordChanged = Boolean(newPassword.length >= 8);
      const roleChanged = prevRoleNorm.role !== finalRole.role || prevRoleNorm.role_name !== finalRole.role_name;
      const deactivatedNow = targetRow.is_active !== false && !finalIsActive;

      if (emailChanged) {
        const { data: emailOwner } = await adminClient
          .from("users")
          .select("id")
          .eq("email", effectiveEmail)
          .neq("id", targetRow.id)
          .limit(1)
          .maybeSingle();
        if (emailOwner) {
          return jsonResponse(
            { error: "Another ERP user is already using this email address.", code: "EMAIL_EXISTS", actionHandled: true },
            409,
            corsHeaders,
          );
        }
      }

      if (phone && finalIsActive) {
        const phoneOwner = await findActiveUserWithPhone(adminClient, phone, targetRow.id);
        if (phoneOwner) {
          return jsonResponse(
            {
              error: "Another active ERP user is already registered with this phone number.",
              code: "PHONE_EXISTS",
              actionHandled: true,
            },
            409,
            corsHeaders,
          );
        }
      }

      // Resolve target auth.users account
      const authUser = await findAuthUserByIdOrEmail(
        adminClient,
        [targetRow.auth_user_id, hintedAuthUserId, targetRow.id],
        currentEmail,
      );

      let credentialsUpdated = false;
      let sessionsRevoked = false;
      let prevAuthSnapshot: {
        email?: string;
        app_metadata?: Record<string, any>;
        user_metadata?: Record<string, any>;
        wasActive: boolean;
      } | null = null;

      if (authUser?.id) {
        prevAuthSnapshot = {
          email: authUser.email,
          app_metadata: authUser.app_metadata,
          user_metadata: authUser.user_metadata,
          wasActive: targetRow.is_active !== false,
        };

        const authUpdatePayload: Record<string, any> = {
          app_metadata: {
            ...(authUser.app_metadata || {}),
            role: finalIsActive ? finalRole.role : "revoked",
            role_name: finalIsActive ? finalRole.role_name : "Revoked",
            is_active: finalIsActive,
          },
          user_metadata: {
            ...(authUser.user_metadata || {}),
            full_name: fullName,
            phone,
            role_name: finalRole.role_name,
          },
          ban_duration: finalIsActive ? "none" : PERMANENT_BAN_DURATION,
        };

        if (emailChanged) {
          authUpdatePayload.email = effectiveEmail;
          authUpdatePayload.email_confirm = true;
        }
        if (passwordChanged) {
          authUpdatePayload.password = newPassword;
        }

        const { error: authUpdErr } = await adminClient.auth.admin.updateUserById(
          authUser.id,
          authUpdatePayload,
        );

        if (authUpdErr) {
          return jsonResponse(
            {
              error: `Failed to sync Auth account changes: ${authUpdErr.message}`,
              code: "AUTH_UPDATE_FAILED",
              actionHandled: true,
            },
            400,
            corsHeaders,
          );
        }

        credentialsUpdated = emailChanged || passwordChanged;

        // Revoke active sessions immediately on deactivation, role change, email change, or password reset (for non-self)
        if (!isSelf && (deactivatedNow || !finalIsActive || roleChanged || passwordChanged || emailChanged)) {
          sessionsRevoked = await revokeUserSessionsServerSide(adminClient, authUser.id);
        }
      }

      const nowIso = new Date().toISOString();
      const { data: updatedUser, error: dbUpdErr } = await auditedAdminClient
        .from("users")
        .update({
          full_name: fullName,
          email: effectiveEmail,
          phone,
          role_name: finalRole.role_name,
          is_active: finalIsActive,
          auth_user_id: authUser?.id || targetRow.auth_user_id || null,
          updated_at: nowIso,
        })
        .eq("id", targetRow.id)
        .select("id, auth_user_id, email, full_name, phone, role_name, territory_id, is_active, created_at, updated_at")
        .single();

      if (dbUpdErr || !updatedUser) {
        // Best-effort rollback of auth.users state if public.users update failed
        if (authUser?.id && prevAuthSnapshot) {
          try {
            await adminClient.auth.admin.updateUserById(authUser.id, {
              email: prevAuthSnapshot.email,
              app_metadata: prevAuthSnapshot.app_metadata,
              user_metadata: prevAuthSnapshot.user_metadata,
              ban_duration: prevAuthSnapshot.wasActive ? "none" : PERMANENT_BAN_DURATION,
            });
          } catch {
            // Best-effort rollback
          }
        }
        const isPhoneConflict =
          dbUpdErr?.code === "23505" &&
          String(dbUpdErr?.message || "").toLowerCase().includes("phone");
        return jsonResponse(
          {
            error: isPhoneConflict
              ? "Another active ERP user is already registered with this phone number."
              : `Failed to update ERP user profile: ${dbUpdErr?.message || "Unknown DB error"}`,
            code: isPhoneConflict ? "PHONE_EXISTS" : (dbUpdErr?.code || "DB_UPDATE_FAILED"),
            actionHandled: true,
          },
          isPhoneConflict ? 409 : 500,
          corsHeaders,
        );
      }

      return jsonResponse(
        {
          success: true,
          actionHandled: true,
          credentialsUpdated,
          sessionsRevoked,
          authSynced: Boolean(authUser?.id),
          user: {
            ...updatedUser,
            role: finalRole.role,
          },
        },
        200,
        corsHeaders,
      );
    }

    // =========================================================================
    // ACTION: DELETE USER (Hard-delete or deactivate + delete/ban auth.users + revoke sessions)
    // =========================================================================
    if (action === "delete") {
      const targetUserId = String((body as any).userId || (body as any).id || "").trim();
      const hintedAuthUserId = String((body as any).authUserId || (body as any).auth_user_id || "").trim();
      const hintedEmail = String((body as any).email || "").trim().toLowerCase();

      if (!isValidUuid(targetUserId)) {
        return jsonResponse(
          { error: "Valid target userId is required.", code: "INVALID_USER_ID", actionHandled: true },
          400,
          corsHeaders,
        );
      }

      const { data: targetRow } = await adminClient
        .from("users")
        .select("id, auth_user_id, email, full_name, role_name, is_active")
        .eq("id", targetUserId)
        .maybeSingle();

      const targetEmail = String(targetRow?.email || hintedEmail || "").trim().toLowerCase();
      const isSelf =
        targetUserId === callerProfile.id ||
        targetUserId === caller.id ||
        (Boolean(targetRow?.auth_user_id) && targetRow?.auth_user_id === caller.id) ||
        (Boolean(targetEmail) && targetEmail === callerEmail);

      if (isSelf) {
        return jsonResponse(
          { error: "Safety Guard: You cannot delete your own active Super Admin account.", code: "SELF_DELETE_BLOCKED", actionHandled: true },
          400,
          corsHeaders,
        );
      }

      // [AUTH-08] Prevent deleting or deactivating the last active Super Admin
      if (targetRow && targetRow.is_active !== false && normalizeRole(targetRow.role_name).role === "super_admin") {
        const remainingSuperAdmins = await countOtherActiveSuperAdmins(adminClient, targetRow.id);
        if (remainingSuperAdmins < 1) {
          return jsonResponse(
            {
              error: "Safety Guard: Cannot delete or deactivate the last active Super Admin account.",
              code: "LAST_SUPER_ADMIN_PROTECTED",
              actionHandled: true,
            },
            400,
            corsHeaders,
          );
        }
      }

      const authUser = await findAuthUserByIdOrEmail(
        adminClient,
        [targetRow?.auth_user_id, hintedAuthUserId, targetUserId],
        targetEmail,
      );

      let mode: "deleted" | "deactivated" = "deleted";
      let authDeleted = false;
      let authBanned = false;
      let sessionsRevoked = false;

      // 1. Attempt hard delete of `public.users` row first (via auditedAdminClient for actor attribution)
      if (targetRow) {
        const { data: deletedRows, error: delErr } = await auditedAdminClient
          .from("users")
          .delete()
          .eq("id", targetRow.id)
          .select("id");

        if (delErr || !Array.isArray(deletedRows) || deletedRows.length === 0) {
          // Foreign-key references exist — deactivate atomically so login & RLS are blocked
          const { data: deactRows, error: deactErr } = await auditedAdminClient
            .from("users")
            .update({ is_active: false, updated_at: new Date().toISOString() })
            .eq("id", targetRow.id)
            .select("id");

          if (deactErr || !Array.isArray(deactRows) || deactRows.length === 0) {
            return jsonResponse(
              {
                error: delErr?.message || deactErr?.message || "Failed to delete or deactivate target user.",
                code: "DB_DELETE_FAILED",
                actionHandled: true,
              },
              500,
              corsHeaders,
            );
          }
          mode = "deactivated";
        }
      }

      // 2. Atomically revoke sessions and delete/ban `auth.users` so user can NEVER log in or resurrect
      if (authUser?.id) {
        sessionsRevoked = await revokeUserSessionsServerSide(adminClient, authUser.id);

        if (mode === "deleted") {
          const { error: authDelErr } = await adminClient.auth.admin.deleteUser(authUser.id);
          if (!authDelErr) {
            authDeleted = true;
          } else {
            // Fallback if auth.users row is referenced externally: permanently ban + clear app_metadata.role
            const { error: banErr } = await adminClient.auth.admin.updateUserById(authUser.id, {
              ban_duration: PERMANENT_BAN_DURATION,
              app_metadata: {
                ...(authUser.app_metadata || {}),
                role: "revoked",
                role_name: "Revoked",
                is_active: false,
                revoked: true,
              },
            });
            authBanned = !banErr;
            if (banErr) {
              return jsonResponse(
                {
                  error: `ERP profile removed, but failed to revoke Supabase Auth login: ${banErr.message}`,
                  code: "AUTH_REVOKE_FAILED",
                  actionHandled: true,
                },
                500,
                corsHeaders,
              );
            }
          }
        } else {
          // Deactivated in public.users — permanently ban & scrub privileged role in auth.users
          const { error: banErr } = await adminClient.auth.admin.updateUserById(authUser.id, {
            ban_duration: PERMANENT_BAN_DURATION,
            app_metadata: {
              ...(authUser.app_metadata || {}),
              role: "revoked",
              role_name: "Revoked",
              is_active: false,
              revoked: true,
            },
          });
          authBanned = !banErr;
          if (banErr) {
            return jsonResponse(
              {
                error: `ERP profile deactivated, but failed to ban Supabase Auth account: ${banErr.message}`,
                code: "AUTH_BAN_FAILED",
                actionHandled: true,
              },
              500,
              corsHeaders,
            );
          }
        }
      }

      return jsonResponse(
        {
          success: true,
          actionHandled: true,
          mode,
          authDeleted,
          authBanned,
          sessionsRevoked,
        },
        200,
        corsHeaders,
      );
    }

    // =========================================================================
    // ACTION: CREATE USER (Default)
    // =========================================================================
    const fullName = sanitizeText((body as any).fullName, 160);
    const email = sanitizeText((body as any).email, 254).toLowerCase();
    const phone = sanitizePhone((body as any).phone);
    const password = String((body as any).password || "").trim();
    const isActive = (body as any).is_active !== false;
    const { role, role_name: roleLabel } = normalizeRole((body as any).role);

    if (!fullName || fullName.length > 160) {
      return jsonResponse({ error: "Please provide a valid Full Name (1-160 characters).", code: "INVALID_NAME" }, 400, corsHeaders);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return jsonResponse({ error: "Please provide a valid email address.", code: "INVALID_EMAIL" }, 400, corsHeaders);
    }
    const pwErr = validatePasswordStrength(password);
    if (pwErr) {
      return jsonResponse({ error: pwErr, code: "INVALID_PASSWORD" }, 400, corsHeaders);
    }

    // 4. Reject if email already exists in public.users (exact lowercase equality)
    const { data: existingErpUser } = await adminClient
      .from("users")
      .select("id")
      .eq("email", email)
      .limit(1)
      .maybeSingle();

    if (existingErpUser) {
      return jsonResponse(
        { error: "A user with this email address already exists in the ERP.", code: "EMAIL_EXISTS" },
        409,
        corsHeaders,
      );
    }

    if (phone && isActive) {
      const phoneOwner = await findActiveUserWithPhone(adminClient, phone);
      if (phoneOwner) {
        return jsonResponse(
          {
            error: "Another active ERP user is already registered with this phone number.",
            code: "PHONE_EXISTS",
          },
          409,
          corsHeaders,
        );
      }
    }

    // 5. Create Auth user via Admin API (email_confirm: true sends ZERO confirmation emails)
    let targetUserId: string | null = null;
    let createdNewAuthUser = false;

    const { data: createdData, error: createErr } = await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      ban_duration: isActive ? "none" : PERMANENT_BAN_DURATION,
      user_metadata: {
        full_name: fullName,
        phone,
      },
      app_metadata: {
        role: isActive ? role : "revoked",
        role_name: isActive ? roleLabel : "Revoked",
        is_active: isActive,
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
      const matchedOrphan = await findAuthUserByIdOrEmail(adminClient, [], email);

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
        ban_duration: isActive ? "none" : PERMANENT_BAN_DURATION,
        user_metadata: {
          full_name: fullName,
          phone,
        },
        app_metadata: {
          role: isActive ? role : "revoked",
          role_name: isActive ? roleLabel : "Revoked",
          is_active: isActive,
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
    const { data: insertedUser, error: insertErr } = await auditedAdminClient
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
      const isPhoneConflict =
        insertErr?.code === "23505" &&
        String(insertErr?.message || "").toLowerCase().includes("phone");
      return jsonResponse(
        {
          error: isPhoneConflict
            ? "Another active ERP user is already registered with this phone number."
            : `Failed to save ERP user profile: ${insertErr.message}`,
          code: isPhoneConflict ? "PHONE_EXISTS" : (insertErr.code || "DB_INSERT_FAILED"),
        },
        isPhoneConflict ? 409 : 500,
        corsHeaders,
      );
    }

    return jsonResponse(
      {
        success: true,
        actionHandled: true,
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
      { error: err?.message || "Unexpected server error while managing ERP user.", code: "INTERNAL_ERROR" },
      500,
      corsHeaders,
    );
  }
});
