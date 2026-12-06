// Per-request identity of the caller, kept in AsyncLocalStorage so everything that
// runs for one /v1 request (combo expansion, account fallback, the smart-router model,
// streaming callbacks) sees the same key, user and team without threading arguments
// through every call. Code that runs outside a request sees no context.
import { AsyncLocalStorage } from "node:async_hooks";
import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { extractClientApiKey } from "./clientKey.js";
import { enforceQuotas } from "@/lib/quota/enforce.js";
import { quotaErrorResponse } from "@/lib/quota/responses.js";
import { recordRejection, recordQuotaRejection } from "@/lib/metrics/index.js";

const als = new AsyncLocalStorage();

export function getRequestContext() {
  return als.getStore() || null;
}

/** Count a request refused before dispatch (metrics reason: auth, key_access, team, quota) and pass the response on. */
export function rejected(reason, response) {
  recordRejection(reason, getRequestContext()?.endpoint);
  return response;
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
  let endpoint = null;
  try { endpoint = new URL(request.url).pathname; } catch { /* no URL: unlabelled */ }
  return {
    endpoint,
    apiKey,
    key,
    keyId: key?.id || null,
    userId: key?.ownerUserId || null,
    teamId: key?.teamId || null,
  };
}

/**
 * Give back a stream slot when the response body ends, fails or the client goes away.
 * A response without a body releases at once.
 */
function releaseWhenDone(response, release) {
  if (!response?.body) { release(); return response; }
  const reader = response.body.getReader();
  let done = false;
  const finish = () => { if (!done) { done = true; release(); } };
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { value, done: end } = await reader.read();
        if (end) { finish(); controller.close(); } else controller.enqueue(value);
      } catch (e) { finish(); controller.error(e); }
    },
    cancel(reason) { finish(); return reader.cancel(reason); },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * Wrap an entry handler `(request, ...args)`: look the caller up once, refuse the request
 * when its key or team is over a limit (answering in the caller's API shape), and run the
 * handler inside the request context.
 */
export function withRequestContext(handler) {
  return async function withContext(request, ...rest) {
    const ctx = await buildRequestContext(request);
    const gate = await enforceQuotas(ctx);
    if (!gate.ok) {
      if (gate.kind === "expired") recordRejection("auth", ctx.endpoint);
      else recordQuotaRejection({ limit: gate.limitKey, scope: gate.scope, endpoint: ctx.endpoint });
      return quotaErrorResponse(request, gate);
    }
    let response;
    try {
      response = await als.run(ctx, () => handler(request, ...rest));
    } catch (e) {
      await gate.release();
      throw e;
    }
    return releaseWhenDone(response, gate.release);
  };
}
