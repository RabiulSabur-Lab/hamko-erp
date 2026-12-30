import { useEffect, useState, useMemo, useRef } from "react";
import { supabase, type Notification } from "@/lib/supabase";
import { fetchAllPaginated } from "@/lib/supabaseQuery";
import { useTranslation } from "@/lib/i18n";
import { useAuth } from "@/lib/auth";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty";
import { timeAgo, formatCurrency, cn } from "@/lib/utils";
import { Bell, CheckCheck, Loader2, AlertTriangle, DollarSign, Target, Package, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  getNotifications,
  deleteNotification,
  clearReadNotifications,
  getDeletedIds,
  saveDeletedId,
  markDeleteInFlight,
  clearDeleteInFlight,
  isDeleteInFlight,
} from "@/utils/localStore";
import { sanitizePayload, generateUuid, isValidUuid } from "@/lib/payloadSanitizer";
import { needsStockReplenishment, getEffectiveStockQuantity } from "@/utils/productUtils";
import { useAutoSync } from "@/hooks/useAutoSync";

const typeIcons: Record<string, any> = {
  "Due Reminder": DollarSign,
  "Low Stock": AlertTriangle,
  "Sales Target": Target,
  "Order Status": Package,
  "General": Bell,
};

const typeColors: Record<string, string> = {
  "Due Reminder": "text-amber-600 bg-amber-50 dark:bg-amber-950/30",
  "Low Stock": "text-rose-600 bg-rose-50 dark:bg-rose-950/30",
  "Sales Target": "text-violet-600 bg-violet-50 dark:bg-violet-950/30",
  "Order Status": "text-blue-600 bg-blue-50 dark:bg-blue-950/30",
  "General": "text-sky-600 bg-sky-50 dark:bg-sky-950/30",
};

export function NotificationsPage() {
  const { t } = useTranslation();
  const { profile } = useAuth();
  const [loading, setLoading] = useState(() => getNotifications().length === 0);
  const [notifications, setNotifications] = useState<Notification[]>(() => getNotifications());
  const mountedRef = useRef(true);
  const loadVersionRef = useRef(0);
  const mutatingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    async function init() {
      await loadNotifications();
      await generateSystemNotifications();
    }
    void init();
    return () => {
      mountedRef.current = false;
    };
  }, [profile?.id]);

  useEffect(() => {
    let storageTimer: ReturnType<typeof setTimeout> | null = null;
    const handleStorageUpdate = () => {
      if (storageTimer) clearTimeout(storageTimer);
      storageTimer = setTimeout(() => {
        if (!mountedRef.current) return;
        const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_NOTIFICATIONS);
        const updated = getNotifications().filter((n) => !deletedIds.has(n.id) && !isDeleteInFlight("notifications", n.id));
        setNotifications([...updated]);
      }, 450);
    };

    window.addEventListener("storage", handleStorageUpdate);
    window.addEventListener("sales_erp_storage_update", handleStorageUpdate);

    // PERF-02: Reuse the single global RealtimeSyncManager stream instead of a duplicate page channel
    let realtimeTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReload = () => {
      if (realtimeTimer) clearTimeout(realtimeTimer);
      realtimeTimer = setTimeout(() => {
        if (mountedRef.current) void loadNotifications();
      }, 450);
    };

    const handleScopedRealtime = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const eventType = String(detail?.type || "");
      if (eventType !== "realtime_cdc" && eventType !== "scoped_pull_completed") return;
      const changed: string[] = [];
      if (typeof detail?.table === "string") changed.push(detail.table);
      if (Array.isArray(detail?.tables)) changed.push(...detail.tables);
      if (Array.isArray(detail?.updatedTables)) changed.push(...detail.updatedTables);
      if (changed.includes("notifications")) {
        scheduleReload();
      }
    };
    window.addEventListener("sales_erp_storage_update", handleScopedRealtime);

    return () => {
      if (storageTimer) clearTimeout(storageTimer);
      if (realtimeTimer) clearTimeout(realtimeTimer);
      window.removeEventListener("storage", handleStorageUpdate);
      window.removeEventListener("sales_erp_storage_update", handleStorageUpdate);
      window.removeEventListener("sales_erp_storage_update", handleScopedRealtime);
    };
  }, [profile?.id]);

  useAutoSync(
    () => {
      void loadNotifications();
    },
    true,
    5000,
    0,
    ["notifications"],
  );

  async function loadNotifications() {
    const myVersion = ++loadVersionRef.current;
    const local = getLocalData<Notification[]>(STORAGE_KEYS.NOTIFICATIONS, []);
    if (!profile?.id) {
      if (mountedRef.current) {
        setNotifications(local);
        setLoading(false);
      }
      return;
    }

    try {
      const safeUid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(profile.id || ""))
        ? String(profile.id)
        : "";
      const { data, error } = await fetchAllPaginated<any>(
        (from, to) => {
          const query = supabase
            .from("notifications")
            .select("*")
            .order("created_at", { ascending: false })
            .range(from, to);
          return safeUid ? query.or(`user_id.eq.${safeUid},user_id.is.null`) : query.is("user_id", null);
        },
        { label: "Notifications list", maxRows: 2000 },
      );
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;

      if (error) throw error;
      if (Array.isArray(data)) {
        const deletedIds = getDeletedIds(STORAGE_KEYS.DELETED_NOTIFICATIONS);
        const filtered = data.filter((n: any) => !deletedIds.has(n.id) && !isDeleteInFlight("notifications", n.id));
        setNotifications(filtered);
        // Silent read cache write (kills cross-device/multi-tab ping-pong loop!)
        setLocalData(STORAGE_KEYS.NOTIFICATIONS, filtered, null, true, false);
      } else {
        setNotifications(local);
      }
    } catch (err) {
      if (!mountedRef.current || myVersion !== loadVersionRef.current) return;
      console.warn("Error fetching remote notifications, falling back to local:", err);
      setNotifications(local);
    } finally {
      if (mountedRef.current && myVersion === loadVersionRef.current) setLoading(false);
    }
  }

  async function generateSystemNotifications() {
    if (!profile?.id) return;
    try {
      const sinceIso = new Date(Date.now() - 3600_000).toISOString();
      const [products, customers, existing] = await Promise.all([
        fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("products")
              .select("name, stock_quantity, reorder_level, unit_price, dealer_price, distributor_price")
              .eq("is_active", true)
              .range(from, to),
          { label: "Notifications low-stock products" },
        ),
        fetchAllPaginated<any>(
          (from, to) => supabase.from("customers").select("name, current_due, due_status").gt("current_due", 0).range(from, to),
          { label: "Notifications overdue customers" },
        ),
        fetchAllPaginated<any>(
          (from, to) =>
            supabase
              .from("notifications")
              .select("title, message")
              .eq("user_id", profile.id)
              .in("type", ["Low Stock", "Due Reminder"])
              .gte("created_at", sinceIso)
              .range(from, to),
          { label: "Notifications recent check", maxRows: 2000 },
        ),
      ]);
      if (!mountedRef.current) return;

      const dismissed = new Set(
        getLocalData<string[]>(STORAGE_KEYS.DISMISSED_NOTIFICATIONS, [])
      );
      const existingKeys = new Set([
        ...(existing.data ?? []).map((n) => `${n.title}|${n.message}`),
        ...dismissed,
      ]);

      const lowStock = products.data?.filter((p) => needsStockReplenishment(p)) ?? [];
      const overdue = customers.data?.filter((c) => c.due_status === "Overdue") ?? [];

      const toInsert: any[] = [];
      lowStock.slice(0, 5).forEach((p) => {
        const effStock = getEffectiveStockQuantity(p);
        const titleKey = "notifications.lowStockTitle";
        const messageKey = "notifications.lowStockMsg";
        const params = { productName: p.name, count: effStock };
        const title = "Low Stock Alert";
        const message = `${p.name} is below reorder level (${effStock} units)`;
        if (!existingKeys.has(`${title}|${message}`) && !existingKeys.has(`${titleKey}|${messageKey}|${p.name}`)) {
          toInsert.push({
            user_id: profile.id,
            type: "Low Stock",
            title,
            message,
            titleKey,
            messageKey,
            params,
            is_read: false,
          });
        }
      });
      overdue.slice(0, 5).forEach((c) => {
        const titleKey = "notifications.overduePaymentTitle";
        const messageKey = "notifications.overduePaymentMsg";
        const params = { customerName: c.name, amount: formatCurrency(c.current_due) };
        const title = "Overdue Payment";
        const message = `${c.name} has overdue payment of ৳${c.current_due}`;
        if (!existingKeys.has(`${title}|${message}`) && !existingKeys.has(`${titleKey}|${messageKey}|${c.name}`)) {
          toInsert.push({
            user_id: profile.id,
            type: "Due Reminder",
            title,
            message,
            titleKey,
            messageKey,
            params,
            is_read: false,
          });
        }
      });

      if (toInsert.length > 0) {
        const sanitizedPayloads = toInsert.map((item) => sanitizePayload("notifications", item));
        const { data, error } = await supabase.from("notifications").insert(sanitizedPayloads).select();
        if (!error && Array.isArray(data) && data.length > 0 && mountedRef.current) {
          const insertedRows = data.map((r: any, idx: number) => ({
            ...r,
            titleKey: toInsert[idx]?.titleKey ?? r.titleKey,
            messageKey: toInsert[idx]?.messageKey ?? r.messageKey,
            params: toInsert[idx]?.params ?? r.params,
          }));
          setNotifications((prev) => {
            const existingIds = new Set(prev.map((n) => n.id));
            const fresh = insertedRows.filter((r) => !existingIds.has(r.id));
            const updated = [...fresh, ...prev];
            setLocalData(STORAGE_KEYS.NOTIFICATIONS, updated, null, true, false);
            return updated;
          });
        }
      }
    } catch {
      /* non-critical background alert generation */
    }
  }

  async function markAsRead(n: Notification) {
    if (n.is_read || mutatingRef.current) return;
    mutatingRef.current = true;
    try {
      if (isValidUuid(n.id)) {
        const { error } = await supabase.from("notifications").update({ is_read: true }).eq("id", n.id);
        if (error) {
          toast.error(`Failed to mark notification as read: ${error.message}`);
          return;
        }
      }
      const updated = notifications.map((item) => (item.id === n.id ? { ...item, is_read: true } : item));
      setNotifications(updated);
      setLocalData(STORAGE_KEYS.NOTIFICATIONS, updated);
    } catch (e: any) {
      toast.error(e?.message || "Failed to update notification");
    } finally {
      mutatingRef.current = false;
    }
  }

  async function markAllRead() {
    if (mutatingRef.current) return;
    const unread = notifications.filter((n) => !n.is_read);
    if (unread.length === 0) return;

    mutatingRef.current = true;
    try {
      const validUnreadIds = unread.map((n) => n.id).filter(isValidUuid);
      if (validUnreadIds.length > 0) {
        const { error } = await supabase.from("notifications").update({ is_read: true }).in("id", validUnreadIds);
        if (error) {
          toast.error(`Failed to mark notifications as read: ${error.message}`);
          return;
        }
      }
      const updated = notifications.map((item) => ({ ...item, is_read: true }));
      setNotifications(updated);
      setLocalData(STORAGE_KEYS.NOTIFICATIONS, updated);
      toast.success(t("updated") || "All notifications marked as read");
    } catch (e: any) {
      toast.error(e?.message || "Failed to update notifications");
    } finally {
      mutatingRef.current = false;
    }
  }

  const handleDeleteNotification = async (id: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (mutatingRef.current) return;
    mutatingRef.current = true;
    markDeleteInFlight("notifications", id);
    try {
      if (isValidUuid(id)) {
        const { error } = await supabase.from("notifications").delete().eq("id", id);
        if (error) {
          toast.error(`Failed to delete notification: ${error.message}`);
          return;
        }
      }
      const updated = deleteNotification(id);
      setNotifications([...updated]);
      toast.success("Notification deleted");
    } catch (err: any) {
      toast.error(err?.message || "Failed to delete notification");
    } finally {
      clearDeleteInFlight("notifications", id);
      mutatingRef.current = false;
    }
  };

  const handleClearRead = async () => {
    if (mutatingRef.current) return;
    const readIds = notifications.filter((n) => n.is_read).map((n) => n.id);
    if (readIds.length === 0) return;

    mutatingRef.current = true;
    readIds.forEach((rid) => markDeleteInFlight("notifications", rid));
    try {
      const validReadIds = readIds.filter(isValidUuid);
      if (validReadIds.length > 0) {
        const { error } = await supabase.from("notifications").delete().in("id", validReadIds);
        if (error) {
          toast.error(`Failed to clear read notifications: ${error.message}`);
          return;
        }
      }
      readIds.forEach((rid) => saveDeletedId(STORAGE_KEYS.DELETED_NOTIFICATIONS, rid));
      const updated = clearReadNotifications();
      setNotifications([...updated]);
      toast.success("Cleared read notifications");
    } catch (err: any) {
      toast.error(err?.message || "Failed to clear read notifications");
    } finally {
      readIds.forEach((rid) => clearDeleteInFlight("notifications", rid));
      mutatingRef.current = false;
    }
  };

  const { unreadCount, readCount } = useMemo(() => {
    const unread = notifications.filter((n) => !n.is_read).length;
    return { unreadCount: unread, readCount: notifications.length - unread };
  }, [notifications]);

  const getNotificationTitle = (n: Notification): string => {
    if (n.titleKey) {
      const translated = t(n.titleKey, n.params || undefined);
      if (translated && translated !== n.titleKey) return translated;
    }
    if (n.title === "Low Stock Alert") return t("notifications.lowStockTitle") || t("lowStockAlert") || n.title;
    if (n.title === "Overdue Payment") return t("notifications.overduePaymentTitle") || n.title;
    if (n.title === "Sales Target Alert") return t("notifications.salesTargetTitle") || n.title;
    return t(n.title) || n.title;
  };

  const getNotificationMessage = (n: Notification): string => {
    if (n.messageKey) {
      const translated = t(n.messageKey, n.params || undefined);
      if (translated && translated !== n.messageKey) return translated;
    }
    if (n.title === "Low Stock Alert" && n.message) {
      const match = n.message.match(/^(.+) is below reorder level \((\d+) units\)$/);
      if (match) {
        return t("notifications.lowStockMsg", { productName: match[1], count: Number(match[2]) });
      }
    }
    if (n.title === "Overdue Payment" && n.message) {
      const match = n.message.match(/^(.+) has overdue payment of ৳([\d,.]+)$/);
      if (match) {
        return t("notifications.overduePaymentMsg", {
          customerName: match[1],
          amount: formatCurrency(Number(match[2].replace(/,/g, ""))),
        });
      }
    }
    return n.message || "";
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm text-muted-foreground">{unreadCount} {t("unread")}</p>
        </div>
        <div className="flex items-center gap-2">
          {readCount > 0 && (
            <Button variant="ghost" size="sm" onClick={handleClearRead} className="text-xs text-muted-foreground hover:text-foreground">
              Clear Read ({readCount})
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={markAllRead} disabled={unreadCount === 0}>
            <CheckCheck className="h-4 w-4 mr-1" /> {t("markAllRead")}
          </Button>
        </div>
      </div>

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="flex h-64 items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
          ) : notifications.length === 0 ? (
            <EmptyState icon={<Bell className="h-10 w-10" />} title={t("noNotifications")} />
          ) : (
            <div data-mobile-card-stack="" className="divide-y">
              {notifications.map((n) => {
                const Icon = typeIcons[n.type] ?? Bell;
                return (
                  <div
                    key={n.id}
                    data-mobile-card-unread={!n.is_read ? "true" : "false"}
                    onClick={() => markAsRead(n)}
                    className={cn(
                      "flex w-full items-start gap-3 p-4 text-left transition-colors cursor-pointer hover:bg-muted/50",
                      !n.is_read && "bg-primary/5",
                    )}
                  >
                    <div className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-lg", typeColors[n.type] ?? typeColors.General)}>
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-sm font-medium break-words">{n.titleKey ? t(n.titleKey, n.params || undefined) : getNotificationTitle(n)}</p>
                        {!n.is_read && <span className="h-2 w-2 rounded-full bg-primary shrink-0" />}
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5 break-words">{n.messageKey ? t(n.messageKey, n.params || undefined) : getNotificationMessage(n)}</p>
                      <p className="text-[10px] text-muted-foreground mt-1">{timeAgo(n.created_at)}</p>
                    </div>
                    <div className="flex flex-col sm:flex-row items-end sm:items-center gap-1.5 sm:gap-2 shrink-0">
                      <Badge variant="secondary" className="text-[10px]">{t(n.type.toLowerCase().replace(" ", "") as string) || n.type}</Badge>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                        onClick={(e) => handleDeleteNotification(n.id, e)}
                        title="Delete notification"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}


