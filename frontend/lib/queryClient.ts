import { QueryClient, type Query } from '@tanstack/react-query';
import { createSyncStoragePersister } from '@tanstack/query-sync-storage-persister';

// Shared server-data cache. Pages read cached data first and refresh it in the
// background, so revisiting a page (or reopening the app while Render is still
// waking up) shows the last numbers immediately instead of a skeleton.

export const QUERY_CACHE_STORAGE_KEY = 'fintrack-query-cache';

// Bump when a cached response shape changes, so an old persisted cache is
// discarded instead of being fed to code that expects the new shape.
export const QUERY_CACHE_BUSTER = 'v1';

const DAY = 24 * 60 * 60 * 1000;

export const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            staleTime: 60 * 1000,
            gcTime: DAY,
            retry: 1,
            refetchOnWindowFocus: true,
        },
    },
});

/** Queries opt out of localStorage persistence with `meta: { persist: false }`
 *  (unbounded lists like "all time" transactions would blow the quota). */
export function shouldPersistQuery(query: Query): boolean {
    return query.state.status === 'success' && query.meta?.persist !== false;
}

export const queryPersister = typeof window !== 'undefined'
    ? createSyncStoragePersister({ storage: window.localStorage, key: QUERY_CACHE_STORAGE_KEY })
    : undefined;

export const PERSIST_MAX_AGE = DAY;

/** Drop every cached response, in memory and on disk. Called on every logout
 *  path, so one user's finances are never shown to the next. */
export function clearQueryCache(): void {
    queryClient.clear();
    try { localStorage.removeItem(QUERY_CACHE_STORAGE_KEY); } catch { /* storage unavailable */ }
}

/** A transaction write can move almost every number in the app (totals,
 *  budgets, goals, balances, net worth, debt ratios), so mark every cached
 *  query stale. Only the queries on screen refetch now, in the background --
 *  pages keep showing their current data (no skeleton) until it lands; the
 *  rest refresh the next time their page opens. Also called from the API
 *  client after every transaction write, so writers that don't touch the
 *  cache themselves (SMS/bank import, offline queue sync) refresh too.
 *
 *  Each invalidation refetches every query on screen (~30 calls on the
 *  dashboard), and one save used to trigger it twice (API client + the modal),
 *  a transfer three times, a split or offline sync once per item -- enough to
 *  hit the API rate limit. So calls are coalesced: everything requested within
 *  a short window (or inside batchTransactionWrites) refetches once. */
const COALESCE_MS = 50;
const pendingInvalidation = new Set<QueryClient>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let batchDepth = 0;

function flushInvalidations() {
    flushTimer = null;
    if (batchDepth > 0) return; // the outermost batch flushes when it ends
    const clients = [...pendingInvalidation];
    pendingInvalidation.clear();
    for (const qc of clients) qc.invalidateQueries();
}

export function invalidateAfterTransactionWrite(qc: QueryClient = queryClient) {
    pendingInvalidation.add(qc);
    if (batchDepth > 0 || flushTimer) return;
    flushTimer = setTimeout(flushInvalidations, COALESCE_MS);
}

/** Run several transaction writes (a transfer, a split, an offline-queue sync)
 *  and refetch the screen once at the end instead of after every write. */
export async function batchTransactionWrites<T>(fn: () => Promise<T>): Promise<T> {
    batchDepth++;
    try {
        return await fn();
    } finally {
        batchDepth--;
        if (batchDepth === 0 && pendingInvalidation.size > 0 && !flushTimer) {
            flushTimer = setTimeout(flushInvalidations, 0);
        }
    }
}
