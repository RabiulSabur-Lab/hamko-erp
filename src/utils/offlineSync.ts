/**
 * Online-First Architecture compatibility stub (SYNC-07).
 * Top-level `purgeLegacyOfflineFlags()` side effect has been removed and neutralized
 * so active `_unsynced` / `is_offline` flags on pending writes can never be stripped.
 */

import { useState } from "react";

/**
 * Neutralized no-op (SYNC-07): preserves active `_unsynced` and `is_offline` flags.
 */
export function purgeLegacyOfflineFlags(): void {
  // Intentionally a no-op — active pending sync flags are managed monotonically by localStore & cloudSync.
}

/**
 * Online-First No-Op: No separate offline queue runner.
 */
export async function syncOfflineDataToBackend(): Promise<{
  syncedCustomers: number;
  syncedVisits: number;
  syncedOrders: number;
  syncedCollections: number;
}> {
  return {
    syncedCustomers: 0,
    syncedVisits: 0,
    syncedOrders: 0,
    syncedCollections: 0,
  };
}

/**
 * Reactive hook providing online-first status.
 */
export function useOfflineFieldSync() {
  const [isOnline] = useState<boolean>(true);

  return {
    isOnline,
    pendingVisitsCount: 0,
    pendingCollectionsCount: 0,
    isSyncing: false,
    syncNow: syncOfflineDataToBackend,
    triggerSync: syncOfflineDataToBackend,
  };
}
