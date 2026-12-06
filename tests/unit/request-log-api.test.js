// Record builder, access helper, retention job registration and the HTTP routes (SQLite).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { buildLogRecord, limitBody, tokenColumns } from "@/lib/requestLog/record.js";
import { logScopeFor, canViewLog, canViewBodies } from "@/lib/requestLog/access.js";

describe("record builder", () => {
  it("derives columns, canonical tokens (cache folded in) and strips the raw key", () => {
    const { meta, columns, bodies } = buildLogRecord({
      id: "a", timestamp: "2026-01-01T00:00:00.000Z", provider: "anthropic", model: "m", status: "success",
      tokens: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
      request: { x: 1 }, response: { status: 429 }, apiKey: "sk-secretsecretsecret1234567890", latency: { ttft: 5, total: 9 },
    }, { key: { id: "k", name: "n", ownerUserId: 5 }, maxBodyBytes: 1000 });
    expect(columns).toMatchObject({ inputTokens: 130, outputTokens: 5, cachedTokens: 100, cacheCreationTokens: 20, httpStatus: 429, apiKeyId: "k", ownerUserId: "5", latencyMs: 9, ttftMs: 5 });
    expect(JSON.stringify({ meta, bodies })).not.toContain("secretsecret");
  });

  it("truncates oversized bodies to a marker with a preview", () => {
    const out = limitBody({ blob: "x".repeat(5000) }, 1000, 50);
    expect(out._truncated).toBe(true);
    expect(out._preview.length).toBe(50);
    expect(limitBody({ a: 1 }, 1000)).toEqual({ a: 1 });
    expect(tokenColumns(undefined).inputTokens).toBe(0);
  });
});

describe("access helper (the seam for the users branch)", () => {
  const admin = { role: "admin", userId: null };
  const alice = { role: "user", userId: "u1" };
  it("admins see everything, users only their own", () => {
    expect(logScopeFor(admin)).toBeNull();
    expect(logScopeFor(alice)).toEqual({ ownerUserId: "u1" });
    expect(logScopeFor({ role: "user", userId: null })).toEqual({ apiKeyIds: [] });
    expect(canViewLog(admin, { ownerUserId: "u2" })).toBe(true);
    expect(canViewLog(alice, { ownerUserId: "u1" })).toBe(true);
    expect(canViewLog(alice, { ownerUserId: "u2" })).toBe(false);
    expect(canViewLog(alice, { ownerUserId: null })).toBe(false);
    expect(canViewBodies({ role: "anonymous" })).toBe(false);
    expect(canViewBodies(admin)).toBe(true);
  });
});

describe("routes and retention job on SQLite", () => {
  const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL, R: process.env.REQUEST_LOG_RETENTION_DAYS };
  let tempDir, db, adapter, viewer;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-reqlog-api-"));
    process.env.DATA_DIR = tempDir;
    delete process.env.DATABASE_URL;
    delete global._dbAdapter;
    vi.resetModules();
    viewer = { role: "admin", userId: null };
    vi.doMock("@/lib/requestLog/access", async (orig) => ({ ...(await orig()), resolveLogViewer: async () => viewer }));
    db = await import("@/lib/db/index.js");
    await db.initDb();
    await db.updateSettings({ enableObservability: true, observabilityBatchSize: 1000, observabilityFlushIntervalMs: 600000 });
    adapter = await (await import("@/lib/db/driver.js")).getAdapter();
    for (const [id, owner] of [["k-a", "alice"], ["k-b", "bob"]]) {
      await adapter.run(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, ownerUserId) VALUES(?, ?, ?, ?, 1, ?, ?)`, [id, `sk-${id}-0123456789abcdef`, id, "m", new Date().toISOString(), owner]);
    }
    for (const [id, k] of [["la", "k-a"], ["lb", "k-b"]]) {
      await db.saveRequestDetail({ id, provider: "p", model: "m", status: "success", timestamp: new Date().toISOString(), tokens: { prompt_tokens: 1, completion_tokens: 1 }, request: { prompt: `secret prompt ${id}` }, response: { content: "ok" }, apiKey: `sk-${k}-0123456789abcdef` });
    }
    await db.flushRequestLogs();
  });
  afterAll(() => {
    try { adapter?.close?.(); } catch {}
    delete global._dbAdapter;
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const [k, v] of [["DATA_DIR", saved.DATA_DIR], ["DATABASE_URL", saved.DATABASE_URL], ["REQUEST_LOG_RETENTION_DAYS", saved.R]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  const get = async (mod, url, params) => (await import(mod)).GET(new Request(`http://localhost${url}`), params ? { params: Promise.resolve(params) } : undefined);

  it("list: summaries without bodies, filterable, validated", async () => {
    const res = await get("@/app/api/usage/request-details/route.js", "/api/usage/request-details?apiKeyName=k-a&q=k-a");
    const body = await res.json();
    expect(body.details.map((d) => d.id)).toEqual(["la"]);
    expect(body.details[0].request).toBeUndefined();
    expect((await get("@/app/api/usage/request-details/route.js", "/api/usage/request-details?startDate=nope")).status).toBe(400);
    expect((await get("@/app/api/usage/request-details/route.js", "/api/usage/request-details?pageSize=500")).status).toBe(400);
  });

  it("detail and export: full redacted log; download sets a filename", async () => {
    const res = await get("@/app/api/usage/request-details/[id]/route.js", "/x?download=1", { id: "la" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain('attachment; filename="request-log-la.json"');
    const d = JSON.parse(await res.text());
    expect(d.request.prompt).toBe("secret prompt la");
    expect(d.apiKeyName).toBe("k-a");
    expect(d.apiKey).toBeUndefined();
  });

  it("a user sees and opens only logs of keys they own; others are 404", async () => {
    viewer = { role: "user", userId: "alice" };
    const list = await (await get("@/app/api/usage/request-details/route.js", "/api/usage/request-details")).json();
    expect(list.details.map((d) => d.id)).toEqual(["la"]);
    expect((await get("@/app/api/usage/request-details/[id]/route.js", "/x", { id: "la" })).status).toBe(200);
    expect((await get("@/app/api/usage/request-details/[id]/route.js", "/x", { id: "lb" })).status).toBe(404);
    expect((await get("@/app/api/usage/request-details/[id]/route.js", "/x", { id: "nope" })).status).toBe(404);
    // the drop-down values come from the viewer's own logs only (never bob's key)
    expect(await (await get("@/app/api/usage/request-details/filters/route.js", "/x")).json()).toEqual({ providers: ["p"], models: ["m"], apiKeys: [{ id: "k-a", name: "k-a" }] });
    expect((await get("@/app/api/usage/request-details/stats/route.js", "/x")).status).toBe(403);
    viewer = { role: "admin", userId: null };
  });

  it("an anonymous dashboard (login off) sees metadata, never prompts", async () => {
    viewer = { role: "anonymous", userId: null };
    const d = await (await get("@/app/api/usage/request-details/[id]/route.js", "/x", { id: "la" })).json();
    expect(d.request).toEqual({ redacted: true });
    expect(d.model).toBe("m");
    viewer = { role: "admin", userId: null };
  });

  it("the retention job purges old logs on the leader after its first delay and stops cleanly", async () => {
    delete process.env.REQUEST_LOG_RETENTION_DAYS;
    const retention = await import("@/lib/requestLog/retention.js");
    expect(retention.startRequestLogRetention()).toBe(false); // unlimited: no job
    await adapter.run(`UPDATE requestDetails SET timestamp = ? WHERE id = ?`, [new Date(Date.now() - 400 * 86_400_000).toISOString(), "lb"]);
    process.env.REQUEST_LOG_RETENTION_DAYS = "30";
    expect(retention.startRequestLogRetention({ initialDelayMs: 20 })).toBe(true);
    await new Promise((r) => setTimeout(r, 400));
    retention.stopRequestLogRetention();
    expect((await adapter.all(`SELECT id FROM requestDetails ORDER BY id`)).map((r) => r.id)).toEqual(["la"]);
  });
});
