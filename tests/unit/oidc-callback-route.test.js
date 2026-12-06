// The OIDC callback: every way out of it (provider error, bad state, no configuration, a disabled
// account, a failed exchange) and the sign-in itself, with the provider and the user store stubbed.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const m = vi.hoisted(() => ({
  cookies: new Map(),
  deleted: [],
  set: vi.fn(),
  config: { issuerUrl: "https://idp.example", clientId: "cid", clientSecret: "sec" },
  discovery: { issuer: "https://idp.example", token_endpoint: "https://idp.example/token", jwks_uri: "https://idp.example/jwks", userinfo_endpoint: "https://idp.example/userinfo" },
  token: { id_token: "idt", access_token: "at" },
  payload: { sub: "u1", email: "a@x.test", name: "A" },
  provisioned: { user: { id: "user-1" }, role: "member", disabled: false },
  groupsClaim: "groups",
}));

vi.mock("next/server", () => ({ NextResponse: { redirect: (url) => ({ redirectTo: String(url) }) } }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (k) => (m.cookies.has(k) ? { value: m.cookies.get(k) } : undefined), delete: (k) => m.deleted.push(k) }),
}));
vi.mock("@/lib/auth/oidc", () => ({
  exchangeOidcCode: vi.fn(async () => m.token),
  fetchOidcDiscovery: vi.fn(async () => m.discovery),
  getOidcRuntimeConfig: vi.fn(async () => m.config),
  getPublicOrigin: () => "https://gw.example",
  pickOidcDisplayName: (p) => p.name,
  pickOidcEmail: (p) => p.email,
  verifyOidcIdToken: vi.fn(async () => m.payload),
}));
vi.mock("@/lib/auth/dashboardSession", () => ({ setDashboardAuthCookie: (...a) => m.set(...a) }));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({}) }));
vi.mock("@/lib/auth/roles", () => ({ getAdminRules: () => ({ claim: m.groupsClaim }) }));
vi.mock("@/lib/auth/ssoUsers", () => ({
  identityFromOidc: vi.fn((claims, _s, _e, opts) => ({ claims, ...opts })),
  provisionSsoUser: vi.fn(async () => m.provisioned),
}));

const { GET } = await import("@/app/api/auth/oidc/callback/route.js");
const ssoUsers = await import("@/lib/auth/ssoUsers");
const oidc = await import("@/lib/auth/oidc");

const call = (query = "code=c&state=s") => GET({ url: `https://gw.example/api/auth/oidc/callback?${query}` });

beforeEach(() => {
  m.cookies = new Map([["oidc_state", "s"], ["oidc_nonce", "n"], ["oidc_code_verifier", "v"]]);
  m.deleted = [];
  m.set.mockClear();
  m.provisioned = { user: { id: "user-1" }, role: "member", disabled: false };
  m.payload = { sub: "u1", email: "a@x.test", name: "A" };
  m.config = { issuerUrl: "https://idp.example", clientId: "cid", clientSecret: "sec" };
  m.token = { id_token: "idt", access_token: "at" };
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ sub: "u1", groups: ["g"] }) })));
});

afterEach(() => vi.unstubAllGlobals());

describe("OIDC callback", () => {
  it("passes a provider error to the login page", async () => {
    expect((await call("error=access_denied")).redirectTo).toBe("https://gw.example/login?error=access_denied");
  });

  it("needs a code and a state", async () => {
    expect((await call("code=c")).redirectTo).toContain("oidc_missing_code");
  });

  it("refuses a state that is not the one stored and clears the cookies", async () => {
    expect((await call("code=c&state=other")).redirectTo).toContain("oidc_invalid_state");
    expect(m.deleted.sort()).toEqual(["oidc_code_verifier", "oidc_nonce", "oidc_state"]);
    m.cookies.delete("oidc_nonce");
    expect((await call()).redirectTo).toContain("oidc_invalid_state");
  });

  it("says so when sign-in is not configured", async () => {
    m.config = null;
    expect((await call()).redirectTo).toContain("oidc_not_configured");
  });

  it("signs a member in and sends an administrator to the dashboard", async () => {
    expect((await call()).redirectTo).toBe("https://gw.example/dashboard/my");
    expect(m.set).toHaveBeenCalledWith(expect.anything(), expect.anything(), { oidc: true, userId: "user-1", oidcSub: "u1", oidcEmail: "a@x.test", oidcName: "A" });
    m.provisioned = { ...m.provisioned, role: "admin" };
    expect((await call()).redirectTo).toBe("https://gw.example/dashboard");
  });

  it("refuses a disabled account", async () => {
    m.provisioned = { ...m.provisioned, disabled: true };
    expect((await call()).redirectTo).toContain("account_disabled");
    expect(m.set).not.toHaveBeenCalled();
  });

  it("reads the groups from userinfo when the token has none, only for the same subject", async () => {
    await call();
    expect(ssoUsers.identityFromOidc.mock.calls[0][0]).toMatchObject({ sub: "u1", groups: ["g"] });
    expect(ssoUsers.identityFromOidc.mock.calls[0][3]).toEqual({ groupsKnown: true });

    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ sub: "someone-else", groups: ["x"] }) });
    await call();
    expect(ssoUsers.identityFromOidc.mock.calls[1][0].groups).toBeUndefined();
    expect(ssoUsers.identityFromOidc.mock.calls[1][3]).toEqual({ groupsKnown: false });
  });

  it("treats a failing userinfo call as groups unknown and still signs in", async () => {
    fetch.mockRejectedValueOnce(new Error("timeout"));
    expect((await call()).redirectTo).toBe("https://gw.example/dashboard/my");
    expect(ssoUsers.identityFromOidc.mock.calls[0][3]).toEqual({ groupsKnown: false });
    fetch.mockResolvedValueOnce({ ok: false });
    await call();
    expect(ssoUsers.identityFromOidc.mock.calls[1][3]).toEqual({ groupsKnown: false });
  });

  it("does not call userinfo when the token carries the groups", async () => {
    m.payload = { ...m.payload, groups: ["g"] };
    await call();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails closed when the provider returns no id_token or the token does not verify", async () => {
    m.token = {};
    expect((await call()).redirectTo).toContain("did%20not%20return%20an%20id_token");
    m.token = { id_token: "x" };
    oidc.verifyOidcIdToken.mockRejectedValueOnce(new Error("bad signature"));
    expect((await call()).redirectTo).toContain("bad%20signature");
    expect(m.set).not.toHaveBeenCalled();
  });
});
