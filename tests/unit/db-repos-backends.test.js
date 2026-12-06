// Repository behaviour on every supported storage backend.
//
// Always runs on SQLite. Runs on PostgreSQL as well when TEST_DATABASE_URL points at
// a throwaway server, e.g.
//   docker run --rm -d -e POSTGRES_PASSWORD=pg -p 55432:5432 postgres:18
//   TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npx vitest run unit/db-repos-backends.test.js
// Each run uses its own schema and drops it afterwards.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const PG_URL = process.env.TEST_DATABASE_URL;
const backends = [{ name: "sqlite" }, ...(PG_URL ? [{ name: "postgres" }] : [])];

const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL };

async function withSchema(fn) {
  const { default: pg } = await import("pg");
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  try { return await fn(admin); } finally { await admin.end(); }
}

describe.each(backends)("repositories on $name", ({ name }) => {
  let tempDir;
  let schema;
  let db;
  let adapter;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-backends-"));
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
    const { getAdapter } = await import("@/lib/db/driver.js");
    adapter = await getAdapter();
  });

  afterAll(async () => {
    try { await adapter?.close?.(); } catch {}
    delete global._dbAdapter;
    if (name === "postgres") await withSchema((c) => c.query(`DROP SCHEMA ${schema} CASCADE`));
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("uses the expected driver and dialect", () => {
    expect(adapter.dialect).toBe(name);
    if (name === "postgres") expect(adapter.driver).toBe("postgres");
  });

  it("creates the declared schema, including camelCase columns", async () => {
    const { TABLES } = await import("@/lib/db/schema.js");
    for (const [table, def] of Object.entries(TABLES)) {
      const cols = (await adapter.tableColumns(table)).map((c) => c.toLowerCase());
      for (const col of Object.keys(def.columns)) expect(cols).toContain(col.toLowerCase());
    }
  });

  it("returns rows with the declared camelCase keys and numeric aggregates", async () => {
    await adapter.run(`INSERT INTO providerConnections(id, provider, authType, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
      ["k-case", "p-case", "apikey", "{}", "2026-01-01", "2026-01-01"]);
    const row = await adapter.get(`SELECT * FROM providerConnections WHERE id = ?`, ["k-case"]);
    expect(row.authType).toBe("apikey");
    expect(row.createdAt).toBe("2026-01-01");
    const cnt = await adapter.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, ["p-case"]);
    expect(cnt.n).toBe(1);
    expect(typeof cnt.n).toBe("number");
    await adapter.run(`DELETE FROM providerConnections WHERE id = ?`, ["k-case"]);
  });

  it("settings: defaults, merge, and no lost update under concurrent writers", async () => {
    expect((await db.getSettings()).requireLogin).toBe(true);
    await Promise.all(Array.from({ length: 20 }, (_, i) => db.updateSettings({ [`k${i}`]: i })));
    const s = await db.getSettings();
    for (let i = 0; i < 20; i++) expect(s[`k${i}`]).toBe(i);
  });

  it("api keys: create, read, update access, delete", async () => {
    const k = await db.createApiKey("ci", "machine1");
    expect((await db.getApiKeyByKey(k.key)).id).toBe(k.id);
    expect(await db.validateApiKey(k.key)).toBe(true);
    const updated = await db.updateApiKey(k.id, { isActive: false, access: { restricted: true, allow: ["a/b"] } });
    expect(updated.isActive).toBe(false);
    expect(updated.access).toEqual({ restricted: true, allow: ["a/b"] });
    expect(await db.validateApiKey(k.key)).toBe(false);
    expect(await db.deleteApiKey(k.id)).toBe(true);
    expect(await db.getApiKeyById(k.id)).toBeNull();
  });

  it("combos: create, update, lookup by name, delete", async () => {
    const c = await db.createCombo({ name: "c1", models: ["a/x", "b/y"] });
    expect((await db.getComboByName("c1")).models).toEqual(["a/x", "b/y"]);
    const u = await db.updateCombo(c.id, { models: ["a/x"] });
    expect(u.models).toEqual(["a/x"]);
    expect(await db.deleteCombo(c.id)).toBe(true);
    expect(await db.getComboById(c.id)).toBeNull();
  });

  it("provider connections: priority order, dedupe, reorder on delete, concurrent creates", async () => {
    const a = await db.createProviderConnection({ provider: "pc", authType: "apikey", name: "A", apiKey: "k1" });
    const b = await db.createProviderConnection({ provider: "pc", authType: "apikey", name: "B", apiKey: "k2" });
    expect([a.priority, b.priority]).toEqual([1, 2]);

    const again = await db.createProviderConnection({ provider: "pc", authType: "apikey", name: "A", apiKey: "k1b" });
    expect(again.id).toBe(a.id);
    expect((await db.getProviderConnections({ provider: "pc" })).length).toBe(2);

    await db.deleteProviderConnection(a.id);
    const rest = await db.getProviderConnections({ provider: "pc" });
    expect(rest.map((c) => [c.name, c.priority])).toEqual([["B", 1]]);

    const created = await Promise.all(
      Array.from({ length: 8 }, (_, i) => db.createProviderConnection({ provider: "pc2", authType: "apikey", name: `n${i}`, apiKey: `k${i}` })),
    );
    expect(new Set(created.map((c) => c.priority)).size).toBe(8);

    const patched = await db.updateProviderConnection(b.id, { accessToken: "tok", isActive: false });
    expect(patched.accessToken).toBe("tok");
    expect((await db.getProviderConnections({ provider: "pc", isActive: false })).length).toBe(1);
    expect(await db.deleteProviderConnectionsByProvider("pc2")).toBe(8);
  });

  it("nodes and proxy pools: upsert, update, delete", async () => {
    const n = await db.createProviderNode({ type: "openai-compatible", name: "N", prefix: "n", apiType: "chat", baseUrl: "http://x" });
    expect((await db.getProviderNodes({ type: "openai-compatible" })).length).toBe(1);
    expect((await db.updateProviderNode(n.id, { name: "N2" })).name).toBe("N2");
    expect((await db.deleteProviderNode(n.id)).id).toBe(n.id);

    const p = await db.createProxyPool({ name: "pp", proxyUrl: "http://proxy" });
    expect((await db.getProxyPools({ isActive: true })).map((x) => x.id)).toContain(p.id);
    expect((await db.updateProxyPool(p.id, { isActive: false })).isActive).toBe(false);
    expect((await db.getProxyPools({ isActive: false })).length).toBe(1);
    await db.deleteProxyPool(p.id);
    expect(await db.getProxyPoolById(p.id)).toBeNull();
  });

  it("aliases, custom models, disabled models, pricing", async () => {
    await db.setModelAlias("short", "prov/model");
    expect(await db.getModelAliases()).toMatchObject({ short: "prov/model" });
    await db.deleteModelAlias("short");

    expect(await db.addCustomModel({ providerAlias: "pa", id: "m1", name: "M1" })).toBe(true);
    expect(await db.addCustomModel({ providerAlias: "pa", id: "m1", name: "M1b" })).toBe(false);
    expect((await db.getCustomModels()).find((m) => m.id === "m1").name).toBe("M1b");
    await db.deleteCustomModel({ providerAlias: "pa", id: "m1" });

    await Promise.all([db.disableModels("pd", ["a"]), db.disableModels("pd", ["b"]), db.disableModels("pd", ["c"])]);
    expect((await db.getDisabledByProvider("pd")).sort()).toEqual(["a", "b", "c"]);
    await db.enableModels("pd", ["a"]);
    expect((await db.getDisabledByProvider("pd")).sort()).toEqual(["b", "c"]);
    await db.enableModels("pd");
    expect(await db.getDisabledByProvider("pd")).toEqual([]);

    await db.updatePricing({ prov: { m: { input: 1, output: 2 } } });
    await db.updatePricing({ prov: { m2: { input: 3, output: 4 } } });
    expect(Object.keys((await db.resetPricing("zzz"))["prov"])).toEqual(["m", "m2"]);
    await db.resetAllPricing();
  });

  it("usage: history, daily rollup and lifetime counter stay exact under concurrent writes", async () => {
    const base = Date.now();
    await Promise.all(Array.from({ length: 15 }, (_, i) => db.saveRequestUsage({
      timestamp: new Date(base + i).toISOString(),
      provider: "u", model: "m", connectionId: "c1", apiKey: "sk-test-key-123456",
      endpoint: "/v1/chat", tokens: { prompt_tokens: 10, completion_tokens: 5 }, status: "ok",
    })));
    const history = await db.getUsageHistory({ provider: "u" });
    expect(history.length).toBe(15);
    const { getMeta } = await import("@/lib/db/helpers/metaStore.js");
    expect(parseInt(await getMeta("totalRequestsLifetime"), 10)).toBe(15);
    const stats = await db.getUsageStats("all");
    expect(stats.totalRequests).toBe(15);
    expect(stats.totalPromptTokens).toBe(150);
  });

  it("request details: batched write, filter, pagination, prune", async () => {
    await db.updateSettings({ enableObservability: true, observabilityBatchSize: 1, observabilityMaxRecords: 5 });
    for (let i = 0; i < 8; i++) {
      await db.saveRequestDetail({ id: `d${i}`, provider: "rd", model: "m", status: "ok", timestamp: new Date(Date.now() + i * 1000).toISOString(), request: { i }, response: {} });
    }
    await vi.waitFor(async () => {
      const res = await db.getRequestDetails({ provider: "rd", pageSize: 100 });
      expect(res.pagination.totalItems).toBe(5);
    });
    expect(await db.getDistinctProviders()).toContain("rd");
    expect((await db.getRequestDetailById("d7")).id).toBe("d7");
  });

  it("export/import round trip", async () => {
    await db.createCombo({ name: "rt", models: ["x/y"] });
    await db.setModelAlias("al", "p/m");
    const snap = await db.exportDb();
    const again = await db.importDb(JSON.parse(JSON.stringify(snap)));
    expect(again.combos.map((c) => c.name)).toEqual(snap.combos.map((c) => c.name));
    expect(again.modelAliases).toEqual(snap.modelAliases);
    expect(again.apiKeys.length).toBe(snap.apiKeys.length);
  });

  it("transaction: rolls back on error, nests with savepoints, returns the callback result", async () => {
    await expect(adapter.transaction(async () => {
      await adapter.run(`INSERT INTO kv(scope, key, value) VALUES('tx', 'a', '1')`);
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(await adapter.get(`SELECT value FROM kv WHERE scope = 'tx' AND key = 'a'`)).toBeUndefined();

    const out = await adapter.transaction(async () => {
      await adapter.run(`INSERT INTO kv(scope, key, value) VALUES('tx', 'b', '2')`);
      try {
        await adapter.transaction(async () => {
          await adapter.run(`INSERT INTO kv(scope, key, value) VALUES('tx', 'c', '3')`);
          throw new Error("inner");
        });
      } catch {}
      return "ok";
    });
    expect(out).toBe("ok");
    expect((await adapter.all(`SELECT key FROM kv WHERE scope = 'tx' ORDER BY key`)).map((r) => r.key)).toEqual(["b"]);
  });

  it("transaction: a statement from outside never lands in an open transaction", async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const tx = adapter.transaction(async () => {
      await adapter.run(`INSERT INTO kv(scope, key, value) VALUES('iso', 'a', '1')`);
      await gate;
      throw new Error("abort");
    });
    // Issued while the transaction is open and not part of it.
    const outside = adapter.run(`INSERT INTO kv(scope, key, value) VALUES('iso', 'outside', '1')`);
    release();
    await expect(tx).rejects.toThrow("abort");
    await outside;
    const keys = (await adapter.all(`SELECT key FROM kv WHERE scope = 'iso' ORDER BY key`)).map((r) => r.key);
    expect(keys).toEqual(["outside"]);
  });

  it("strips NUL bytes from bound text", async () => {
    await adapter.run(`INSERT INTO kv(scope, key, value) VALUES(?, ?, ?)`, ["nul", "k", "before\0after"]);
    expect((await adapter.get(`SELECT value FROM kv WHERE scope = 'nul'`)).value).toBe("beforeafter");
  });
});
