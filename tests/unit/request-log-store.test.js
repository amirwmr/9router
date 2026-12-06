// Request log store on every supported database: queue, redaction, metadata columns,
// the db and s3 body stores (against a signature-checking fake S3), filters and retention.
// Always runs on SQLite; also on PostgreSQL when TEST_DATABASE_URL is set.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { startFakeS3 } from "../helpers/fakeS3.js";

const PG_URL = process.env.TEST_DATABASE_URL;
const backends = [{ name: "sqlite" }, ...(PG_URL ? [{ name: "postgres" }] : [])];
const ENV_KEYS = ["DATA_DIR", "DATABASE_URL", "REQUEST_LOG_BODY_STORE", "REQUEST_LOG_RETENTION_DAYS", "REQUEST_LOG_QUEUE_MAX", "REQUEST_LOG_S3_ENDPOINT", "REQUEST_LOG_S3_BUCKET", "REQUEST_LOG_S3_REGION", "REQUEST_LOG_S3_PREFIX", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

async function withSchema(fn) {
  const { default: pg } = await import("pg");
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  try { return await fn(admin); } finally { await admin.end(); }
}

describe.each(backends)("request log store on $name", ({ name }) => {
  let tempDir, schema, db, adapter, fake;
  const SECRET_KEY = "sk-gateway-0123456789abcdef0123456789abcdef";
  const PROVIDER_TOKEN = "Bearer ya29.provider-oauth-token-abcdefghijklmnop";

  const detail = (over = {}) => ({
    id: `id-${randomBytes(4).toString("hex")}`,
    provider: "anthropic", model: "claude-sonnet", connectionId: "conn-1",
    status: "success", timestamp: new Date().toISOString(),
    latency: { ttft: 120, total: 900 },
    tokens: { prompt_tokens: 100, completion_tokens: 20, cached_tokens: 10, cache_creation_input_tokens: 5, reasoning_tokens: 3 },
    request: { model: "claude-sonnet", messages: [{ role: "user", content: `my key is ${SECRET_KEY}` }], api_key: "inline-secret" },
    providerRequest: { headers: { Authorization: PROVIDER_TOKEN, "x-trace": "t1" }, model: "claude-sonnet" },
    providerResponse: { content: [{ type: "text", text: "hi" }] },
    response: { content: "hi", thinking: null, finish_reason: "end_turn" },
    endpoint: "/v1/messages", requestedModel: "my-combo", clientIp: "10.1.2.3", userAgent: "claude-cli/2.0",
    requestHeaders: { authorization: `Bearer ${SECRET_KEY}`, "user-agent": "claude-cli/2.0", "x-api-key": SECRET_KEY, "x-9r-peer-token": "peer-secret" },
    apiKey: SECRET_KEY,
    ...over,
  });

  async function saveAndFlush(...details) {
    for (const d of details) await db.saveRequestDetail(d);
    await db.flushRequestLogs();
  }

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-reqlog-"));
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
    await db.initDb();
    await db.updateSettings({ enableObservability: true, observabilityBatchSize: 1000, observabilityFlushIntervalMs: 600000 });
    const { getAdapter } = await import("@/lib/db/driver.js");
    adapter = await getAdapter();
    await adapter.run(`INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt) VALUES(?, ?, ?, ?, ?, ?)`, ["key-1", SECRET_KEY, "alice-laptop", "m", 1, new Date().toISOString()]);
    fake = await startFakeS3({ bucket: "ai-gateway-test" });
  });

  afterAll(async () => {
    await fake?.close();
    try { await adapter?.close?.(); } catch {}
    delete global._dbAdapter;
    if (name === "postgres") await withSchema((c) => c.query(`DROP SCHEMA ${schema} CASCADE`));
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  beforeEach(async () => {
    process.env.REQUEST_LOG_BODY_STORE = "db";
    delete process.env.REQUEST_LOG_RETENTION_DAYS;
    delete process.env.REQUEST_LOG_QUEUE_MAX;
    await adapter.run(`DELETE FROM requestDetails`);
  });

  describe("db body store (default)", () => {
    it("stores metadata columns and redacted bodies, never a secret", async () => {
      const d = detail();
      await saveAndFlush(d);
      const row = await adapter.get(`SELECT * FROM requestDetails WHERE id = ?`, [d.id]);
      expect(row).toMatchObject({
        apiKeyId: "key-1", apiKeyName: "alice-laptop", requestedModel: "my-combo", endpoint: "/v1/messages",
        httpStatus: 200, inputTokens: 100, outputTokens: 20, cachedTokens: 10, cacheCreationTokens: 5, reasoningTokens: 3,
        latencyMs: 900, ttftMs: 120, clientIp: "10.1.2.3", userAgent: "claude-cli/2.0", bodyStore: "db",
      });
      expect(row.ownerUserId ?? null).toBeNull();
      for (const secret of [SECRET_KEY, "ya29.provider-oauth-token", "inline-secret"]) expect(row.data).not.toContain(secret);
      const full = await db.getRequestDetailById(d.id);
      expect(full.request.api_key).toBe("[REDACTED]");
      expect(full.request.messages[0].content).not.toContain(SECRET_KEY);
      expect(full.providerRequest.headers.Authorization).toBe("[REDACTED]");
      expect(full.providerRequest.headers["x-trace"]).toBe("t1");
      expect(full.requestHeaders["user-agent"]).toBe("claude-cli/2.0");
      expect(full.requestHeaders["x-api-key"]).toBe("[REDACTED]");
      expect(full.requestHeaders["x-9r-peer-token"]).toBeUndefined();
      expect(full.apiKey).toBeUndefined();
    });

    it("reads the owner of the key when apiKeys.ownerUserId exists", async () => {
      await adapter.exec(`ALTER TABLE apiKeys ADD COLUMN ownerUserId TEXT`).catch(() => {});
      await adapter.run(`UPDATE apiKeys SET ownerUserId = ? WHERE id = ?`, ["user-7", "key-1"]);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 }); // outlive the 60 s key cache
      const d = detail();
      await saveAndFlush(d);
      vi.useRealTimers();
      expect((await db.getRequestDetailById(d.id)).ownerUserId).toBe("user-7");
      await adapter.run(`UPDATE apiKeys SET ownerUserId = NULL WHERE id = ?`, ["key-1"]);
    });

    it("list has summaries without bodies; detail has them", async () => {
      const d = detail();
      await saveAndFlush(d);
      const list = await db.getRequestDetails({});
      expect(list.details[0].id).toBe(d.id);
      expect(list.details[0].request).toBeUndefined();
      expect(list.details[0].tokens).toMatchObject({ prompt_tokens: 100, completion_tokens: 20, cached_tokens: 10 });
      expect(list.details[0].apiKeyName).toBe("alice-laptop");
    });

    it("a streamed request saved twice under one id is one row (interim replaced by the final)", async () => {
      const id = "stream-1";
      await db.saveRequestDetail(detail({ id, interim: true, response: { content: "[Streaming in progress...]" }, tokens: {} }));
      await saveAndFlush(detail({ id, response: { content: "final text", tool_calls: [{ id: "c", name: "ls", input: {} }] } }));
      const rows = await adapter.all(`SELECT id FROM requestDetails WHERE id = ?`, [id]);
      expect(rows.length).toBe(1);
      expect((await db.getRequestDetailById(id)).response.content).toBe("final text");
    });
  });

  describe("filters and scope", () => {
    beforeEach(async () => {
      const t = (mins) => new Date(Date.now() - mins * 60_000).toISOString();
      await saveAndFlush(
        detail({ id: "f1", timestamp: t(10), model: "claude-sonnet", provider: "anthropic" }),
        detail({ id: "f2", timestamp: t(20), model: "gpt-5", provider: "openai", status: "error", response: { error: "boom", status: 429 }, apiKey: undefined, userAgent: "curl/8" }),
        detail({ id: "f3", timestamp: t(300), model: "gpt-5", provider: "openai", endpoint: "/v1/chat/completions" }),
      );
    });
    const ids = async (f) => (await db.getRequestDetails({ pageSize: 100, ...f })).details.map((d) => d.id).sort();

    it("filters by time range, key, model, provider, status, endpoint and text", async () => {
      expect(await ids({ startDate: new Date(Date.now() - 60 * 60_000).toISOString() })).toEqual(["f1", "f2"]);
      expect(await ids({ apiKeyId: "key-1" })).toEqual(["f1", "f3"]);
      expect(await ids({ apiKeyName: "alice-laptop" })).toEqual(["f1", "f3"]);
      expect(await ids({ model: "gpt-5" })).toEqual(["f2", "f3"]);
      expect(await ids({ model: "my-combo" })).toEqual(["f1", "f2", "f3"]); // requested model matches too
      expect(await ids({ provider: "openai", status: "error" })).toEqual(["f2"]);
      expect(await ids({ httpStatus: 429 })).toEqual(["f2"]);
      expect(await ids({ endpoint: "/v1/chat/completions" })).toEqual(["f3"]);
      expect(await ids({ q: "CURL" })).toEqual(["f2"]);
      expect(await ids({ q: "alice" })).toEqual(["f1", "f3"]);
      expect(await ids({ q: "100%_" })).toEqual([]); // wildcards in the search are literal
    });

    it("a scope limits to the owner's keys; an empty scope matches nothing", async () => {
      expect(await ids({ scope: { apiKeyIds: ["key-1"] } })).toEqual(["f1", "f3"]);
      expect(await ids({ scope: { apiKeyIds: [] } })).toEqual([]);
      expect(await ids({ scope: { ownerUserId: "nobody" } })).toEqual([]);
    });
  });

  describe("s3 body store", () => {
    beforeEach(() => {
      Object.assign(process.env, fake.env, { REQUEST_LOG_BODY_STORE: "s3", REQUEST_LOG_S3_PREFIX: "rl" });
      fake.objects.clear();
      fake.stats.badSignature = 0;
    });

    it("writes gzip JSON under prefix/YYYY/MM/DD, keeps metadata and the key in the database", async () => {
      const d = detail({ timestamp: "2026-03-09T23:59:59.000Z" });
      await saveAndFlush(d);
      const row = await adapter.get(`SELECT * FROM requestDetails WHERE id = ?`, [d.id]);
      expect(row.bodyStore).toBe("s3");
      expect(row.bodyKey).toMatch(/^rl\/2026\/03\/09\/.+\.json\.gz$/);
      expect(row.bodyBytes).toBeGreaterThan(0);
      expect(row.data).not.toContain("my key is");
      const stored = JSON.parse(gunzipSync(fake.objects.get(row.bodyKey)).toString());
      expect(Object.keys(stored).sort()).toEqual(["providerRequest", "providerResponse", "request", "requestHeaders", "response"]);
      expect(JSON.stringify(stored)).not.toContain(SECRET_KEY);
      expect(stored.providerRequest.headers.Authorization).toBe("[REDACTED]");
      expect(fake.stats.badSignature).toBe(0);
      const full = await db.getRequestDetailById(d.id);
      expect(full.request.messages).toHaveLength(1);
      expect(full.apiKeyName).toBe("alice-laptop");
    });

    it("an interim streaming record stores no object; the final one reuses nothing stale and writes it", async () => {
      const id = "s3-stream";
      await saveAndFlush(detail({ id, interim: true, tokens: {} }));
      expect(fake.objects.size).toBe(0);
      expect((await db.getRequestDetailById(id)).bodyPending).toBe(true);
      await saveAndFlush(detail({ id, response: { content: "done" } }));
      expect(fake.objects.size).toBe(1);
      expect((await db.getRequestDetailById(id)).response.content).toBe("done");
      await saveAndFlush(detail({ id, response: { content: "done again" } })); // update keeps the same object
      expect(fake.objects.size).toBe(1);
    });

    it("a failing store keeps the metadata row and marks the body error; no inline fallback", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      fake.faults.push(...Array(3).fill({ method: "PUT", status: 500 }));
      const d = detail();
      await saveAndFlush(d);
      const full = await db.getRequestDetailById(d.id);
      expect(full.bodyError).toBe("store_failed");
      expect(full.request).toBeUndefined();
      expect(full.tokens.prompt_tokens).toBe(100);
      expect(db.getRequestLogStats().bodyFailed).toBeGreaterThan(0);
      err.mockRestore();
    });

    it("a missing object is reported, not thrown", async () => {
      const d = detail();
      await saveAndFlush(d);
      fake.objects.clear();
      expect((await db.getRequestDetailById(d.id)).bodyError).toBe("object_missing");
    });

    it("an unreachable store does not break reads of metadata", async () => {
      const d = detail();
      await saveAndFlush(d);
      process.env.REQUEST_LOG_S3_ENDPOINT = "http://127.0.0.1:1"; // nothing listens
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const full = await db.getRequestDetailById(d.id);
      expect(full.bodyError).toBe("fetch_failed");
      expect(full.model).toBe("claude-sonnet");
      err.mockRestore();
    });
  });

  describe("queue overflow", () => {
    it("drops and counts instead of growing, and the saved ones are written", async () => {
      process.env.REQUEST_LOG_QUEUE_MAX = "5";
      const before = db.getRequestLogStats().dropped;
      for (let i = 0; i < 12; i++) await db.saveRequestDetail(detail({ id: `q${i}` }));
      expect(db.getRequestLogStats().dropped - before).toBe(7);
      await db.flushRequestLogs();
      expect((await adapter.get(`SELECT COUNT(*) AS c FROM requestDetails`)).c).toBe(5);
    });

    it("never throws into the caller when the database fails", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const real = adapter.run.bind(adapter);
      adapter.run = async () => { throw new Error("db down"); };
      await expect(db.saveRequestDetail(detail())).resolves.toBeUndefined();
      await db.flushRequestLogs();
      adapter.run = real;
      expect(db.getRequestLogStats().failed).toBeGreaterThan(0);
      err.mockRestore();
    });
  });

  describe("retention", () => {
    it("purges rows and objects older than the limit in batches, keeps newer ones", async () => {
      Object.assign(process.env, fake.env, { REQUEST_LOG_BODY_STORE: "s3" });
      fake.objects.clear();
      const day = 86_400_000;
      const old = (n) => new Date(Date.now() - n * day).toISOString();
      await saveAndFlush(
        detail({ id: "r-old-1", timestamp: old(100) }), detail({ id: "r-old-2", timestamp: old(95) }), detail({ id: "r-old-3", timestamp: old(91) }),
        detail({ id: "r-new-1", timestamp: old(10) }), detail({ id: "r-new-2", timestamp: old(0) }),
      );
      expect(fake.objects.size).toBe(5);
      const { purgeExpiredLogs } = await import("@/lib/requestLog/retention.js");
      const res = await purgeExpiredLogs({ days: 90, batchSize: 2 });
      expect(res).toMatchObject({ rows: 3, objects: 3, failed: 0 });
      expect(res.batches).toBe(2);
      expect(fake.objects.size).toBe(2);
      const left = (await adapter.all(`SELECT id FROM requestDetails ORDER BY id`)).map((r) => r.id);
      expect(left).toEqual(["r-new-1", "r-new-2"]);
      expect((await purgeExpiredLogs({ days: 0 })).rows).toBe(0); // unlimited = off
    });

    it("keeps a row whose object could not be deleted and does not loop on it", async () => {
      Object.assign(process.env, fake.env, { REQUEST_LOG_BODY_STORE: "s3" });
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      await saveAndFlush(detail({ id: "k1", timestamp: new Date(Date.now() - 200 * 86_400_000).toISOString() }), detail({ id: "k2", timestamp: new Date(Date.now() - 201 * 86_400_000).toISOString() }));
      const { purgeExpiredLogs } = await import("@/lib/requestLog/retention.js");
      const res = await purgeExpiredLogs({ days: 30, batchSize: 10, removeBody: async (key) => { if (key.includes("k1")) throw new Error("denied"); } });
      expect(res).toMatchObject({ rows: 1, failed: 1 });
      expect((await adapter.all(`SELECT id FROM requestDetails`)).map((r) => r.id)).toEqual(["k1"]);
      err.mockRestore();
    });

    it("db mode: the count cap is off while a retention period is set", async () => {
      await db.updateSettings({ observabilityMaxRecords: 2 });
      process.env.REQUEST_LOG_RETENTION_DAYS = "30";
      await saveAndFlush(detail({ id: "c1" }), detail({ id: "c2" }), detail({ id: "c3" }), detail({ id: "c4" }));
      expect((await adapter.get(`SELECT COUNT(*) AS c FROM requestDetails`)).c).toBe(4);
      delete process.env.REQUEST_LOG_RETENTION_DAYS;
      await saveAndFlush(detail({ id: "c5" }));
      expect((await adapter.get(`SELECT COUNT(*) AS c FROM requestDetails`)).c).toBe(2);
      await db.updateSettings({ observabilityMaxRecords: 200 });
    });
  });
});
