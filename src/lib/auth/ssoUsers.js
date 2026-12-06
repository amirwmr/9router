// Turns what an identity provider says about a person into a stored user.
import { upsertSsoUser } from "@/lib/db/repos/usersRepo.js";
import { syncIdpMemberships } from "@/lib/db/repos/teamsRepo.js";
import { getAdminRules, readGroupsClaim, effectiveRole } from "./roles.js";
import { pickOidcDisplayName, pickOidcEmail, isOidcEmailVerified } from "./oidc.js";
import { pickSamlEmail, pickSamlDisplayName } from "./saml.js";

function firstString(v) {
  return String(Array.isArray(v) ? v[0] : v ?? "").trim();
}

/**
 * Normalised identity from OIDC claims (id_token merged over userinfo).
 * `groupsKnown: false` means the groups could not be fetched this time (userinfo failed):
 * `groups` is then null, which keeps the stored groups instead of replacing them with [].
 */
export function identityFromOidc(claims = {}, settings = {}, env = process.env, { groupsKnown = true } = {}) {
  const rules = getAdminRules(settings, env);
  const emailVerified = isOidcEmailVerified(claims);
  const subject = firstString(claims.sub);
  return {
    provider: "oidc",
    subject,
    // Never the unverified address: the login name is the provider's own id, else a
    // verified address, else the immutable subject.
    username: firstString(claims.preferred_username) || (emailVerified ? firstString(claims.email) : "") || subject,
    email: pickOidcEmail(claims),
    emailVerified,
    name: firstString(claims.name) || pickOidcDisplayName(claims),
    groups: groupsKnown ? readGroupsClaim(claims, rules.claim) : null,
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
    // The assertion is signed (validateSamlResponse), so its attributes are the IdP's own.
    email,
    emailVerified: !!email,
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
  // groups === null: the provider's groups could not be read this time, so the memberships
  // that came from groups are left alone (not "no groups", which would remove them).
  if (identity.groups != null) await syncIdpMemberships(user);
  const { role, source } = effectiveRole(user, settings, env);
  return { user, role, roleSource: source, disabled: user.disabled };
}
