// Cluster behaviour under failure: the cross-instance listener must come back after a
// database outage longer than its first retry, and the public login path must not
// consume connections outside the pool.
//
// PostgreSQL parts run when TEST_DATABASE_URL points at a throwaway server (see
// db-repos-backends.test.js for the docker line).
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, it, expect, afterAll, vi } from "vitest";

const PG_URL = process.env.TEST_DATABASE_URL;

async function admin(fn) {
  const { default: pg } = await import("pg");
  const c = new pg.Client({ connectionString: PG_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

// A TCP forwarder in front of PostgreSQL that can be switched off and on, to simulate a
// restart of the server without touching the container.
function makeProxy(targetUrl) {
  const t = new URL(targetUrl);
  const sockets = new Set();
  let server = null;
  let port = 0;
  const handle = (client) => {
    const up = net.connect(Number(t.port), t.hostname);
    sockets.add(client); sockets.add(up);
    const done = () => { client.destroy(); up.destroy(); sockets.delete(client); sockets.delete(up); };
    client.on("error", done); up.on("error", done); client.on("close", done); up.on("close", done);
    client.pipe(up); up.pipe(client);
  };
  return {
    async start() {
      server = net.createServer(handle);
      await new Promise((r) => server.listen(port, "127.0.0.1", r));
      port = server.address().port;
      return port;
    },
    async stop() {
      const s = server; server = null;
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      await new Promise((r) => s.close(r));
    },
    url(base) { const u = new URL(base); u.hostname = "127.0.0.1"; u.port = String(port); return u.toString(); },
  };
}

describe.runIf(PG_URL)("cross-instance listener survives an outage longer than its first retry", () => {
  let schema;
  const adapters = [];
  afterAll(async () => {
    for (const a of adapters) { try { await a.close(); } catch {} }
    if (schema) await admin((c) => c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
  });

  it("delivers the 'drop caches' signal and later notifications after the server comes back", async () => {
    schema = `r_${randomBytes(4).toString("hex")}`;
    await admin((c) => c.query(`CREATE SCHEMA ${schema}`));
    const proxy = makeProxy(PG_URL);
    await proxy.start();
    const u = new URL(proxy.url(PG_URL));
    u.searchParams.set("options", `-c search_path=${schema}`);
    const { createPostgresAdapter } = await import("@/lib/db/adapters/postgresAdapter.js");
    const a = await createPostgresAdapter(u.toString());
    adapters.push(a);
    const got = [];
    await a.listen("t_outage", (p) => got.push(p));

    await proxy.stop();                       // server gone: the first retries (250 ms, 500 ms) fail
    await new Promise((r) => setTimeout(r, 1800));
    await proxy.start();                      // server back

    await vi.waitFor(() => expect(got).toContain(null), { timeout: 8000 });
    await admin((c) => c.query("SELECT pg_notify('t_outage', 'after-outage')"));
    await vi.waitFor(() => expect(got).toContain("after-outage"), { timeout: 3000 });
    await proxy.stop();
  }, 20000);
});

describe.runIf(PG_URL)("login lockout on a shared database", () => {
  it("a flood of failed logins stays inside the pool and counts exactly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-login-flood-"));
    const schema = `l_${randomBytes(4).toString("hex")}`;
    await admin((c) => c.query(`CREATE SCHEMA ${schema}`));
    const u = new URL(PG_URL);
    u.searchParams.set("options", `-c search_path=${schema}`);
    u.searchParams.set("application_name", `flood${schema}`);
    const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL, DATABASE_APPLICATION_NAME: process.env.DATABASE_APPLICATION_NAME, DATABASE_POOL_MAX: process.env.DATABASE_POOL_MAX };
    process.env.DATA_DIR = dir;
    process.env.DATABASE_URL = u.toString();
    process.env.DATABASE_APPLICATION_NAME = `flood${schema}`;
    process.env.DATABASE_POOL_MAX = "5";
    delete global._dbAdapter;
    vi.resetModules();
    try {
      const limiter = await import("@/lib/auth/loginLimiter.js");
      let peak = 0;
      const sampler = setInterval(async () => {
        const n = await admin((c) => c.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", [`flood${schema}`]));
        peak = Math.max(peak, n.rows[0].n);
      }, 20);
      const distinct = Array.from({ length: 300 }, (_, i) => limiter.recordFail(`198.51.${i >> 8}.${i & 255}`));
      const same = Array.from({ length: 20 }, () => limiter.recordFail("203.0.113.77"));
      await Promise.all([...distinct, ...same]); // none may reject (the old path failed with ECONNRESET / lock timeouts)
      clearInterval(sampler);
      expect(peak).toBeLessThanOrEqual(5);
      // 20 failures = four lockouts of five: nothing lost to the race
      const db = await (await import("@/lib/db/driver.js")).getAdapter();
      const row = await db.get("SELECT value FROM kv WHERE scope = 'loginAttempts' AND key = ?", ["203.0.113.77"]);
      expect(JSON.parse(row.value).lockLevel).toBe(4);
    } finally {
      try { await global._dbAdapter?.instance?.close?.(); } catch {}
      delete global._dbAdapter;
      await admin((c) => c.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`));
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});

describe("event origin", () => {
  it("is unique per process even when every replica is given the same INSTANCE_ID", async () => {
    const saved = process.env.INSTANCE_ID;
    process.env.INSTANCE_ID = "ninerouter-0";
    delete global.__clusterInstance;
    vi.resetModules();
    try {
      const a = await import("@/lib/cluster/instance.js");
      expect(a.getInstanceId()).toBe("ninerouter-0");
      const originA = a.getEventOrigin();
      expect(originA).not.toBe("ninerouter-0");
      delete global.__clusterInstance;
      vi.resetModules();
      const b = await import("@/lib/cluster/instance.js");
      expect(b.getInstanceId()).toBe("ninerouter-0");
      expect(b.getEventOrigin()).not.toBe(originA);
    } finally {
      if (saved === undefined) delete process.env.INSTANCE_ID; else process.env.INSTANCE_ID = saved;
      delete global.__clusterInstance;
    }
  });
});
