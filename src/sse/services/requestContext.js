// Per-request identity of the caller, kept in AsyncLocalStorage so everything that
// runs for one /v1 request (combo expansion, account fallback, the smart-router model,
// streaming callbacks) sees the same key, user and team without threading arguments
// through every call. Code that runs outside a request sees no context.
import { AsyncLocalStorage } from "node:async_hooks";
import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { extractClientApiKey } from "./clientKey.js";

const als = new AsyncLocalStorage();

export function getRequestContext() {
  return als.getStore() || null;
}

/**
 * Can a caller of this team use this provider connection?
 *   - connections marked shared by an administrator: everybody
 *   - a team key: only connections assigned to that team
 *   - no team (installation keys, internal calls): only connections that belong to no team
 * A key whose team no longer exists keeps its team id, so it sees shared connections only.
 */
export function connectionVisibleToTeam(connection, teamId) {
  if (connection?.teamShared === true) return true;
  if (teamId) return connection?.teamId === teamId;
  return !connection?.teamId;
}

export async function buildRequestContext(request) {
  const apiKey = extractClientApiKey(request);
  const found = apiKey ? await getApiKeyByKey(apiKey) : null;
  // A switched-off key (also one whose person left the team) must not pick a team's
  // accounts, e.g. when it is presented from the local machine, which skips key validation.
  const key = found && found.isActive !== false ? found : null;
  return {
    apiKey,
    key,
    keyId: key?.id || null,
    userId: key?.ownerUserId || null,
    teamId: key?.teamId || null,
  };
}

/** Wrap an entry handler `(request, ...args)` so it runs inside the request context. */
export function withRequestContext(handler) {
  return async function withContext(request, ...rest) {
    const ctx = await buildRequestContext(request);
    return als.run(ctx, () => handler(request, ...rest));
  };
}
