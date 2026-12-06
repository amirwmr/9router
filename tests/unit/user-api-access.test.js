// Role checks on every /api route: a person who signed in through SSO and is not an
// administrator reaches only the explicit allow-list (src/lib/auth/apiAccess.js);
// administrators, the password login and the open (requireLogin off) mode reach everything.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  next: Symbol("next"),
  getSettings: vi.fn(),
  validateApiKey: vi.fn(),
  sessions: {},
  users: {},
}));

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(() => mocks.next),
    json: vi.fn((body, init) => ({ status: init?.status || 200, body })),
    redirect: vi.fn((url) => ({ status: 307, url: String(url) })),
  },
}));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings, validateApiKey: mocks.validateApiKey }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: vi.fn(async () => "machine") }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: async (token) => mocks.sessions[token] || null,
}));
vi.mock("@/lib/db/repos/usersRepo.js", () => ({ getUserById: async (id) => mocks.users[id] || null }));

const { proxy } = await import("../../src/dashboardGuard.js");
const { USER_API_RULES } = await import("../../src/lib/auth/apiAccess.js");

const API_ROOT = path.resolve(__dirname, "../../src/app/api");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

function routePaths() {
  const out = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name === "route.js") {
        const rel = path.relative(path.resolve(__dirname, "../../src/app"), path.dirname(full));
        out.push("/" + rel.split(path.sep).map((seg) => (/^\[\.\.\..*\]$/.test(seg) ? "a/b" : /^\[.*\]$/.test(seg) ? "x" : seg)).join("/"));
      }
    }
  })(API_ROOT);
  return out;
}

function req(pathname, { method = "GET", token } = {}) {
  return {
    method,
    nextUrl: { pathname, searchParams: new URL(`http://localhost${pathname}`).searchParams },
    headers: new Headers({ host: "gateway.example.com" }),
    cookies: { get: (n) => (n === "auth_token" && token ? { value: token } : undefined) },
    url: `http://localhost${pathname}`,
  };
}

// Exact SSO sign-in steps only: /api/auth/{oidc,saml}/test are management routes.
const PUBLIC_EXACT_OR_PREFIX = [
  "/api/health", "/api/init", "/api/locale", "/api/auth/login", "/api/auth/logout", "/api/auth/status",
  "/api/auth/oidc/start", "/api/auth/oidc/callback", "/api/auth/saml/start", "/api/auth/saml/acs", "/api/auth/saml/metadata",
  "/api/settings/require-login", "/api/metrics",
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSettings.mockResolvedValue({ requireLogin: true, adminUsers: "boss" });
  mocks.sessions = {
    "t-user": { userId: "u1", oidc: true },
    "t-boss": { userId: "u2", oidc: true },
    "t-off": { userId: "u3", oidc: true },
    "t-password": { authenticated: true },
    "t-legacy-sso": { oidc: true },
  };
  mocks.users = {
    u1: { id: "u1", username: "alice", email: "a@x.io", groups: [], role: "user", roleLocked: false, disabled: false },
    u2: { id: "u2", username: "boss", email: "b@x.io", groups: [], role: "user", roleLocked: false, disabled: false },
    u3: { id: "u3", username: "gone", email: "g@x.io", groups: [], role: "user", roleLocked: false, disabled: true },
  };
});

describe("non-administrators on /api", () => {
  const routes = routePaths();

  it("finds the route files", () => {
    expect(routes.length).toBeGreaterThan(100);
  });

  it("only the allow-listed routes (and the public ones) answer a non-admin; every other route is 403", async () => {
    const reachable = [];
    for (const p of routes) {
      for (const method of METHODS) {
        const res = await proxy(req(p, { method, token: "t-user" }));
        const isPublic = PUBLIC_EXACT_OR_PREFIX.some((x) => p === x || p.startsWith(`${x}/`)) || p === "/api/version";
        const isLlm = p.startsWith("/api/v1") || p.startsWith("/api/v1beta");
        if (isLlm) {
          // Not the dashboard's business: the model API wants an API key, never the cookie.
          expect(res.status, `${method} ${p}`).toBe(401);
        } else if (isPublic) {
          expect(res, `${method} ${p}`).toBe(mocks.next);
        } else if (res === mocks.next) {
          reachable.push(`${method} ${p}`);
        } else {
          expect(res.status, `${method} ${p}`).toBe(403);
        }
      }
    }
    // The complete user-facing surface, spelled out.
    expect(reachable.sort()).toEqual([
      ...METHODS.filter((m) => m !== "PATCH" && m !== "DELETE" && m !== "PUT").map((m) => `${m} /api/keys`),
      "DELETE /api/keys/x", "GET /api/keys/x", "PUT /api/keys/x", "POST /api/keys/x/rotate",
      ...METHODS.flatMap((m) => [`${m} /api/me`, `${m} /api/me/key-requests`, `${m} /api/me/key-requests/x`, `${m} /api/me/key-requests/x/claim`]),
      // request logs: read only; the handlers scope every answer to the caller's own keys
      "GET /api/usage/request-details", "GET /api/usage/request-details/filters", "GET /api/usage/request-details/x",
    ].sort());
  });

  it("the allow-list in code is what the test just observed", () => {
    expect(USER_API_RULES.map((r) => r.pattern.source)).toEqual([
      "^\\/api\\/me(\\/[^/]+)*$", "^\\/api\\/keys$", "^\\/api\\/keys\\/[^/]+$", "^\\/api\\/keys\\/[^/]+\\/rotate$",
      "^\\/api\\/usage\\/request-details$", "^\\/api\\/usage\\/request-details\\/filters$",
      "^\\/api\\/usage\\/request-details\\/(?!stats$|filters$)[^/]+$",
    ]);
  });

  it("dashboard pages: a user is sent to their own page, an admin gets through", async () => {
    const page = (p, token) => proxy(req(p, { token }));
    const user = await page("/dashboard/providers", "t-user");
    expect(user.status).toBe(307);
    expect(user.url).toContain("/dashboard/my");
    expect(await page("/dashboard/my", "t-user")).toBe(mocks.next);
    expect(await page("/dashboard/providers", "t-boss")).toBe(mocks.next);
    expect(await page("/dashboard/providers", "t-password")).toBe(mocks.next);
    expect((await page("/dashboard", "t-user")).status).toBe(307);
  });
});

describe("who is an administrator", () => {
  const adminRoute = "/api/providers";

  it("rule-matched SSO user, password session: allowed", async () => {
    expect(await proxy(req(adminRoute, { token: "t-boss" }))).toBe(mocks.next);
    expect(await proxy(req(adminRoute, { token: "t-password" }))).toBe(mocks.next);
  });

  it("legacy mode (no admin rule): every SSO person is an administrator, as before multi-user", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    expect(await proxy(req(adminRoute, { token: "t-user" }))).toBe(mocks.next);
  });

  it("a disabled person is signed out; an SSO cookie without a user behind it is too", async () => {
    expect((await proxy(req(adminRoute, { token: "t-off" }))).status).toBe(401);
    expect((await proxy(req(adminRoute, { token: "t-legacy-sso" }))).status).toBe(401);
    expect((await proxy(req(adminRoute))).status).toBe(401);
  });

  it("a role removed from the config takes effect on the next request", async () => {
    expect(await proxy(req(adminRoute, { token: "t-boss" }))).toBe(mocks.next);
    mocks.getSettings.mockResolvedValue({ requireLogin: true, adminUsers: "somebody-else" });
    expect((await proxy(req(adminRoute, { token: "t-boss" }))).status).toBe(403);
  });

  it("requireLogin off: everybody is an administrator", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });
    expect(await proxy(req(adminRoute))).toBe(mocks.next);
  });

  it("always-protected routes are administrator-only too", async () => {
    expect((await proxy(req("/api/shutdown", { method: "POST", token: "t-user" }))).status).toBe(403);
    expect(await proxy(req("/api/shutdown", { method: "POST", token: "t-boss" }))).toBe(mocks.next);
  });
});
