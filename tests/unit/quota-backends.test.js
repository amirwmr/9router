// Key and team limits on every storage backend: atomic counters under parallel load,
// stream leases, enforcement, the 429 shapes, and usage -> counters -> thresholds.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const PG_URL = process.env.TEST_DATABASE_URL;
const backends = [{ name: "sqlite" }, ...(PG_URL ? [{ name: "postgres" }] : [])];
const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL };

const core = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: (a) => core.fn(a) }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "0123456789abcdef" }));

async function withSchema(fn) {
  const { default: pg } = await import("pg");
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  try { return await fn(admin); } finally { await admin.end(); }
}

const post = (p, key, body = {}) => new Request(`http://localhost${p}`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify({ model: "openai/gpt-x", messages: [{ role: "user", content: "hi" }], ...body }),
});

describe.each(backends)("quotas on $name", ({ name }) => {
  let tempDir, schema, adapter, db, quotaRepo, enforce, handleChat, onNotify, events;
  const k = {}; // keys by label

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-quota-"));
    process.env.DATA_DIR = tempDir;
    if (name === "postgres") {
      schema = `t_${randomBytes(4).toString("hex")}`;
      await withSchema((c) => c.query(`CREATE SCHEMA ${schema}`));
      const url = new URL(PG_URL);
      url.searchParams.set("options", `-c search_path=${schema}`);
      process.env.DATABASE_URL = url.toString();
    } else {
      delete process.env.DATABASE_URL;
    }
    delete global._dbAdapter;
    vi.resetModules();
    db = await import("@/lib/db/index.js");
    quotaRepo = await import("@/lib/db/repos/quotaRepo.js");
    enforce = await import("@/lib/quota/enforce.js");
    ({ onNotify } = await import("@/lib/notify/events.js"));
    adapter = await (await import("@/lib/db/driver.js")).getAdapter();
    const { withRequestContext } = await import("@/sse/services/requestContext.js");
    handleChat = withRequestContext((await import("@/sse/handlers/chat.js")).handleChat);
    await db.updateSettings({ requireApiKey: false, comboStrategy: "fallback" });
    await db.createProviderConnection({ provider: "openai", authType: "apikey", name: "acct", apiKey: "sk-up", isActive: true });
    events = [];
    onNotify((e) => events.push(e));
  }, 180000);

  afterAll(async () => {
    try { await adapter?.close?.(); } catch {}
    delete global._dbAdapter;
    if (name === "postgres") await withSchema((c) => c.query(`DROP SCHEMA ${schema} CASCADE`));
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const [key, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[key];
      else process.env[key] = v;
    }
  });

  const mkKey = async (label, limits = {}, teamId = null) => {
    const rec = await db.createApiKey(label, "0123456789abcdef", { teamId });
    if (Object.keys(limits).length) await db.updateApiKey(rec.id, { limits });
    k[label] = rec;
    return db.getApiKeyById(rec.id);
  };

  it("stores limits on keys and teams; expiry is key-only", async () => {
    const key = await mkKey("stored", { dailyTokens: 5000, rpm: 20, expiresAt: "2030-01-01T00:00:00.000Z" });
    expect(key.limits).toEqual({ dailyTokens: 5000, monthlyTokens: null, totalTokens: null, rpm: 20, maxConcurrent: null, expiresAt: "2030-01-01T00:00:00.000Z" });
    await db.updateApiKey(key.id, { limits: { rpm: null } }); // clearing one keeps the others
    expect((await db.getApiKeyById(key.id)).limits).toMatchObject({ dailyTokens: 5000, rpm: null });
    const team = await db.createTeam({ name: "Quota Team" });
    k.team = team;
    expect((await db.updateTeam(team.id, { limits: { monthlyTokens: 900 } })).limits.monthlyTokens).toBe(900);
  });

  it("admits exactly `limit` of many parallel requests per minute (atomic across connections)", async () => {
    const now = new Date("2026-06-01T10:00:10Z");
    const results = await Promise.all(Array.from({ length: 40 }, () => quotaRepo.admitRequest("key", "rpm-key", 7, now)));
    expect(results.filter((r) => r.ok)).toHaveLength(7);
    // the next minute starts a fresh window
    expect((await quotaRepo.admitRequest("key", "rpm-key", 7, new Date("2026-06-01T10:01:00Z"))).ok).toBe(true);
  });

  it("hands out exactly `limit` stream slots to parallel requests, frees them, and expires dead ones", async () => {
    const now = new Date("2026-06-01T10:00:00Z");
    const got = await Promise.all(Array.from({ length: 12 }, () => quotaRepo.acquireLease("key", "conc-key", 3, now)));
    const ok = got.filter((g) => g.ok);
    expect(ok).toHaveLength(3);
    expect((await quotaRepo.acquireLease("key", "conc-key", 3, now)).ok).toBe(false);
    await quotaRepo.releaseLease(ok[0].leaseId);
    expect((await quotaRepo.acquireLease("key", "conc-key", 3, now)).ok).toBe(true);
    // an instance that died never released: its leases expire on their own
    const later = new Date(now.getTime() + 31 * 60 * 1000);
    expect((await quotaRepo.acquireLease("key", "conc-key", 3, later)).ok).toBe(true);
    expect(await quotaRepo.countOpenLeases("key", "conc-key", later)).toBe(1);
  });

  it("adds tokens exactly under parallel writers, and reports each threshold once", async () => {
    const now = new Date("2026-06-01T10:00:00Z");
    const limits = { dailyTokens: 1000 };
    const all = await Promise.all(Array.from({ length: 40 }, () => quotaRepo.addUsage("key", "sum-key", { charged: 25, cacheRead: 4 }, limits, now)));
    const crossings = all.flat();
    expect(crossings.filter((c) => c.percent === 80)).toHaveLength(1);
    expect(crossings.filter((c) => c.percent === 100)).toHaveLength(1);
    const c = await quotaRepo.getTokenCounters("key", "sum-key", now);
    expect(c.day).toEqual({ tokens: 1000, cacheRead: 160, requests: 40 });
    expect(c.month.tokens).toBe(1000);
    expect(c.total.tokens).toBe(1000);
    // the next day starts at zero, the total goes on
    const tomorrow = new Date("2026-06-02T00:00:01Z");
    const c2 = await quotaRepo.getTokenCounters("key", "sum-key", tomorrow);
    expect(c2.day.tokens).toBe(0);
    expect(c2.total.tokens).toBe(1000);
  });

  it("enforcement: expiry, daily/monthly/total budgets with their reset times, rpm, streams, key + team", async () => {
    const now = new Date("2026-06-15T12:00:00Z");
    const check = (key) => enforce.enforceQuotas({ key }, now);

    const expired = await mkKey("expired", { expiresAt: "2026-06-01T00:00:00.000Z" });
    expect(await check(expired)).toMatchObject({ ok: false, status: 401, kind: "expired" });

    const daily = await mkKey("daily", { dailyTokens: 100 });
    expect((await check(daily)).ok).toBe(true);
    await quotaRepo.addUsage("key", daily.id, { charged: 100, cacheRead: 0 }, {}, now);
    const dailyGate = await check(daily);
    expect(dailyGate).toMatchObject({ ok: false, status: 429, kind: "tokens", limitKey: "dailyTokens", scope: "key", resetAt: "2026-06-16T00:00:00.000Z" });
    expect(dailyGate.retryAfter).toBe(12 * 3600);
    expect(dailyGate.message).toMatch(/API key "daily" reached its daily token limit \(100 of 100 tokens used\)\. It resets at 2026-06-16/);
    // tomorrow it is allowed again
    expect((await enforce.enforceQuotas({ key: daily }, new Date("2026-06-16T00:00:05Z"))).ok).toBe(true);

    const monthly = await mkKey("monthly", { monthlyTokens: 50 });
    await quotaRepo.addUsage("key", monthly.id, { charged: 50, cacheRead: 0 }, {}, now);
    expect(await check(monthly)).toMatchObject({ ok: false, limitKey: "monthlyTokens", resetAt: "2026-07-01T00:00:00.000Z" });
    expect((await enforce.enforceQuotas({ key: monthly }, new Date("2026-07-01T00:00:01Z"))).ok).toBe(true);

    const total = await mkKey("total", { totalTokens: 10 });
    await quotaRepo.addUsage("key", total.id, { charged: 10, cacheRead: 0 }, {}, now);
    const totalGate = await check(total);
    expect(totalGate).toMatchObject({ ok: false, limitKey: "totalTokens", resetAt: null, retryAfter: null });
    expect(totalGate.message).toMatch(/does not reset/);

    const rpm = await mkKey("rpm", { rpm: 3 });
    const gates = [];
    for (let i = 0; i < 5; i++) gates.push(await check(rpm));
    expect(gates.map((g) => g.ok)).toEqual([true, true, true, false, false]);
    expect(gates[3]).toMatchObject({ status: 429, kind: "rate", limitKey: "rpm", retryAfter: 60 });

    const conc = await mkKey("conc", { maxConcurrent: 2 });
    const a = await check(conc); const b = await check(conc); const c = await check(conc);
    expect([a.ok, b.ok, c.ok]).toEqual([true, true, false]);
    expect(c).toMatchObject({ kind: "concurrency", limitKey: "maxConcurrent" });
    await a.release();
    expect((await check(conc)).ok).toBe(true);

    // a key of a team: the team's budget counts everybody's use, and names the team
    await db.updateTeam(k.team.id, { limits: { dailyTokens: 30, maxConcurrent: 1 } });
    const m1 = await mkKey("member1", { maxConcurrent: 5 }, k.team.id);
    const m2 = await mkKey("member2", {}, k.team.id);
    await quotaRepo.addUsage("team", k.team.id, { charged: 30, cacheRead: 0 }, {}, now);
    expect(await check(m1)).toMatchObject({ ok: false, scope: "team", limitKey: "dailyTokens" });
    expect((await check(m2)).message).toMatch(/Team "Quota Team" reached its daily token limit/);
    // the team's single stream slot is shared by its keys, and a refused key gives back the slot it took first
    const later = new Date("2026-06-16T00:00:05Z");
    const s1 = await enforce.enforceQuotas({ key: m1 }, later);
    expect(s1.ok).toBe(true);
    expect(await enforce.enforceQuotas({ key: m2 }, later)).toMatchObject({ ok: false, scope: "team", kind: "concurrency" });
    expect(await quotaRepo.countOpenLeases("key", m1.id, later)).toBe(1);
    await s1.release();

    // keys with no limits and no team cost no database work and are never refused
    expect((await check(await mkKey("free"))).ok).toBe(true);
    expect((await enforce.enforceQuotas({ key: null }, now)).ok).toBe(true);
  });

  it("a key without a token budget costs no quota or team queries when its usage is saved", async () => {
    const statements = [];
    const orig = { get: adapter.get, all: adapter.all, run: adapter.run };
    for (const m of ["get", "all", "run"]) adapter[m] = (sql, ...a) => { statements.push(String(sql)); return orig[m](sql, ...a); };
    try {
      const plain = await mkKey("unlimited-cost");
      const rpmOnly = await mkKey("rpm-only", { rpm: 100 });
      const budget = await mkKey("budgeted-cost", { dailyTokens: 10000 });
      const save = (key, off) => db.saveRequestUsage({ provider: "openai", model: "gpt-x", apiKey: key.key, endpoint: "/v1/chat/completions", connectionId: "c", tokens: { prompt_tokens: 5, completion_tokens: 5 }, timestamp: new Date(Date.now() + 900 + off).toISOString() });
      const touches = (re) => statements.some((q) => re.test(q));
      for (const [key, off] of [[plain, 1], [rpmOnly, 2]]) {
        statements.length = 0;
        await save(key, off);
        expect(touches(/quotaCounters|quotaLeases|FROM teams/i), key.name).toBe(false);
      }
      statements.length = 0;
      await save(budget, 3);
      expect(touches(/quotaCounters/i)).toBe(true);
    } finally {
      Object.assign(adapter, orig);
    }
  });

  it("end to end through the chat handler: usage is counted, then the next request is refused in the caller's shape", async () => {
    const key = await mkKey("e2e", { dailyTokens: 120 });
    core.fn.mockImplementation(async ({ apiKey }) => {
      // what chatCore does when a response finishes
      await db.saveRequestUsage({ provider: "openai", model: "gpt-x", apiKey, endpoint: "/v1/chat/completions", connectionId: "c", tokens: { prompt_tokens: 70, completion_tokens: 50, cached_tokens: 20 }, timestamp: new Date().toISOString() });
      return { success: true, response: new Response(JSON.stringify({ ok: true }), { status: 200 }) };
    });
    events.length = 0;
    const first = await handleChat(post("/v1/chat/completions", key.key));
    expect(first.status).toBe(200);
    // charged = (70 prompt - 20 cache read) + 50 output
    const status = await quotaRepo.getQuotaStatus("key", key.id, key.limits);
    expect(status.dailyTokens.used).toBe(100);
    expect(status.cacheReadTokens.day).toBe(20);
    // push it over with a plain request
    await db.saveRequestUsage({ provider: "openai", model: "gpt-x", apiKey: key.key, endpoint: "/v1/chat/completions", connectionId: "c", tokens: { prompt_tokens: 100, completion_tokens: 40 }, timestamp: new Date(Date.now() + 5).toISOString() });
    expect(events.some((e) => e.type === "quota.threshold" && e.percent === 100 && e.scopeName === "e2e")).toBe(true);

    core.fn.mockClear();
    const openai = await handleChat(post("/v1/chat/completions", key.key));
    expect(openai.status).toBe(429);
    expect(Number(openai.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(openai.headers.get("x-gateway-limit")).toBe("dailyTokens");
    expect((await openai.json()).error).toMatchObject({ type: "insufficient_quota", code: "insufficient_quota" });
    const anthropic = await handleChat(post("/v1/messages", key.key));
    expect(anthropic.status).toBe(429);
    const body = await anthropic.json();
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("rate_limit_error");
    expect(body.error.message).toMatch(/API key "e2e" reached its daily token limit/);
    expect(core.fn).not.toHaveBeenCalled(); // refused before dispatch: no upstream account was touched
  });

  it("an open stream holds its slot until the body is read to the end or the client goes away", async () => {
    const key = await mkKey("stream", { maxConcurrent: 1 });
    const enc = new TextEncoder();
    core.fn.mockImplementation(async () => ({
      success: true,
      response: new Response(new ReadableStream({
        async start(c) { c.enqueue(enc.encode("data: a\n\n")); await new Promise((r) => setTimeout(r, 20)); c.enqueue(enc.encode("data: [DONE]\n\n")); c.close(); },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }),
    }));
    const r1 = await handleChat(post("/v1/chat/completions", key.key, { stream: true }));
    expect(r1.status).toBe(200);
    expect((await handleChat(post("/v1/chat/completions", key.key, { stream: true }))).status).toBe(429);
    expect(await r1.text()).toContain("[DONE]"); // read to the end
    await new Promise((r) => setTimeout(r, 30));
    const r2 = await handleChat(post("/v1/chat/completions", key.key, { stream: true }));
    expect(r2.status).toBe(200);
    await r2.body.cancel(); // client hangs up
    await new Promise((r) => setTimeout(r, 30));
    const r3 = await handleChat(post("/v1/chat/completions", key.key, { stream: true }));
    expect(r3.status).toBe(200);
    await r3.text();
  });

  it("a handler that throws gives its slot back", async () => {
    const key = await mkKey("throws", { maxConcurrent: 1 });
    core.fn.mockImplementation(async () => { throw new Error("boom"); });
    await handleChat(post("/v1/chat/completions", key.key)).catch(() => {});
    core.fn.mockImplementation(async () => ({ success: true, response: new Response("{}", { status: 200 }) }));
    expect((await handleChat(post("/v1/chat/completions", key.key))).status).toBe(200);
  });

  it("cache reads are charged only when the setting says so", async () => {
    const key = await mkKey("cache", { dailyTokens: 100000 });
    const tokens = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 20, cache_read_input_tokens: 500 };
    await db.saveRequestUsage({ provider: "claude", model: "m", apiKey: key.key, endpoint: "/v1/messages", connectionId: "c", tokens, timestamp: new Date().toISOString() });
    let st = await quotaRepo.getQuotaStatus("key", key.id, key.limits);
    expect(st.dailyTokens.used).toBe(35);
    expect(st.cacheReadTokens.day).toBe(500);
    await db.updateSettings({ quotaChargeCacheRead: true });
    await db.saveRequestUsage({ provider: "claude", model: "m", apiKey: key.key, endpoint: "/v1/messages", connectionId: "c", tokens, timestamp: new Date(Date.now() + 9).toISOString() });
    st = await quotaRepo.getQuotaStatus("key", key.id, key.limits);
    expect(st.dailyTokens.used).toBe(35 + 535);
    await db.updateSettings({ quotaChargeCacheRead: false });
  });
});
