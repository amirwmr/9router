// Turns what an identity provider says about a person into a stored user.
import { upsertSsoUser } from "@/lib/db/repos/usersRepo.js";
import { syncIdpMemberships } from "@/lib/db/repos/teamsRepo.js";
import { getAdminRules, readGroupsClaim, effectiveRole } from "./roles.js";
import { pickOidcDisplayName, pickOidcEmail } from "./oidc.js";
import { pickSamlEmail, pickSamlDisplayName } from "./saml.js";

function firstString(v) {
  return String(Array.isArray(v) ? v[0] : v ?? "").trim();
}

/** Normalised identity from OIDC claims (id_token merged over userinfo). */
export function identityFromOidc(claims = {}, settings = {}, env = process.env) {
  const rules = getAdminRules(settings, env);
  return {
    provider: "oidc",
    subject: firstString(claims.sub),
    username: firstString(claims.preferred_username) || firstString(claims.email),
    email: pickOidcEmail(claims),
    name: firstString(claims.name) || pickOidcDisplayName(claims),
    groups: readGroupsClaim(claims, rules.claim),
  };
}

/** Normalised identity from a SAML profile. The subject is the NameID. */
export function identityFromSaml(profile = {}, settings = {}, env = process.env) {
  const rules = getAdminRules(settings, env);
  const email = pickSamlEmail(profile, settings);
  const groupsAttr = String(settings.samlAttributeGroups || "").trim() || rules.claim;
  return {
    provider: "saml",
    subject: firstString(profile.nameID || profile.nameId) || email,
    username: firstString(profile.preferred_username || profile.username || profile.uid) || email,
    email,
    name: pickSamlDisplayName(profile, settings),
    groups: readGroupsClaim(profile, groupsAttr),
  };
}

/**
 * Store the person and report what they may do.
 * @returns {{ user, role, roleSource, disabled }}
 */
export async function provisionSsoUser(identity, settings = {}, env = process.env) {
  if (!identity?.subject) throw new Error("The identity provider did not return a subject for this person");
  const user = await upsertSsoUser(identity);
  await syncIdpMemberships(user);
  const { role, source } = effectiveRole(user, settings, env);
  return { user, role, roleSource: source, disabled: user.disabled };
}
