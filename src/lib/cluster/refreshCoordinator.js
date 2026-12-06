// Serialise OAuth token refresh across instances.
//
// Providers such as OpenAI rotate the refresh token on every refresh and revoke the
// whole session when an already-spent one is presented. With several instances, two
// of them can decide to refresh the same connection at the same moment, or one can
// refresh from a snapshot another has just replaced. This coordinator, installed into
// the engine's per-process refresh lock, adds a cluster-wide lock per connection and
// re-reads the connection after acquiring it: if another instance already refreshed,
// its result is adopted instead of calling the provider again. The new tokens are also
// written to the connection before the lock is released; the caller persists them once
// more afterwards, but by then the next instance in line must already see them.
import { getAdapter } from "../db/driver.js";
import { getProviderConnectionById } from "../db/repos/connectionsRepo.js";
import { isSharedDatabase } from "./instance.js";

const LOCK_TIMEOUT_MS = 45_000;

function ms(value) {
  const t = Date.parse(value || "");
  return Number.isFinite(t) ? t : null;
}

/**
 * True when the stored connection holds credentials that another instance wrote
 * after the snapshot the caller is holding.
 */
export function storedCredentialsAreNewer(stored, snapshot) {
  if (!stored) return false;
  if (stored.refreshToken && snapshot.refreshToken && stored.refreshToken !== snapshot.refreshToken) return true;
  const storedAt = ms(stored.lastRefreshAt);
  const snapshotAt = ms(snapshot.lastRefreshAt);
  return storedAt !== null && (snapshotAt === null || storedAt > snapshotAt);
}

// The shape mergeRefreshedCredentials() expects from a provider refresh.
function asRefreshResult(stored) {
  const out = {};
  for (const key of ["accessToken", "refreshToken", "idToken", "expiresAt", "projectId", "lastRefreshAt"]) {
    if (stored[key]) out[key] = stored[key];
  }
  return out;
}

function looksRefreshed(result) {
  return !!(result && (result.accessToken || result.apiKey || result.token || result.copilotToken || result.refreshToken));
}

/**
 * @param {object} deps injectable for tests
 * @returns {(provider, credentials, key, refreshFn) => Promise<object|null>}
 */
export function createRefreshCoordinator({
  shared = isSharedDatabase,
  getDb = getAdapter,
  readConnection = getProviderConnectionById,
  persist = null, // (connectionId, refreshedCredentials, snapshot) => Promise
  log = console,
} = {}) {
  return async function coordinate(provider, credentials, key, refreshFn) {
    if (!shared()) return refreshFn();
    const db = await getDb();
    try {
      const connectionId = credentials?.connectionId || credentials?.id;
      return await db.withAdvisoryLock(`refresh:${key}`, async () => {
        if (connectionId) {
          const stored = await readConnection(connectionId);
          if (storedCredentialsAreNewer(stored, credentials)) {
            log.info?.(`[TOKEN_REFRESH] ${provider}: another instance already refreshed ${String(connectionId).slice(0, 8)}, adopting its tokens`);
            return asRefreshResult(stored);
          }
        }
        const result = await refreshFn();
        if (persist && connectionId && looksRefreshed(result)) {
          try { await persist(connectionId, result, credentials); }
          catch (e) { log.warn?.(`[TOKEN_REFRESH] ${provider}: could not persist inside the lock: ${e.message}`); }
        }
        return result;
      }, { timeoutMs: LOCK_TIMEOUT_MS });
    } catch (e) {
      if (e?.name === "LockTimeoutError") {
        log.warn?.(`[TOKEN_REFRESH] ${provider}: gave up waiting for another instance's refresh (${e.message})`);
        return null;
      }
      throw e;
    }
  };
}
