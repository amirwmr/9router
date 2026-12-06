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
  // SEAM: read the signed-in user from the dashboard session here once users exist.
  return { role: "admin", userId: null };
}

/** Filter fragment for getRequestDetails({ scope }) or null for "everything". */
export function logScopeFor(viewer) {
  if (!viewer || viewer.role === "admin") return null;
  // A user without an id matches nothing.
  return viewer.userId ? { ownerUserId: String(viewer.userId) } : { apiKeyIds: [] };
}

/** Access check for one log (detail, export). `log` carries ownerUserId / apiKeyId. */
export function canViewLog(viewer, log) {
  if (!viewer) return false;
  if (viewer.role === "admin") return true;
  return Boolean(viewer.userId && log && log.ownerUserId && String(log.ownerUserId) === String(viewer.userId));
}
