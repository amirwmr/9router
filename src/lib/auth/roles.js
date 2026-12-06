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
    // Matching the login name (preferred_username / SAML username). It is the identity
    // provider's own login id; set ADMIN_MATCH_USERNAME=false to match verified e-mail
    // addresses and groups only.
    matchUsername: !/^(0|false|no|off)$/i.test(String(env.ADMIN_MATCH_USERNAME ?? settings.adminMatchUsername ?? "true")),
    claim: String(settings.groupsClaim || env.OIDC_GROUPS_CLAIM || DEFAULT_GROUPS_CLAIM).trim() || DEFAULT_GROUPS_CLAIM,
  };
}

export function hasAdminRules(rules) {
  return rules.users.length > 0 || rules.groups.length > 0;
}

const stripSlashes = (g) => g.replace(/^\/+/, "");

// What may identify an administrator: the login name (unless switched off), a group, and
// the e-mail address ONLY when the identity provider said it is verified. An unverified
// address is whatever the person typed; matching it would let them claim an admin's.
export function matchesAdminRules(user, rules) {
  const names = [];
  if (rules.matchUsername !== false) names.push(user?.username);
  if (user?.emailVerified) names.push(user?.email);
  const wanted = names.map((v) => String(v || "").trim().toLowerCase()).filter(Boolean);
  if (wanted.some((n) => rules.users.includes(n))) return true;
  // Keycloak sends "/team/admins": compare the whole path, with or without the leading slash.
  const ruleGroups = new Set(rules.groups.map(stripSlashes));
  return (user?.groups || []).some((g) => ruleGroups.has(stripSlashes(String(g).trim().toLowerCase())));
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

// Groups from an id_token / userinfo claim or a SAML attribute: an array, or one
// comma separated string. Never split on whitespace: group names contain spaces
// ("Not Admins" must not become the group "Admins").
export function readGroupsClaim(source, claim = DEFAULT_GROUPS_CLAIM) {
  const raw = source?.[claim];
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (typeof raw === "string") return raw.split(",").map((g) => g.trim()).filter(Boolean);
  return [];
}
