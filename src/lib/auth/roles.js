// Who is an administrator. Pure functions: no I/O, so the rules are easy to test.
//
// Sources, merged (a match in any of them is enough):
//   env      ADMIN_USERS, ADMIN_GROUPS, OIDC_GROUPS_CLAIM   (comma separated)
//   settings adminUsers, adminGroups, groupsClaim           (editable in the dashboard)
//
// Legacy mode: with NO rule configured anywhere, every person who signs in through
// SSO is an administrator, exactly as before multi-user existed. Configuring the
// first rule switches to strict mode: only matching people (and people an
// administrator promoted by hand) are administrators.

export const DEFAULT_GROUPS_CLAIM = "groups";

export function parseList(value) {
  if (Array.isArray(value)) value = value.join(",");
  if (typeof value !== "string") return [];
  return [...new Set(value.split(/[,\n]/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

export function getAdminRules(settings = {}, env = process.env) {
  return {
    users: [...new Set([...parseList(env.ADMIN_USERS), ...parseList(settings.adminUsers)])],
    groups: [...new Set([...parseList(env.ADMIN_GROUPS), ...parseList(settings.adminGroups)])],
    claim: String(settings.groupsClaim || env.OIDC_GROUPS_CLAIM || DEFAULT_GROUPS_CLAIM).trim() || DEFAULT_GROUPS_CLAIM,
  };
}

export function hasAdminRules(rules) {
  return rules.users.length > 0 || rules.groups.length > 0;
}

export function matchesAdminRules(user, rules) {
  const names = [user?.username, user?.email].map((v) => String(v || "").trim().toLowerCase()).filter(Boolean);
  if (names.some((n) => rules.users.includes(n))) return true;
  const groups = (user?.groups || []).map((g) => String(g).trim().toLowerCase());
  // Keycloak sends "/team/admins"; accept the bare last segment as well.
  return groups.some((g) => rules.groups.includes(g) || rules.groups.includes(g.replace(/^\/+/, "")));
}

/**
 * Effective role of a stored user: { role, source } with source one of
 * "manual" | "config" | "legacy" | "default".
 */
export function effectiveRole(user, settings = {}, env = process.env) {
  if (!user) return { role: "user", source: "default" };
  if (user.roleLocked) return { role: user.role === "admin" ? "admin" : "user", source: "manual" };
  const rules = getAdminRules(settings, env);
  if (!hasAdminRules(rules)) return { role: "admin", source: "legacy" };
  if (matchesAdminRules(user, rules)) return { role: "admin", source: "config" };
  return { role: "user", source: "default" };
}

// Groups from an id_token / userinfo claim or a SAML attribute: array, or one
// comma/space separated string.
export function readGroupsClaim(source, claim = DEFAULT_GROUPS_CLAIM) {
  const raw = source?.[claim];
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (typeof raw === "string") return raw.split(/[,\s]+/).filter(Boolean);
  return [];
}
