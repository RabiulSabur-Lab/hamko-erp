import { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import { ensureValidSession, hasActiveSessionToken } from "@/lib/auth";
import { applyRealtimeTablePatch, broadcastCrossTabSync } from "@/utils/localStore";
import { pullFreshCloudStateToLocalStore, pullTablesToLocalStore } from "@/utils/cloudSync";

export type RealtimeSyncStatus = "DISCONNECTED" | "CONNECTING" | "CONNECTED" | "ERROR";

interface RealtimeManagerConfig {
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  pullDebounceMs?: number;
}

const DEFAULT_CONFIG: Required<RealtimeManagerConfig> = {
  reconnectBaseMs: 1500,
  reconnectMaxMs: 30000,
  pullDebounceMs: 2500,
};

// Monitored primary database tables for Postgres Change Data Capture (CDC)
const MONITORED_TABLES = [
  "orders",
  "order_items",
  "collections",
  "customers",
  "products",
  "inventory",
  "stock_transactions",
  "expenses",
  "categories",
  "visits",
  "territories",
  "sales_targets",
  "notifications",
  "suppliers",
  "purchase_invoices",
  "supplier_payments",
  "users",
  "route_plan",
  "handovers",
] as const;

// Relational tables where CDC row payloads benefit from a targeted single-table joined re-fetch
// rather than triggering a full 18-table cloud pull storm (PERF-02).
const RELATIONAL_REFRESH_MAP: Record<string, string[]> = {
  orders: ["orders", "customers"],
  order_items: ["orders"],
  collections: ["collections", "customers"],
  customers: ["customers"],
  products: ["products"],
  inventory: ["inventory", "products"],
  purchase_invoices: ["purchase_invoices", "suppliers"],
  supplier_payments: ["supplier_payments", "suppliers"],
};

class RealtimeSyncManager {
  private static instance: RealtimeSyncManager | null = null;

  private syncChannel: RealtimeChannel | null = null;
  private broadcastChannel: RealtimeChannel | null = null;
  private initInFlightPromise: Promise<void> | null = null;
  private readonly deviceInstanceId: string = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  private broadcastDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingBroadcastDetail: any = null;
  private status: RealtimeSyncStatus = "DISCONNECTED";
  private isDestroyed = true; // Starts dormant until authenticated `init()` runs (SYNC-01)
  private isAuthenticated = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private scopedRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRefreshTables = new Set<string>();
  private cdcNotifyTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingCdcBatch: Array<{ table: string; eventType: string; recordId?: string; customerId?: string }> = [];
  private lastResumeSyncAt = 0;
  private lastCloudSyncAt = 0;
  private lastConvergencePullAt = 0;
  private isAutoPulling = false;
  private convergencePollTimer: ReturnType<typeof setInterval> | null = null;
  private config: Required<RealtimeManagerConfig>;

  private constructor(config?: RealtimeManagerConfig) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    if (typeof window !== "undefined") {
      (window as any).__hamkoRealtimeBroadcast = (detail: any) => this.broadcastMutation(detail);
      (window as any).__hamkoRealtimeCleanup = () => this.cleanup();
      (window as any).__hamkoRealtimeIsConnected = () => this.isConnected();
    }
    this.bindPlatformLifecycleEvents();
    // SYNC-01: Do NOT start 30s convergence polling in constructor — only after verified auth in `init()`
  }

  public static getInstance(config?: RealtimeManagerConfig): RealtimeSyncManager {
    if (!RealtimeSyncManager.instance) {
      RealtimeSyncManager.instance = new RealtimeSyncManager(config);
    }
    return RealtimeSyncManager.instance;
  }

  public getStatus(): RealtimeSyncStatus {
    return this.status;
  }

  public isConnected(): boolean {
    const channelState = (this.syncChannel as any)?.state;
    return Boolean(
      !this.isDestroyed &&
        this.isAuthenticated &&
        this.syncChannel &&
        this.status === "CONNECTED" &&
        channelState === "joined",
    );
  }

  /**
   * Initializes or re-establishes the global Supabase Realtime channel subscription.
   * Strictly gated on a verified authenticated session (SYNC-01) and guarded by an in-flight
   * mutex so concurrent callers never leak duplicate WebSocket channels.
   */
  public async init(): Promise<void> {
    if (typeof window === "undefined" || !supabase?.channel) return;
    if (this.initInFlightPromise) {
      return this.initInFlightPromise;
    }

    const runInit = async (): Promise<void> => {
      // 1. Gate strictly on verified active auth session before opening sockets or polling
      const authed = await this.alignRealtimeAuth();
      if (!authed) {
        this.cleanup();
        return;
      }

      this.isAuthenticated = true;
      this.isDestroyed = false;
      this.startConvergencePolling();

      // If channel is already connected and active, verify it is still joined
      if (this.syncChannel && this.status === "CONNECTED") {
        const state = (this.syncChannel as any)?.state;
        if (state === "joined") {
          return;
        }
      }

      this.teardownChannels();
      this.status = "CONNECTING";

      try {
        // 1. Single Multiplexed Postgres Changes Subscription Channel (PERF-02)
        const channelName = `hamko-global-realtime-${Date.now().toString(36)}`;
        let channel = supabase.channel(channelName, {
          config: {
            broadcast: { self: false },
            presence: { key: "client-session" },
          },
        });

        for (const table of MONITORED_TABLES) {
          channel = channel.on(
            "postgres_changes" as any,
            { event: "*", schema: "public", table },
            (payload: any) => this.handlePostgresChange(table, payload),
          );
        }

        // Assign active channel reference BEFORE subscribing so stale callbacks from torn-down channels are ignored
        this.syncChannel = channel;

        // Mobile/Edge network watchdog: if connection hangs in CONNECTING for >7s, timeout and retry
        if (this.connectWatchdogTimer) {
          clearTimeout(this.connectWatchdogTimer);
        }
        this.connectWatchdogTimer = setTimeout(() => {
          this.connectWatchdogTimer = null;
          if (this.status === "CONNECTING" && !this.isDestroyed && this.isAuthenticated && this.syncChannel === channel) {
            console.warn("[RealtimeSync] Subscription handshake timed out after 7s. Re-establishing channel...");
            this.status = "ERROR";
            this.teardownChannels();
            this.scheduleReconnect("subscription_timeout_7s");
            void pullFreshCloudStateToLocalStore({ force: false, silent: true }).catch(() => {});
          }
        }, 7000);

        // Track channel connection state (strictly bound to current active channel instance)
        channel.subscribe((subStatus, err) => {
          if (this.isDestroyed || !this.isAuthenticated || this.syncChannel !== channel) return;

          if (subStatus === "SUBSCRIBED") {
            if (this.connectWatchdogTimer) {
              clearTimeout(this.connectWatchdogTimer);
              this.connectWatchdogTimer = null;
            }
            this.status = "CONNECTED";
            this.reconnectAttempts = 0;
            if (this.reconnectTimer) {
              clearTimeout(this.reconnectTimer);
              this.reconnectTimer = null;
            }
          } else if (subStatus === "CHANNEL_ERROR" || subStatus === "TIMED_OUT" || subStatus === "CLOSED") {
            if (this.connectWatchdogTimer) {
              clearTimeout(this.connectWatchdogTimer);
              this.connectWatchdogTimer = null;
            }
            this.status = "ERROR";
            if (err) {
              console.warn(`[RealtimeSync] Channel ${subStatus} notice:`, (err as any)?.message || err);
            }
            this.scheduleReconnect("channel_status_" + subStatus.toLowerCase());
          }
        });

        // 2. Cross-Device Sub-Millisecond Peer Broadcast Channel
        this.broadcastChannel = supabase
          .channel("hamko-cross-device-sync", {
            config: { broadcast: { self: false } },
          })
          .on("broadcast", { event: "erp_mutation" }, (payload: any) => {
            this.handleCrossDeviceBroadcast(payload);
          })
          .subscribe();
      } catch (err) {
        this.status = "ERROR";
        console.warn("[RealtimeSync] Initialization exception:", err);
        this.scheduleReconnect("init_exception");
      }
    };

    this.initInFlightPromise = runInit().finally(() => {
      this.initInFlightPromise = null;
    });
    return this.initInFlightPromise;
  }

  /**
   * Aligns Supabase Realtime WebSocket authorization strictly with an active, verified session JWT.
   * Returns `false` when no authenticated session exists so unauthenticated sockets are never opened.
   */
  private async alignRealtimeAuth(): Promise<boolean> {
    try {
      const sessionCheck = await ensureValidSession();
      const token = sessionCheck?.session?.access_token;
      if (token && hasActiveSessionToken(sessionCheck.session)) {
        if (supabase?.realtime?.setAuth) {
          supabase.realtime.setAuth(token);
        }
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Instantly reconciles database CDC payloads into localStore and dispatches a coalesced
   * debounced UI notification (450ms). Scopes relational follow-ups strictly to the affected
   * table(s) instead of triggering 18-table pull storms on every row change (PERF-02).
   */
  private handlePostgresChange(table: string, payload: any): void {
    if (!payload || this.isDestroyed || !this.isAuthenticated) return;
    const eventType = (payload.eventType || "UPDATE").toUpperCase() as "INSERT" | "UPDATE" | "DELETE";
    const record = eventType === "DELETE" ? payload.old : payload.new;

    try {
      // 1. Instant localStore incremental patch (silent — coalesced UI flush below)
      if (record) {
        applyRealtimeTablePatch(table, eventType, record);
      }

      // 2. Coalesce burst CDC events into a single 450ms debounced reactive UI & cross-tab update
      const custId =
        table === "customers" || table === "orders" || table === "collections" || table === "order_items"
          ? String(record?.customer_id || record?.customerId || (table === "customers" ? record?.id : "") || "")
          : "";
      this.pendingCdcBatch.push({
        table,
        eventType,
        recordId: record?.id ? String(record.id) : undefined,
        customerId: custId || undefined,
      });

      if (this.cdcNotifyTimer) {
        clearTimeout(this.cdcNotifyTimer);
      }
      this.cdcNotifyTimer = setTimeout(() => {
        this.cdcNotifyTimer = null;
        const batch = this.pendingCdcBatch.splice(0, this.pendingCdcBatch.length);
        if (batch.length === 0 || this.isDestroyed) return;
        const last = batch[batch.length - 1];
        const tables = Array.from(new Set(batch.map((b) => b.table)));
        const detail = {
          type: "realtime_cdc",
          table: last.table,
          tables,
          eventType: last.eventType,
          recordId: last.recordId,
          timestamp: Date.now(),
        };
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("sales_erp_storage_update", { detail }));
          const uniqueCustIds = Array.from(new Set(batch.map((b) => b.customerId).filter(Boolean)));
          uniqueCustIds.forEach((cid) => {
            window.dispatchEvent(new CustomEvent("customer_ledger_updated", { detail: { customerId: cid } }));
          });
        }
        broadcastCrossTabSync({ detail });
      }, 450);
    } catch (err) {
      console.warn(`[RealtimeSync] Local patch error for table ${table}:`, err);
    }

    // 3. PERF-02: Schedule a targeted refresh ONLY for affected relational tables (never an 18-table pull storm!)
    const scopedTables = RELATIONAL_REFRESH_MAP[table];
    if (scopedTables && scopedTables.length > 0) {
      this.scheduleScopedTableRefresh(scopedTables);
    }
  }

  /**
   * Handles peer-to-peer real-time broadcast from another device instance.
   * Ignores self-echoes and read/pull notifications to prevent cross-device ping-pong loops.
   */
  private handleCrossDeviceBroadcast(payload: any): void {
    if (this.isDestroyed || !this.isAuthenticated) return;
    const senderId = payload?.payload?.senderId;
    if (senderId && senderId === this.deviceInstanceId) {
      return;
    }
    const rawDetail = payload?.payload?.detail || { type: "erp_mutation" };
    if (
      rawDetail?.type === "cloud_pull_completed" ||
      rawDetail?.type === "live_sync_forced" ||
      rawDetail?.fromPull === true
    ) {
      return;
    }
    const detail = { ...rawDetail, fromRemoteBroadcast: true };
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("sales_erp_storage_update", { detail }));
    }
    broadcastCrossTabSync({ detail });

    // Scope remote broadcast refresh to hinted table(s) when available instead of pulling all 18 tables
    const hintedTables: string[] = [];
    if (typeof rawDetail?.table === "string") hintedTables.push(rawDetail.table);
    if (Array.isArray(rawDetail?.tables)) {
      rawDetail.tables.forEach((t: any) => {
        if (typeof t === "string") hintedTables.push(t);
      });
    }
    if (hintedTables.length > 0) {
      this.scheduleScopedTableRefresh(hintedTables);
    }
  }

  /**
   * Broadcasts a genuine local write mutation to peer devices (only when authenticated & active).
   */
  public async broadcastMutation(detail?: any): Promise<void> {
    if (this.isDestroyed || !this.isAuthenticated) return;
    if (
      detail?.fromRemoteBroadcast === true ||
      detail?.fromPull === true ||
      detail?.type === "cloud_pull_completed" ||
      detail?.type === "live_sync_forced"
    ) {
      return;
    }
    this.pendingBroadcastDetail = detail || { type: "mutation" };
    if (this.broadcastDebounceTimer) {
      clearTimeout(this.broadcastDebounceTimer);
    }
    this.broadcastDebounceTimer = setTimeout(async () => {
      this.broadcastDebounceTimer = null;
      const toSend = this.pendingBroadcastDetail;
      this.pendingBroadcastDetail = null;
      if (this.isDestroyed || !this.isAuthenticated || !toSend) return;
      try {
        if (this.broadcastChannel) {
          void this.broadcastChannel.send({
            type: "broadcast",
            event: "erp_mutation",
            payload: {
              detail: toSend,
              senderId: this.deviceInstanceId,
              ts: Date.now(),
            },
          });
        }
      } catch {
        // Ignore broadcast errors when offline
      }
    }, 600);
  }

  /**
   * Debounces targeted table refreshes (PERF-02) so CDC bursts coalesce into a single scoped
   * fetch of ONLY the affected table(s) rather than hammering Supabase with 18-table pulls.
   */
  private scheduleScopedTableRefresh(tables: string[]): void {
    if (this.isDestroyed || !this.isAuthenticated) return;
    for (const tbl of tables) {
      if (tbl) this.pendingRefreshTables.add(tbl);
    }
    if (this.scopedRefreshTimer) {
      clearTimeout(this.scopedRefreshTimer);
    }
    this.scopedRefreshTimer = setTimeout(() => {
      this.scopedRefreshTimer = null;
      if (this.isDestroyed || !this.isAuthenticated || this.isAutoPulling) return;
      const batchTables = Array.from(this.pendingRefreshTables);
      this.pendingRefreshTables.clear();
      if (batchTables.length === 0) return;

      this.isAutoPulling = true;
      void pullTablesToLocalStore(batchTables, { silent: true })
        .catch(() => {})
        .finally(() => {
          this.isAutoPulling = false;
          // If more tables queued while refresh ran, drain them once
          if (this.pendingRefreshTables.size > 0 && !this.isDestroyed && this.isAuthenticated) {
            this.scheduleScopedTableRefresh([]);
          }
        });
    }, this.config.pullDebounceMs);
  }

  /**
   * Schedules reconnect with exponential backoff and jitter (only while authenticated).
   */
  public scheduleReconnect(_reason?: string): void {
    if (this.isDestroyed || !this.isAuthenticated) return;
    if (this.reconnectTimer) return;

    this.reconnectAttempts++;
    const backoff = Math.min(
      this.config.reconnectBaseMs * Math.pow(1.5, this.reconnectAttempts - 1),
      this.config.reconnectMaxMs,
    );
    const jitter = Math.random() * 400;
    const delay = Math.round(backoff + jitter);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.isDestroyed && this.isAuthenticated) {
        void this.init().catch(() => {});
      }
    }, delay);
  }

  /**
   * Immediately reconnects (only when authenticated) and converges cloud state.
   * Explicitly tears down channels to prevent zombie sockets on mobile resume.
   */
  public async reconnect(_reason = "manual_or_lifecycle"): Promise<void> {
    if (this.isDestroyed || !this.isAuthenticated) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    this.teardownChannels();
    this.status = "DISCONNECTED";
    await this.init();

    if (!this.isAuthenticated || this.isDestroyed) return;

    const now = Date.now();
    if (!this.isAutoPulling && now - this.lastCloudSyncAt > 5000) {
      this.lastCloudSyncAt = now;
      this.isAutoPulling = true;
      void pullFreshCloudStateToLocalStore({ force: false, silent: true })
        .catch(() => {})
        .finally(() => {
          this.isAutoPulling = false;
        });
    }
  }

  /**
   * Attaches browser and native Capacitor mobile app lifecycle listeners.
   * All handlers no-op until authenticated `init()` has activated the manager.
   */
  private bindPlatformLifecycleEvents(): void {
    if (typeof window === "undefined" || typeof document === "undefined") return;

    const handleResumeOrFocus = () => {
      if (this.isDestroyed || !this.isAuthenticated) return;
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - this.lastResumeSyncAt < 5000) return;
      this.lastResumeSyncAt = now;

      if (!this.isConnected()) {
        void this.reconnect("app_foreground_resume").catch(() => {});
      } else if (!this.isAutoPulling && now - this.lastCloudSyncAt > 60000) {
        this.lastCloudSyncAt = now;
        this.isAutoPulling = true;
        void pullFreshCloudStateToLocalStore({ force: false, silent: true })
          .catch(() => {})
          .finally(() => {
            this.isAutoPulling = false;
          });
      }
    };

    const handleOnline = () => {
      if (this.isDestroyed || !this.isAuthenticated) return;
      void this.reconnect("network_online").catch(() => {});
    };

    document.addEventListener("visibilitychange", handleResumeOrFocus);
    window.addEventListener("focus", handleResumeOrFocus);
    window.addEventListener("pageshow", handleResumeOrFocus);
    window.addEventListener("online", handleOnline);
    document.addEventListener("resume", handleResumeOrFocus as EventListener);
    window.addEventListener("resume", handleResumeOrFocus as EventListener);

    try {
      const cap = (window as any).Capacitor;
      if (cap?.Plugins?.App?.addListener) {
        cap.Plugins.App.addListener("appStateChange", (state: { isActive: boolean }) => {
          if (state.isActive) {
            handleResumeOrFocus();
          }
        });
      }
    } catch {
      // Safe fallback when Capacitor App plugin is unlinked
    }
  }

  /**
   * Tears down existing channels cleanly.
   */
  private teardownChannels(): void {
    if (this.connectWatchdogTimer) {
      clearTimeout(this.connectWatchdogTimer);
      this.connectWatchdogTimer = null;
    }
    const prevSync = this.syncChannel;
    const prevBroadcast = this.broadcastChannel;
    this.syncChannel = null;
    this.broadcastChannel = null;
    try {
      if (prevSync && supabase?.removeChannel) {
        supabase.removeChannel(prevSync);
      }
      if (prevBroadcast && supabase?.removeChannel) {
        supabase.removeChannel(prevBroadcast);
      }
    } catch {
      // Safe cleanup
    }
  }

  /**
   * Background state convergence and health-check loop (started ONLY after verified auth).
   */
  public startConvergencePolling(): void {
    if (this.convergencePollTimer || this.isDestroyed || !this.isAuthenticated) return;
    this.convergencePollTimer = setInterval(() => {
      if (this.isDestroyed || !this.isAuthenticated) {
        this.stopConvergencePolling();
        return;
      }
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;

      const now = Date.now();
      const channelState = (this.syncChannel as any)?.state;
      const isHealthyConnected = this.isConnected();

      if (!isHealthyConnected && channelState !== "joining") {
        this.lastConvergencePullAt = now;
        void this.reconnect("polling_health_check_disconnected").catch(() => {});
        return;
      }

      const pullIntervalMs = isHealthyConnected ? 300000 : 60000;
      if (!this.isAutoPulling && now - this.lastConvergencePullAt >= pullIntervalMs) {
        this.isAutoPulling = true;
        this.lastConvergencePullAt = now;
        void pullFreshCloudStateToLocalStore({ force: true, silent: true })
          .catch(() => {})
          .finally(() => {
            this.isAutoPulling = false;
          });
      }
    }, 30000);
  }

  public stopConvergencePolling(): void {
    if (this.convergencePollTimer) {
      clearInterval(this.convergencePollTimer);
      this.convergencePollTimer = null;
    }
  }

  /**
   * Fully cleans up, stops polling, and unsubscribes channels (called on sign-out & revocation).
   */
  public cleanup(): void {
    this.isDestroyed = true;
    this.isAuthenticated = false;
    this.stopConvergencePolling();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.scopedRefreshTimer) {
      clearTimeout(this.scopedRefreshTimer);
      this.scopedRefreshTimer = null;
    }
    if (this.broadcastDebounceTimer) {
      clearTimeout(this.broadcastDebounceTimer);
      this.broadcastDebounceTimer = null;
    }
    if (this.cdcNotifyTimer) {
      clearTimeout(this.cdcNotifyTimer);
      this.cdcNotifyTimer = null;
    }
    this.pendingRefreshTables.clear();
    this.pendingCdcBatch = [];
    this.pendingBroadcastDetail = null;
    this.teardownChannels();
    this.status = "DISCONNECTED";
  }
}

export const realtimeSyncManager = RealtimeSyncManager.getInstance();

export function initRealtimeSync(): Promise<void> {
  return realtimeSyncManager.init();
}

export function cleanupRealtimeSync(): void {
  realtimeSyncManager.cleanup();
}

export function reconnectRealtimeSync(reason?: string): Promise<void> {
  return realtimeSyncManager.reconnect(reason);
}

export function broadcastRealtimeMutation(detail?: any): Promise<void> {
  return realtimeSyncManager.broadcastMutation(detail);
}

export function getRealtimeStatus(): RealtimeSyncStatus {
  return realtimeSyncManager.getStatus();
}

export function isRealtimeConnected(): boolean {
  return realtimeSyncManager.isConnected();
}
