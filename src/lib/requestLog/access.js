// Who may see which request logs.
//
// Administrators see every log; a signed-in user sees the logs of the keys they own
// (`ownerUserId` is recorded on each log from the key at the time of the request).
// The list/detail API only talks to the functions below.

/**
 * The person looking at the logs, from the dashboard session.
 *
 *   admin      the password login, an administrator by role, or the local CLI token
 *   user       a signed-in person who is not an administrator: their own keys' logs only
 *   anonymous  "require login" is off: metadata as before, never prompts and answers
 *   none       no usable session (signed out, disabled person): sees nothing
 *
 * Being in the same team gives no access to another member's logs; only the owner of a
 * key and administrators see what went through it.
 *
 * @param request  the incoming Request (dashboard auth already enforced by the guard)
 * @returns {Promise<{ role: "admin" | "user" | "anonymous" | "none", userId: string | null }>}
 */
export async function resolveLogViewer(request) {
  let principal = null;
  try {
    const { resolvePrincipal } = await import("@/lib/auth/principal.js");
    principal = await resolvePrincipal(request);
  } catch { /* session store unreadable: treated like "no session" below */ }
  if (principal?.kind === "open") return { role: "anonymous", userId: null };
  if (principal && principal.role !== "admin") {
    // A person without an id matches no log (see logScopeFor).
    return { role: "user", userId: principal.userId ? String(principal.userId) : null };
  }
  if (principal) return { role: "admin", userId: null };
  // No session. Only the local CLI (which proves itself with the machine token the guard
  // also accepts) is an administrator without one; anybody else matches nothing.
  if (await hasCliToken(request)) return { role: "admin", userId: null };
  return { role: "none", userId: null };
}

async function hasCliToken(request) {
  try {
    const token = request?.headers?.get?.("x-9r-cli-token");
    if (!token) return false;
    const { getConsistentMachineId } = await import("@/shared/utils/machineId");
    return token === await getConsistentMachineId("9r-cli-auth");
  } catch {
    return false;
  }
}

/** Bodies (prompts, answers) are only shown to a signed-in viewer. */
export function canViewBodies(viewer) {
  return Boolean(viewer && (viewer.role === "admin" || viewer.role === "user"));
}

/** Filter fragment for getRequestDetails({ scope }) or null for "everything". */
export function logScopeFor(viewer) {
  if (viewer && (viewer.role === "admin" || viewer.role === "anonymous")) return null;
  // A user without an id matches nothing.
  return viewer.userId ? { ownerUserId: String(viewer.userId) } : { apiKeyIds: [] };
}

/** Access check for one log (detail, export). `log` carries ownerUserId / apiKeyId. */
export function canViewLog(viewer, log) {
  if (!viewer) return false;
  if (viewer.role === "admin" || viewer.role === "anonymous") return true;
  return Boolean(viewer.userId && log && log.ownerUserId && String(log.ownerUserId) === String(viewer.userId));
}

// What an anonymous viewer (login switched off) may read: model, tokens, latency, status.
// Not who, from where, or with which key.
const IDENTITY_FIELDS = ["clientIp", "userAgent", "ownerUserId", "apiKeyId", "apiKeyName"];

export function stripIdentity(log) {
  if (!log) return log;
  const out = { ...log };
  for (const f of IDENTITY_FIELDS) if (f in out) out[f] = null;
  return out;
}
