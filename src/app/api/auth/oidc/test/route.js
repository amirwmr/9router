import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { fetchOidcDiscovery, getPublicOrigin, probeOidcClientSecret } from "@/lib/auth/oidc";
import { resolvePrincipal, isAdmin } from "@/lib/auth/principal";
import { trimTrailingSlashes } from "@/lib/util/text.js";

const normalizeIssuer = (v) => trimTrailingSlashes(String(v || "").trim()).toLowerCase();

// Administrators only (also when requireLogin is off: everybody is one then). The route is
// not public: the guard lets only /start, /callback (and SAML /acs, /metadata) through.
async function denyUnlessAdmin(request) {
  const principal = await resolvePrincipal(request);
  if (!principal) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAdmin(principal)) return NextResponse.json({ error: "Administrator access required" }, { status: 403 });
  return null;
}

export async function POST(request) {
  try {
    const denied = await denyUnlessAdmin(request);
    if (denied) return denied;

    const body = await request.json().catch(() => ({}));
    const settings = await getSettings();

    const issuerUrl = String(body.issuerUrl || settings.oidcIssuerUrl || "").trim();
    const clientId = String(body.clientId || settings.oidcClientId || "").trim();
    const scopes = String(body.scopes || settings.oidcScopes || "openid profile email").trim() || "openid profile email";
    // The stored secret is only ever sent to the issuer and client it was saved for;
    // a test against another issuer must bring its own secret.
    const sameTarget =
      normalizeIssuer(issuerUrl) === normalizeIssuer(settings.oidcIssuerUrl) &&
      clientId === String(settings.oidcClientId || "").trim();
    const storedSecret = sameTarget ? settings.oidcClientSecret || "" : "";
    const clientSecret = String(Object.hasOwn(body, "clientSecret") ? body.clientSecret : storedSecret).trim();

    if (!issuerUrl) {
      return NextResponse.json({ error: "Issuer URL is required" }, { status: 400 });
    }
    if (!clientId) {
      return NextResponse.json({ error: "Client ID is required" }, { status: 400 });
    }

    const discovery = await fetchOidcDiscovery(issuerUrl);
    const redirectUri = `${getPublicOrigin(request)}/api/auth/oidc/callback`;
    const secretProbe = await probeOidcClientSecret({
      tokenEndpoint: discovery.token_endpoint,
      clientId,
      clientSecret,
      redirectUri,
    });

    if (secretProbe.tested && secretProbe.valid === false) {
      return NextResponse.json({
        ok: false,
        discoveryOk: true,
        clientSecretTested: true,
        clientSecretValid: false,
        issuerUrl,
        clientId,
        scopes,
        redirectUri,
        authorizationEndpoint: discovery.authorization_endpoint || "",
        tokenEndpoint: discovery.token_endpoint || "",
        jwksUri: discovery.jwks_uri || "",
        error: `Discovery loaded, but the client secret is not valid: ${secretProbe.message}`,
      });
    }

    return NextResponse.json({
      ok: true,
      discoveryOk: true,
      clientSecretTested: secretProbe.tested,
      clientSecretValid: secretProbe.valid,
      issuerUrl,
      clientId,
      scopes,
      redirectUri,
      authorizationEndpoint: discovery.authorization_endpoint || "",
      tokenEndpoint: discovery.token_endpoint || "",
      jwksUri: discovery.jwks_uri || "",
      message: secretProbe.message,
    });
  } catch (error) {
    return NextResponse.json({ error: error.message || "OIDC test failed" }, { status: 500 });
  }
}
