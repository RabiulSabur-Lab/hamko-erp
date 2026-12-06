import { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import { ensureValidSession, hasActiveSessionToken } from "@/lib/auth";
import { applyRealtimeTablePatch, broadcastCrossTabSync } from "@/utils/localStore";
import { pullFreshCloudStateToLocalStore } from "@/utils/cloudSync";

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

class RealtimeSyncManager {
  private static instance: RealtimeSyncManager | null = null;

  private syncChannel: RealtimeChannel | null = null;
  private broadcastChannel: RealtimeChannel | null = null;
  private initInFlightPromise: Promise<void> | null = null;
  private readonly deviceInstanceId: string = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  private broadcastDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingBroadcastDetail: any = null;
  private status: RealtimeSyncStatus = "DISCONNECTED";
  private isDestroyed = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private pullDebounceTimer: ReturnType<typeof setTimeout> | null = null;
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
    }
    this.bindPlatformLifecycleEvents();
    this.startConvergencePolling();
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

  /**
   * Initializes or re-establishes the global Supabase Realtime channel subscription.
   * Guarded by an in-flight mutex so concurrent callers never leak duplicate WebSocket channels.
   */
  public async init(): Promise<void> {
    if (typeof window === "undefined" || !supabase?.channel) return;
    if (this.initInFlightPromise) {
      return this.initInFlightPromise;
    }

    const runInit = async (): Promise<void> => {
      this.isDestroyed = false;
      this.startConvergencePolling();

      // Align realtime auth credentials with active session if present
      await this.alignRealtimeAuth();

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
        // 1. Multiplexed Postgres Changes Subscription Channel
        const channelName = `hamko-global-realtime-${Date.now().toString(36)}`;
        let channel = supabase.channel(channelName, {
          config: {
            broadcast: { self: false },
            presence: { key: "client-session" },
          },
        });

        // Register listener for each primary ERP table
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
          if (this.status === "CONNECTING" && !this.isDestroyed && this.syncChannel === channel) {
            console.warn("[RealtimeSync] Subscription handshake timed out after 7s. Re-establishing channel...");
            this.status = "ERROR";
            this.teardownChannels();
            this.scheduleReconnect("subscription_timeout_7s");
            void pullFreshCloudStateToLocalStore({ force: true, silent: true }).catch(() => {});
          }
        }, 7000);

        // Track channel connection state (strictly bound to current active channel instance to prevent zombie CLOSED loops)
        channel.subscribe((subStatus, err) => {
          if (this.isDestroyed || this.syncChannel !== channel) return;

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
            this.scheduleDebouncedPull();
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
   * Aligns Supabase Realtime WebSocket authorization with active session JWT
   */
  private async alignRealtimeAuth(): Promise<void> {
    try {
      const sessionCheck = await ensureValidSession();
      const token = sessionCheck?.session?.access_token;
      if (token && hasActiveSessionToken(sessionCheck.session) && supabase?.realtime?.setAuth) {
        supabase.realtime.setAuth(token);
      }
    } catch {
      // Fall back safely to anon credentials
    }
  }

  /**
   * Instantly reconciles database CDC payloads into localStore and dispatches a coalesced
   * debounced UI notification (450ms) so multi-row atomic RPC bursts never cause reload storms.
   */
  private handlePostgresChange(table: string, payload: any): void {
    if (!payload) return;
    const eventType = (payload.eventType || "UPDATE").toUpperCase() as "INSERT" | "UPDATE" | "DELETE";
    const record = eventType === "DELETE" ? payload.old : payload.new;

    try {
      // 1. Instant localStore reconciliation (silent — debounced UI flush below avoids 30x event storms)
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

    // 3. Debounced full cloud pull for relational consistency and balance convergence
    this.scheduleDebouncedPull();
  }

  /**
   * Handles peer-to-peer real-time broadcast from another device instance.
   * Ignores self-echoes and read/pull notifications to prevent cross-device ping-pong loops (SYNC-03).
   */
  private handleCrossDeviceBroadcast(payload: any): void {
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
    this.scheduleDebouncedPull();
  }

  /**
   * Broadcasts a genuine local write mutation to peer devices, debounced to coalesce rapid multi-key writes.
   */
  public async broadcastMutation(detail?: any): Promise<void> {
    if (this.isDestroyed) return;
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
      if (this.isDestroyed || !toSend) return;
      try {
        if (!this.broadcastChannel) {
          await this.init();
        }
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
   * Debounces full cloud state pull to prevent network thrashing on bulk mutations.
   */
  private scheduleDebouncedPull(): void {
    if (this.pullDebounceTimer) {
      clearTimeout(this.pullDebounceTimer);
    }
    this.pullDebounceTimer = setTimeout(() => {
      this.pullDebounceTimer = null;
      if (!this.isDestroyed && !this.isAutoPulling) {
        this.isAutoPulling = true;
        void pullFreshCloudStateToLocalStore({ force: true, silent: true })
          .catch(() => {})
          .finally(() => {
            this.isAutoPulling = false;
          });
      }
    }, this.config.pullDebounceMs);
  }

  /**
   * Schedules reconnect with exponential backoff and jitter.
   */
  public scheduleReconnect(reason?: string): void {
    if (this.isDestroyed) return;
    if (this.reconnectTimer) return;

    this.reconnectAttempts++;
    const backoff = Math.min(
      this.config.reconnectBaseMs * Math.pow(1.5, this.reconnectAttempts - 1),
      this.config.reconnectMaxMs,
    );
    const jitter = Math.random() * 400;
    const delay = Math.round(backoff + jitter);

    if (reason) {
      // Diagnostic trace
      // console.debug(`[RealtimeSync] Reconnecting in ${delay}ms (${reason}, attempt ${this.reconnectAttempts})`);
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.isDestroyed) {
        void this.init().catch(() => {});
      }
    }, delay);
  }

  /**
   * Immediately reconnects and triggers fresh cloud synchronization.
   * Explicitly tears down channels to prevent zombie sockets on mobile resume.
   */
  public async reconnect(reason = "manual_or_lifecycle"): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    this.teardownChannels();
    this.status = "DISCONNECTED";
    await this.init();

    // Trigger state convergence on reconnect if network is available
    const now = Date.now();
    if (!this.isAutoPulling && now - this.lastCloudSyncAt > 1500) {
      this.lastCloudSyncAt = now;
      this.isAutoPulling = true;
      void pullFreshCloudStateToLocalStore({ force: true, silent: true })
        .catch(() => {})
        .finally(() => {
          this.isAutoPulling = false;
        });
    }
  }

  /**
   * Attaches browser and native Capacitor mobile app lifecycle listeners.
   */
  private bindPlatformLifecycleEvents(): void {
    if (typeof window === "undefined" || typeof document === "undefined") return;

    const handleResumeOrFocus = () => {
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - this.lastResumeSyncAt < 5000) return;
      this.lastResumeSyncAt = now;

      const channelState = (this.syncChannel as any)?.state;
      const isHealthy = Boolean(this.syncChannel && this.status === "CONNECTED" && channelState === "joined");
      if (!isHealthy) {
        void this.reconnect("app_foreground_resume").catch(() => {});
      } else if (!this.isAutoPulling && now - this.lastCloudSyncAt > 30000) {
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
      void this.reconnect("network_online").catch(() => {});
    };

    // Web visibility & focus
    document.addEventListener("visibilitychange", handleResumeOrFocus);
    window.addEventListener("focus", handleResumeOrFocus);
    window.addEventListener("pageshow", handleResumeOrFocus);
    window.addEventListener("online", handleOnline);

    // Native Cordova / Capacitor resume event
    document.addEventListener("resume", handleResumeOrFocus as EventListener);
    window.addEventListener("resume", handleResumeOrFocus as EventListener);

    // Native Capacitor App Plugin listener (if running in Android / iOS container)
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
    // Null out active refs FIRST so async CLOSED callbacks from removeChannel are ignored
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
   * Background state convergence and health-check loop.
   * Performs automated WebSocket health checks every 30s and throttles full database pulls
   * to prevent Disk IO exhaustion on Supabase.
   */
  public startConvergencePolling(): void {
    if (this.convergencePollTimer) return;
    this.convergencePollTimer = setInterval(() => {
      if (this.isDestroyed) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;

      const now = Date.now();
      const channelState = (this.syncChannel as any)?.state;
      const isHealthyConnected = this.syncChannel && this.status === "CONNECTED" && channelState === "joined";

      // 1. Proactive WebSocket health check: detect zombie or closed sockets
      if (!isHealthyConnected && channelState !== "joining") {
        this.lastConvergencePullAt = now;
        void this.reconnect("polling_health_check_disconnected").catch(() => {});
        return;
      }

      // 2. Controlled state convergence pull:
      // When actively CONNECTED, Realtime CDC streams all changes immediately over WebSockets.
      // We only run a full fallback pull every 5 minutes (300s) if connected, or every 60s if disconnected/reconnecting.
      const pullIntervalMs = isHealthyConnected ? 300000 : 60000;
      if (!this.isAutoPulling && (now - this.lastConvergencePullAt >= pullIntervalMs)) {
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
   * Fully cleans up and unsubscribes channels.
   */
  public cleanup(): void {
    this.isDestroyed = true;
    this.stopConvergencePolling();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pullDebounceTimer) {
      clearTimeout(this.pullDebounceTimer);
      this.pullDebounceTimer = null;
    }
    if (this.broadcastDebounceTimer) {
      clearTimeout(this.broadcastDebounceTimer);
      this.broadcastDebounceTimer = null;
    }
    if (this.cdcNotifyTimer) {
      clearTimeout(this.cdcNotifyTimer);
      this.cdcNotifyTimer = null;
    }
    this.pendingCdcBatch = [];
    this.teardownChannels();
    this.status = "DISCONNECTED";
  }
}

// Singleton convenience accessors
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
