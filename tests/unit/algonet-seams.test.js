// Seams between the feature branches, on a real SQLite database:
//   - request logs: who sees which log (admin all, a user their own keys, a team member
//     not the other members'), and the owner and team recorded on each log;
//   - metrics: requests refused before dispatch, quota refusals by limit kind, team label;
//   - /v1/models: filtered by the key's allow-list and by the key's team accounts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL, M: process.env.METRICS_ENABLED, K: process.env.METRICS_KEY_LABELS };
const sessions = {};
vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: async (token) => sessions[token] || null,
  verifyDashboardAuthToken: async (token) => !!sessions[token],
}));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "0123456789abcdef" }));

const asUser = (token, url = "http://localhost/api/usage/request-details") => {
  const r = new Request(url);
  return Object.assign(r, { cookies: { get: (n) => (n === "auth_token" && token ? { value: token } : undefined) } });
};
const keyReq = (key, url = "http://localhost/v1/models") => new Request(url, { headers: key ? { authorization: `Bearer ${key}` } : {} });

describe("algonet seams", () => {
  let tempDir, db, adapter, users, teams, keysRepo, metrics, ctxMod, keyAccess;
  const t = {};

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-seams-"));
    process.env.DATA_DIR = tempDir;
    delete process.env.DATABASE_URL;
    process.env.METRICS_ENABLED = "true";
    process.env.METRICS_KEY_LABELS = "true";
    delete global._dbAdapter;
    vi.resetModules();
    db = await import("@/lib/db/index.js");
    await db.initDb();
    adapter = await (await import("@/lib/db/driver.js")).getAdapter();
    users = await import("@/lib/db/repos/usersRepo.js");
    teams = await import("@/lib/db/repos/teamsRepo.js");
    keysRepo = await import("@/lib/db/repos/apiKeysRepo.js");
    metrics = await import("@/lib/metrics/index.js");
    await (await import("@/lib/metrics/registry.js")).loadMetricsClient(); // done at server start in production
    ctxMod = await import("@/sse/services/requestContext.js");
    keyAccess = await import("@/sse/services/keyAccess.js");
    await db.updateSettings({ requireLogin: true, adminUsers: "boss", enableObservability: true, observabilityBatchSize: 1000, observabilityFlushIntervalMs: 600000 });

    for (const u of ["alice", "bob", "carol", "boss"]) {
      const user = await users.upsertSsoUser({ provider: "oidc", subject: `sub-${u}`, username: u, email: `${u}@x.io`, name: u, groups: [] });
      t[u] = user;
      sessions[`t-${u}`] = { userId: user.id, oidc: true };
    }
    sessions["t-password"] = { authenticated: true };
    t.teamA = (await teams.createTeam({ name: "Team A" })).id;
    t.teamB = (await teams.createTeam({ name: "Team B" })).id;
    await teams.addMember(t.teamA, t.alice.id);
    await teams.addMember(t.teamA, t.bob.id);
    await teams.addMember(t.teamB, t.carol.id);
    t.kAlice = await keysRepo.createApiKey("alice-key", "m", { ownerUserId: t.alice.id, teamId: t.teamA });
    t.kBob = await keysRepo.createApiKey("bob-key", "m", { ownerUserId: t.bob.id, teamId: t.teamA });
    t.kCarol = await keysRepo.createApiKey("carol-key", "m", { ownerUserId: t.carol.id, teamId: t.teamB });
    t.kInstall = await keysRepo.createApiKey("install-key", "m");
  }, 120000);

  afterAll(async () => {
    try { await adapter?.close?.(); } catch {}
    delete global._dbAdapter;
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const [k, v] of [["DATA_DIR", saved.DATA_DIR], ["DATABASE_URL", saved.DATABASE_URL], ["METRICS_ENABLED", saved.M], ["METRICS_KEY_LABELS", saved.K]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  describe("request logs", () => {
    const detail = (id, key) => ({ id, provider: "p", model: "m", status: "success", timestamp: new Date().toISOString(), tokens: { prompt_tokens: 1, completion_tokens: 1 }, request: { prompt: `prompt of ${id}` }, response: { content: "ok" }, apiKey: key.key });
    const list = async (token, qs = "") => (await (await (await import("@/app/api/usage/request-details/route.js")).GET(asUser(token, `http://localhost/api/usage/request-details${qs}`))).json());
    const open = async (token, id) => (await import("@/app/api/usage/request-details/[id]/route.js")).GET(asUser(token, "http://localhost/x"), { params: Promise.resolve({ id }) });

    beforeAll(async () => {
      for (const [id, k] of [["l-alice", t.kAlice], ["l-bob", t.kBob], ["l-carol", t.kCarol], ["l-install", t.kInstall]]) await db.saveRequestDetail(detail(id, k));
      await db.flushRequestLogs();
    });

    it("records the key owner and the team on each log", async () => {
      const rows = await adapter.all(`SELECT id, apiKeyName, ownerUserId, teamId FROM requestDetails ORDER BY id`);
      const by = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(by["l-alice"]).toMatchObject({ ownerUserId: t.alice.id, teamId: t.teamA, apiKeyName: "alice-key" });
      expect(by["l-bob"]).toMatchObject({ ownerUserId: t.bob.id, teamId: t.teamA });
      expect(by["l-carol"]).toMatchObject({ ownerUserId: t.carol.id, teamId: t.teamB });
      expect(by["l-install"]).toMatchObject({ ownerUserId: null, teamId: null });
    });

    it("an administrator sees every log, and can filter by team", async () => {
      for (const token of ["t-boss", "t-password"]) {
        expect((await list(token)).details.map((d) => d.id).sort()).toEqual(["l-alice", "l-bob", "l-carol", "l-install"]);
      }
      const teamA = await list("t-boss", `?teamId=${t.teamA}`);
      expect(teamA.details.map((d) => d.id).sort()).toEqual(["l-alice", "l-bob"]);
      expect(teamA.details[0].teamId).toBe(t.teamA);
    });

    it("a user sees only the logs of their own keys; a team mate's are not theirs", async () => {
      expect((await list("t-alice")).details.map((d) => d.id)).toEqual(["l-alice"]);
      expect((await list("t-bob")).details.map((d) => d.id)).toEqual(["l-bob"]);
      expect((await list("t-carol")).details.map((d) => d.id)).toEqual(["l-carol"]);
      // asking for somebody else's rows by filter does not widen the scope
      expect((await list("t-alice", `?ownerUserId=${t.bob.id}`)).details).toEqual([]);
      expect((await list("t-alice", `?teamId=${t.teamA}`)).details.map((d) => d.id)).toEqual(["l-alice"]);
      expect((await list("t-alice", "?q=bob")).details).toEqual([]);
    });

    it("detail: own log opens with its bodies, another person's (even a team mate's) is 404", async () => {
      const own = await open("t-alice", "l-alice");
      expect(own.status).toBe(200);
      expect((await own.json()).request.prompt).toBe("prompt of l-alice");
      for (const id of ["l-bob", "l-carol", "l-install", "missing"]) expect((await open("t-alice", id)).status).toBe(404);
      expect((await open("t-boss", "l-bob")).status).toBe(200);
    });

    it("filter values and counters: a user gets their own values only, counters stay admin-only", async () => {
      const filters = await import("@/app/api/usage/request-details/filters/route.js");
      const mine = await (await filters.GET(asUser("t-bob", "http://localhost/x"))).json();
      expect(mine.apiKeys).toEqual([{ id: t.kBob.id, name: "bob-key" }]);
      const all = await (await filters.GET(asUser("t-boss", "http://localhost/x"))).json();
      expect(all.apiKeys.map((k) => k.name).sort()).toEqual(["alice-key", "bob-key", "carol-key", "install-key"]);
      const stats = await import("@/app/api/usage/request-details/stats/route.js");
      expect((await stats.GET(asUser("t-alice", "http://localhost/x"))).status).toBe(403);
      expect((await stats.GET(asUser("t-boss", "http://localhost/x"))).status).toBe(200);
    });

    it("a disabled person and a signed-out caller see nothing", async () => {
      await adapter.run(`UPDATE users SET disabled = 1 WHERE id = ?`, [t.carol.id]);
      const r = await import("@/lib/requestLog/access.js");
      const viewer = await r.resolveLogViewer(asUser("t-carol"));
      // the guard never lets a disabled person reach the route; if it did, they match no log
      expect(r.logScopeFor(viewer)).toEqual({ apiKeyIds: [] });
      expect(r.canViewLog(viewer, { ownerUserId: t.carol.id })).toBe(false);
      expect(r.logScopeFor(await r.resolveLogViewer(new Request("http://localhost/x")))).toEqual({ apiKeyIds: [] });
      await adapter.run(`UPDATE users SET disabled = 0 WHERE id = ?`, [t.carol.id]);
    });
  });

  describe("metrics for refused requests", () => {
    const scrape = async () => (await metrics.renderMetrics()).body;
    const sample = (text, name, labels = {}) => {
      let sum = 0;
      for (const line of text.split("\n")) {
        if (!line.startsWith(name + "{") && !line.startsWith(name + " ")) continue;
        if (!Object.entries(labels).every(([k, v]) => line.includes(`${k}="${v}"`))) continue;
        sum += Number(line.slice(line.lastIndexOf(" ") + 1));
      }
      return sum;
    };

    it("counts quota refusals by limit kind and scope, and as a rejected request", async () => {
      await keysRepo.updateApiKey(t.kAlice.id, { limits: { rpm: 1 } });
      await db.updateTeam?.(t.teamB, { limits: { dailyTokens: 5 } });
      const wrapped = ctxMod.withRequestContext(async () => new Response("ok"));
      const call = (key) => wrapped(new Request("http://localhost/v1/messages", { method: "POST", headers: { authorization: `Bearer ${key}` } }));
      expect((await call(t.kAlice.key)).status).toBe(200);
      const refused = await call(t.kAlice.key);
      expect(refused.status).toBe(429);
      const text = await scrape();
      expect(sample(text, "ninerouter_quota_rejections_total", { limit: "rpm", scope: "key" })).toBe(1);
      expect(sample(text, "ninerouter_rejected_requests_total", { reason: "quota", endpoint: "messages" })).toBe(1);
    });

    it("counts a team budget refusal under scope team", async () => {
      const quota = await import("@/lib/quota/enforce.js");
      await quota.recordQuotaUsage({ keyId: t.kCarol.id, teamId: t.teamB }, { prompt_tokens: 10, completion_tokens: 10 }, { team: await teams.getTeamById(t.teamB), key: await keysRepo.getApiKeyById(t.kCarol.id) });
      const wrapped = ctxMod.withRequestContext(async () => new Response("ok"));
      const res = await wrapped(new Request("http://localhost/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${t.kCarol.key}` } }));
      expect(res.status).toBe(429);
      expect(sample(await scrape(), "ninerouter_quota_rejections_total", { limit: "dailyTokens", scope: "team" })).toBe(1);
    });

    it("counts a model the key may not call (key_access) and an expired key (auth)", async () => {
      await keysRepo.updateApiKey(t.kBob.id, { access: { restricted: true, allow: ["openai/gpt-x"] } });
      const denied = ctxMod.withRequestContext(async (request) => {
        const ctx = await keyAccess.getKeyAccessContext(request);
        return (await keyAccess.enforceKeyAccess(ctx, "openai/other")) || new Response("ok");
      });
      const res = await denied(new Request("http://localhost/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${t.kBob.key}` } }));
      expect(res.status).toBe(403);
      expect(sample(await scrape(), "ninerouter_rejected_requests_total", { reason: "key_access", endpoint: "chat_completions" })).toBe(1);

      await keysRepo.updateApiKey(t.kInstall.id, { limits: { expiresAt: new Date(Date.now() - 1000).toISOString() } });
      const wrapped = ctxMod.withRequestContext(async () => new Response("ok"));
      const expired = await wrapped(new Request("http://localhost/v1/embeddings", { method: "POST", headers: { authorization: `Bearer ${t.kInstall.key}` } }));
      expect(expired.status).toBe(401);
      expect(sample(await scrape(), "ninerouter_rejected_requests_total", { reason: "auth", endpoint: "embeddings" })).toBe(1);
    });

    it("counts a missing key and a team without an account", async () => {
      const rejected = ctxMod.rejected;
      rejected("team", new Response("x", { status: 403 }));
      expect(sample(await scrape(), "ninerouter_rejected_requests_total", { reason: "team" })).toBe(1);
      const { recordRejection } = metrics;
      recordRejection("auth", "/v1/messages");
      recordRejection("nonsense", "/v1/messages");
      const text = await scrape();
      expect(sample(text, "ninerouter_rejected_requests_total", { reason: "auth", endpoint: "messages" })).toBe(1);
      expect(text).not.toContain('reason="nonsense"');
    });

    it("counts a remote /v1 call refused by the guard for its key (auth)", async () => {
      const { NextRequest } = await import("next/server");
      const { proxy } = await import("@/dashboardGuard.js");
      const before = sample(await scrape(), "ninerouter_rejected_requests_total", { reason: "auth", endpoint: "messages" });
      const res = await proxy(new NextRequest("http://gateway.example.com/v1/messages", { method: "POST", headers: { authorization: "Bearer sk-not-a-key" } }));
      expect(res.status).toBe(401);
      expect(sample(await scrape(), "ninerouter_rejected_requests_total", { reason: "auth", endpoint: "messages" })).toBe(before + 1);
      const ok = await proxy(new NextRequest("http://gateway.example.com/v1/messages", { method: "POST", headers: { authorization: `Bearer ${t.kCarol.key}` } }));
      expect(ok.status).toBe(200);
    });

    it("counts what the request log wrote", async () => {
      // the first request of the process registers the observer
      metrics.startRequest({ endpoint: "/v1/messages", provider: "p", model: "m", apiKey: null }).finish({ status: 200 });
      await new Promise((r) => setTimeout(r, 200));
      const before = sample(await scrape(), "ninerouter_request_logs_total", { result: "written" });
      await db.saveRequestDetail({ id: "metric-log", provider: "p", model: "m", status: "success", timestamp: new Date().toISOString(), tokens: {}, request: {}, response: {} });
      await db.flushRequestLogs();
      expect(sample(await scrape(), "ninerouter_request_logs_total", { result: "written" })).toBe(before + 1);
    });

    it("requests carry a team label only with METRICS_KEY_LABELS=true", async () => {
      metrics.startRequest({ endpoint: "/v1/messages", provider: "p", model: "m", apiKey: t.kAlice.key }).finish({ status: 200, usage: { prompt_tokens: 2, completion_tokens: 3 } });
      await vi.waitFor(async () => { expect(sample(await scrape(), "ninerouter_requests_total", { key: "alice-key", team: "Team A" })).toBe(1); }, { timeout: 5000 });
      const text = await scrape();
      expect(sample(text, "ninerouter_tokens_total", { key: "alice-key", team: "Team A", type: "output" })).toBe(3);
      expect(text).not.toContain(t.kAlice.key);
    });
  });

  describe("/v1/models by key", () => {
    const models = async (key) => {
      const { GET } = await import("@/app/api/v1/models/route.js");
      const res = await GET(keyReq(key));
      expect(res.status).toBe(200);
      return (await res.json()).data.map((m) => m.id);
    };

    beforeAll(async () => {
      const mk = (name, provider) => db.createProviderConnection({ provider, authType: "apikey", name, apiKey: `sk-${name}`, isActive: true, providerSpecificData: {} });
      t.cA = (await mk("acct-a", "openai")).id;
      t.cB = (await mk("acct-b", "anthropic")).id;
      t.cS = (await mk("acct-shared", "gemini")).id;
      t.cN = (await mk("acct-none", "deepseek")).id;
      await teams.assignConnection(t.cA, { teamId: t.teamA });
      await teams.assignConnection(t.cB, { teamId: t.teamB });
      await teams.assignConnection(t.cS, { shared: true });
      await keysRepo.updateApiKey(t.kBob.id, { access: { restricted: false, allow: [] } });
      await db.createCombo({ name: "only-b", models: ["anthropic/claude-x"] });
      await db.createCombo({ name: "only-a", models: ["openai/gpt-x"] });
    });

    const owners = (ids) => new Set(ids.filter((id) => id.includes("/")).map((id) => id.split("/")[0]));
    const prefixOf = async (provider) => (await import("@/shared/constants/providers")).getProviderAlias(provider);

    it("a team key lists its team's accounts and the shared ones, not another team's or the unassigned", async () => {
      const a = await models(t.kAlice.key);
      const o = owners(a);
      expect(o.has(await prefixOf("openai"))).toBe(true);
      expect(o.has(await prefixOf("gemini"))).toBe(true);
      expect(o.has(await prefixOf("anthropic"))).toBe(false);
      expect(o.has(await prefixOf("deepseek"))).toBe(false);
      // combos whose members it cannot serve are not offered
      expect(a).toContain("only-a");
      expect(a).not.toContain("only-b");
    });

    it("another team sees its own, and an installation key or no key sees the unassigned and shared ones", async () => {
      const c = owners(await models(t.kCarol.key));
      expect(c.has(await prefixOf("anthropic"))).toBe(true);
      expect(c.has(await prefixOf("openai"))).toBe(false);
      for (const key of [t.kInstall.key, null]) {
        const o = owners(await models(key));
        expect(o.has(await prefixOf("deepseek"))).toBe(true);
        expect(o.has(await prefixOf("gemini"))).toBe(true);
        expect(o.has(await prefixOf("openai"))).toBe(false);
        expect(o.has(await prefixOf("anthropic"))).toBe(false);
      }
    });

    it("the key's allow-list still applies on top of the team", async () => {
      const before = await models(t.kAlice.key);
      const openaiPrefix = await prefixOf("openai");
      const anthropicPrefix = await prefixOf("anthropic");
      const mine = before.find((id) => id.startsWith(`${openaiPrefix}/`));
      const theirs = (await models(t.kCarol.key)).find((id) => id.startsWith(`${anthropicPrefix}/`));
      expect(mine && theirs).toBeTruthy();
      await keysRepo.updateApiKey(t.kAlice.id, { access: { restricted: true, allow: [mine, theirs] } });
      // allowed by the list but served only by team B's account: not listed
      expect(await models(t.kAlice.key)).toEqual([mine]);
    });

    it("a team with no account at all lists no provider models (not the whole static catalogue)", async () => {
      const lonely = (await teams.createTeam({ name: "Lonely" })).id;
      const k = await keysRepo.createApiKey("lonely-key", "m", { teamId: lonely });
      // it sees the shared account's provider...
      expect(owners(await models(k.key)).has(await prefixOf("gemini"))).toBe(true);
      // ...and with nothing shared, only providers that need no account
      await teams.assignConnection(t.cS, { shared: false });
      const o = owners(await models(k.key));
      for (const p of ["openai", "anthropic", "deepseek", "gemini"]) expect(o.has(await prefixOf(p))).toBe(false);
      await teams.assignConnection(t.cS, { shared: true });
    });

    it("the per-kind lists use the same filter", async () => {
      const { GET } = await import("@/app/api/v1/models/[...model]/route.js");
      const res = await GET(keyReq(t.kCarol.key, "http://localhost/v1/models/llm"), { params: Promise.resolve({ model: ["anthropic", "claude-x"] }) });
      expect([200, 404]).toContain(res.status);
      const none = await GET(keyReq(t.kCarol.key, "http://localhost/v1/models/openai/gpt-x"), { params: Promise.resolve({ model: ["openai", "gpt-x"] }) });
      expect(none.status).toBe(404);
    });
  });
});
