import { supabase, createSecondaryAuthClient } from "@/lib/supabase";
import { withQueryTimeout } from "@/lib/supabaseQuery";
import { sanitizeUserPayload, executeWithSchemaResilience } from "@/lib/payloadSanitizer";
import { normalizePhoneNumber } from "@/lib/phone";
import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  getDeletedIds,
  saveDeletedId,
  removeDeletedId,
  broadcastCrossTabSync,
  isRemoteAuthoritative,
  isPendingOfflineRecord,
} from "@/utils/localStore";
import { TTL } from "@/lib/storageManager";

export type SystemRole =
  | "super_admin"
  | "admin"
  | "sales_manager"
  | "accountant"
  | "distributor"
  | "sales_officer";

/**
 * Normalizes any raw role or role_name into canonical SystemRole + display label
 * without ever silently demoting Sales Manager, Accountant, Distributor, or Admin roles (CRUD-06).
 */
export function normalizeSystemRole(raw?: string | null): { role: SystemRole; role_name: string } {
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

export interface ManagedUser {
  id: string;
  auth_user_id?: string | null;
  email: string;
  full_name: string;
  phone?: string | null;
  role: SystemRole | string;
  role_name?: string;
  territory_id?: string | null;
  is_active?: boolean;
  created_at: string;
  updated_at?: string;
  employee_id?: string;
  employee_code?: string;
  _unsynced?: boolean;
  is_offline?: boolean;
  _modifiedAt?: number;
}

export interface StoredAuthCredential {
  id: string;
  email: string;
  password?: string;
  full_name: string;
  role: SystemRole | string;
  role_name: string;
  is_active: boolean;
  updated_at: string;
}

/**
 * Synchronous FIPS 180-4 compliant SHA-256 implementation.
 */
export function sha256Sync(message: string): string {
  function rightRotate(value: number, amount: number) {
    return (value >>> amount) | (value << (32 - amount));
  }

  const k = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  const hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];

  const utf8: number[] = [];
  for (let idx = 0; idx < message.length; idx++) {
    let charcode = message.charCodeAt(idx);
    if (charcode < 0x80) utf8.push(charcode);
    else if (charcode < 0x800) {
      utf8.push(0xc0 | (charcode >> 6), 0x80 | (charcode & 0x3f));
    } else if (charcode < 0xd800 || charcode >= 0xe000) {
      utf8.push(0xe0 | (charcode >> 12), 0x80 | ((charcode >> 6) & 0x3f), 0x80 | (charcode & 0x3f));
    } else {
      idx++;
      charcode = 0x10000 + (((charcode & 0x3ff) << 10) | (message.charCodeAt(idx) & 0x3ff));
      utf8.push(0xf0 | (charcode >> 18), 0x80 | ((charcode >> 12) & 0x3f), 0x80 | ((charcode >> 6) & 0x3f), 0x80 | (charcode & 0x3f));
    }
  }

  const bitLength = utf8.length * 8;
  utf8.push(0x80);
  while ((utf8.length % 64) !== 56) {
    utf8.push(0);
  }

  const highBits = Math.floor(bitLength / 0x100000000);
  const lowBits = bitLength >>> 0;
  utf8.push(
    (highBits >>> 24) & 0xff, (highBits >>> 16) & 0xff, (highBits >>> 8) & 0xff, highBits & 0xff,
    (lowBits >>> 24) & 0xff, (lowBits >>> 16) & 0xff, (lowBits >>> 8) & 0xff, lowBits & 0xff
  );

  for (let b = 0; b < utf8.length; b += 64) {
    const w = new Array(64);
    for (let t = 0; t < 16; t++) {
      w[t] = (utf8[b + t * 4] << 24) | (utf8[b + t * 4 + 1] << 16) | (utf8[b + t * 4 + 2] << 8) | (utf8[b + t * 4 + 3]);
    }
    for (let t = 16; t < 64; t++) {
      const s0 = rightRotate(w[t - 15], 7) ^ rightRotate(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rightRotate(w[t - 2], 17) ^ rightRotate(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (((w[t - 16] + s0) >>> 0) + ((w[t - 7] + s1) >>> 0)) >>> 0;
    }

    let a = hash[0], b_val = hash[1], c = hash[2], d = hash[3];
    let e = hash[4], f = hash[5], g = hash[6], h = hash[7];

    for (let t = 0; t < 64; t++) {
      const S1 = rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25);
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + k[t] + w[t]) >>> 0;
      const S0 = rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22);
      const maj = (a & b_val) ^ (a & c) ^ (b_val & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b_val;
      b_val = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b_val) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }

  let result = "";
  for (let i = 0; i < 8; i++) {
    result += ("00000000" + hash[i].toString(16)).slice(-8);
  }
  return result;
}

/**
 * Generates a random cryptographic salt.
 */
export function generateSalt(length = 16): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  let s = "";
  while (s.length < length * 2) {
    s += Math.random().toString(16).slice(2);
  }
  return s.slice(0, length * 2);
}

const HASH_PREFIX = "$s256$";
const DEFAULT_ITERATIONS = 1000;

/**
 * Checks whether a password string is already securely hashed.
 */
export function isHashedPassword(value?: string | null): boolean {
  if (!value || typeof value !== "string") return false;
  return value.startsWith(HASH_PREFIX);
}

/**
 * Creates a salted, iterated SHA-256 hash string for password storage.
 * Format: $s256$i=1000$salt$hash
 */
export function hashPassword(password: string, salt = generateSalt(8), iterations = DEFAULT_ITERATIONS): string {
  const cleanPassword = (password || "").trim();
  let h = sha256Sync(cleanPassword + salt);
  for (let i = 1; i < iterations; i++) {
    h = sha256Sync(h + salt);
  }
  return `${HASH_PREFIX}i=${iterations}$${salt}$${h}`;
}

/**
 * Performs timing-safe constant-time string comparison.
 */
function constantTimeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Verifies a candidate plain password against a stored hash (or legacy plaintext).
 */
export function verifyPassword(password: string, storedHashOrPlain: string): boolean {
  if (!password || !storedHashOrPlain) return false;
  const cleanCandidate = password.trim();

  if (isHashedPassword(storedHashOrPlain)) {
    // Expected format: $s256$i=1000$salt$hash
    const parts = storedHashOrPlain.split("$");
    if (parts.length >= 5) {
      const iterPart = parts[2]; // "i=1000"
      const salt = parts[3];
      const expectedHash = parts[4];
      const iterations = parseInt(iterPart.replace("i=", ""), 10) || DEFAULT_ITERATIONS;

      let candidateHash = sha256Sync(cleanCandidate + salt);
      for (let i = 1; i < iterations; i++) {
        candidateHash = sha256Sync(candidateHash + salt);
      }
      return constantTimeCompare(candidateHash, expectedHash);
    }
  }

  // Fallback for legacy plaintext (during one-time migration)
  return cleanCandidate === storedHashOrPlain.trim();
}

/**
 * Sanitizes a user profile object by stripping out any sensitive password fields.
 */
export function sanitizeManagedUser<T extends Record<string, any>>(user: T): Omit<T, "password"> {
  if (!user || typeof user !== "object") return user;
  const clone = { ...user };
  delete (clone as any).password;
  return clone;
}

/**
 * Generates a valid cryptographically secure UUID (v4).
 * Uses crypto.randomUUID() when available, with RFC4122 v4 compliant fallback.
 */
export function generateUUID(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Checks whether an ID string is a legacy placeholder or dummy zeroed ID.
 * Note: Preserves valid non-nil PostgreSQL UUIDs such as 00000000-0000-0000-0000-000000000001
 * and 00000000-0000-0000-0000-000000000002 which are the seeded primary keys in public.users.
 */
export function isPlaceholderUUID(id?: string | null): boolean {
  if (!id || typeof id !== "string") return true;
  const clean = id.trim().toLowerCase();
  return (
    clean === "00000000-0000-0000-0000-000000000000" ||
    /^0+$/.test(clean.replace(/-/g, "")) ||
    clean.startsWith("dummy-") ||
    clean.startsWith("temp-") ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clean)
  );
}

// Valid RFC4122 v4 UUIDs for baseline system accounts (replaces legacy dummy 00000000... IDs)
export const DEMO_USER_IDS = {
  admin: "e2b1c0a9-3d4e-4f5a-8b6c-7d8e9f0a1b2c",
  officer: "f3c2d1b0-4e5f-4a6b-9c7d-8e9f0a1b2c3d",
} as const;

/**
 * Normalizes user ID if it is a legacy placeholder dummy ID.
 */
export function normalizeUserId(id?: string | null, _email?: string | null): string {
  if (!id || isPlaceholderUUID(id)) {
    return generateUUID();
  }
  return id;
}

/**
 * Seamlessly migrates foreign references (orders, collections, credentials) when an ID is upgraded.
 */
export function migrateUserReferences(oldId: string, newId: string): void {
  if (!oldId || !newId || oldId === newId) return;

  // 1. Migrate Auth Credentials
  try {
    const creds = getLocalData<StoredAuthCredential[]>(STORAGE_KEYS.AUTH_CREDENTIALS, []);
    if (Array.isArray(creds) && creds.length > 0) {
      let changed = false;
      const updatedCreds = creds.map((c) => {
        if (c.id === oldId) {
          changed = true;
          return { ...c, id: newId };
        }
        return c;
      });
      if (changed) {
        setLocalData(STORAGE_KEYS.AUTH_CREDENTIALS, updatedCreds, TTL.PERMANENT);
      }
    }
  } catch (e) {
    console.warn("Notice migrating credentials user reference:", e);
  }

  // 2. Migrate Orders
  try {
    const orders = getLocalData<any>(STORAGE_KEYS.ORDERS, []);
    if (Array.isArray(orders) && orders.length > 0) {
      let changed = false;
      const updatedOrders = orders.map((o) => {
        if (o.sales_rep_id === oldId || o.created_by === oldId) {
          changed = true;
          return {
            ...o,
            sales_rep_id: o.sales_rep_id === oldId ? newId : o.sales_rep_id,
            created_by: o.created_by === oldId ? newId : o.created_by,
          };
        }
        return o;
      });
      if (changed) {
        setLocalData(STORAGE_KEYS.ORDERS, updatedOrders, TTL.PERMANENT);
      }
    }
  } catch (e) {
    console.warn("Notice migrating orders user reference:", e);
  }

  // 3. Migrate Collections
  try {
    const collections = getLocalData<any>(STORAGE_KEYS.COLLECTIONS, []);
    if (Array.isArray(collections) && collections.length > 0) {
      let changed = false;
      const updatedCollections = collections.map((c) => {
        if (c.collected_by === oldId) {
          changed = true;
          return {
            ...c,
            collected_by: newId,
          };
        }
        return c;
      });
      if (changed) {
        setLocalData(STORAGE_KEYS.COLLECTIONS, updatedCollections, TTL.PERMANENT);
      }
    }
  } catch (e) {
    console.warn("Notice migrating collections user reference:", e);
  }
}

/**
 * Formats a clean, professional Employee Code / ID badge (e.g. EMP-001, SO-101)
 * instead of raw or truncated UUID strings.
 */
export function getUserDisplayCode(
  user: {
    id?: string;
    email?: string;
    role?: string;
    role_name?: string;
    employee_id?: string;
    employee_code?: string;
    created_at?: string;
  },
  allUsers?: ManagedUser[]
): string {
  if (user.employee_code && String(user.employee_code).trim()) {
    return String(user.employee_code).trim();
  }
  if (user.employee_id && String(user.employee_id).trim()) {
    return String(user.employee_id).trim();
  }

  const role = (user.role || user.role_name || "").toLowerCase().replace(/[\s_-]+/g, "");
  const isSuperAdmin = role.includes("admin");

  const list = allUsers && allUsers.length > 0 ? allUsers : getStoredUsers();

  if (list && list.length > 0) {
    // Sort stably by created_at ascending, then id
    const sorted = [...list].sort((a, b) => {
      const timeA = new Date(a.created_at || 0).getTime();
      const timeB = new Date(b.created_at || 0).getTime();
      if (timeA !== timeB) return timeA - timeB;
      return (a.id || "").localeCompare(b.id || "");
    });

    if (isSuperAdmin) {
      const adminUsers = sorted.filter((u) =>
        (u.role || u.role_name || "").toLowerCase().replace(/[\s_-]+/g, "").includes("admin")
      );
      const idx = adminUsers.findIndex(
        (u) =>
          (user.id && u.id === user.id) ||
          (user.email && u.email.toLowerCase() === user.email.toLowerCase())
      );
      const num = idx >= 0 ? idx + 1 : 1;
      return `EMP-${String(num).padStart(3, "0")}`;
    } else {
      const officerUsers = sorted.filter(
        (u) => !(u.role || u.role_name || "").toLowerCase().replace(/[\s_-]+/g, "").includes("admin")
      );
      const idx = officerUsers.findIndex(
        (u) =>
          (user.id && u.id === user.id) ||
          (user.email && u.email.toLowerCase() === user.email.toLowerCase())
      );
      const num = idx >= 0 ? 101 + idx : 101;
      return `SO-${String(num).padStart(3, "0")}`;
    }
  }

  return isSuperAdmin ? "EMP-001" : "SO-101";
}

// Baseline system accounts for production
export const DEFAULT_SYSTEM_USERS: ManagedUser[] = [];

export const DEFAULT_AUTH_CREDENTIALS: StoredAuthCredential[] = [];

/**
 * Dynamic lookup helper to find a user or Sales Officer by their unique ID
 * across stored users, active officers, and baseline accounts.
 */
export function getSalesOfficerById(id: string | null | undefined): ManagedUser | null {
  if (!id || typeof id !== "string") return null;
  const cleanId = id.trim();
  const users = getStoredUsers();
  const matched = users.find((u) => String(u.id).trim() === cleanId);
  if (matched) return matched;
  // Fallback for legacy dummy ID references
  if (isPlaceholderUUID(cleanId)) {
    const officerMatch = users.find((u) => (u.role || u.role_name || "").toLowerCase().includes("officer"));
    if (officerMatch) return officerMatch;
  }
  const defaults = DEFAULT_SYSTEM_USERS.find((u) => String(u.id).trim() === cleanId);
  return defaults || null;
}

/**
 * Normalizes a raw user object into a complete ManagedUser record with guaranteed
 * id, email, full_name, role ("super_admin" | "sales_officer"), and role_name.
 */
export function normalizeManagedUserRecord(raw: any): ManagedUser | null {
  if (!raw || typeof raw !== "object") return null;
  const rawId = raw.id ? String(raw.id).trim() : "";
  const rawEmail = raw.email ? String(raw.email).trim().toLowerCase() : "";
  if (!rawId && !rawEmail) return null;

  const resolvedId = isPlaceholderUUID(rawId) ? normalizeUserId(rawId, rawEmail) : rawId;
  const { role: normalizedRole, role_name: normalizedRoleName } = normalizeSystemRole(
    raw.role_name || raw.roleName || raw.role,
  );

  const fullName =
    String(raw.full_name || raw.fullName || raw.name || "").trim() ||
    (rawEmail ? rawEmail.split("@")[0] : "User");

  const normalizedPhone =
    raw.phone !== undefined && raw.phone !== null
      ? normalizePhoneNumber(raw.phone) || null
      : null;

  const cleaned = sanitizeManagedUser({
    ...raw,
    id: resolvedId,
    email: rawEmail,
    full_name: fullName,
    phone: normalizedPhone,
    role: normalizedRole,
    role_name: normalizedRoleName,
    is_active: raw.is_active !== false,
    created_at: raw.created_at || new Date().toISOString(),
    updated_at: raw.updated_at || raw.created_at || new Date().toISOString(),
  }) as ManagedUser;

  return cleaned;
}

/**
 * Checks whether another active ERP user already owns the given normalized phone number.
 */
export function findConflictingActiveUserByPhone(
  rawPhone: string | null | undefined,
  excludeUserId?: string | null,
  usersList?: ManagedUser[],
): ManagedUser | undefined {
  const norm = normalizePhoneNumber(rawPhone);
  if (!norm) return undefined;
  const list = usersList && usersList.length > 0 ? usersList : getStoredUsers();
  const exclude = excludeUserId ? String(excludeUserId).trim() : "";
  return list.find((u) => {
    if (!u || u.is_active === false) return false;
    if (exclude && String(u.id).trim() === exclude) return false;
    const uNorm = normalizePhoneNumber(u.phone);
    return Boolean(uNorm && uNorm === norm);
  });
}

/**
 * Returns current locally stored users, filtering out any deleted/tombstoned IDs or emails,
 * deduplicating by both ID and email, and normalizing fields for zero-error rendering.
 */
export function getStoredUsers(): ManagedUser[] {
  const deleted = getDeletedIds(STORAGE_KEYS.DELETED_USERS);
  const cached = getLocalData<ManagedUser[]>(STORAGE_KEYS.USERS, []);

  let hasReplacements = false;
  if (Array.isArray(cached) && cached.length > 0) {
    const byId = new Map<string, ManagedUser>();
    const emailToId = new Map<string, string>();

    for (const raw of cached) {
      if (!raw || typeof raw !== "object") continue;
      const rawId = raw.id ? String(raw.id).trim() : "";
      const rawEmail = raw.email ? String(raw.email).trim().toLowerCase() : "";
      if ((rawId && (deleted.has(rawId) || deleted.has(rawId.toLowerCase()))) || (rawEmail && deleted.has(rawEmail))) {
        continue;
      }

      if (isPlaceholderUUID(rawId)) {
        hasReplacements = true;
      }

      const normalized = normalizeManagedUserRecord(raw);
      if (!normalized) continue;

      if (rawId && normalized.id !== rawId) {
        migrateUserReferences(rawId, normalized.id);
      }

      if (!raw.role || !raw.role_name || !raw.full_name) {
        hasReplacements = true;
      }

      // Deduplicate by email and ID
      if (normalized.email && emailToId.has(normalized.email)) {
        hasReplacements = true;
        const existingId = emailToId.get(normalized.email)!;
        const existing = byId.get(existingId);
        if (existing) {
          const existingTs = Number(existing._modifiedAt || Date.parse(existing.updated_at || existing.created_at || "") || 0);
          const candidateTs = Number(normalized._modifiedAt || Date.parse(normalized.updated_at || normalized.created_at || "") || 0);
          const merged = candidateTs > existingTs
            ? { ...existing, ...normalized, id: existing.id }
            : { ...normalized, ...existing };
          byId.set(existing.id, merged);
          continue;
        }
      }

      if (byId.has(normalized.id)) {
        hasReplacements = true;
        const existing = byId.get(normalized.id)!;
        byId.set(normalized.id, { ...existing, ...normalized });
      } else {
        byId.set(normalized.id, normalized);
        if (normalized.email) {
          emailToId.set(normalized.email, normalized.id);
        }
      }
    }

    const valid = Array.from(byId.values());
    if (valid.length > 0) {
      if (hasReplacements) {
        // Silent write during read-only getter migration to prevent synchronous event recursion
        setLocalData(STORAGE_KEYS.USERS, valid, TTL.PERMANENT, true);
      }
      return valid;
    }
  }

  // Fallback to default users (excluding any deleted ones) without dispatching events from a getter
  const defaults = DEFAULT_SYSTEM_USERS.filter(
    (du) => !deleted.has(du.id) && !deleted.has(du.email.toLowerCase())
  )
    .map((du) => normalizeManagedUserRecord(du))
    .filter((du): du is ManagedUser => Boolean(du));
  if (defaults.length > 0) {
    setLocalData(STORAGE_KEYS.USERS, defaults, TTL.PERMANENT, true);
  }
  return defaults;
}

/**
 * Persists users to localStorage and triggers storage update events for live UI reactivity.
 * Uses TTL.PERMANENT so created and updated user accounts NEVER expire or disappear.
 * Strips any sensitive password properties and normalizes all records before storage.
 */
export function saveStoredUsers(users: ManagedUser[], silent = false): void {
  const byId = new Map<string, ManagedUser>();
  const emailToId = new Map<string, string>();

  for (const raw of users) {
    const normalized = normalizeManagedUserRecord(raw);
    if (!normalized) continue;
    // Prefer newer / updated entries when deduplicating rather than keeping stale first entries
    if (normalized.email && emailToId.has(normalized.email)) {
      const existingId = emailToId.get(normalized.email)!;
      if (existingId !== normalized.id) {
        const prev = byId.get(existingId);
        const prevTs = prev?.updated_at ? Date.parse(prev.updated_at) : 0;
        const nextTs = normalized.updated_at ? Date.parse(normalized.updated_at) : 0;
        if (nextTs >= prevTs) {
          byId.delete(existingId);
        } else {
          continue;
        }
      }
    }
    byId.set(normalized.id, normalized);
    if (normalized.email) emailToId.set(normalized.email, normalized.id);
  }

  setLocalData(STORAGE_KEYS.USERS, Array.from(byId.values()), TTL.PERMANENT, silent, !silent);
}

/**
 * Upserts a sanitized user payload to Supabase `public.users` with schema resilience
 * and automatic conflict fallback on `id` or `email`.
 */
async function syncUserRecordToSupabase(user: ManagedUser, isInsert = false): Promise<{ synced: boolean; error?: any }> {
  const cleanPayload = sanitizeUserPayload(
    {
      id: user.id,
      ...(user.auth_user_id ? { auth_user_id: user.auth_user_id } : {}),
      email: user.email,
      full_name: user.full_name,
      phone: user.phone || null,
      role_name: user.role_name || (user.role === "super_admin" ? "Super Admin" : "Sales Officer"),
      territory_id: user.territory_id || null,
      is_active: user.is_active !== false,
      created_at: user.created_at || new Date().toISOString(),
      updated_at: user.updated_at || new Date().toISOString(),
    },
    isInsert,
  );

  try {
    const { error } = await withQueryTimeout(
      executeWithSchemaResilience("users", cleanPayload, (p) =>
        supabase.from("users").upsert(p, { onConflict: "id" }),
      ),
      8500,
      "Upsert managed user to Supabase",
    );

    if (!error) {
      return { synced: true };
    }

    // Distinguish phone uniqueness violations from email conflicts before attempting email upsert fallback
    const errCode = String(error.code || "");
    const errMsg = String(error.message || "").toLowerCase();
    if (
      errCode === "23505" &&
      (errMsg.includes("idx_users_unique_active_phone") || errMsg.includes("phone"))
    ) {
      return {
        synced: false,
        error: new Error("Another active ERP user is already registered with this phone number."),
      };
    }
    if (errCode === "23505" || errMsg.includes("users_email_key") || errMsg.includes("duplicate key")) {
      const { error: emailUpsertErr } = await withQueryTimeout(
        executeWithSchemaResilience("users", cleanPayload, (p) =>
          supabase.from("users").upsert(p, { onConflict: "email" }),
        ),
        8500,
        "Upsert managed user by email",
      );
      if (!emailUpsertErr) {
        return { synced: true };
      }
      return { synced: false, error: emailUpsertErr };
    }

    return { synced: false, error };
  } catch (err: any) {
    return { synced: false, error: err };
  }
}

function broadcastUserDirectoryMutation(type: "user_created" | "user_updated" | "user_deleted", userId: string, user?: ManagedUser): void {
  if (typeof window === "undefined") return;
  try {
    const detail = {
      key: STORAGE_KEYS.USERS,
      table: "users",
      type,
      id: userId,
      userId,
      user,
    };
    window.dispatchEvent(new CustomEvent("sales_erp_storage_update", { detail }));
    window.dispatchEvent(new CustomEvent("erp_mutation", { detail }));
    broadcastCrossTabSync({ key: STORAGE_KEYS.USERS, detail });
  } catch {
    // ignore event dispatch errors
  }
}

/**
 * Purges any legacy client-side credential store from browser/WebView localStorage.
 * Authentication is handled strictly by Supabase Auth; passwords are never stored locally.
 */
export function purgeLegacyLocalCredentials(): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(STORAGE_KEYS.AUTH_CREDENTIALS);
    }
  } catch {
    // ignore storage removal errors
  }
}

/**
 * Legacy helper retained for API compatibility. Always returns an empty array and
 * purges any stale credential store so passwords/hashes never remain in localStorage.
 */
export function getStoredAuthCredentials(): StoredAuthCredential[] {
  purgeLegacyLocalCredentials();
  return [];
}

/**
 * Legacy helper retained for API compatibility. Refuses to store passwords in localStorage.
 */
export function saveStoredAuthCredentials(_creds: StoredAuthCredential[]): void {
  purgeLegacyLocalCredentials();
}

/**
 * Legacy helper retained for API compatibility. Never persists passwords or weak hashes in localStorage.
 */
export function syncAuthCredential(_cred: {
  id: string;
  email: string;
  password?: string;
  full_name: string;
  role: SystemRole | string;
  role_name: string;
  is_active: boolean;
  oldEmail?: string;
}): void {
  purgeLegacyLocalCredentials();
}

/**
 * Removes any legacy local credentials upon user deletion or sign-out.
 */
export function removeAuthCredential(_id: string, _email?: string): void {
  purgeLegacyLocalCredentials();
}

/**
 * Disabled for security: credentials are verified exclusively via Supabase Auth.
 */
export function findAuthCredentialByEmail(_email: string): StoredAuthCredential | undefined {
  purgeLegacyLocalCredentials();
  return undefined;
}

/**
 * Disabled for security: local password authentication is not permitted.
 */
export function verifyLocalCredential(
  _email: string,
  _password: string
): { valid: boolean; user?: StoredAuthCredential; error?: string } {
  purgeLegacyLocalCredentials();
  return {
    valid: false,
    error: "Local credential authentication is disabled. Please sign in via Supabase Auth.",
  };
}

/**
 * Merges remote Supabase users with local user changes.
 * Strictly preserves locally created and edited users by matching on both `id` and `email`.
 */
export function mergeAndEnrichUsers(
  remoteUsers: ManagedUser[],
  localUsers?: ManagedUser[]
): ManagedUser[] {
  const deleted = getDeletedIds(STORAGE_KEYS.DELETED_USERS);
  const isDeleted = (id?: string, email?: string) => {
    const cleanId = id ? String(id).trim() : "";
    const cleanEmail = email ? String(email).trim().toLowerCase() : "";
    if (cleanId && (deleted.has(cleanId) || deleted.has(cleanId.toLowerCase()))) return true;
    if (cleanEmail && deleted.has(cleanEmail)) return true;
    return false;
  };

  const currentLocal = (localUsers || getStoredUsers())
    .map((u) => normalizeManagedUserRecord(u))
    .filter((u): u is ManagedUser => Boolean(u) && !isDeleted(u?.id, u?.email));

  const localById = new Map<string, ManagedUser>();
  const localByEmail = new Map<string, ManagedUser>();
  currentLocal.forEach((u) => {
    if (u.id) localById.set(String(u.id), u);
    if (u.email) localByEmail.set(u.email.toLowerCase(), u);
  });

  const mergedMap = new Map<string, ManagedUser>();
  const seenEmails = new Map<string, string>();

  const registerMerged = (user: ManagedUser) => {
    const norm = normalizeManagedUserRecord(user);
    if (!norm || isDeleted(norm.id, norm.email)) return;
    if (norm.email && seenEmails.has(norm.email)) {
      const existingId = seenEmails.get(norm.email)!;
      const existing = mergedMap.get(existingId);
      if (existing) {
        mergedMap.set(existing.id, { ...norm, ...existing, id: existing.id });
        return;
      }
    }
    mergedMap.set(norm.id, norm);
    if (norm.email) seenEmails.set(norm.email, norm.id);
  };

  // Process remote users
  (remoteUsers || []).forEach((rawRemote) => {
    const ru = normalizeManagedUserRecord(rawRemote);
    if (!ru || isDeleted(ru.id, ru.email)) {
      return; // Skip deleted users
    }

    const rawId = rawRemote.id ? String(rawRemote.id).trim() : ru.id;
    const resolvedId = ru.id;
    if (rawId && resolvedId !== rawId) {
      migrateUserReferences(rawId, resolvedId);
    }

    const localMatch =
      localById.get(resolvedId) ||
      localById.get(rawId) ||
      (ru.email ? localByEmail.get(ru.email.toLowerCase()) : undefined);

    if (localMatch) {
      if (!isRemoteAuthoritative(ru, localMatch)) {
        // Genuine unsynced/recent local modification — preserve until synced
        const merged: ManagedUser = {
          ...ru,
          ...localMatch,
          id: ru.id || localMatch.id || resolvedId,
          email: localMatch.email || ru.email,
          full_name: localMatch.full_name || ru.full_name,
          phone: localMatch.phone !== undefined ? localMatch.phone : ru.phone,
          role: localMatch.role || ru.role,
          role_name: localMatch.role_name || ru.role_name,
          is_active: localMatch.is_active !== undefined ? localMatch.is_active : ru.is_active,
          created_at: localMatch.created_at || ru.created_at,
          updated_at: localMatch.updated_at || ru.updated_at || new Date().toISOString(),
        };
        registerMerged(merged);
      } else {
        // Authoritative Supabase public.users record overrides stale local cache (fixes cached name/UID drift)
        if (localMatch.id && resolvedId && localMatch.id !== resolvedId) {
          migrateUserReferences(localMatch.id, resolvedId);
        }
        const merged: ManagedUser = {
          ...localMatch,
          ...ru,
          id: resolvedId,
          email: ru.email || localMatch.email,
          full_name: ru.full_name || localMatch.full_name,
          phone: ru.phone !== undefined && ru.phone !== null ? ru.phone : localMatch.phone,
          role: ru.role || localMatch.role,
          role_name: ru.role_name || localMatch.role_name,
          is_active: ru.is_active !== undefined ? ru.is_active : localMatch.is_active,
          created_at: ru.created_at || localMatch.created_at,
          updated_at: ru.updated_at || localMatch.updated_at || new Date().toISOString(),
          _unsynced: false,
          is_offline: false,
        };
        registerMerged(merged);
      }
    } else {
      registerMerged({ ...ru, id: resolvedId });
    }
  });

  // Authoritative server reconciliation: when Supabase returned users, ONLY keep local-only users
  // that are genuinely pending offline creation. Never resurrect synced users deleted on another device!
  const hasAuthoritativeRemote = remoteUsers.length > 0;
  currentLocal.forEach((lu) => {
    if (isDeleted(lu.id, lu.email)) {
      return;
    }
    if (hasAuthoritativeRemote && !isPendingOfflineRecord(lu)) {
      return;
    }
    const resolvedLocalId = normalizeUserId(lu.id, lu.email);
    if (resolvedLocalId !== lu.id) {
      migrateUserReferences(lu.id, resolvedLocalId);
    }
    const normalizedUser: ManagedUser = { ...lu, id: resolvedLocalId };
    if (!mergedMap.has(resolvedLocalId) && (!normalizedUser.email || !seenEmails.has(normalizedUser.email.toLowerCase()))) {
      registerMerged(normalizedUser);
    }
  });

  // Ensure default system accounts exist if neither present nor deleted
  DEFAULT_SYSTEM_USERS.forEach((du) => {
    if (isDeleted(du.id, du.email)) {
      return;
    }
    if (!mergedMap.has(du.id) && (!du.email || !seenEmails.has(du.email.toLowerCase()))) {
      registerMerged(du);
    }
  });

  const result = Array.from(mergedMap.values()).map((u) => sanitizeManagedUser(u) as ManagedUser);
  result.sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());

  // Save the reconciled state silently to prevent event recursion
  saveStoredUsers(result, true);
  return result;
}

/**
 * Fetches user accounts from Supabase (`public.users` table) with explicit timeout and RLS error handling.
 */
export async function fetchManagedUsers(): Promise<ManagedUser[]> {
  const remoteList: ManagedUser[] = [];

  try {
    const { data: usersData, error: usersError } = await withQueryTimeout(
      supabase
        .from("users")
        .select("id, email, full_name, phone, role_name, territory_id, is_active, created_at, updated_at")
        .order("created_at", { ascending: false }),
      8500,
      "Users directory fetch",
    );

    if (usersError) {
      console.warn("Supabase users query notice (RLS or network):", usersError.message);
    } else if (Array.isArray(usersData)) {
      const existingIds = new Set<string>();
      const existingEmails = new Set<string>();

      usersData.forEach((u: any) => {
        const resolvedId = normalizeUserId(u.id, u.email);
        const lowerEmail = String(u.email || "").toLowerCase();
        if (!existingIds.has(resolvedId) && (!lowerEmail || !existingEmails.has(lowerEmail))) {
          existingIds.add(resolvedId);
          if (lowerEmail) existingEmails.add(lowerEmail);
          const { role: normalizedRole, role_name: normalizedRoleName } = normalizeSystemRole(
            u.role_name || u.role,
          );
          remoteList.push({
            id: resolvedId,
            email: u.email,
            full_name: u.full_name || u.name || (u.email ? String(u.email).split("@")[0] : "User"),
            phone: u.phone || null,
            role: normalizedRole,
            role_name: normalizedRoleName,
            is_active: u.is_active ?? true,
            created_at: u.created_at || new Date().toISOString(),
            updated_at: u.updated_at,
          });
        }
      });
    }
  } catch (err) {
    console.warn("Could not query users table within timeout:", err);
  }

  // Reconcile and enrich with local storage
  return mergeAndEnrichUsers(remoteList);
}

/**
 * Updates a user's profile and credentials across Supabase Auth, profiles/users tables, and localStorage.
 */
export async function updateManagedUser(
  editingUser: ManagedUser,
  updates: {
    fullName: string;
    email: string;
    phone?: string;
    role: SystemRole;
    is_active: boolean;
    newPassword?: string;
  },
  currentAuthUser?: any
): Promise<{ success: boolean; user: ManagedUser; warning?: string; credentialsUpdated?: boolean }> {
  const { role: canonicalRole, role_name: roleLabel } = normalizeSystemRole(updates.role);
  const now = new Date().toISOString();

  // Ensure unique ID is maintained (or normalized if legacy placeholder)
  const targetId = normalizeUserId(editingUser.id, editingUser.email);
  if (targetId !== editingUser.id) {
    migrateUserReferences(editingUser.id, targetId);
  }

  const isEditingSelf =
    currentAuthUser?.email?.toLowerCase() === editingUser.email.toLowerCase() ||
    currentAuthUser?.id === editingUser.id ||
    currentAuthUser?.id === targetId;

  let warning: string | undefined;

  // 1. Supabase Auth & Profile Atomic Server-Side Update (AUTH-01):
  //    Invoke the `create-erp-user` Edge Function (`action: "update"`) first so `auth.users`
  //    (`app_metadata.role`, `ban_duration`, email/password) AND active session revocation happen
  //    atomically server-side with `public.users`.
  const originalEmail = (editingUser.email || "").trim().toLowerCase();
  const requestedEmail = (updates.email || "").trim().toLowerCase();
  const emailChanged = Boolean(requestedEmail && requestedEmail !== originalEmail);
  const passwordChanged = Boolean(updates.newPassword && updates.newPassword.trim().length >= 6);
  const roleChanged =
    normalizeSystemRole(editingUser.role_name || editingUser.role).role !== canonicalRole;
  const deactivatedNow = editingUser.is_active !== false && !updates.is_active;
  let credentialsUpdated = false;
  let effectiveEmail = originalEmail || requestedEmail;

  const normalizedPhone = normalizePhoneNumber(updates.phone) || null;
  if (normalizedPhone && updates.is_active !== false) {
    const conflict = findConflictingActiveUserByPhone(normalizedPhone, targetId);
    if (conflict) {
      throw new Error(
        `Phone number ${normalizedPhone} is already assigned to active user "${conflict.full_name || conflict.email}".`,
      );
    }
  }

  const edgeUpdateRes = await tryUpdateUserViaEdgeFunction({
    userId: targetId,
    authUserId: editingUser.auth_user_id || targetId,
    fullName: updates.fullName.trim(),
    email: requestedEmail || originalEmail,
    phone: normalizedPhone,
    role: canonicalRole,
    roleLabel,
    is_active: updates.is_active,
    newPassword: passwordChanged ? updates.newPassword!.trim() : undefined,
  });

  if (edgeUpdateRes.handled) {
    const serverUpdatedUser: ManagedUser = {
      ...editingUser,
      ...edgeUpdateRes.user,
      id: edgeUpdateRes.user.id || targetId,
      updated_at: edgeUpdateRes.user.updated_at || now,
      _modifiedAt: Date.now(),
      _unsynced: false,
      is_offline: false,
    };

    syncAuthCredential({
      id: serverUpdatedUser.id,
      email: serverUpdatedUser.email,
      password: isEditingSelf && passwordChanged ? updates.newPassword : undefined,
      full_name: serverUpdatedUser.full_name,
      role: serverUpdatedUser.role || canonicalRole,
      role_name: serverUpdatedUser.role_name || roleLabel,
      is_active: serverUpdatedUser.is_active !== false,
      oldEmail: editingUser.email,
    });

    const currentList = getStoredUsers();
    let foundServer = false;
    const nextList = currentList.map((u) => {
      if (
        u.id === serverUpdatedUser.id ||
        u.id === editingUser.id ||
        u.email.toLowerCase() === editingUser.email.toLowerCase()
      ) {
        foundServer = true;
        return serverUpdatedUser;
      }
      return u;
    });
    if (!foundServer) {
      nextList.unshift(serverUpdatedUser);
    }
    saveStoredUsers(nextList, true);
    broadcastUserDirectoryMutation("user_updated", serverUpdatedUser.id, serverUpdatedUser);

    return {
      success: true,
      user: serverUpdatedUser,
      credentialsUpdated: edgeUpdateRes.credentialsUpdated,
    };
  }

  // Fallback when updated `create-erp-user` Edge Function is not yet deployed:
  const nameChanged = updates.fullName.trim() !== String(editingUser.full_name || "").trim();
  if (emailChanged || passwordChanged || (isEditingSelf && nameChanged)) {
    try {
      if (isEditingSelf) {
        const payload: { email?: string; password?: string; data?: Record<string, any> } = {
          data: {
            full_name: updates.fullName.trim(),
            role_name: roleLabel,
          },
        };
        if (passwordChanged) payload.password = updates.newPassword!.trim();
        if (emailChanged) payload.email = requestedEmail;
        const { error } = await supabase.auth.updateUser(payload);
        if (error) {
          console.warn("Supabase auth.updateUser notice:", error.message);
          if (emailChanged || passwordChanged) {
            warning = `Auth update notice: ${error.message}. Login email was kept unchanged to prevent login lockout.`;
          }
        } else {
          if (emailChanged) {
            effectiveEmail = requestedEmail;
            credentialsUpdated = true;
          }
          if (passwordChanged) {
            credentialsUpdated = true;
          }
        }
      } else {
        // Browser anon client cannot invoke auth.admin.updateUserById without the Edge Function.
        if (emailChanged || passwordChanged) {
          effectiveEmail = originalEmail;
          credentialsUpdated = false;
          warning = emailChanged
            ? "Profile saved, but login email was kept unchanged because the updated `create-erp-user` Edge Function is not yet deployed."
            : "Profile updated in database. Deploy the updated `create-erp-user` Edge Function to sync another user's password/Auth state server-side.";
        }
      }
    } catch (authErr: any) {
      effectiveEmail = originalEmail;
      credentialsUpdated = false;
      warning = `Auth update notice: ${authErr?.message || "unable to update auth credentials"}. Login email was kept unchanged to prevent lockout.`;
      console.warn("Auth update exception (RLS / admin limit):", authErr?.message);
    }
  }

  if (!warning && !isEditingSelf && (roleChanged || deactivatedNow)) {
    warning =
      "Updated in ERP database, but Auth role/ban sync requires deploying the latest `create-erp-user` Edge Function.";
  }

  // Keep local auth credentials mirror aligned strictly with effectiveEmail (never desync from auth.users)
  syncAuthCredential({
    id: targetId,
    email: effectiveEmail,
    password: isEditingSelf && credentialsUpdated ? updates.newPassword : undefined,
    full_name: updates.fullName,
    role: canonicalRole,
    role_name: roleLabel,
    is_active: updates.is_active,
    oldEmail: editingUser.email,
  });

  // 2. Persist to Supabase `public.users` FIRST before mutating localStorage (no phantom unconfirmed edits!)
  const updatedUser: ManagedUser = {
    ...editingUser,
    id: targetId,
    email: effectiveEmail,
    full_name: updates.fullName.trim(),
    phone: normalizedPhone,
    role: canonicalRole,
    role_name: roleLabel,
    is_active: updates.is_active,
    updated_at: now,
    _modifiedAt: Date.now(),
    _unsynced: false,
    is_offline: false,
  };

  const syncRes = await syncUserRecordToSupabase(updatedUser, false);
  if (!syncRes.synced) {
    const errMsg = syncRes.error?.message || "Failed to update user in cloud database (check RLS / permissions).";
    throw new Error(errMsg);
  }

  // 3. Confirmed in Supabase — now update local cache cleanly
  const currentList = getStoredUsers();
  let found = false;
  const updatedList = currentList.map((u) => {
    if (
      u.id === targetId ||
      u.id === editingUser.id ||
      u.email.toLowerCase() === editingUser.email.toLowerCase()
    ) {
      found = true;
      return updatedUser;
    }
    return u;
  });

  if (!found) {
    updatedList.unshift(updatedUser);
  }

  saveStoredUsers(updatedList, true);
  broadcastUserDirectoryMutation("user_updated", updatedUser.id, updatedUser);

  return { success: true, user: updatedUser, warning, credentialsUpdated };
}

/**
 * Deletes (or strictly deactivates if referenced by historical records) a user atomically
 * across both `public.users` AND Supabase `auth.users` via the `create-erp-user` Edge Function,
 * revoking active sessions and banning/deleting the Auth account so deleted users can never
 * regain access (AUTH-01 / DEL-04).
 */
export async function deleteManagedUser(
  user: ManagedUser,
  currentAuthUser?: any
): Promise<{ success: boolean; mode?: "deleted" | "deactivated"; warning?: string }> {
  const isSelf =
    currentAuthUser?.email?.toLowerCase() === user.email.toLowerCase() ||
    currentAuthUser?.id === user.id;

  if (isSelf) {
    throw new Error("Safety Guard: You cannot delete your own active Super Admin account.");
  }

  const cleanEmail = (user.email || "").trim().toLowerCase();
  let mode: "deleted" | "deactivated" = "deleted";
  let warning: string | undefined;

  // 1. Primary path (AUTH-01): atomic server-side delete/deactivate + auth.users delete/ban + session revocation
  const edgeDeleteRes = await tryDeleteUserViaEdgeFunction({
    userId: user.id,
    authUserId: user.auth_user_id || user.id,
    email: cleanEmail,
  });

  if (edgeDeleteRes.handled) {
    mode = edgeDeleteRes.mode;
  } else {
    // Fallback when updated `create-erp-user` Edge Function is not yet deployed:
    warning =
      "User updated in ERP database, but Auth account removal/session revocation requires deploying the latest `create-erp-user` Edge Function.";

    const { data: deletedById, error: delIdErr } = await withQueryTimeout(
      supabase.from("users").delete().eq("id", user.id).select("id"),
      8500,
      "Delete managed user",
    );

    let affectedCount = Array.isArray(deletedById) ? deletedById.length : 0;

    if (cleanEmail && affectedCount === 0 && !delIdErr) {
      const { data: deletedByEmail, error: delEmailErr } = await withQueryTimeout(
        supabase.from("users").delete().eq("email", cleanEmail).select("id"),
        6000,
        "Delete managed user by email",
      );
      if (!delEmailErr && Array.isArray(deletedByEmail)) {
        affectedCount += deletedByEmail.length;
      }
    }

    if (delIdErr || affectedCount === 0) {
      const { data: existingRow, error: checkErr } = await withQueryTimeout(
        supabase.from("users").select("id, is_active").eq("id", user.id).maybeSingle(),
        6000,
        "Verify user delete status",
      );

      if (checkErr) {
        throw new Error(`Failed to verify user deletion in database: ${checkErr.message}`);
      }

      if (existingRow) {
        const { data: deactivatedRows, error: deactErr } = await withQueryTimeout(
          supabase
            .from("users")
            .update({ is_active: false, updated_at: new Date().toISOString() })
            .eq("id", user.id)
            .select("id"),
          6000,
          "Deactivate managed user fallback",
        );

        if (deactErr || !Array.isArray(deactivatedRows) || deactivatedRows.length === 0) {
          const reason =
            delIdErr?.message ||
            deactErr?.message ||
            "Database rejected deleting/deactivating this user (0 rows affected — check Super Admin RLS policy on public.users).";
          throw new Error(reason);
        }
        mode = "deactivated";
      }
    }
  }

  // 2. Database removal/deactivation confirmed — update local directory cleanly
  if (mode === "deactivated") {
    removeDeletedId(STORAGE_KEYS.DELETED_USERS, user.id);
    if (cleanEmail) {
      removeDeletedId(STORAGE_KEYS.DELETED_USERS, cleanEmail);
    }
    const deactivatedAt = new Date().toISOString();
    const deactivatedUser: ManagedUser = {
      ...user,
      is_active: false,
      updated_at: deactivatedAt,
      _modifiedAt: Date.now(),
      _unsynced: false,
      is_offline: false,
    };
    syncAuthCredential({
      id: user.id,
      email: cleanEmail,
      full_name: user.full_name,
      role: normalizeSystemRole(user.role_name || user.role).role,
      role_name: user.role_name || normalizeSystemRole(user.role).role_name,
      is_active: false,
    });

    const currentList = getStoredUsers();
    let updatedExisting = false;
    const nextList = currentList.map((u) => {
      if (u.id === user.id || (cleanEmail && u.email.toLowerCase() === cleanEmail)) {
        updatedExisting = true;
        return deactivatedUser;
      }
      return u;
    });
    if (!updatedExisting) {
      nextList.unshift(deactivatedUser);
    }
    saveStoredUsers(nextList, true);
    broadcastUserDirectoryMutation("user_updated", user.id, deactivatedUser);

    return { success: true, mode, warning };
  }

  // Confirmed hard delete — persist tombstones and purge local cache
  saveDeletedId(STORAGE_KEYS.DELETED_USERS, user.id);
  if (cleanEmail) {
    saveDeletedId(STORAGE_KEYS.DELETED_USERS, cleanEmail);
  }
  removeAuthCredential(user.id, cleanEmail);

  const currentList = getStoredUsers();
  const remaining = currentList.filter(
    (u) => u.id !== user.id && (!cleanEmail || u.email.toLowerCase() !== cleanEmail),
  );
  saveStoredUsers(remaining);

  broadcastUserDirectoryMutation("user_deleted", user.id, user);

  return { success: true, mode, warning };
}

export class AuthRateLimitError extends Error {
  readonly code = "AUTH_RATE_LIMIT";
  readonly retryAfterSeconds: number;
  readonly kind: "hourly_email" | "cooldown";

  constructor(
    retryAfterSeconds: number,
    message?: string,
    kind: "hourly_email" | "cooldown" = "cooldown",
  ) {
    const safeSeconds = Math.max(1, Math.min(3600, Math.ceil(retryAfterSeconds)));
    super(
      message ||
        (kind === "hourly_email"
          ? "Supabase built-in email rate limit exceeded (max ~2 emails/hour). Deploy the `create-erp-user` Edge Function (or disable Confirm Email / configure Custom SMTP in Supabase Auth) to create users instantly without email limits."
          : `For security purposes, Supabase Auth rate-limited user creation. Please wait ${safeSeconds} seconds and try again.`),
    );
    this.name = "AuthRateLimitError";
    this.retryAfterSeconds = safeSeconds;
    this.kind = kind;
  }
}

export function isHourlyEmailRateLimit(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof AuthRateLimitError) {
    return err.kind === "hourly_email";
  }
  const msgLower = String((err as any)?.message || err || "").toLowerCase();
  const codeLower = String((err as any)?.code || "").toLowerCase();
  return (
    msgLower.includes("email rate limit exceeded") ||
    msgLower.includes("built-in email rate limit") ||
    (codeLower.includes("over_email_send_rate_limit") && !msgLower.includes("after "))
  );
}

/**
 * Extracts cooldown seconds from Supabase Auth rate-limit errors such as:
 * "For security purposes, you can only request this after 42 seconds."
 * or "email rate limit exceeded".
 * Returns null if the error is not a rate-limit error.
 */
export function parseAuthRateLimitSeconds(err: unknown): number | null {
  if (!err) return null;
  if (err instanceof AuthRateLimitError) {
    return err.retryAfterSeconds;
  }
  const obj = err as { message?: string; code?: string; status?: number; retryAfterSeconds?: number };
  if (typeof obj?.retryAfterSeconds === "number" && obj.retryAfterSeconds > 0) {
    return Math.ceil(obj.retryAfterSeconds);
  }
  const msg = String(obj?.message || err || "");
  const msgLower = msg.toLowerCase();
  const codeLower = String(obj?.code || "").toLowerCase();
  const status = Number(obj?.status || 0);

  const isRateLimited =
    status === 429 ||
    codeLower.includes("rate_limit") ||
    codeLower.includes("over_email_send") ||
    codeLower.includes("over_request") ||
    msgLower.includes("for security purposes") ||
    msgLower.includes("only request this after") ||
    msgLower.includes("rate limit") ||
    msgLower.includes("too many requests");

  if (!isRateLimited) {
    return null;
  }

  const secondsMatch = msg.match(/after\s+(\d+)\s*seconds?/i) || msg.match(/(\d+)\s*seconds?/i);
  if (secondsMatch?.[1]) {
    const parsed = parseInt(secondsMatch[1], 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(3600, parsed);
    }
  }

  return 60;
}

/**
 * Attempts to create a confirmed ERP user via the server-side `create-erp-user`
 * Supabase Edge Function (`auth.admin.createUser({ email_confirm: true })`).
 * Returns `{ handled: false }` ONLY if the Edge Function is not yet deployed / unreachable,
 * so client-side `signUp()` fallback can run gracefully.
 */
async function tryCreateUserViaEdgeFunction(payload: {
  fullName: string;
  email: string;
  phone: string;
  password: string;
  role: SystemRole;
  roleLabel: string;
  is_active: boolean;
}): Promise<{ handled: true; user: ManagedUser } | { handled: false }> {
  if (!supabase?.functions?.invoke) {
    return { handled: false };
  }

  try {
    const { data, error } = await withQueryTimeout(
      supabase.functions.invoke("create-erp-user", {
        body: {
          fullName: payload.fullName,
          email: payload.email,
          phone: payload.phone || null,
          password: payload.password,
          role: payload.role,
          is_active: payload.is_active,
        },
      }),
      15000,
      "Admin create-erp-user Edge Function",
    );

    if (!error && data?.success && data?.user?.id) {
      const serverUser = data.user;
      const { role: normRole, role_name: normRoleLabel } = normalizeSystemRole(
        serverUser.role_name || serverUser.role || payload.roleLabel,
      );
      const now = new Date().toISOString();
      return {
        handled: true,
        user: {
          id: serverUser.id,
          auth_user_id: serverUser.auth_user_id || serverUser.id,
          email: String(serverUser.email || payload.email).toLowerCase(),
          full_name: String(serverUser.full_name || payload.fullName),
          phone: serverUser.phone ?? (payload.phone || null),
          role: normRole,
          role_name: normRoleLabel,
          territory_id: serverUser.territory_id || null,
          is_active: serverUser.is_active !== false,
          created_at: serverUser.created_at || now,
          updated_at: serverUser.updated_at || now,
          _modifiedAt: Date.now(),
          _unsynced: false,
          is_offline: false,
        },
      };
    }

    if (error) {
      const ctx = (error as any)?.context;
      const status = Number(ctx?.status || (error as any)?.status || 0);
      const errName = String((error as any)?.name || "");
      const errMsg = String((error as any)?.message || "");

      // Function not deployed yet (404 or unreachable fetch error before deployment)
      if (
        status === 404 ||
        errName === "FunctionsFetchError" ||
        errMsg.toLowerCase().includes("failed to send a request to the edge function") ||
        errMsg.toLowerCase().includes("not found")
      ) {
        console.info("[UserService] create-erp-user Edge Function unavailable, using signUp fallback:", errMsg);
        return { handled: false };
      }

      // Extract structured JSON error from non-2xx Edge Function response
      let serverMsg = errMsg;
      let serverCode = "";
      if (ctx && typeof ctx.json === "function") {
        try {
          const parsedBody = await ctx.clone().json();
          if (parsedBody?.error) serverMsg = String(parsedBody.error);
          if (parsedBody?.code) serverCode = String(parsedBody.code);
        } catch {
          // Keep original error message if body is not JSON
        }
      }

      if (status === 429) {
        const sec = parseAuthRateLimitSeconds({ message: serverMsg, code: serverCode, status }) ?? 60;
        const hourly = isHourlyEmailRateLimit({ message: serverMsg, code: serverCode });
        throw new AuthRateLimitError(sec, serverMsg || undefined, hourly ? "hourly_email" : "cooldown");
      }

      throw new Error(serverMsg || "Failed to create user via server admin function.");
    }

    return { handled: false };
  } catch (err: any) {
    // Re-throw authoritative errors returned by the Edge Function itself
    if (err instanceof AuthRateLimitError) {
      throw err;
    }
    const msg = String(err?.message || "");
    if (
      msg &&
      !msg.toLowerCase().includes("failed to send a request") &&
      !msg.toLowerCase().includes("timed out") &&
      !msg.toLowerCase().includes("not found") &&
      !msg.toLowerCase().includes("network")
    ) {
      throw err;
    }
    console.info("[UserService] Edge Function invocation fallback triggered:", msg);
    return { handled: false };
  }
}

/**
 * Atomically updates a user in `public.users` + `auth.users` (`app_metadata.role`, `ban_duration`,
 * email/password) and revokes active sessions via the `create-erp-user` Edge Function (`action: "update"`).
 * Returns `{ handled: false }` ONLY if the Edge Function is unreachable or still running an older
 * create-only version (missing `actionHandled: true`).
 */
async function tryUpdateUserViaEdgeFunction(payload: {
  userId: string;
  authUserId?: string | null;
  fullName: string;
  email: string;
  phone: string | null;
  role: SystemRole;
  roleLabel: string;
  is_active: boolean;
  newPassword?: string;
}): Promise<{ handled: true; user: ManagedUser; credentialsUpdated: boolean } | { handled: false }> {
  if (!supabase?.functions?.invoke) {
    return { handled: false };
  }

  try {
    const { data, error } = await withQueryTimeout(
      supabase.functions.invoke("create-erp-user", {
        body: {
          action: "update",
          userId: payload.userId,
          authUserId: payload.authUserId || null,
          fullName: payload.fullName,
          email: payload.email,
          phone: payload.phone,
          role: payload.role,
          is_active: payload.is_active,
          newPassword: payload.newPassword || undefined,
        },
      }),
      15000,
      "Admin create-erp-user Edge Function (update)",
    );

    if (!error && data?.success && data?.actionHandled && data?.user?.id) {
      const serverUser = data.user;
      const { role: normRole, role_name: normRoleLabel } = normalizeSystemRole(
        serverUser.role_name || serverUser.role || payload.roleLabel,
      );
      const now = new Date().toISOString();
      return {
        handled: true,
        credentialsUpdated: Boolean(data.credentialsUpdated),
        user: {
          id: serverUser.id,
          auth_user_id: serverUser.auth_user_id || serverUser.id,
          email: String(serverUser.email || payload.email).toLowerCase(),
          full_name: String(serverUser.full_name || payload.fullName),
          phone: serverUser.phone ?? payload.phone,
          role: normRole,
          role_name: normRoleLabel,
          territory_id: serverUser.territory_id || null,
          is_active: serverUser.is_active !== false,
          created_at: serverUser.created_at || now,
          updated_at: serverUser.updated_at || now,
          _modifiedAt: Date.now(),
          _unsynced: false,
          is_offline: false,
        },
      };
    }

    if (error) {
      const ctx = (error as any)?.context;
      const status = Number(ctx?.status || (error as any)?.status || 0);
      const errName = String((error as any)?.name || "");
      const errMsg = String((error as any)?.message || "");

      if (
        status === 404 ||
        errName === "FunctionsFetchError" ||
        errMsg.toLowerCase().includes("failed to send a request to the edge function") ||
        errMsg.toLowerCase().includes("not found")
      ) {
        return { handled: false };
      }

      let serverMsg = errMsg;
      let serverCode = "";
      let actionHandled = false;
      if (ctx && typeof ctx.json === "function") {
        try {
          const parsedBody = await ctx.clone().json();
          if (parsedBody?.error) serverMsg = String(parsedBody.error);
          if (parsedBody?.code) serverCode = String(parsedBody.code);
          actionHandled = Boolean(parsedBody?.actionHandled);
        } catch {
          // ignore
        }
      }

      // Backward compatibility: older v2 create-only Edge Function lacks `actionHandled` and rejects update payloads
      if (!actionHandled && (serverCode === "INVALID_PASSWORD" || serverCode === "EMAIL_EXISTS" || serverCode === "INVALID_NAME")) {
        console.info("[UserService] Deployed create-erp-user predates update action; using DB fallback.");
        return { handled: false };
      }

      throw new Error(serverMsg || "Failed to update user via server admin function.");
    }

    return { handled: false };
  } catch (err: any) {
    const msg = String(err?.message || "");
    if (
      msg &&
      !msg.toLowerCase().includes("failed to send a request") &&
      !msg.toLowerCase().includes("timed out") &&
      !msg.toLowerCase().includes("not found") &&
      !msg.toLowerCase().includes("network")
    ) {
      throw err;
    }
    return { handled: false };
  }
}

/**
 * Atomically deletes (or deactivates + bans) a user across `public.users` and `auth.users`
 * while revoking active sessions via `create-erp-user` (`action: "delete"`).
 */
async function tryDeleteUserViaEdgeFunction(payload: {
  userId: string;
  authUserId?: string | null;
  email?: string;
}): Promise<{ handled: true; mode: "deleted" | "deactivated" } | { handled: false }> {
  if (!supabase?.functions?.invoke) {
    return { handled: false };
  }

  try {
    const { data, error } = await withQueryTimeout(
      supabase.functions.invoke("create-erp-user", {
        body: {
          action: "delete",
          userId: payload.userId,
          authUserId: payload.authUserId || null,
          email: payload.email || undefined,
        },
      }),
      15000,
      "Admin create-erp-user Edge Function (delete)",
    );

    if (!error && data?.success && data?.actionHandled) {
      const mode: "deleted" | "deactivated" =
        data.mode === "deactivated" ? "deactivated" : "deleted";
      return { handled: true, mode };
    }

    if (error) {
      const ctx = (error as any)?.context;
      const status = Number(ctx?.status || (error as any)?.status || 0);
      const errName = String((error as any)?.name || "");
      const errMsg = String((error as any)?.message || "");

      if (
        status === 404 ||
        errName === "FunctionsFetchError" ||
        errMsg.toLowerCase().includes("failed to send a request to the edge function") ||
        errMsg.toLowerCase().includes("not found")
      ) {
        return { handled: false };
      }

      let serverMsg = errMsg;
      let serverCode = "";
      let actionHandled = false;
      if (ctx && typeof ctx.json === "function") {
        try {
          const parsedBody = await ctx.clone().json();
          if (parsedBody?.error) serverMsg = String(parsedBody.error);
          if (parsedBody?.code) serverCode = String(parsedBody.code);
          actionHandled = Boolean(parsedBody?.actionHandled);
        } catch {
          // ignore
        }
      }

      // Backward compatibility: older v2 create-only Edge Function lacks `actionHandled` and returns INVALID_NAME on delete payload
      if (!actionHandled && (serverCode === "INVALID_NAME" || serverCode === "INVALID_PASSWORD" || serverCode === "INVALID_EMAIL")) {
        console.info("[UserService] Deployed create-erp-user predates delete action; using DB fallback.");
        return { handled: false };
      }

      throw new Error(serverMsg || "Failed to delete user via server admin function.");
    }

    return { handled: false };
  } catch (err: any) {
    const msg = String(err?.message || "");
    if (
      msg &&
      !msg.toLowerCase().includes("failed to send a request") &&
      !msg.toLowerCase().includes("timed out") &&
      !msg.toLowerCase().includes("not found") &&
      !msg.toLowerCase().includes("network")
    ) {
      throw err;
    }
    return { handled: false };
  }
}

/**
 * Creates a new ERP user securely:
 * 1. Primary: calls the server-side `create-erp-user` Supabase Edge Function
 *    (`auth.admin.createUser({ email_confirm: true })`) — sends zero confirmation emails
 *    and permanently avoids Supabase's built-in email rate limit.
 * 2. Fallback (only when Edge Function is not yet deployed): uses isolated secondary Auth `signUp()`
 *    plus atomic `public.users` sync, with clear cooldown/email-rate-limit guidance.
 */
export async function createManagedUser(formData: {
  fullName: string;
  email: string;
  phone: string;
  password: string;
  role: SystemRole;
  is_active: boolean;
}): Promise<{ success: boolean; user: ManagedUser }> {
  const name = formData.fullName.trim();
  const email = formData.email.trim().toLowerCase();
  const phone = normalizePhoneNumber(formData.phone);
  const password = formData.password.trim();
  const { role, role_name: roleLabel } = normalizeSystemRole(formData.role);
  const now = new Date().toISOString();

  if (phone && formData.is_active !== false) {
    const conflict = findConflictingActiveUserByPhone(phone);
    if (conflict) {
      throw new Error(
        `Phone number ${phone} is already assigned to active user "${conflict.full_name || conflict.email}".`,
      );
    }
  }

  // If this email was previously deleted/tombstoned, untombstone it
  removeDeletedId(STORAGE_KEYS.DELETED_USERS, email);

  // 1. Primary path: server-side Edge Function (no confirmation email, instant confirmed user)
  const edgeResult = await tryCreateUserViaEdgeFunction({
    fullName: name,
    email,
    phone,
    password,
    role,
    roleLabel,
    is_active: formData.is_active,
  });

  if (edgeResult.handled) {
    const newUser = edgeResult.user;
    removeDeletedId(STORAGE_KEYS.DELETED_USERS, newUser.id);
    syncAuthCredential({
      id: newUser.id,
      email: newUser.email,
      password,
      full_name: newUser.full_name,
      role: newUser.role || role,
      role_name: newUser.role_name || roleLabel,
      is_active: newUser.is_active !== false,
    });
    const currentList = getStoredUsers();
    const updatedList = [
      newUser,
      ...currentList.filter((u) => u.id !== newUser.id && u.email.toLowerCase() !== email),
    ];
    saveStoredUsers(updatedList, true);
    broadcastUserDirectoryMutation("user_created", newUser.id, newUser);
    return { success: true, user: newUser };
  }

  // 2. Fallback (when `create-erp-user` Edge Function is not yet deployed):
  //    Isolated Supabase Auth Client for sign-up without clearing admin session.
  //    CRITICAL: Never insert a `public.users` row if Supabase Auth `signUp` fails or returns
  //    no valid auth user UUID — otherwise it creates an unusable ghost user with `auth_user_id: null`.
  const secondaryAuthClient = createSecondaryAuthClient();

  let newUserId: string | null = null;
  let linkedAuthUserId: string | null = null;
  const { data: authData, error: authError } = await withQueryTimeout(
    secondaryAuthClient.auth.signUp({
      email,
      password,
      options: {
        data: {
          full_name: name,
          phone: phone || null,
          role: role,
          role_name: roleLabel,
        },
      },
    }),
    8500,
    "Secondary auth sign-up",
  );

  if (authError) {
    const rateLimitSeconds = parseAuthRateLimitSeconds(authError);
    if (rateLimitSeconds !== null) {
      const hourlyLimit = isHourlyEmailRateLimit(authError);
      if (hourlyLimit) {
        throw new AuthRateLimitError(
          3600,
          "Supabase email rate limit exceeded (built-in mailer cap: ~2 emails/hour). Deploy the `create-erp-user` Edge Function or disable 'Confirm email' / configure Custom SMTP in Supabase Auth Dashboard to create users without email limits.",
          "hourly_email",
        );
      }
      throw new AuthRateLimitError(
        rateLimitSeconds,
        `Security cooldown active: Supabase Auth limits rapid user creation. Please wait ${rateLimitSeconds} seconds before trying again.`,
        "cooldown",
      );
    }
    const errLower = (authError.message || "").toLowerCase();
    if (errLower.includes("already registered") || errLower.includes("taken") || errLower.includes("already exists")) {
      throw new Error("This email is already registered in Supabase Auth.");
    }
    throw new Error(`Authentication account creation failed: ${authError.message}. User was not created.`);
  }

  // Supabase returns a user with empty identities[] when email confirmation is enabled and the email already exists
  if (
    authData?.user &&
    Array.isArray(authData.user.identities) &&
    authData.user.identities.length === 0
  ) {
    throw new Error("This email is already registered in Supabase Auth.");
  }

  if (!authData?.user?.id || isPlaceholderUUID(authData.user.id)) {
    throw new Error(
      "Authentication account could not be verified (missing Auth user ID). User was not created to prevent an unusable ghost account.",
    );
  }

  newUserId = authData.user.id;
  linkedAuthUserId = authData.user.id;

  // Remove potential tombstone on the new UUID
  removeDeletedId(STORAGE_KEYS.DELETED_USERS, newUserId);

  const newUser: ManagedUser = {
    id: newUserId,
    auth_user_id: linkedAuthUserId,
    email,
    full_name: name,
    phone: phone || null,
    role,
    role_name: roleLabel,
    is_active: formData.is_active,
    created_at: now,
    updated_at: now,
    _modifiedAt: Date.now(),
    _unsynced: false,
    is_offline: false,
  };

  // 2. Persist into Supabase `users` table FIRST before updating local cache (prevents phantom users on RLS/DB errors)
  const syncRes = await syncUserRecordToSupabase(newUser, true);
  if (!syncRes.synced) {
    const errMsg = syncRes.error?.message || "Failed to save new user in cloud database.";
    throw new Error(errMsg);
  }

  // 3. Confirmed in Supabase — now update local directory & broadcast once
  syncAuthCredential({
    id: newUserId,
    email,
    password,
    full_name: name,
    role,
    role_name: roleLabel,
    is_active: formData.is_active,
  });

  const currentList = getStoredUsers();
  const updatedList = [
    newUser,
    ...currentList.filter((u) => u.id !== newUserId && u.email.toLowerCase() !== email),
  ];
  saveStoredUsers(updatedList, true);

  // 4. Broadcast global sync events across all active contexts and tabs
  broadcastUserDirectoryMutation("user_created", newUser.id, newUser);

  return { success: true, user: newUser };
}

/**
 * Disabled for security: passwords are never written to or overridden in localStorage.
 * Password changes must be completed through Supabase Auth verification.
 */
export function updatePasswordByEmail(_email: string, _newPassword: string): boolean {
  purgeLegacyLocalCredentials();
  return false;
}

/**
 * Dynamically fetches active Sales Officers from the reconciled user directory
 * (merging remote Supabase users with locally created/stored users).
 */
export async function fetchActiveSalesOfficers(): Promise<ManagedUser[]> {
  const all: ManagedUser[] = await fetchManagedUsers();
  const filtered = all.filter((u: ManagedUser) => {
    const { role } = normalizeSystemRole(u.role_name || u.role);
    return (u.is_active ?? true) && (role === "sales_officer" || role === "sales_manager");
  });

  return filtered.length > 0
    ? filtered
    : DEFAULT_SYSTEM_USERS.filter((u) => u.role === "sales_officer");
}

/**
 * Returns currently cached sales officers synchronously for zero-lag UI render.
 */
export function getLocalSalesOfficers(): ManagedUser[] {
  const localUsers = getStoredUsers();
  const officers = localUsers.filter((u: ManagedUser) => {
    const { role } = normalizeSystemRole(u.role_name || u.role);
    return (u.is_active ?? true) && (role === "sales_officer" || role === "sales_manager");
  });
  if (officers.length > 0) return officers;
  return DEFAULT_SYSTEM_USERS.filter((u) => u.role === "sales_officer");
}

export interface UserLookupInfo {
  id: string;
  full_name?: string;
  email?: string;
  role?: string;
  role_name?: string;
}

/**
 * Builds a comprehensive User Lookup Map synchronously from all available local data
 * (stored users, stored orders with embedded sales reps/names, stored collections, and auth profile).
 * Ensures instant correct display on page reload before any asynchronous network fetch completes.
 */
export function buildUserLookupMap(
  initialProfile?: { id?: string; full_name?: string; email?: string; role_name?: string } | null
): Record<string, UserLookupInfo> {
  const map: Record<string, UserLookupInfo> = {};

  // 1. From local stored users
  try {
    const stored = getStoredUsers();
    stored.forEach((u) => {
      if (u.id) {
        map[String(u.id)] = {
          id: String(u.id),
          full_name: u.full_name || (u as any).name || "",
          email: u.email,
          role: u.role,
          role_name: u.role_name,
        };
      }
    });
  } catch (e) {
    console.warn("Notice building user lookup map from stored users:", e);
  }

  // 2. From stored orders (preserving sales_rep / sales_rep_name / created_by_name)
  try {
    const orders = getLocalData<any>(STORAGE_KEYS.ORDERS, []);
    if (Array.isArray(orders)) {
      orders.forEach((o) => {
        const repId = o.sales_rep_id;
        const repName = o.sales_rep?.full_name || o.sales_rep_name || o.created_by_name;
        if (repId && repName && typeof repName === "string" && repName.trim()) {
          const trimmed = repName.trim();
          if (
            !map[String(repId)] ||
            !map[String(repId)].full_name ||
            map[String(repId)].full_name === "Sales Officer" ||
            map[String(repId)].full_name === "Unknown Officer"
          ) {
            map[String(repId)] = {
              id: String(repId),
              full_name: trimmed,
              email: o.sales_rep?.email || map[String(repId)]?.email,
            };
          }
        }
      });
    }
  } catch (e) {
    console.warn("Notice building user lookup map from stored orders:", e);
  }

  // 3. From stored collections (preserving collector / collector_name / collected_by_name)
  try {
    const collections = getLocalData<any>(STORAGE_KEYS.COLLECTIONS, []);
    if (Array.isArray(collections)) {
      collections.forEach((c) => {
        const colId = c.collected_by;
        const colName = c.collector?.full_name || c.collector_name || c.collected_by_name;
        if (colId && colName && typeof colName === "string" && colName.trim()) {
          const trimmed = colName.trim();
          if (
            !map[String(colId)] ||
            !map[String(colId)].full_name ||
            map[String(colId)].full_name === "Sales Officer" ||
            map[String(colId)].full_name === "Unknown Officer"
          ) {
            map[String(colId)] = {
              id: String(colId),
              full_name: trimmed,
              email: c.collector?.email || map[String(colId)]?.email,
            };
          }
        }
      });
    }
  } catch (e) {
    console.warn("Notice building user lookup map from stored collections:", e);
  }

  // 4. From current authenticated user profile
  if (initialProfile?.id) {
    map[String(initialProfile.id)] = {
      id: String(initialProfile.id),
      full_name: initialProfile.full_name || map[String(initialProfile.id)]?.full_name || "",
      email: initialProfile.email || map[String(initialProfile.id)]?.email,
      role_name: initialProfile.role_name || map[String(initialProfile.id)]?.role_name,
    };
  }

  return map;
}

/**
 * Fetches users directly from Supabase users/profiles table and merges into the user lookup map,
 * while also synchronizing with local user store for persistence across page reloads.
 */
export async function fetchAllUsersMap(
  existingMap: Record<string, UserLookupInfo> = {}
): Promise<Record<string, UserLookupInfo>> {
  const nextMap: Record<string, UserLookupInfo> = {
    ...buildUserLookupMap(),
    ...existingMap,
  };
  try {
    const managed = await fetchManagedUsers();
    managed.forEach((u) => {
      if (u.id) {
        nextMap[String(u.id)] = {
          id: String(u.id),
          full_name: u.full_name || nextMap[String(u.id)]?.full_name || "",
          email: u.email || nextMap[String(u.id)]?.email,
          role: u.role || nextMap[String(u.id)]?.role,
          role_name: u.role_name || nextMap[String(u.id)]?.role_name,
        };
      }
    });
  } catch (err) {
    console.warn("Notice fetching all users map:", err);
  }

  return nextMap;
}

/**
 * Dynamically resolves an officer's display name via sales_rep_id / collected_by relationship.
 * Displays full_name if available; falls back to embedded name, user map, email, or 'Sales Officer'.
 * Never falls back to 'Unknown Officer'.
 */
export function resolveOfficerName(
  userId: string | null | undefined,
  officersListOrMap?: ManagedUser[] | Map<string, ManagedUser | any> | Record<string, any>,
  embeddedUser?: { full_name?: string | null; email?: string | null } | null,
  fallbackName?: string | null
): string {
  // 1. Dynamic lookup by ID first (reflects recent user name changes immediately)
  if (userId) {
    const cleanId = String(userId).trim();
    if (officersListOrMap) {
      if (officersListOrMap instanceof Map) {
        const match = officersListOrMap.get(cleanId);
        if (match?.full_name?.trim()) return match.full_name.trim();
        if (match?.email?.trim()) return match.email.trim();
      } else if (Array.isArray(officersListOrMap)) {
        const match = officersListOrMap.find((u) => String(u.id) === cleanId);
        if (match?.full_name?.trim()) return match.full_name.trim();
        if (match?.email?.trim()) return match.email.trim();
      } else if (typeof officersListOrMap === "object") {
        const match = (officersListOrMap as any)[cleanId];
        if (match?.full_name?.trim()) return match.full_name.trim();
        if (match?.email?.trim()) return match.email.trim();
      }
    }
    const storedUser = getSalesOfficerById(cleanId);
    if (storedUser?.full_name?.trim()) return storedUser.full_name.trim();
  }

  // 2. Embedded user info from joined record
  if (embeddedUser?.full_name && typeof embeddedUser.full_name === "string" && embeddedUser.full_name.trim()) {
    return embeddedUser.full_name.trim();
  }

  // 3. Fallback name
  if (fallbackName && typeof fallbackName === "string" && fallbackName.trim() && fallbackName !== "Unknown Officer") {
    return fallbackName.trim();
  }

  if (embeddedUser?.email && typeof embeddedUser.email === "string" && embeddedUser.email.trim()) {
    return embeddedUser.email.trim();
  }

  return "Sales Officer";
}



