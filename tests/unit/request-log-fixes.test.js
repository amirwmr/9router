// Regressions from the review of the request log store: legacy rows in the list, what an
// anonymous viewer may read, the byte-bounded queue, retention without a reachable object
// store, redaction of long strings and URLs, and the debug log files.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createLogQueue, approxBytes } from "@/lib/requestLog/queue.js";
import { redactString, redactUrl, redactDeep } from "open-sse/utils/redact.js";

describe("list of rows written before the metadata columns existed", () => {
  const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL };
  let tempDir, adapter, viewer;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-reqlog-fix-"));
    process.env.DATA_DIR = tempDir;
    delete process.env.DATABASE_URL;
    delete global._dbAdapter;
    vi.resetModules();
    viewer = { role: "anonymous", userId: null };
    vi.doMock("@/lib/requestLog/access", async (orig) => ({ ...(await orig()), resolveLogViewer: async () => viewer }));
    const db = await import("@/lib/db/index.js");
    await db.initDb();
    adapter = await (await import("@/lib/db/driver.js")).getAdapter();
    const legacy = {
      id: "old-1", timestamp: new Date().toISOString(), provider: "p", model: "m", status: "success",
      request: { messages: [{ role: "user", content: "LEGACY SECRET PROMPT" }] },
      providerRequest: { body: "LEGACY SECRET PROMPT" }, providerResponse: "LEGACY SECRET ANSWER",
      response: { content: "LEGACY SECRET ANSWER" }, requestHeaders: { "x-note": "LEGACY SECRET HEADER" },
      tokens: { prompt_tokens: 3, completion_tokens: 4 },
    };
    await adapter.run(`INSERT INTO requestDetails(id, timestamp, provider, model, status, data) VALUES(?, ?, ?, ?, ?, ?)`,
      [legacy.id, legacy.timestamp, "p", "m", "success", JSON.stringify(legacy)]);
    await adapter.run(`INSERT INTO requestDetails(id, timestamp, provider, model, status, data, apiKeyName, clientIp, userAgent, ownerUserId, inputTokens, outputTokens) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
      ["new-1", new Date(Date.now() - 1000).toISOString(), "p", "m", "success", JSON.stringify({ id: "new-1" }), "kname", "10.0.0.7", "curl/8", "u1"]);
  });
  afterAll(() => {
    try { adapter?.close?.(); } catch {}
    delete global._dbAdapter;
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  const list = async () => (await (await import("@/app/api/usage/request-details/route.js")).GET(new Request("http://localhost/api/usage/request-details"))).json();

  it("never returns prompts, answers or headers, to an anonymous viewer or an administrator", async () => {
    for (const v of [{ role: "anonymous", userId: null }, { role: "admin", userId: null }]) {
      viewer = v;
      const body = await list();
      const text = JSON.stringify(body);
      expect(text, v.role).not.toContain("LEGACY SECRET");
      expect(body.details.find((d) => d.id === "old-1")).toMatchObject({ model: "m", request: { redacted: true } });
    }
  });

  it("an anonymous viewer gets no client address, agent, owner or key name in the list or the detail", async () => {
    viewer = { role: "anonymous", userId: null };
    const row = (await list()).details.find((d) => d.id === "new-1");
    expect(row).toMatchObject({ model: "m", clientIp: null, userAgent: null, ownerUserId: null, apiKeyName: null });
    const detail = await (await import("@/app/api/usage/request-details/[id]/route.js")).GET(
      new Request("http://localhost/x"), { params: Promise.resolve({ id: "new-1" }) });
    expect(JSON.parse(await detail.text())).toMatchObject({ id: "new-1" });
    viewer = { role: "admin", userId: null };
    expect((await list()).details.find((d) => d.id === "new-1")).toMatchObject({ clientIp: "10.0.0.7", apiKeyName: "kname" });
  });

  it("a malformed id is a 404, not a 500", async () => {
    const res = await (await import("@/app/api/usage/request-details/[id]/route.js")).GET(
      new Request("http://localhost/x"), { params: Promise.resolve({ id: "%E0%A4%A" }) });
    expect(res.status).toBe(404);
  });
});

describe("queue bounded by size", () => {
  it("drops what does not fit in bytes, and counts it", () => {
    const events = [];
    const q = createLogQueue({ maxItems: 100, maxBytes: 10_000, sizeOf: approxBytes, batchSize: 1000, flushIntervalMs: 600000, process: async () => ({}), onEvent: (e) => events.push(e) });
    expect(q.enqueue("a", { body: "x".repeat(6000) })).toBe("queued");
    expect(q.enqueue("b", { body: "x".repeat(6000) })).toBe("dropped"); // 12k > 10k
    expect(q.enqueue("c", { body: "x".repeat(1000) })).toBe("queued");
    expect(q.stats().bytes).toBeGreaterThan(7000);
    expect(q.stats().dropped).toBe(1);
    expect(events).toContain("dropped");
    q.clear();
    expect(q.stats().bytes).toBe(0);
  });

  it("frees the bytes of what was written", async () => {
    const q = createLogQueue({ maxItems: 100, maxBytes: 10_000, sizeOf: approxBytes, batchSize: 1, flushIntervalMs: 600000, process: async () => ({}) });
    q.enqueue("a", { body: "x".repeat(6000) });
    await q.flush();
    expect(q.stats().bytes).toBe(0);
    expect(q.enqueue("b", { body: "x".repeat(6000) })).toBe("queued");
    q.clear();
  });
});

describe("retention when the object store cannot be reached", () => {
  const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL };
  it("expires the rows anyway and reports the orphaned objects; a failing delete keeps its row", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-reqlog-ret-"));
    process.env.DATA_DIR = dir;
    delete process.env.DATABASE_URL;
    delete global._dbAdapter;
    vi.resetModules();
    const db = await import("@/lib/db/index.js");
    await db.initDb();
    const adapter = await (await import("@/lib/db/driver.js")).getAdapter();
    const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
    for (const id of ["o1", "o2"]) {
      await adapter.run(`INSERT INTO requestDetails(id, timestamp, provider, model, status, data, bodyStore, bodyKey) VALUES(?, ?, 'p', 'm', 'success', '{}', 's3', ?)`, [id, old, `logs/${id}.json.gz`]);
    }
    const { purgeExpiredLogs } = await import("@/lib/requestLog/retention.js");
    const unreachable = await purgeExpiredLogs({ days: 30, storeReachable: false });
    expect(unreachable).toMatchObject({ rows: 2, orphaned: 2, failed: 0 });

    await adapter.run(`INSERT INTO requestDetails(id, timestamp, provider, model, status, data, bodyStore, bodyKey) VALUES('o3', ?, 'p', 'm', 'success', '{}', 's3', 'logs/o3.json.gz')`, [old]);
    const errors = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a) => errors.push(a.join(" ")));
    const denied = await purgeExpiredLogs({ days: 30, storeReachable: true, removeBody: async () => { throw new Error("S3 DELETE -> 403 AccessDenied"); } });
    spy.mockRestore();
    expect(denied).toMatchObject({ rows: 0, failed: 1 });
    expect(errors.length).toBe(1); // one summary line, not one per row
    expect((await adapter.all(`SELECT id FROM requestDetails`)).map((r) => r.id)).toEqual(["o3"]);

    try { await adapter.close?.(); } catch {}
    delete global._dbAdapter;
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
});

describe("redaction", () => {
  const KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";

  it("scans the whole of a long string, not only its head", () => {
    const filler = "lorem ipsum dolor sit amet ".repeat(80_000); // about 2.1 MB
    const out = redactString(`${filler} the key is ${KEY} end`);
    expect(out).not.toContain(KEY);
    expect(out).toContain("[REDACTED]");
    // a key that straddles the 2M boundary is still found
    const boundary = `${"a ".repeat(1_000_000 - 10)}${KEY} tail`;
    expect(redactString(boundary)).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("redacts credential query parameters in URLs and url fields", () => {
    expect(redactUrl("https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=AIzaSyA1234567890123456789012345678901&alt=sse"))
      .toBe("https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=%5BREDACTED%5D&alt=sse");
    expect(redactUrl("https://user:pw@host.example/p?access_token=abc&q=1")).toBe("https://host.example/p?access_token=%5BREDACTED%5D&q=1");
    expect(redactDeep({ url: "https://h/x?api_key=zzz" }).url).toContain("%5BREDACTED%5D");
    expect(redactUrl("not a url")).toBe("not a url");
  });
});

describe("debug log files", () => {
  it("do not contain bodies' credentials, URL keys, response cookies or key-like text in chunks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-logfiles-"));
    const cwd = process.cwd();
    process.chdir(dir);
    const savedEnv = process.env.ENABLE_REQUEST_LOGS;
    process.env.ENABLE_REQUEST_LOGS = "true";
    vi.resetModules();
    try {
      const { createRequestLogger } = await import("open-sse/utils/requestLogger.js");
      const log = await createRequestLogger("openai", "gemini", "m");
      const KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
      log.logClientRawRequest("/v1/chat?key=AIzaSyA1234567890123456789012345678901", { messages: [{ role: "user", content: `my key is ${KEY}` }], api_key: "hunter2hunter2" }, { authorization: `Bearer ${KEY}` });
      log.logTargetRequest("https://g.example/x?key=AIzaSyA1234567890123456789012345678901", { "x-goog-api-key": "AIzaSyA1234567890123456789012345678901" }, { text: `Bearer ${KEY}` });
      log.logProviderResponse(200, "OK", { "set-cookie": "session=abcdef123456; Path=/", "content-type": "application/json" }, { echo: KEY });
      log.appendProviderChunk(`data: {"x":"${KEY}"}\n\n`);
      log.logError(new Error(`failed with ${KEY}`), { prompt: KEY });
      const all = fs.readdirSync(log.sessionPath).map((f) => fs.readFileSync(path.join(log.sessionPath, f), "utf8")).join("\n");
      expect(all).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
      expect(all).not.toContain("AIzaSyA1234567890123456789012345678901");
      expect(all).not.toContain("hunter2hunter2");
      expect(all).not.toContain("abcdef123456");
      expect(all).toContain("application/json"); // the rest is kept
    } finally {
      process.chdir(cwd);
      if (savedEnv === undefined) delete process.env.ENABLE_REQUEST_LOGS; else process.env.ENABLE_REQUEST_LOGS = savedEnv;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
