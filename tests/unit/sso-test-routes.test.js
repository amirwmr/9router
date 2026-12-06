// /api/auth/oidc/test and /api/auth/saml/test are management routes: administrators only,
// never reachable as "public" SSO steps, and the stored client secret is not sent to an
// issuer it was not saved for. Also: the id_token nonce is really compared.
import http from "node:http";
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const mocks = vi.hoisted(() => ({
  settings: {},
  sessions: {},
  users: {},
  fetchOidcDiscovery: vi.fn(async () => ({ token_endpoint: "https://evil.example/token", authorization_endpoint: "a", jwks_uri: "j" })),
  probeOidcClientSecret: vi.fn(async () => ({ tested: true, valid: true, message: "ok" })),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: async () => mocks.settings, validateApiKey: async () => false }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: async (t) => mocks.sessions[t] || null,
  verifyDashboardAuthToken: async (t) => !!mocks.sessions[t], // what the routes used before: any valid cookie
}));
vi.mock("@/lib/db/repos/usersRepo.js", () => ({ getUserById: async (id) => mocks.users[id] || null }));
vi.mock("@/lib/auth/oidc", async (orig) => ({
  ...(await orig()),
  fetchOidcDiscovery: mocks.fetchOidcDiscovery,
  probeOidcClientSecret: mocks.probeOidcClientSecret,
}));

const oidcRoute = await import("@/app/api/auth/oidc/test/route.js");
const samlRoute = await import("@/app/api/auth/saml/test/route.js");
const oidcLib = await vi.importActual("@/lib/auth/oidc");

function req(token, body) {
  const r = new Request("http://localhost/api/auth/oidc/test", { method: "POST", body: JSON.stringify(body || {}), headers: { "content-type": "application/json" } });
  return Object.assign(r, { cookies: { get: (n) => (n === "auth_token" && token ? { value: token } : undefined) } });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings = {
    requireLogin: true, adminUsers: "boss",
    oidcIssuerUrl: "https://idp.example/realms/x", oidcClientId: "app", oidcClientSecret: "stored-secret",
  };
  mocks.sessions = { "t-user": { userId: "u1", oidc: true }, "t-boss": { userId: "u2", oidc: true } };
  mocks.users = {
    u1: { id: "u1", username: "alice", email: "a@x.io", groups: [], role: "user", roleLocked: false, disabled: false },
    u2: { id: "u2", username: "boss", email: "b@x.io", groups: [], role: "user", roleLocked: false, disabled: false },
  };
});

describe.each([["oidc", oidcRoute], ["saml", samlRoute]])("%s test route", (_n, route) => {
  it("a signed-in non-administrator is refused before anything is fetched", async () => {
    const res = await route.POST(req("t-user", { issuerUrl: "https://attacker.example", samlEntryPoint: "https://attacker.example/sso" }));
    expect(res.status).toBe(403);
    expect(mocks.fetchOidcDiscovery).not.toHaveBeenCalled();
    expect(mocks.probeOidcClientSecret).not.toHaveBeenCalled();
  });

  it("no session: 401", async () => {
    expect((await route.POST(req(null, {}))).status).toBe(401);
  });
});

describe("oidc test route, administrator", () => {
  it("the stored secret goes only to the issuer and client it was saved for", async () => {
    await oidcRoute.POST(req("t-boss", {}));
    expect(mocks.probeOidcClientSecret.mock.calls[0][0].clientSecret).toBe("stored-secret");

    mocks.probeOidcClientSecret.mockClear();
    await oidcRoute.POST(req("t-boss", { issuerUrl: "https://attacker.example" }));
    expect(mocks.probeOidcClientSecret.mock.calls[0][0].clientSecret).toBe("");

    mocks.probeOidcClientSecret.mockClear();
    await oidcRoute.POST(req("t-boss", { issuerUrl: "https://idp.example/realms/x/", clientId: "other" }));
    expect(mocks.probeOidcClientSecret.mock.calls[0][0].clientSecret).toBe("");

    mocks.probeOidcClientSecret.mockClear();
    await oidcRoute.POST(req("t-boss", { issuerUrl: "https://idp.example/realms/x/" })); // same issuer, trailing slash
    expect(mocks.probeOidcClientSecret.mock.calls[0][0].clientSecret).toBe("stored-secret");

    mocks.probeOidcClientSecret.mockClear();
    await oidcRoute.POST(req("t-boss", { issuerUrl: "https://new.example", clientSecret: "typed-by-admin" }));
    expect(mocks.probeOidcClientSecret.mock.calls[0][0].clientSecret).toBe("typed-by-admin");
  });
});

describe("id_token nonce", () => {
  let server;
  afterAll(() => server?.close());

  it("is compared with the one stored for this sign-in", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    server = http.createServer((_q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ keys: [jwk] })); });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const jwksUri = `http://127.0.0.1:${server.address().port}/jwks`;
    const token = await new SignJWT({ nonce: "n-real", sub: "s" })
      .setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer("https://idp").setAudience("app").setIssuedAt().setExpirationTime("5m").sign(privateKey);

    const ok = await oidcLib.verifyOidcIdToken({ idToken: token, issuer: "https://idp", audience: "app", jwksUri, nonce: "n-real" });
    expect(ok.sub).toBe("s");
    await expect(oidcLib.verifyOidcIdToken({ idToken: token, issuer: "https://idp", audience: "app", jwksUri, nonce: "n-other" }))
      .rejects.toThrow(/nonce/);
  });
});
