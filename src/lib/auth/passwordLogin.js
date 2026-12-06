import { isOidcConfigured } from "./oidc.js";
import { isSamlConfigured } from "./saml.js";
import { getAdminRules, hasAdminRules } from "./roles.js";

// Password login is the break-glass administrator. It is switched off when SSO is the
// only configured way in (authMode oidc/saml/sso, as before) UNLESS admin rules exist
// (ADMIN_USERS / ADMIN_GROUPS): then somebody must be able to fix a wrong rule, so it
// stays on. `passwordLoginDisabled` (setting) or DISABLE_PASSWORD_LOGIN=true turn it
// off for good once SSO works.
export function isPasswordLoginBlocked(settings, env = process.env) {
  const mode = settings.authMode;
  if (!mode || mode === "password") return false;
  const ssoType = settings.ssoType || (mode === "saml" ? "saml" : "oidc");
  const ssoReady = ssoType === "saml" ? isSamlConfigured(settings) : isOidcConfigured(settings);
  if (!ssoReady) return false;
  if (settings.passwordLoginDisabled === true || env.DISABLE_PASSWORD_LOGIN === "true") return true;
  if (mode === "sso" || mode === "saml" || mode === "oidc") return !hasAdminRules(getAdminRules(settings, env));
  return false;
}
