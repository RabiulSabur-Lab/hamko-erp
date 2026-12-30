import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/ui/empty";
import {
  Users,
  UserPlus,
  Search,
  Lock,
  Mail,
  User,
  ShieldCheck,
  Eye,
  EyeOff,
  Loader2,
  Calendar,
  CheckCircle2,
  Pencil,
  Trash2,
  Phone,
  RefreshCw,
  Download,
  History,
  Clock,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { validatePasswordStrength } from "@/lib/utils";
import { sanitizeTextInput, sanitizePhoneInput } from "@/lib/payloadSanitizer";
import { normalizePhoneNumber } from "@/lib/phone";
import { useAutoSync } from "@/hooks/useAutoSync";
import { exportAllLocalData } from "@/utils/cloudSync";
import {
  type SystemRole,
  type ManagedUser,
  DEFAULT_SYSTEM_USERS,
  normalizeSystemRole,
  getUserDisplayCode,
  getStoredUsers,
  fetchManagedUsers,
  mergeAndEnrichUsers,
  updateManagedUser,
  deleteManagedUser,
  createManagedUser,
  findConflictingActiveUserByPhone,
  parseAuthRateLimitSeconds,
  isHourlyEmailRateLimit,
} from "@/services/userService";

const CREATE_USER_COOLDOWN_KEY = "hamko_user_create_cooldown_until";

function readInitialCreateCooldown(): number {
  try {
    if (typeof window === "undefined") return 0;
    const until = Number(window.sessionStorage.getItem(CREATE_USER_COOLDOWN_KEY) || "0");
    if (!Number.isFinite(until) || until <= Date.now()) {
      window.sessionStorage.removeItem(CREATE_USER_COOLDOWN_KEY);
      return 0;
    }
    return Math.ceil((until - Date.now()) / 1000);
  } catch {
    return 0;
  }
}

export { type SystemRole, type ManagedUser, DEFAULT_SYSTEM_USERS, getUserDisplayCode };

export function UserManagement() {
  const queryClient = useQueryClient();
  const { user: currentAuthUser, refreshProfile } = useAuth();
  const { t, lang } = useI18n();

  const [users, setUsers] = useState<ManagedUser[]>(() => getStoredUsers());
  const [loading, setLoading] = useState(() => getStoredUsers().length === 0);
  const [syncing, setSyncing] = useState(false);
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState("all");
  const mutationVersionRef = useRef(0);
  const mountedRef = useRef(true);
  const creatingUserRef = useRef(false);
  const savingEditRef = useRef(false);
  const [rateLimitCooldown, setRateLimitCooldown] = useState<number>(() => readInitialCreateCooldown());

  const startCreateCooldown = useCallback((seconds: number) => {
    const safeSec = Math.max(1, Math.min(3600, Math.ceil(seconds)));
    try {
      if (typeof window !== "undefined") {
        window.sessionStorage.setItem(CREATE_USER_COOLDOWN_KEY, String(Date.now() + safeSec * 1000));
      }
    } catch {
      // Ignore storage error
    }
    setRateLimitCooldown(safeSec);
  }, []);

  const isCreateCooldownActive = rateLimitCooldown > 0;

  useEffect(() => {
    if (!isCreateCooldownActive) {
      try {
        if (typeof window !== "undefined") {
          window.sessionStorage.removeItem(CREATE_USER_COOLDOWN_KEY);
        }
      } catch {
        // Ignore storage error
      }
      return;
    }
    const timer = window.setInterval(() => {
      setRateLimitCooldown((prev) => {
        if (prev <= 1) {
          try {
            window.sessionStorage.removeItem(CREATE_USER_COOLDOWN_KEY);
          } catch {
            // Ignore storage error
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isCreateCooldownActive]);
  const usersLoadVersionRef = useRef(0);
  const auditLoadVersionRef = useRef(0);

  // Create Modal State
  const [modalOpen, setModalOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [deletingUserId, setDeletingUserId] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);

  // Create Form State: Strictly two roles (super_admin, sales_officer)
  const [formData, setFormData] = useState<{
    fullName: string;
    email: string;
    phone: string;
    password: string;
    role: SystemRole;
    is_active: boolean;
  }>({
    fullName: "",
    email: "",
    phone: "",
    password: "",
    role: "sales_officer",
    is_active: true,
  });

  // Edit Modal State
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<ManagedUser | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [showEditPassword, setShowEditPassword] = useState(false);

  // Full ERP Backup & Immutable Database Audit Log Viewer State
  const [exportingBackup, setExportingBackup] = useState(false);
  const [auditLogs, setAuditLogs] = useState<Array<{
    id: string;
    table_name: string;
    record_id: string;
    action: string;
    actor_id?: string | null;
    actor_name?: string | null;
    actor_email: string | null;
    actor_role: string | null;
    changed_fields: string[] | null;
    created_at: string;
  }>>([]);
  const [loadingAuditLogs, setLoadingAuditLogs] = useState(false);
  const [auditTableFilter, setAuditTableFilter] = useState("all");

  const loadAuditLogs = useCallback(async (tableFilter = auditTableFilter) => {
    const myVersion = ++auditLoadVersionRef.current;
    setLoadingAuditLogs(true);
    try {
      let query = supabase
        .from("audit_logs")
        .select("id, table_name, record_id, action, actor_id, actor_name, actor_email, actor_role, changed_fields, created_at")
        .order("created_at", { ascending: false })
        .limit(100);
      if (tableFilter && tableFilter !== "all") {
        query = query.eq("table_name", tableFilter);
      }
      const { data, error } = await query;
      if (!mountedRef.current || myVersion !== auditLoadVersionRef.current) return;
      if (error) {
        console.warn("[AuditLogs] Fetch notice:", error.message);
        toast.error(`Unable to load audit logs: ${error.message}`);
      } else if (Array.isArray(data)) {
        setAuditLogs(data as any);
      }
    } catch (err: any) {
      if (!mountedRef.current || myVersion !== auditLoadVersionRef.current) return;
      console.warn("[AuditLogs] Fetch exception:", err);
      toast.error(err?.message || "Failed to load audit logs");
    } finally {
      if (mountedRef.current && myVersion === auditLoadVersionRef.current) {
        setLoadingAuditLogs(false);
      }
    }
  }, [auditTableFilter]);

  useEffect(() => {
    void loadAuditLogs(auditTableFilter);
  }, [auditTableFilter, loadAuditLogs]);

  async function handleFullSystemBackup() {
    if (exportingBackup) return;
    setExportingBackup(true);
    try {
      const { totalRecords } = await exportAllLocalData({ pullCloudFirst: true });
      toast.success(`Full ERP JSON backup exported (${totalRecords.toLocaleString()} records across 19 tables).`);
    } catch (err: any) {
      toast.error(err?.message || "Failed to generate full ERP backup");
    } finally {
      setExportingBackup(false);
    }
  }
  const [editForm, setEditForm] = useState<{
    fullName: string;
    email: string;
    phone: string;
    role: SystemRole;
    is_active: boolean;
    newPassword?: string;
  }>({
    fullName: "",
    email: "",
    phone: "",
    role: "sales_officer",
    is_active: true,
    newPassword: "",
  });

  // Load and reconcile users from Supabase authoritatively (never resurrect remotely deleted users!)
  const loadUsers = useCallback(async (isManual = false) => {
    const startVersion = mutationVersionRef.current;
    const myVersion = ++usersLoadVersionRef.current;
    if (isManual) {
      setSyncing(true);
    } else if (getStoredUsers().length === 0) {
      setLoading(true);
    }

    try {
      const reconciled = await fetchManagedUsers();
      if (!mountedRef.current || myVersion !== usersLoadVersionRef.current) return;

      // Only re-merge with local store if an in-flight local mutation happened during this fetch;
      // otherwise trust `reconciled` authoritatively so remotely deleted users vanish cleanly.
      const finalList =
        mutationVersionRef.current !== startVersion
          ? mergeAndEnrichUsers(reconciled, getStoredUsers())
          : reconciled;
      setUsers(finalList);
      if (isManual) {
        toast.success("User directory synchronized!");
      }
    } catch (err: any) {
      if (!mountedRef.current || myVersion !== usersLoadVersionRef.current) return;
      console.warn("User fetch notice, using local store:", err);
      setUsers(getStoredUsers());
      if (isManual) {
        toast.error(err?.message || "Failed to synchronize user directory from cloud.");
      }
    } finally {
      if (mountedRef.current && myVersion === usersLoadVersionRef.current) {
        setLoading(false);
        setSyncing(false);
      }
    }
  }, []);

  useAutoSync(
    useCallback(() => {
      void loadUsers(false);
    }, [loadUsers]),
  );

  useEffect(() => {
    mountedRef.current = true;
    void loadUsers(false);

    let storageTimer: ReturnType<typeof setTimeout> | null = null;
    const handleStorageUpdate = () => {
      if (storageTimer) clearTimeout(storageTimer);
      storageTimer = setTimeout(() => {
        if (mountedRef.current) setUsers(getStoredUsers());
      }, 450);
    };
    window.addEventListener("sales_erp_storage_update", handleStorageUpdate);
    window.addEventListener("storage", handleStorageUpdate);

    let realtimeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleUsersReload = () => {
      if (realtimeTimer) clearTimeout(realtimeTimer);
      realtimeTimer = setTimeout(() => {
        if (mountedRef.current) void loadUsers(false);
      }, 450);
    };

    // Debounced Supabase Realtime Channel with unique name
    const usersChannel = supabase
      .channel(`users-page-realtime-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "users" }, scheduleUsersReload)
      .subscribe();

    return () => {
      mountedRef.current = false;
      if (storageTimer) clearTimeout(storageTimer);
      if (realtimeTimer) clearTimeout(realtimeTimer);
      try {
        if (usersChannel && supabase?.removeChannel) {
          supabase.removeChannel(usersChannel);
        }
      } catch {
        // ignore channel cleanup error
      }
      window.removeEventListener("sales_erp_storage_update", handleStorageUpdate);
      window.removeEventListener("storage", handleStorageUpdate);
    };
  }, [loadUsers]);

  // Filtered users for table
  const filteredUsers = useMemo(() => {
    const q = search.toLowerCase();
    return users.filter((u) => {
      const fullName = String(u.full_name || "").toLowerCase();
      const email = String(u.email || "").toLowerCase();
      const phone = String(u.phone || "").toLowerCase();
      const roleStr = String(u.role_name || u.role || "").toLowerCase();

      const matchesSearch =
        !q ||
        fullName.includes(q) ||
        email.includes(q) ||
        phone.includes(q) ||
        roleStr.includes(q);

      const { role: canonicalRole } = normalizeSystemRole(u.role_name || u.role);
      let matchesRole = true;
      if (roleFilter !== "all") {
        matchesRole = canonicalRole === roleFilter;
      }

      return matchesSearch && matchesRole;
    });
  }, [users, search, roleFilter]);

  // Role Statistics Summary
  const stats = useMemo(() => {
    let superAdminCount = 0;
    let salesOfficerCount = 0;

    users.forEach((u) => {
      const { role } = normalizeSystemRole(u.role_name || u.role);
      if (role === "super_admin" || role === "admin") {
        superAdminCount++;
      } else if (role === "sales_officer" || role === "sales_manager") {
        salesOfficerCount++;
      }
    });

    return {
      total: users.length,
      superAdminCount,
      salesOfficerCount,
    };
  }, [users]);

  // Reset create form
  const handleCloseModal = () => {
    setModalOpen(false);
    setFormData({
      fullName: "",
      email: "",
      phone: "",
      password: "",
      role: "sales_officer",
      is_active: true,
    });
    setShowPassword(false);
  };

  // Open Edit Modal prefilled with selected user's details (preserving ALL roles without silent demotion - CRUD-06)
  const handleOpenEdit = (user: ManagedUser) => {
    setEditingUser(user);
    const { role: normalizedRole } = normalizeSystemRole(user.role_name || user.role);

    setEditForm({
      fullName: user.full_name || "",
      email: user.email || "",
      phone: user.phone || "",
      role: normalizedRole,
      is_active: user.is_active !== false,
      newPassword: "",
    });
    setShowEditPassword(false);
    setEditModalOpen(true);
  };

  const handleCloseEditModal = () => {
    setEditModalOpen(false);
    setEditingUser(null);
    savingEditRef.current = false;
    setSavingEdit(false);
    setShowEditPassword(false);
  };

  // Submit Handler: Creates user via isolated Supabase Auth client & persists profile
  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingUserRef.current || submitting) return;

    if (rateLimitCooldown > 0) {
      toast.warning(
        lang === "bn"
          ? `নিরাপত্তার জন্য অনুগ্রহ করে আর ${rateLimitCooldown} সেকেন্ড অপেক্ষা করুন।`
          : `For security purposes, please wait ${rateLimitCooldown} seconds before creating another user.`,
      );
      return;
    }

    const name = sanitizeTextInput(formData.fullName, { maxLength: 160 });
    const email = sanitizeTextInput(formData.email, { maxLength: 254 }).toLowerCase();
    const rawPhone = sanitizePhoneInput(formData.phone);
    const phone = normalizePhoneNumber(rawPhone);
    const password = formData.password.trim();
    const { role } = normalizeSystemRole(formData.role);

    if (!name) {
      toast.error("Please enter the user's Full Name.");
      return;
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      toast.error("Please enter a valid email address.");
      return;
    }
    if (rawPhone && phone.replace(/\D/g, "").length < 7) {
      toast.error("Please enter a valid phone number (e.g. 017XXXXXXXX or +88017XXXXXXXX).");
      return;
    }
    const pwCheck = validatePasswordStrength(password);
    if (!pwCheck.valid) {
      toast.error(pwCheck.error || "Password must be at least 8 characters and include a letter and a number.");
      return;
    }

    // Check duplicate email in local state
    if (users.some((u) => (u.email || "").toLowerCase() === email)) {
      toast.error("A user with this email address already exists.");
      return;
    }

    // Enforce unique normalized phone among active users so phone login always resolves unambiguously
    if (phone && formData.is_active) {
      const phoneConflict = findConflictingActiveUserByPhone(phone, undefined, users);
      if (phoneConflict) {
        toast.error(
          `Phone number ${phone} is already assigned to active user "${phoneConflict.full_name || phoneConflict.email}".`,
        );
        return;
      }
    }

    creatingUserRef.current = true;
    setSubmitting(true);
    mutationVersionRef.current += 1;

    try {
      const { user: newUser } = await createManagedUser({
        fullName: name,
        email,
        phone,
        password,
        role,
        is_active: formData.is_active,
      });

      mutationVersionRef.current += 1;
      // Update local state immediately from authoritative reconciled localStore
      setUsers((prev) => [
        newUser,
        ...prev.filter((u) => u.id !== newUser.id && (u.email || "").toLowerCase() !== email),
      ]);

      // Explicit React-Query cache invalidation
      await queryClient.invalidateQueries({ queryKey: ["users"] });

      toast.success("User created successfully!");
      handleCloseModal();
    } catch (err: any) {
      console.error("Error creating user:", err);
      const isHourlyLimit = isHourlyEmailRateLimit(err);
      const cooldownSec = parseAuthRateLimitSeconds(err);
      if (isHourlyLimit) {
        toast.error(
          lang === "bn"
            ? "Supabase ইমেইল লিমিট শেষ (ঘণ্টায় ~২টি)। `create-erp-user` Edge Function ডিপ্লয় করুন অথবা Auth → Email-এ 'Confirm email' বন্ধ করুন / Custom SMTP যুক্ত করুন।"
            : "Supabase email rate limit exceeded (~2/hour on built-in mailer). Deploy the `create-erp-user` Edge Function, disable 'Confirm email', or configure Custom SMTP in Supabase Dashboard.",
          { duration: 9000 },
        );
      } else if (cooldownSec !== null) {
        startCreateCooldown(cooldownSec);
        toast.warning(
          lang === "bn"
            ? `Supabase Auth নিরাপত্তা সীমা সক্রিয় আছে। অনুগ্রহ করে ${cooldownSec} সেকেন্ড অপেক্ষা করে আবার চেষ্টা করুন।`
            : `Security cooldown active: please wait ${cooldownSec} seconds before creating another user.`,
          { duration: 6000 },
        );
      } else {
        toast.error(err.message || "Failed to create user. Please try again.");
      }
    } finally {
      creatingUserRef.current = false;
      setSubmitting(false);
    }
  };

  // Save Edit Handler: Updates profiles/users table, auth credentials, and local state
  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser || savingEditRef.current || savingEdit) return;
    savingEditRef.current = true;

    const name = sanitizeTextInput(editForm.fullName, { maxLength: 160 });
    const email = sanitizeTextInput(editForm.email, { maxLength: 254 }).toLowerCase();
    const rawPhone = sanitizePhoneInput(editForm.phone);
    const phone = normalizePhoneNumber(rawPhone);
    const newPassword = (editForm.newPassword || "").trim();

    if (!name) {
      savingEditRef.current = false;
      toast.error("Please enter a valid full name.");
      return;
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      savingEditRef.current = false;
      toast.error("Please enter a valid email address.");
      return;
    }
    if (rawPhone && phone.replace(/\D/g, "").length < 7) {
      savingEditRef.current = false;
      toast.error("Please enter a valid phone number (e.g. 017XXXXXXXX or +88017XXXXXXXX).");
      return;
    }

    // Check if new email is already taken by another user
    if (
      email !== (editingUser.email || "").toLowerCase() &&
      users.some((u) => u.id !== editingUser.id && (u.email || "").toLowerCase() === email)
    ) {
      savingEditRef.current = false;
      toast.error("A user with this email address already exists.");
      return;
    }

    if (newPassword) {
      const pwCheck = validatePasswordStrength(newPassword);
      if (!pwCheck.valid) {
        savingEditRef.current = false;
        toast.error(pwCheck.error || "New password must be at least 8 characters and include a letter and a number.");
        return;
      }
    }

    const isEditingSelf =
      currentAuthUser?.email?.toLowerCase() === (editingUser.email || "").toLowerCase() ||
      currentAuthUser?.id === editingUser.id;

    // [AUTH-08] Block self-demotion/deactivation and removing the last active Super Admin
    const prevRole = normalizeSystemRole(editingUser.role_name || editingUser.role).role;
    const requestedRole: SystemRole = normalizeSystemRole(editForm.role).role;
    if (isEditingSelf && (requestedRole !== prevRole || !editForm.is_active)) {
      savingEditRef.current = false;
      toast.error("Safety Guard: You cannot demote or deactivate your own active account.");
      return;
    }

    const wasActiveSuperAdmin = editingUser.is_active !== false && prevRole === "super_admin";
    const staysActiveSuperAdmin = editForm.is_active && requestedRole === "super_admin";
    if (wasActiveSuperAdmin && !staysActiveSuperAdmin) {
      const otherActiveSuperAdmins = users.filter(
        (u) =>
          u.id !== editingUser.id &&
          u.is_active !== false &&
          normalizeSystemRole(u.role_name || u.role).role === "super_admin",
      ).length;
      if (otherActiveSuperAdmins < 1) {
        savingEditRef.current = false;
        toast.error("Safety Guard: Cannot demote or deactivate the last active Super Admin account.");
        return;
      }
    }

    const finalRole: SystemRole = isEditingSelf ? prevRole : requestedRole;
    const finalIsActive = isEditingSelf ? true : editForm.is_active;

    // Enforce unique normalized phone among active users so phone login always resolves unambiguously
    if (phone && finalIsActive) {
      const phoneConflict = findConflictingActiveUserByPhone(phone, editingUser.id, users);
      if (phoneConflict) {
        savingEditRef.current = false;
        toast.error(
          `Phone number ${phone} is already assigned to active user "${phoneConflict.full_name || phoneConflict.email}".`,
        );
        return;
      }
    }

    setSavingEdit(true);
    mutationVersionRef.current += 1;
    try {
      const result = await updateManagedUser(
        editingUser,
        {
          fullName: name,
          email,
          phone,
          role: finalRole,
          is_active: finalIsActive,
          newPassword,
        },
        currentAuthUser
      );

      mutationVersionRef.current += 1;
      // Instantly update table row and user state without manual reload
      setUsers((prev) =>
        prev.map((u) =>
          u.id === editingUser.id ||
          u.id === result.user.id ||
          (u.email || "").toLowerCase() === editingUser.email.toLowerCase()
            ? result.user
            : u
        )
      );

      // Refresh auth profile if current user edited their own details
      if (isEditingSelf && refreshProfile) {
        try {
          await refreshProfile();
        } catch (refreshErr) {
          console.warn("Notice refreshing auth profile:", refreshErr);
        }
      }

      // Explicit React-Query cache invalidation
      await queryClient.invalidateQueries({ queryKey: ["users"] });

      if (result.warning) {
        toast.info(result.warning);
      } else if (result.credentialsUpdated) {
        toast.success("Authentication credentials (email/password) and profile updated successfully!");
      } else {
        toast.success("User profile metadata updated successfully!");
      }
      handleCloseEditModal();
    } catch (err: any) {
      console.error("Error updating user:", err);
      toast.error(err.message || "Failed to update user profile.");
    } finally {
      savingEditRef.current = false;
      setSavingEdit(false);
    }
  };

  // Delete Handler with Safety Guard against self-deletion, double-click lock, and tombstone persistence
  const handleDeleteUser = async (user: ManagedUser) => {
    if (deletingUserId) return;
    const userEmailLower = (user.email || "").toLowerCase();
    const isSelf =
      (userEmailLower && currentAuthUser?.email?.toLowerCase() === userEmailLower) ||
      currentAuthUser?.id === user.id;

    if (isSelf) {
      toast.error("Safety Guard: You cannot delete your own Super Admin account.");
      return;
    }

    // [AUTH-08] Prevent deleting the last active Super Admin account
    const targetRole = normalizeSystemRole(user.role_name || user.role).role;
    if (user.is_active !== false && targetRole === "super_admin") {
      const remainingActiveSuperAdmins = users.filter(
        (u) =>
          u.id !== user.id &&
          u.is_active !== false &&
          normalizeSystemRole(u.role_name || u.role).role === "super_admin",
      ).length;
      if (remainingActiveSuperAdmins < 1) {
        toast.error("Safety Guard: Cannot delete the last active Super Admin account.");
        return;
      }
    }

    const displayName = user.full_name || user.email || "this user";
    const confirmed = window.confirm(
      `Are you sure you want to delete user "${displayName}" (${user.email || "no email"})? This action cannot be undone.`
    );
    if (!confirmed) return;

    setDeletingUserId(user.id);
    mutationVersionRef.current += 1;
    try {
      const delRes: any = await deleteManagedUser(user, currentAuthUser);
      mutationVersionRef.current += 1;

      if (delRes?.mode === "deactivated") {
        setUsers((prev) =>
          prev.map((u) =>
            u.id === user.id || (userEmailLower && (u.email || "").toLowerCase() === userEmailLower)
              ? { ...u, is_active: false }
              : u
          )
        );
        await queryClient.invalidateQueries({ queryKey: ["users"] });
        toast.info(
          delRes.message ||
            "User has historical ERP records and was deactivated instead of permanently deleted."
        );
      } else {
        setUsers((prev) =>
          prev.filter((u) => u.id !== user.id && (!userEmailLower || (u.email || "").toLowerCase() !== userEmailLower))
        );
        await queryClient.invalidateQueries({ queryKey: ["users"] });
        toast.success("User deleted successfully!");
      }
    } catch (err: any) {
      console.error("Error deleting user:", err);
      toast.error(err.message || "Failed to delete user record.");
    } finally {
      setDeletingUserId(null);
    }
  };

  const getRoleBadge = (roleStr?: string) => {
    const { role, role_name } = normalizeSystemRole(roleStr);
    if (role === "super_admin" || role === "admin") {
      return (
        <Badge className="bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300 border-purple-200 dark:border-purple-800 flex items-center gap-1 font-medium">
          <ShieldCheck className="h-3 w-3" /> {role_name}
        </Badge>
      );
    }
    if (role === "sales_manager") {
      return (
        <Badge className="bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300 border-blue-200 dark:border-blue-800 flex items-center gap-1 font-medium">
          <ShieldCheck className="h-3 w-3" /> {role_name}
        </Badge>
      );
    }
    if (role === "accountant") {
      return (
        <Badge className="bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 border-amber-200 dark:border-amber-800 flex items-center gap-1 font-medium">
          <User className="h-3 w-3" /> {role_name}
        </Badge>
      );
    }
    if (role === "distributor") {
      return (
        <Badge className="bg-cyan-100 text-cyan-800 dark:bg-cyan-950 dark:text-cyan-300 border-cyan-200 dark:border-cyan-800 flex items-center gap-1 font-medium">
          <User className="h-3 w-3" /> {role_name}
        </Badge>
      );
    }
    return (
      <Badge className="bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800 flex items-center gap-1 font-medium">
        <User className="h-3 w-3" /> {role_name}
      </Badge>
    );
  };

  const formatDate = (dateStr?: string) => {
    if (!dateStr) return "—";
    try {
      const d = new Date(dateStr);
      if (isNaN(d.getTime())) return "—";
      return d.toLocaleDateString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
      });
    } catch {
      return "—";
    }
  };

  const activeSuperAdminCount = useMemo(
    () =>
      users.filter(
        (u) =>
          u.is_active !== false &&
          normalizeSystemRole(u.role_name || u.role).role === "super_admin",
      ).length,
    [users],
  );

  const isEditingSelf = Boolean(
    editingUser &&
      ((editingUser.email && currentAuthUser?.email?.toLowerCase() === editingUser.email.toLowerCase()) ||
        currentAuthUser?.id === editingUser.id)
  );

  const isEditingLastSuperAdmin = Boolean(
    editingUser &&
      editingUser.is_active !== false &&
      normalizeSystemRole(editingUser.role_name || editingUser.role).role === "super_admin" &&
      activeSuperAdminCount <= 1,
  );

  return (
    <div className="space-y-5">
      {/* Header Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-foreground flex items-center gap-2">
            <Users className="h-5 w-5 text-primary" />
            User Management
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Super Admin portal to provision and manage system users (Super Admin & Sales Officer accounts).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleFullSystemBackup()}
            disabled={exportingBackup}
            className="gap-1.5"
            title="Pull fresh cloud data and download full ERP JSON recovery backup"
          >
            {exportingBackup ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            Full ERP Backup
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void loadUsers(true)}
            disabled={syncing}
            className="gap-1.5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
            Live Sync
          </Button>
          <Button
            onClick={() => setModalOpen(true)}
            className="gap-1.5 shadow-sm"
            size="sm"
          >
            <UserPlus className="h-4 w-4" />
            + Add New User
          </Button>
        </div>
      </div>

      {/* Summary KPI Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Card interactive>
          <CardContent className="p-4 flex items-center gap-3.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sky-500/12 text-sky-600 dark:bg-sky-500/15 dark:text-sky-400 ring-1 ring-inset ring-sky-500/20">
              <Users className="h-5 w-5" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground font-medium">Total Registered Users</p>
              <p className="text-xl font-bold tabular-nums tracking-tight text-foreground mt-0.5">{stats.total}</p>
            </div>
          </CardContent>
        </Card>

        <Card interactive>
          <CardContent className="p-4 flex items-center gap-3.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-purple-500/12 text-purple-600 dark:bg-purple-500/15 dark:text-purple-400 ring-1 ring-inset ring-purple-500/20">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground font-medium">Super Admins</p>
              <p className="text-xl font-bold tabular-nums tracking-tight text-foreground mt-0.5">{stats.superAdminCount}</p>
            </div>
          </CardContent>
        </Card>

        <Card interactive>
          <CardContent className="p-4 flex items-center gap-3.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/12 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400 ring-1 ring-inset ring-emerald-500/20">
              <User className="h-5 w-5" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground font-medium">Sales Officers</p>
              <p className="text-xl font-bold tabular-nums tracking-tight text-foreground mt-0.5">{stats.salesOfficerCount}</p>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Filter and Search Bar */}
      <Card>
        <CardContent className="p-3">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Search by full name, email, phone number, or role..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-9 h-9 text-xs"
              />
            </div>
            <div className="w-full sm:w-52">
              <Select
                value={roleFilter}
                onChange={(e) => setRoleFilter(e.target.value)}
                className="h-9 text-xs"
              >
                <option value="all">All Roles</option>
                <option value="super_admin">Super Admin</option>
                <option value="admin">Admin</option>
                <option value="sales_manager">Sales Manager</option>
                <option value="accountant">Accountant</option>
                <option value="distributor">Distributor</option>
                <option value="sales_officer">Sales Officer</option>
              </Select>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Users Table */}
      <Card className="overflow-hidden">
        <CardContent className="p-0">
          {loading && users.length === 0 ? (
            <div className="flex h-64 items-center justify-center">
              <Loader2 className="h-6 w-6 animate-spin text-primary" />
            </div>
          ) : filteredUsers.length === 0 ? (
            <EmptyState
              icon={<Users className="h-10 w-10 text-muted-foreground" />}
              title="No Users Found"
              description={search ? "Try adjusting your search query or role filter." : "Click '+ Add New User' to provision the first account."}
            />
          ) : (
            <div>
              {/* Mobile & Tablet Cards (< 1024px) */}
              <div data-mobile-card-stack="" className="block lg:hidden">
                {filteredUsers.map((u) => {
                  const isSelf =
                    (Boolean(u.email) && currentAuthUser?.email?.toLowerCase() === (u.email || "").toLowerCase()) ||
                    currentAuthUser?.id === u.id;
                  const safeName = (u.full_name || u.email || "User").trim();
                  const initial = (safeName.charAt(0) || "U").toUpperCase();

                  return (
                    <div key={u.id} className="p-3.5 space-y-2.5 bg-card/50 hover:bg-muted/30 transition-colors">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className="flex h-9 w-9 items-center justify-center rounded-full bg-primary/10 text-primary font-bold text-sm shrink-0">
                            {initial}
                          </div>
                          <div className="min-w-0">
                            <p className="font-semibold text-sm text-foreground flex items-center gap-1.5 truncate">
                              {safeName}
                              {isSelf && (
                                <Badge variant="outline" className="text-[10px] py-0 px-1 font-normal text-muted-foreground shrink-0">
                                  You
                                </Badge>
                              )}
                            </p>
                            <span
                              className="inline-flex items-center gap-1 text-[11px] font-mono text-muted-foreground"
                              title={`Internal UUID: ${u.id}`}
                            >
                              <span className="text-[10px] font-sans font-medium text-muted-foreground/70">ID:</span>
                              <span className="font-semibold text-foreground/80">{getUserDisplayCode(u, users)}</span>
                            </span>
                          </div>
                        </div>

                        <div className="shrink-0 flex items-center gap-1.5">
                          {getRoleBadge(u.role_name || u.role)}
                        </div>
                      </div>

                      <div className="text-xs space-y-1 text-muted-foreground">
                        <div className="flex items-center gap-1.5 font-mono">
                          <Mail className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">{u.email}</span>
                        </div>
                        {u.phone && (
                          <div className="flex items-center gap-1.5 font-mono">
                            <Phone className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                            <a href={`tel:${u.phone}`} className="hover:text-primary transition-colors">
                              {u.phone}
                            </a>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center justify-between pt-1 border-t border-border/40 text-xs">
                        <div className="flex items-center gap-2 text-muted-foreground">
                          {u.is_active !== false ? (
                            <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              Active
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-muted-foreground font-medium">
                              Inactive
                            </span>
                          )}
                          <span>•</span>
                          <span>{formatDate(u.created_at)}</span>
                        </div>

                        <div className="flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => handleOpenEdit(u)}
                            title={`Edit ${u.full_name}`}
                            className="h-8 w-8 text-foreground hover:text-primary"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          {isSelf ? (
                            <Button
                              variant="ghost"
                              size="icon"
                              disabled
                              className="h-8 w-8 opacity-30 cursor-not-allowed text-muted-foreground"
                              title="Safety Guard: You cannot delete your own account"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          ) : (
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => handleDeleteUser(u)}
                              disabled={deletingUserId === u.id}
                              title={`Delete ${safeName}`}
                              className="h-8 w-8 text-destructive hover:bg-destructive/10"
                            >
                              {deletingUserId === u.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" />
                              )}
                            </Button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Desktop Table (screens lg+ >= 1024px) */}
              <div className="hidden lg:block">
                <Table containerClassName="max-h-[calc(100vh-310px)]">
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="min-w-[180px]">Full Name</TableHead>
                      <TableHead className="min-w-[200px]">Email</TableHead>
                      <TableHead className="min-w-[140px]">Phone Number</TableHead>
                      <TableHead className="min-w-[140px]">Role</TableHead>
                      <TableHead className="min-w-[120px]">Created Date</TableHead>
                      <TableHead className="w-24">Status</TableHead>
                      <TableHead className="text-right w-24">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredUsers.map((u) => {
                      const isSelf =
                        (Boolean(u.email) && currentAuthUser?.email?.toLowerCase() === (u.email || "").toLowerCase()) ||
                        currentAuthUser?.id === u.id;
                      const safeName = (u.full_name || u.email || "User").trim();
                      const initial = (safeName.charAt(0) || "U").toUpperCase();

                      return (
                        <TableRow key={u.id}>
                          {/* Full Name */}
                          <TableCell>
                            <div className="flex items-center gap-2.5">
                              <div className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/10 text-primary font-semibold text-xs shrink-0">
                                {initial}
                              </div>
                              <div>
                                <p className="font-medium text-xs text-foreground flex items-center gap-1.5">
                                  {safeName}
                                  {isSelf && (
                                    <Badge variant="outline" className="text-[10px] py-0 px-1 font-normal text-muted-foreground">
                                      You
                                    </Badge>
                                  )}
                                </p>
                                <span
                                  className="inline-flex items-center gap-1 text-[11px] font-mono text-muted-foreground"
                                  title={`Internal UUID: ${u.id}`}
                                >
                                  <span className="text-[10px] font-sans font-medium text-muted-foreground/70">ID:</span>
                                  <span className="font-semibold text-foreground/80">{getUserDisplayCode(u, users)}</span>
                                </span>
                              </div>
                            </div>
                          </TableCell>

                          {/* Email */}
                          <TableCell>
                            <div className="flex items-center gap-1.5 text-xs text-foreground font-mono">
                              <Mail className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                              <span>{u.email}</span>
                            </div>
                          </TableCell>

                          {/* Phone Number */}
                          <TableCell>
                            {u.phone ? (
                              <div className="flex items-center gap-1.5 text-xs text-foreground font-mono">
                                <Phone className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                                <span>{u.phone}</span>
                              </div>
                            ) : (
                              <span className="text-xs text-muted-foreground">—</span>
                            )}
                          </TableCell>

                          {/* Role */}
                          <TableCell>
                            {getRoleBadge(u.role_name || u.role)}
                          </TableCell>

                          {/* Created Date */}
                          <TableCell>
                            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                              <Calendar className="h-3.5 w-3.5 shrink-0" />
                              <span>{formatDate(u.created_at)}</span>
                            </div>
                          </TableCell>

                          {/* Status */}
                          <TableCell>
                            {u.is_active !== false ? (
                              <span className="inline-flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400 font-medium">
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                Active
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground font-medium">
                                Inactive
                              </span>
                            )}
                          </TableCell>

                          {/* Actions: Edit & Delete */}
                          <TableCell className="text-right">
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => handleOpenEdit(u)}
                                title={`Edit ${u.full_name}`}
                                className="h-8 w-8 text-foreground hover:text-primary"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </Button>

                              {isSelf ? (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  disabled
                                  className="h-8 w-8 opacity-30 cursor-not-allowed text-muted-foreground"
                                  title="Safety Guard: You cannot delete your own account"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              ) : (
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  onClick={() => handleDeleteUser(u)}
                                  disabled={deletingUserId === u.id}
                                  title={`Delete ${safeName}`}
                                  className="h-8 w-8 text-destructive hover:bg-destructive/10"
                                >
                                  {deletingUserId === u.id ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : (
                                    <Trash2 className="h-3.5 w-3.5" />
                                  )}
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Immutable Database Audit Trail (Auto-populated by Postgres Triggers) */}
      <Card className="overflow-hidden">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between p-4 border-b border-border/60">
          <div>
            <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
              <History className="h-4 w-4 text-primary" />
              Immutable System Audit Trail
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Server-enforced append-only log of orders, collections, inventory, procurement, and user/role changes.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Select
              value={auditTableFilter}
              onChange={(e) => setAuditTableFilter(e.target.value)}
              className="h-8 text-xs w-44"
            >
              <option value="all">All Modules</option>
              <option value="orders">Orders & Invoices</option>
              <option value="collections">Collections</option>
              <option value="stock_transactions">Inventory / Stock</option>
              <option value="users">Users & Roles</option>
              <option value="purchase_invoices">Purchase Invoices</option>
              <option value="supplier_payments">Supplier Payments</option>
              <option value="expenses">Expenses</option>
              <option value="products">Products</option>
              <option value="customers">Customers</option>
              <option value="handovers">Handovers</option>
            </Select>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void loadAuditLogs(auditTableFilter)}
              disabled={loadingAuditLogs}
              className="h-8 gap-1.5 text-xs"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingAuditLogs ? "animate-spin" : ""}`} />
              Refresh
            </Button>
          </div>
        </div>
        <CardContent className="p-0">
          {loadingAuditLogs && auditLogs.length === 0 ? (
            <div className="flex h-36 items-center justify-center">
              <Loader2 className="h-5 w-5 animate-spin text-primary" />
            </div>
          ) : auditLogs.length === 0 ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              No audit trail entries recorded for this filter yet. New database mutations will appear here automatically.
            </div>
          ) : (
            <>
              {/* Mobile & Tablet Stacked Audit Trail Cards (< 1024px) */}
              <div data-mobile-card-stack="" className="block lg:hidden max-h-96 overflow-y-auto">
                {auditLogs.map((log) => (
                  <div key={log.id} className="space-y-2 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold text-sm text-foreground break-words">
                          {log.actor_name || log.actor_email || "System / Trigger"}
                        </p>
                        <p className="text-[11px] font-mono text-muted-foreground mt-0.5">
                          {new Date(log.created_at).toLocaleString()}
                        </p>
                      </div>
                      <Badge
                        variant={
                          log.action === "DELETE"
                            ? "destructive"
                            : log.action === "INSERT"
                              ? "default"
                              : "secondary"
                        }
                        className="text-[10px] shrink-0"
                      >
                        {log.action}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-border/50">
                      <Badge variant="outline" className="text-[10px] font-mono">
                        {log.table_name}
                      </Badge>
                      {log.actor_role && (
                        <Badge variant="secondary" className="text-[10px]">
                          {log.actor_role}
                        </Badge>
                      )}
                      {log.record_id && (
                        <span className="text-[10px] font-mono text-muted-foreground ml-auto">
                          ID: {String(log.record_id).slice(0, 12)}
                        </span>
                      )}
                    </div>
                    {Array.isArray(log.changed_fields) && log.changed_fields.length > 0 && (
                      <p className="text-[11px] text-muted-foreground break-words">
                        <span className="font-semibold text-foreground/80">Fields:</span>{" "}
                        {log.changed_fields.join(", ")}
                      </p>
                    )}
                  </div>
                ))}
              </div>
              {/* Desktop Audit Trail Table (>= 1024px) */}
              <div className="hidden lg:block overflow-x-auto max-h-80">
                <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="text-xs">Timestamp</TableHead>
                    <TableHead className="text-xs">Actor</TableHead>
                    <TableHead className="text-xs">Module</TableHead>
                    <TableHead className="text-xs">Action</TableHead>
                    <TableHead className="text-xs">Changed Fields</TableHead>
                    <TableHead className="text-xs">Record ID</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {auditLogs.map((log) => (
                    <TableRow key={log.id}>
                      <TableCell className="text-xs whitespace-nowrap text-muted-foreground font-mono">
                        {new Date(log.created_at).toLocaleString()}
                      </TableCell>
                      <TableCell className="text-xs whitespace-nowrap">
                        <div className="font-medium text-foreground">
                          {log.actor_name || log.actor_email || "System / Trigger"}
                        </div>
                        {log.actor_email && log.actor_name && log.actor_name !== log.actor_email && (
                          <div className="text-[10px] text-muted-foreground font-mono">{log.actor_email}</div>
                        )}
                        {log.actor_role && (
                          <div className="text-[10px] text-muted-foreground">{log.actor_role}</div>
                        )}
                      </TableCell>
                      <TableCell className="text-xs font-mono whitespace-nowrap">{log.table_name}</TableCell>
                      <TableCell className="text-xs whitespace-nowrap">
                        <Badge
                          variant={
                            log.action === "DELETE"
                              ? "destructive"
                              : log.action === "INSERT"
                                ? "default"
                                : "secondary"
                          }
                          className="text-[10px]"
                        >
                          {log.action}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground max-w-xs truncate">
                        {Array.isArray(log.changed_fields) && log.changed_fields.length > 0
                          ? log.changed_fields.join(", ")
                          : "—"}
                      </TableCell>
                      <TableCell className="text-[11px] font-mono text-muted-foreground whitespace-nowrap">
                        {String(log.record_id || "").slice(0, 12)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Add New User Modal: Strictly Two Roles */}
      <Dialog
        open={modalOpen}
        onClose={handleCloseModal}
        title="Add New User Account"
        size="md"
      >
        <form onSubmit={handleCreateUser} className="space-y-4">
          <p className="text-xs text-muted-foreground leading-relaxed -mt-2">
            Create a new authorized login credential with system permissions (Super Admin or Sales Officer).
          </p>

          {/* Auth Rate-Limit / Security Cooldown Reminder */}
          {rateLimitCooldown > 0 && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-300"
            >
              <Clock className="h-4 w-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              <div className="space-y-0.5">
                <p className="font-semibold">
                  {lang === "bn"
                    ? `নিরাপত্তা কুলডাউন সক্রিয় (${rateLimitCooldown} সেকেন্ড বাকি)`
                    : `Security cooldown active (${rateLimitCooldown}s remaining)`}
                </p>
                <p className="text-[11px] opacity-90 leading-snug">
                  {lang === "bn"
                    ? "একটানা দ্রুত অনুরোধ ঠেকাতে Supabase Auth সাময়িকভাবে নতুন ইউজার তৈরি স্থগিত রেখেছে। কাউন্টডাউন শেষ হলেই আবার চেষ্টা করতে পারবেন।"
                    : "Supabase Auth temporarily pauses rapid signup requests to prevent spam. You can submit again once the countdown finishes."}
                </p>
              </div>
            </div>
          )}

          {/* Full Name */}
          <div className="space-y-1.5">
            <Label htmlFor="user-fullname" className="text-xs font-semibold">
              Full Name <span className="text-destructive">*</span>
            </Label>
            <div className="relative">
              <User className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                id="user-fullname"
                type="text"
                required
                placeholder="e.g. Tanvir Ahmed"
                value={formData.fullName}
                onChange={(e) => setFormData({ ...formData, fullName: e.target.value })}
                className="pl-9 h-9 text-xs"
              />
            </div>
          </div>

          {/* Email */}
          <div className="space-y-1.5">
            <Label htmlFor="user-email" className="text-xs font-semibold">
              Email Address <span className="text-destructive">*</span>
            </Label>
            <div className="relative">
              <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                id="user-email"
                type="email"
                required
                placeholder="e.g. tanvir@hamko.com.bd"
                value={formData.email}
                onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                className="pl-9 h-9 text-xs"
              />
            </div>
          </div>

          {/* Phone Number */}
          <div className="space-y-1.5">
            <Label htmlFor="user-phone" className="text-xs font-semibold">
              Phone Number
            </Label>
            <div className="relative">
              <Phone className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                id="user-phone"
                type="tel"
                placeholder="e.g. 01711234567 or +880 1711-234567"
                value={formData.phone}
                onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                className="pl-9 h-9 text-xs"
              />
            </div>
            <p className="text-[11px] text-muted-foreground">
              Automatically normalized and usable as a login username (must be unique among active users).
            </p>
          </div>

          {/* Password */}
          <div className="space-y-1.5">
            <Label htmlFor="user-password" className="text-xs font-semibold">
              Password <span className="text-destructive">*</span>
            </Label>
            <div className="relative">
              <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                id="user-password"
                type={showPassword ? "text" : "password"}
                required
                minLength={8}
                placeholder="Min 8 chars, letter + number"
                value={formData.password}
                onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                className="pl-9 pr-9 h-9 text-xs"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                tabIndex={-1}
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            <p className="text-[11px] text-muted-foreground">
              User will log in using this password.
            </p>
          </div>

          {/* Role Dropdown: STRICTLY TWO ROLES */}
          <div className="space-y-1.5">
            <Label htmlFor="user-role" className="text-xs font-semibold">
              Role <span className="text-destructive">*</span>
            </Label>
            <Select
              id="user-role"
              value={formData.role}
              onChange={(e) => setFormData({ ...formData, role: e.target.value as SystemRole })}
              className="h-9 text-xs"
            >
              <option value="super_admin">Super Admin (Full System & User Management Access)</option>
              <option value="admin">Admin (Administrative Access)</option>
              <option value="sales_manager">Sales Manager (Team & Catalog Management)</option>
              <option value="accountant">Accountant (Financial & Ledger Access)</option>
              <option value="distributor">Distributor (Order & Inventory Access)</option>
              <option value="sales_officer">Sales Officer (Field Orders, Collections & SFA)</option>
            </Select>
            <p className="text-[11px] text-muted-foreground">
              Select &quot;Super Admin&quot; for complete administrative access or &quot;Sales Officer&quot; for field operations.
            </p>
          </div>

          {/* Account Status */}
          <div className="space-y-1.5">
            <Label htmlFor="user-status" className="text-xs font-semibold">
              Account Status
            </Label>
            <Select
              id="user-status"
              value={formData.is_active ? "active" : "inactive"}
              onChange={(e) => setFormData({ ...formData, is_active: e.target.value === "active" })}
              className="h-9 text-xs"
            >
              <option value="active">Active (Access Allowed)</option>
              <option value="inactive">Inactive (Access Suspended)</option>
            </Select>
          </div>

          {/* Actions */}
          <div className="flex justify-end gap-2 pt-3 border-t">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleCloseModal}
              disabled={submitting}
            >
              {t("cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={submitting || rateLimitCooldown > 0}
              className="gap-1.5"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Creating User...
                </>
              ) : rateLimitCooldown > 0 ? (
                <>
                  <Clock className="h-4 w-4" />
                  {lang === "bn" ? `অপেক্ষা করুন (${rateLimitCooldown}s)` : `Wait ${rateLimitCooldown}s...`}
                </>
              ) : (
                <>
                  <UserPlus className="h-4 w-4" />
                  Create User
                </>
              )}
            </Button>
          </div>
        </form>
      </Dialog>

      {/* Edit User Modal: Unlocked Email, Phone Number, and Optional Password Reset */}
      <Dialog
        open={editModalOpen}
        onClose={handleCloseEditModal}
        title="Edit User Profile & Role"
        size="md"
      >
        {editingUser && (
          <form onSubmit={handleSaveEdit} className="space-y-4">
            <div className="flex items-center justify-between p-2.5 rounded-lg bg-muted/40 border border-border/60 -mt-1">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="flex h-8 w-8 items-center justify-center rounded-full bg-primary/10 text-primary font-semibold text-xs shrink-0">
                  {((editingUser.full_name || editingUser.email || "U").trim().charAt(0) || "U").toUpperCase()}
                </div>
                <div className="truncate">
                  <p className="text-xs font-semibold text-foreground truncate">{editingUser.full_name || editingUser.email || "User"}</p>
                  <p className="text-[11px] text-muted-foreground truncate font-mono">{editingUser.email}</p>
                </div>
              </div>
              <Badge variant="secondary" className="font-mono text-[11px] shrink-0 font-medium">
                ID: {getUserDisplayCode(editingUser, users)}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed -mt-1">
              Update user credentials, phone number, and system role permissions.
            </p>

            {/* Full Name */}
            <div className="space-y-1.5">
              <Label htmlFor="edit-user-fullname" className="text-xs font-semibold">
                Full Name <span className="text-destructive">*</span>
              </Label>
              <div className="relative">
                <User className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  id="edit-user-fullname"
                  type="text"
                  required
                  value={editForm.fullName}
                  onChange={(e) => setEditForm({ ...editForm, fullName: e.target.value })}
                  className="pl-9 h-9 text-xs"
                />
              </div>
            </div>

            {/* Email Address: Editable only for self; locked for other users to prevent Supabase Auth lockout */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="edit-user-email" className="text-xs font-semibold">
                  Email Address <span className="text-destructive">*</span>
                </Label>
                {!isEditingSelf && (
                  <Badge variant="outline" className="text-[10px] text-amber-600 border-amber-300 dark:border-amber-700">
                    Auth Login Locked
                  </Badge>
                )}
              </div>
              <div className="relative">
                <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  id="edit-user-email"
                  type="email"
                  required
                  disabled={!isEditingSelf}
                  value={editForm.email}
                  onChange={(e) => setEditForm({ ...editForm, email: e.target.value })}
                  className={`pl-9 h-9 text-xs ${!isEditingSelf ? "bg-muted/50 cursor-not-allowed opacity-80" : ""}`}
                  placeholder="e.g. tanvir@hamko.com.bd"
                />
              </div>
              <p className="text-[11px] text-muted-foreground">
                {isEditingSelf
                  ? "Email serves as your unique Supabase Auth login credential."
                  : "Login email is locked when editing other users so it stays synced with Supabase Auth (change via Supabase Auth Dashboard)."}
              </p>
            </div>

            {/* Phone Number: Editable */}
            <div className="space-y-1.5">
              <Label htmlFor="edit-user-phone" className="text-xs font-semibold">
                Phone Number
              </Label>
              <div className="relative">
                <Phone className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  id="edit-user-phone"
                  type="tel"
                  placeholder="e.g. 01711234567 or +880 1711-234567"
                  value={editForm.phone}
                  onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })}
                  className="pl-9 h-9 text-xs"
                />
              </div>
              <p className="text-[11px] text-muted-foreground">
                Normalized automatically and usable interchangeably with email for sign-in (unique per active user).
              </p>
            </div>

            {/* Role Dropdown: STRICTLY TWO ROLES */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="edit-user-role" className="text-xs font-semibold">
                  Role <span className="text-destructive">*</span>
                </Label>
                {isEditingSelf && (
                  <Badge variant="outline" className="text-[10px] text-amber-600 border-amber-300 dark:border-amber-700">
                    Self-Demotion Guard Active
                  </Badge>
                )}
              </div>
              <Select
                id="edit-user-role"
                value={editForm.role}
                onChange={(e) => setEditForm({ ...editForm, role: e.target.value as SystemRole })}
                disabled={isEditingSelf || isEditingLastSuperAdmin}
                className={`h-9 text-xs ${isEditingSelf || isEditingLastSuperAdmin ? "bg-muted/50 cursor-not-allowed opacity-80" : ""}`}
              >
                <option value="super_admin">Super Admin (Full System & User Management Access)</option>
                <option value="admin">Admin (Administrative Access)</option>
                <option value="sales_manager">Sales Manager (Team & Catalog Management)</option>
                <option value="accountant">Accountant (Financial & Ledger Access)</option>
                <option value="distributor">Distributor (Order & Inventory Access)</option>
                <option value="sales_officer">Sales Officer (Field Orders, Collections & SFA)</option>
              </Select>
              {isEditingSelf ? (
                <p className="text-[11px] text-amber-600 dark:text-amber-400 font-medium">
                  Safety Guard: You cannot demote or change your own role to prevent lockout.
                </p>
              ) : isEditingLastSuperAdmin ? (
                <p className="text-[11px] text-amber-600 dark:text-amber-400 font-medium">
                  Safety Guard: At least one active Super Admin must remain in the system.
                </p>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  Select &quot;Super Admin&quot; for complete administrative access or &quot;Sales Officer&quot; for field operations.
                </p>
              )}
            </div>

            {/* Status Toggle / Select */}
            <div className="space-y-1.5">
              <Label htmlFor="edit-user-status" className="text-xs font-semibold">
                Account Status
              </Label>
              <Select
                id="edit-user-status"
                value={editForm.is_active ? "active" : "inactive"}
                onChange={(e) => setEditForm({ ...editForm, is_active: e.target.value === "active" })}
                disabled={isEditingSelf || isEditingLastSuperAdmin}
                className={`h-9 text-xs ${isEditingSelf || isEditingLastSuperAdmin ? "bg-muted/50 cursor-not-allowed opacity-80" : ""}`}
              >
                <option value="active">Active (Access Allowed)</option>
                <option value="inactive">Inactive (Access Suspended)</option>
              </Select>
              {isEditingSelf ? (
                <p className="text-[11px] text-muted-foreground">
                  You cannot deactivate your own account while logged in.
                </p>
              ) : isEditingLastSuperAdmin ? (
                <p className="text-[11px] text-amber-600 dark:text-amber-400 font-medium">
                  Cannot deactivate the last active Super Admin account.
                </p>
              ) : null}
            </div>

            {/* New Password (Optional) */}
            <div className="space-y-1.5">
              <Label htmlFor="edit-user-password" className="text-xs font-semibold">
                New Password
              </Label>
              <div className="relative">
                <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  id="edit-user-password"
                  type={showEditPassword ? "text" : "password"}
                  minLength={8}
                  placeholder="Min 8 chars, letter + number (optional)"
                  value={editForm.newPassword || ""}
                  onChange={(e) => setEditForm({ ...editForm, newPassword: e.target.value })}
                  className="pl-9 pr-9 h-9 text-xs"
                />
                <button
                  type="button"
                  onClick={() => setShowEditPassword(!showEditPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  tabIndex={-1}
                >
                  {showEditPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              <p className="text-[11px] text-muted-foreground">
                Leave blank to keep the current password.
              </p>
            </div>

            {/* Actions */}
            <div className="flex justify-end gap-2 pt-3 border-t">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleCloseEditModal}
                disabled={savingEdit}
              >
                {t("cancel")}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={savingEdit}
                className="gap-1.5"
              >
                {savingEdit ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Updating...
                  </>
                ) : (
                  <>
                    <Pencil className="h-4 w-4" />
                    Save Changes
                  </>
                )}
              </Button>
            </div>
          </form>
        )}
      </Dialog>
    </div>
  );
}
