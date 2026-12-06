// Who may see which request logs.
//
// Today the dashboard has one administrator, so every signed-in dashboard session is
// an admin and sees every log. The multi-user feature replaces `resolveLogViewer` with
// the session's user; `logScopeFor` and `canViewLog` already express "users see the
// logs of their own keys, admins see all", and the list/detail API only talks to these.

/**
 * @param request  the incoming Request (dashboard auth already enforced by the guard)
 * @returns {{ role: "admin" | "user", userId: string | null }}
 */
export async function resolveLogViewer(/* request */) {
  // With "require login" switched off anyone who can reach the dashboard is
  // anonymous: they still see log metadata, as before, but never prompts and answers.
  try {
    const { getSettings } = await import("@/lib/localDb");
    const settings = await getSettings();
    if (settings?.requireLogin === false) return { role: "anonymous", userId: null };
  } catch { /* settings unreadable: fall through to the strict default below */ }
  // SEAM: read the signed-in user from the dashboard session here once users exist.
  return { role: "admin", userId: null };
}

/** Bodies (prompts, answers) are only shown to a signed-in viewer. */
export function canViewBodies(viewer) {
  return Boolean(viewer && (viewer.role === "admin" || viewer.role === "user"));
}

/** Filter fragment for getRequestDetails({ scope }) or null for "everything". */
export function logScopeFor(viewer) {
  if (!viewer || viewer.role === "admin" || viewer.role === "anonymous") return null;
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
