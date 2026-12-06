// PostgreSQL start-up and connection-loss behaviour.
//
// The "unreachable" tests need no server. The others run when TEST_DATABASE_URL points at
// a throwaway PostgreSQL, e.g.
//   docker run --rm -d -e POSTGRES_PASSWORD=pg -p 55432:5432 postgres:18
//   TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npx vitest run unit/db-pg-resilience.test.js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const PG_URL = process.env.TEST_DATABASE_URL;
const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL, DATABASE_ALLOW_EMPTY: process.env.DATABASE_ALLOW_EMPTY };
let tempDir;
let schemas = [];

async function admin(fn) {
  const { default: pg } = await import("pg");
  const c = new pg.Client({ connectionString: PG_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

async function freshSchemaUrl() {
  const schema = `t_${randomBytes(4).toString("hex")}`;
  schemas.push(schema);
  await admin((c) => c.query(`CREATE SCHEMA ${schema}`));
  const url = new URL(PG_URL);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-pgres-"));
  process.env.DATA_DIR = tempDir;
  delete process.env.DATABASE_ALLOW_EMPTY;
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(async () => {
  try { await global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  for (const s of schemas) await admin((c) => c.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`)).catch(() => {});
  schemas = [];
  fs.rmSync(tempDir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("failed start is not cached", () => {
  it("rejects while the database is unreachable and retries on the next call", async () => {
    process.env.DATABASE_URL = "postgres://postgres:pg@127.0.0.1:1/none?connect_timeout=1";
    const { getAdapter } = await import("@/lib/db/driver.js");
    await expect(getAdapter()).rejects.toThrow(/cannot connect/);
    // Second call must attempt again (a cached rejection would resolve to the same error object).
    expect(global._dbAdapter.initPromise).toBeNull();
    await expect(getAdapter()).rejects.toThrow(/cannot connect/);
  });

  it.runIf(PG_URL)("connects once the database is reachable, without a restart", async () => {
    process.env.DATABASE_URL = "postgres://postgres:pg@127.0.0.1:1/none";
    const { getAdapter } = await import("@/lib/db/driver.js");
    await expect(getAdapter()).rejects.toThrow(/cannot connect/);
    process.env.DATABASE_URL = await freshSchemaUrl();
    const db = await getAdapter();
    expect(db.driver).toBe("postgres");
    expect(await db.ping()).toBe(true);
  });
});

describe.runIf(PG_URL)("connection loss", () => {
  it("a backend killed in the middle of a transaction rejects the call and does not crash the process", async () => {
    const uncaught = [];
    const onUncaught = (e) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      process.env.DATABASE_URL = await freshSchemaUrl();
      const { getAdapter } = await import("@/lib/db/driver.js");
      const db = await getAdapter();
      let pid;
      await expect(db.transaction(async () => {
        pid = (await db.get("SELECT pg_backend_pid() AS pid")).pid;
        await admin((c) => c.query("SELECT pg_terminate_backend($1)", [pid]));
        await new Promise((r) => setTimeout(r, 300)); // the 'error' event arrives between two statements
        await db.get("SELECT 1 AS one");
      })).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 300));
      expect(uncaught).toEqual([]);
      expect((await db.get("SELECT 1 AS one")).one).toBe(1); // pool recovered
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });
});

describe.runIf(PG_URL)("DATABASE_URL on an existing SQLite install", () => {
  function plantSqliteFile() {
    const dir = path.join(tempDir, "db");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "data.sqlite"), Buffer.alloc(8192, 1));
  }

  it("refuses to start on an empty PostgreSQL and points at the migration script", async () => {
    plantSqliteFile();
    process.env.DATABASE_URL = await freshSchemaUrl();
    const { getAdapter } = await import("@/lib/db/driver.js");
    await expect(getAdapter()).rejects.toThrow(/migrate-sqlite-to-postgres/);
  });

  it("starts when the operator says an empty PostgreSQL is intended", async () => {
    plantSqliteFile();
    process.env.DATABASE_URL = await freshSchemaUrl();
    process.env.DATABASE_ALLOW_EMPTY = "true";
    const { getAdapter } = await import("@/lib/db/driver.js");
    expect((await getAdapter()).driver).toBe("postgres");
  });

  it("starts when the PostgreSQL database already holds data", async () => {
    process.env.DATABASE_URL = await freshSchemaUrl();
    let { getAdapter } = await import("@/lib/db/driver.js");
    let db = await getAdapter();
    await db.run("INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data", ['{"probe":1}']);
    await db.close();
    delete global._dbAdapter;
    vi.resetModules();
    plantSqliteFile();
    ({ getAdapter } = await import("@/lib/db/driver.js"));
    db = await getAdapter();
    expect(db.driver).toBe("postgres");
  });

  it("does not interfere with a plain SQLite install", async () => {
    delete process.env.DATABASE_URL;
    const { getAdapter } = await import("@/lib/db/driver.js");
    expect((await getAdapter()).dialect).toBe("sqlite");
  });
});

describe.runIf(PG_URL)("per-request writes on PostgreSQL", () => {
  it("a fractional token count is stored instead of dropping the usage row", async () => {
    process.env.DATABASE_URL = await freshSchemaUrl();
    const dbm = await import("@/lib/db/index.js");
    await dbm.initDb();
    await dbm.saveRequestUsage({
      timestamp: new Date().toISOString(), provider: "openai", model: "gpt-4", connectionId: "c1",
      tokens: { prompt_tokens: 10.5, completion_tokens: 2.2 }, status: "ok",
    });
    const stats = await dbm.getUsageHistory({});
    expect(stats.length).toBe(1);
    expect(stats[0].tokens?.prompt_tokens ?? stats[0].promptTokens).toBeDefined();
  });

  it("parallel usage saves and connection updates all land", async () => {
    process.env.DATABASE_URL = await freshSchemaUrl();
    const dbm = await import("@/lib/db/index.js");
    await dbm.initDb();
    const conn = await dbm.createProviderConnection({ provider: "openai", authType: "apikey", name: "k1", apiKey: "sk-x" });
    const base = Date.now();
    await Promise.all([
      ...Array.from({ length: 40 }, (_, i) => dbm.saveRequestUsage({
        timestamp: new Date(base - i).toISOString(), provider: "openai", model: "gpt-4", connectionId: conn.id,
        tokens: { prompt_tokens: 10, completion_tokens: 5 }, status: "ok",
      })),
      ...Array.from({ length: 20 }, (_, i) => dbm.updateProviderConnection(conn.id, { consecutiveUseCount: i + 1 })),
    ]);
    expect((await dbm.getUsageHistory({})).length).toBe(40);
    expect(await dbm.getProviderConnectionById(conn.id)).toBeTruthy();
  });
});
