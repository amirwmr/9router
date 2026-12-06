import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  exchangeOidcCode,
  fetchOidcDiscovery,
  getOidcRuntimeConfig,
  getPublicOrigin,
  pickOidcDisplayName,
  pickOidcEmail,
  verifyOidcIdToken,
} from "@/lib/auth/oidc";
import { setDashboardAuthCookie } from "@/lib/auth/dashboardSession";
import { getSettings } from "@/lib/localDb";
import { identityFromOidc, provisionSsoUser } from "@/lib/auth/ssoUsers";
import { getAdminRules } from "@/lib/auth/roles";

function clearOidcCookies(cookieStore) {
  cookieStore.delete("oidc_state");
  cookieStore.delete("oidc_nonce");
  cookieStore.delete("oidc_code_verifier");
}

// The verified id_token claims, with what userinfo adds when the groups claim is not in the token.
// A failed userinfo call is "groups unknown", not "no groups".
async function claimsWithGroups(payload, discovery, tokenData, groupsClaim) {
  const needsUserinfo = payload[groupsClaim] === undefined && discovery.userinfo_endpoint && tokenData.access_token;
  if (!needsUserinfo) return { claims: payload, groupsKnown: true };
  try {
    const res = await fetch(discovery.userinfo_endpoint, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    const info = res.ok ? await res.json() : null;
    // The id_token is the verified source: userinfo only fills what it lacks.
    if (info?.sub === payload.sub) return { claims: { ...info, ...payload }, groupsKnown: true };
  } catch { /* sign in anyway; the stored groups are kept, see below */ }
  return { claims: payload, groupsKnown: false };
}

export async function GET(request) {
  const url = new URL(request.url);
  const error = url.searchParams.get("error");
  if (error) {
    return NextResponse.redirect(new URL(`/login?error=${encodeURIComponent(error)}`, getPublicOrigin(request)));
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) {
    return NextResponse.redirect(new URL("/login?error=oidc_missing_code", getPublicOrigin(request)));
  }

  const cookieStore = await cookies();
  const storedState = cookieStore.get("oidc_state")?.value;
  const storedNonce = cookieStore.get("oidc_nonce")?.value;
  const codeVerifier = cookieStore.get("oidc_code_verifier")?.value;

  if (!storedState || !storedNonce || !codeVerifier || storedState !== state) {
    clearOidcCookies(cookieStore);
    return NextResponse.redirect(new URL("/login?error=oidc_invalid_state", getPublicOrigin(request)));
  }

  try {
    const config = await getOidcRuntimeConfig();
    if (!config) {
      clearOidcCookies(cookieStore);
      return NextResponse.redirect(new URL("/login?error=oidc_not_configured", getPublicOrigin(request)));
    }

    const discovery = await fetchOidcDiscovery(config.issuerUrl);
    const discoveredIssuer = discovery.issuer || config.issuerUrl;
    const redirectUri = `${getPublicOrigin(request)}/api/auth/oidc/callback`;
    const tokenData = await exchangeOidcCode({
      tokenEndpoint: discovery.token_endpoint,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      code,
      redirectUri,
      codeVerifier,
    });

    if (!tokenData.id_token) {
      throw new Error("OIDC provider did not return an id_token");
    }

    const payload = await verifyOidcIdToken({
      idToken: tokenData.id_token,
      issuer: discoveredIssuer,
      audience: config.clientId,
      jwksUri: discovery.jwks_uri,
      nonce: storedNonce,
    });

    // Groups are often only in the userinfo response, not in the id_token.
    const settings = await getSettings();
    const { claims, groupsKnown } = await claimsWithGroups(payload, discovery, tokenData, getAdminRules(settings).claim);
    // A failed userinfo call is "groups unknown", not "no groups": the person signs in with
    // the groups stored from their last sign-in instead of losing them.
    const provisioned = await provisionSsoUser(identityFromOidc(claims, settings, process.env, { groupsKnown }), settings);
    if (provisioned.disabled) {
      clearOidcCookies(cookieStore);
      return NextResponse.redirect(new URL("/login?error=account_disabled", getPublicOrigin(request)));
    }

    clearOidcCookies(cookieStore);
    await setDashboardAuthCookie(cookieStore, request, {
      oidc: true,
      userId: provisioned.user.id,
      oidcSub: payload.sub || null,
      oidcEmail: pickOidcEmail(payload) || null,
      oidcName: pickOidcDisplayName(payload),
    });

    return NextResponse.redirect(new URL(provisioned.role === "admin" ? "/dashboard" : "/dashboard/my", getPublicOrigin(request)));
  } catch (error) {
    clearOidcCookies(cookieStore);
    return NextResponse.redirect(new URL(`/login?error=${encodeURIComponent(error.message || "oidc_callback_failed")}`, getPublicOrigin(request)));
  }
}
