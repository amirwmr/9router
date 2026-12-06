// /api/metrics route + dashboard guard: self-authenticating, never behind the dashboard cookie.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  isLocal: false,
  nextResponse: Symbol("next"),
  verify: vi.fn(),
  getSettings: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(() => mocks.nextResponse),
    json: vi.fn((body, init) => ({ status: init?.status || 200, body })),
    redirect: vi.fn((url) => ({ status: 307, url })),
  },
}));
vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  validateApiKey: vi.fn(),
  getProviderConnections: vi.fn(async () => []),
}));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: vi.fn(async () => "m") }));
vi.mock("@/lib/auth/dashboardSession", () => ({ verifyDashboardAuthToken: mocks.verify }));

const { proxy } = await import("../../src/dashboardGuard.js");
const { GET } = await import("../../src/app/api/metrics/route.js");
const registry = await import("../../src/lib/metrics/registry.js");
const metricsLib = await import("../../src/lib/metrics/index.js");

function req(headers = {}, cookie) {
  return {
    nextUrl: { pathname: "/api/metrics", searchParams: new URLSearchParams() },
    headers: new Headers(headers),
    cookies: { get: vi.fn((n) => (n === "auth_token" && cookie ? { value: cookie } : undefined)) },
    url: "http://localhost:20128/api/metrics",
  };
}

beforeEach(async () => {
  process.env.METRICS_ENABLED = "true";
  await registry.loadMetricsClient();
  delete process.env.METRICS_TOKEN;
  registry.resetMetricsForTests();
  mocks.verify.mockResolvedValue(true);
  mocks.getSettings.mockResolvedValue({ requireLogin: true });
});
afterEach(() => {
  delete process.env.METRICS_ENABLED;
  delete process.env.METRICS_TOKEN;
  registry.resetMetricsForTests();
});

describe("dashboard guard", () => {
  it("lets /api/metrics through without a session (the route authenticates itself)", async () => {
    mocks.verify.mockResolvedValue(false);
    expect(await proxy(req())).toBe(mocks.nextResponse);
  });
});

describe("GET /api/metrics", () => {
  it("is 404 unless METRICS_ENABLED=true", async () => {
    delete process.env.METRICS_ENABLED;
    process.env.METRICS_TOKEN = "t";
    const res = await GET(req({ authorization: "Bearer t" }));
    expect(res.status).toBe(404);
  });

  it("refuses without or with a wrong bearer when METRICS_TOKEN is set, even with a valid dashboard cookie", async () => {
    process.env.METRICS_TOKEN = "tok";
    expect((await GET(req({}, "valid-dashboard-jwt"))).status).toBe(401);
    expect((await GET(req({ authorization: "Bearer nope" }, "valid-dashboard-jwt"))).status).toBe(401);
  });

  it("serves Prometheus text with the right bearer", async () => {
    process.env.METRICS_TOKEN = "tok";
    metricsLib.startRequest({ endpoint: "/v1/messages", provider: "claude", model: "m" }).finish({ status: 200 });
    const res = await GET(req({ authorization: "Bearer tok" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain; version=0\.0\.4/);
    const text = await res.text();
    expect(text).toContain("# TYPE ninerouter_requests_total counter");
    expect(text).toMatch(/ninerouter_requests_total\{[^}]*status_class="2xx"\} 1/);
  });

  it("without a token, refuses non-local peers", async () => {
    // not loopback: no trusted peer headers and NODE_ENV is not "development" under vitest
    expect((await GET(req())).status).toBe(401);
  });
});
