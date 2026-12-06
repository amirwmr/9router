// Who is making a dashboard / management-API request.
//
//   null                       not signed in
//   { kind: "password" }       the password login: the installation's break-glass
//                              administrator (always admin)
//   { kind: "open" }           requireLogin is off: nobody is asked, everybody is admin
//   { kind: "user", user }     a person who signed in through OIDC / SAML; the role is
//                              recomputed from the stored user and the current config on
//                              every request, never read from the cookie, so disabling a
//                              person or removing an admin rule takes effect at once
import { getSettings } from "@/lib/localDb";
import { getDashboardAuthSession } from "./dashboardSession.js";
import { getUserById } from "@/lib/db/repos/usersRepo.js";
import { effectiveRole } from "./roles.js";

export async function principalFromToken(token, settings = {}) {
  const session = await getDashboardAuthSession(token);
  if (!session) return null;
  if (session.userId) {
    const user = await getUserById(session.userId);
    if (!user || user.disabled) return null;
    const { role, source } = effectiveRole(user, settings);
    return { kind: "user", role, roleSource: source, user, userId: user.id };
  }
  // A cookie minted before multi-user for an SSO login has no user behind it. Make the
  // person sign in again rather than guess a role.
  if (session.oidc || session.saml) return null;
  return { kind: "password", role: "admin", user: null, userId: null };
}

/** `settings` is optional; pass it when the caller already loaded it. */
export async function resolvePrincipal(request, settings = null) {
  let s = settings;
  if (!s) {
    try { s = await getSettings(); } catch { s = null; }
  }
  const token = request?.cookies?.get?.("auth_token")?.value;
  if (token) {
    const principal = await principalFromToken(token, s || {});
    if (principal) return principal;
  }
  if (s && s.requireLogin === false) return { kind: "open", role: "admin", user: null, userId: null };
  return null;
}

export function isAdmin(principal) {
  return principal?.role === "admin";
}

/**
 * For routes the guard lets non-administrators reach: the person whose data the
 * route may touch, or null when the caller is an administrator (or the local CLI,
 * which the guard has already authenticated) and may see everything.
 */
export async function userScope(request) {
  const principal = await resolvePrincipal(request);
  if (principal && principal.role !== "admin") return principal;
  return null;
}
