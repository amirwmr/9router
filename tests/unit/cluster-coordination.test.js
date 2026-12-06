// Multi-instance coordination (src/lib/cluster, adapter locks, leader election, events).
//
// The first block needs nothing. The second runs only when TEST_DATABASE_URL points at a
// throwaway PostgreSQL; it opens several independent adapters (separate pools and
// connections, like separate pods) against one schema:
//   docker run --rm -d -e POSTGRES_PASSWORD=pg -p 55432:5432 postgres:18
//   TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npx vitest run unit/cluster-coordination.test.js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { storedCredentialsAreNewer, createRefreshCoordinator } from "@/lib/cluster/refreshCoordinator.js";
import { isSelfUpdateDisabled } from "@/lib/runtimeEnv.js";

const PG_URL = process.env.TEST_DATABASE_URL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("storedCredentialsAreNewer", () => {
  it("is true when the refresh token was rotated by someone else", () => {
    expect(storedCredentialsAreNewer({ refreshToken: "rt2" }, { refreshToken: "rt1" })).toBe(true);
  });
  it("is true when the stored refresh is more recent", () => {
    expect(storedCredentialsAreNewer(
      { refreshToken: "rt", lastRefreshAt: "2026-12-06T10:00:10Z" },
      { refreshToken: "rt", lastRefreshAt: "2026-12-06T10:00:00Z" },
    )).toBe(true);
    expect(storedCredentialsAreNewer({ lastRefreshAt: "2026-12-06T10:00:10Z" }, { refreshToken: "rt" })).toBe(true);
  });
  it("is false for the same or an older state, or no stored connection", () => {
    expect(storedCredentialsAreNewer({ refreshToken: "rt", lastRefreshAt: "2026-12-06T10:00:00Z" }, { refreshToken: "rt", lastRefreshAt: "2026-12-06T10:00:00Z" })).toBe(false);
    expect(storedCredentialsAreNewer({ refreshToken: "rt" }, { refreshToken: "rt" })).toBe(false);
    expect(storedCredentialsAreNewer(null, { refreshToken: "rt" })).toBe(false);
  });
});

describe("refresh coordinator without a shared database", () => {
  it("just runs the refresh", async () => {
    const coordinate = createRefreshCoordinator({ shared: () => false });
    const refreshFn = vi.fn(async () => ({ accessToken: "a" }));
    await expect(coordinate("codex", { connectionId: "c" }, "codex:c", refreshFn)).resolves.toEqual({ accessToken: "a" });
    expect(refreshFn).toHaveBeenCalledTimes(1);
  });
});

describe("self-update switch", () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it("can be forced off or on, and defaults off in a container", () => {
    process.env.DISABLE_SELF_UPDATE = "true";
    expect(isSelfUpdateDisabled()).toBe(true);
    process.env.DISABLE_SELF_UPDATE = "false";
    process.env.KUBERNETES_SERVICE_HOST = "10.0.0.1";
    expect(isSelfUpdateDisabled()).toBe(false);
    delete process.env.DISABLE_SELF_UPDATE;
    expect(isSelfUpdateDisabled()).toBe(true);
  });
});

describe("leader jobs and events without a shared database", () => {
  it("start immediately and synchronously, and events stay in-process", async () => {
    delete process.env.DATABASE_URL;
    vi.resetModules();
    const { registerLeaderJob, unregisterLeaderJob, isLeader } = await import("@/lib/cluster/leader.js");
    const { publish, subscribe } = await import("@/lib/cluster/events.js");
    const start = vi.fn();
    const stop = vi.fn();
    registerLeaderJob("t", { start, stop });
    expect(isLeader()).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    unregisterLeaderJob("t");
    expect(stop).toHaveBeenCalledTimes(1);

    const seen = [];
    subscribe("x", (data, meta) => seen.push([data, meta.local]));
    await publish("x", { a: 1 });
    expect(seen).toEqual([[{ a: 1 }, true]]);
  });
});

describe.skipIf(!PG_URL)("cluster coordination on PostgreSQL", () => {
  let schema;
  let url;
  const adapters = [];

  async function admin(fn) {
    const { default: pg } = await import("pg");
    const c = new pg.Client({ connectionString: PG_URL });
    await c.connect();
    try { return await fn(c); } finally { await c.end(); }
  }

  async function newInstance() {
    const { createPostgresAdapter } = await import("@/lib/db/adapters/postgresAdapter.js");
    const a = await createPostgresAdapter(url);
    adapters.push(a);
    return a;
  }

  beforeAll(async () => {
    schema = `c_${randomBytes(4).toString("hex")}`;
    await admin((c) => c.query(`CREATE SCHEMA ${schema}`));
    const u = new URL(PG_URL);
    u.searchParams.set("options", `-c search_path=${schema}`);
    url = u.toString();
  });

  afterAll(async () => {
    for (const a of adapters) { try { await a.close(); } catch {} }
    await admin((c) => c.query(`DROP SCHEMA ${schema} CASCADE`));
  });

  it("advisory lock: one holder at a time across instances, and a timeout for the waiter", async () => {
    const [a, b] = [await newInstance(), await newInstance()];
    const order = [];
    let entered;
    const firstIn = new Promise((r) => { entered = r; });
    const first = a.withAdvisoryLock("job", async () => { order.push("a-in"); entered(); await sleep(300); order.push("a-out"); });
    await firstIn;
    const second = b.withAdvisoryLock("job", async () => { order.push("b-in"); order.push("b-out"); });
    await Promise.all([first, second]);
    expect(order).toEqual(["a-in", "a-out", "b-in", "b-out"]);

    let release;
    let acquired;
    const gotIt = new Promise((r) => { acquired = r; });
    const hold = a.withAdvisoryLock("slow", () => new Promise((r) => { release = r; acquired(); }));
    await gotIt;
    await expect(b.withAdvisoryLock("slow", async () => {}, { timeoutMs: 250, pollMs: 50 })).rejects.toThrow(/timed out/);
    release();
    await hold;
    await expect(b.withAdvisoryLock("slow", async () => "ok", { timeoutMs: 1000 })).resolves.toBe("ok");
  });

  it("schema migration: several instances starting together end with one consistent schema", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-cluster-"));
    process.env.DATA_DIR = dir;
    vi.resetModules();
    const { runMigrationOnce } = await import("@/lib/db/migrate.js");
    const instances = await Promise.all(Array.from({ length: 6 }, () => newInstance()));
    await Promise.all(instances.map((i) => runMigrationOnce(i)));
    const row = await instances[0].get(`SELECT value FROM _meta WHERE key = 'schemaVersion'`);
    expect(parseInt(row.value, 10)).toBeGreaterThanOrEqual(1);
    expect((await instances[0].tableColumns("apiKeys")).map((c) => c.toLowerCase())).toContain("accessrestricted");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("leader election: one leader, the other takes over when the leader's connection dies", async () => {
    const [a, b] = [await newInstance(), await newInstance()];
    const lostA = vi.fn();
    const handleA = await a.tryAcquireLeadership("t-leader", lostA);
    expect(handleA).not.toBeNull();
    expect(await b.tryAcquireLeadership("t-leader", () => {})).toBeNull();
    expect(await handleA.check()).toBe(true);

    // Kill the leader's backend the way a crashed pod or a network cut would.
    await admin((c) => c.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks
       WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()
         AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('9router:leader:t-leader', 0)`,
    ));
    await vi.waitFor(() => expect(lostA).toHaveBeenCalled(), { timeout: 3000 });
    expect(await handleA.check()).toBe(false);

    const handleB = await b.tryAcquireLeadership("t-leader", () => {});
    expect(handleB).not.toBeNull();
    await handleB.release();
    const handleA2 = await a.tryAcquireLeadership("t-leader", () => {});
    expect(handleA2).not.toBeNull();
    await handleA2.release();
  });

  it("LISTEN/NOTIFY reaches every instance, and a reconnect is reported as null", async () => {
    const [a, b] = [await newInstance(), await newInstance()];
    const gotA = [];
    const gotB = [];
    await a.listen("t_events", (p) => gotA.push(p));
    await b.listen("t_events", (p) => gotB.push(p));
    await a.notify("t_events", "hello");
    await vi.waitFor(() => { expect(gotA).toContain("hello"); expect(gotB).toContain("hello"); }, { timeout: 2000 });

    await admin((c) => c.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND query LIKE 'LISTEN t_events%'`,
    ));
    await vi.waitFor(() => { expect(gotA).toContain(null); expect(gotB).toContain(null); }, { timeout: 5000 });
    await b.notify("t_events", "after");
    await vi.waitFor(() => { expect(gotA).toContain("after"); }, { timeout: 2000 });
  });

  it("token refresh: two instances racing on one connection call the provider once and agree on the tokens", async () => {
    const [a, b] = [await newInstance(), await newInstance()];
    // The "database row" the connection lives in, and a provider with single-use refresh tokens.
    const store = { refreshToken: "rt-0", accessToken: "at-0", lastRefreshAt: "2026-12-06T10:00:00.000Z" };
    let providerCalls = 0;
    let revoked = false;
    let counter = 0;
    const provider = async (snapshot) => {
      providerCalls++;
      await sleep(200);
      if (snapshot.refreshToken !== store.refreshToken) { revoked = true; throw new Error("refresh token reused"); }
      counter++;
      return {
        accessToken: `at-${counter}`,
        refreshToken: `rt-${counter}`,
        lastRefreshAt: new Date(Date.parse("2026-12-06T10:00:00.000Z") + counter * 1000).toISOString(),
      };
    };
    const common = {
      shared: () => true,
      readConnection: async () => ({ ...store }),
      persist: async (_id, refreshed) => { Object.assign(store, refreshed); },
      log: { info() {}, warn() {} },
    };
    const coordinateA = createRefreshCoordinator({ ...common, getDb: async () => a });
    const coordinateB = createRefreshCoordinator({ ...common, getDb: async () => b });

    // Both hold the same stale snapshot, as two pods that read the row before either refreshed.
    const snapshot = { connectionId: "conn-1", refreshToken: "rt-0", lastRefreshAt: store.lastRefreshAt };
    const [ra, rb] = await Promise.all([
      coordinateA("codex", snapshot, "codex:conn-1", () => provider(snapshot)),
      coordinateB("codex", snapshot, "codex:conn-1", () => provider(snapshot)),
    ]);

    expect(providerCalls).toBe(1);
    expect(revoked).toBe(false);
    expect(ra.refreshToken).toBe("rt-1");
    expect(rb.refreshToken).toBe("rt-1");
    expect(store.refreshToken).toBe("rt-1");
  });

  it("token refresh: the same race without the coordinator reuses a spent refresh token (why it exists)", async () => {
    const store = { refreshToken: "rt-0" };
    let revoked = false;
    const provider = async (snapshot) => {
      await sleep(100);
      if (snapshot.refreshToken !== store.refreshToken) { revoked = true; throw new Error("refresh token reused"); }
      store.refreshToken = `rt-${Date.now()}-${Math.random()}`;
      return { refreshToken: store.refreshToken };
    };
    const snapshot = { connectionId: "conn-2", refreshToken: "rt-0" };
    const plain = createRefreshCoordinator({ shared: () => false });
    const results = await Promise.allSettled([
      plain("codex", snapshot, "k", () => provider(snapshot)),
      plain("codex", snapshot, "k", () => provider(snapshot)),
    ]);
    expect(revoked).toBe(true);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("token refresh: a lock the other instance never releases gives up with null instead of refreshing blind", async () => {
    const [a, b] = [await newInstance(), await newInstance()];
    let release;
    let acquired;
    const gotIt = new Promise((r) => { acquired = r; });
    const hold = a.withAdvisoryLock("refresh:codex:stuck", () => new Promise((r) => { release = r; acquired(); }));
    await gotIt;
    const fakeDb = { withAdvisoryLock: (name, fn) => b.withAdvisoryLock(name, fn, { timeoutMs: 200, pollMs: 50 }) };
    const coordinate = createRefreshCoordinator({
      shared: () => true, getDb: async () => fakeDb, readConnection: async () => null, log: { info() {}, warn() {} },
    });
    const refreshFn = vi.fn(async () => ({ accessToken: "x" }));
    await expect(coordinate("codex", { connectionId: "stuck" }, "codex:stuck", refreshFn)).resolves.toBeNull();
    expect(refreshFn).not.toHaveBeenCalled();
    release();
    await hold;
  });

  it("login lockout: counters live in the database, so another instance sees the lock", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-cluster-login-"));
    const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL };
    process.env.DATA_DIR = dir;
    process.env.DATABASE_URL = url;
    delete global._dbAdapter;
    vi.resetModules();
    const first = await import("@/lib/auth/loginLimiter.js");
    for (let i = 0; i < 5; i++) await first.recordFail("203.0.113.9");
    expect((await first.checkLock("203.0.113.9")).locked).toBe(true);

    // A second instance has its own memory but the same database.
    vi.resetModules();
    const second = await import("@/lib/auth/loginLimiter.js");
    expect((await second.checkLock("203.0.113.9")).locked).toBe(true);
    expect((await second.checkLock("203.0.113.10")).locked).toBe(false);
    await second.recordSuccess("203.0.113.9");
    expect((await first.checkLock("203.0.113.9")).locked).toBe(false);

    try { await global._dbAdapter?.instance?.close?.(); } catch {}
    delete global._dbAdapter;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dashboard cookies: the signing key is shared through the database (no JWT_SECRET needed)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-cluster-jwt-"));
    const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL, JWT_SECRET: process.env.JWT_SECRET };
    process.env.DATA_DIR = dir;
    process.env.DATABASE_URL = url;
    delete process.env.JWT_SECRET;
    delete global._dbAdapter;
    vi.resetModules();
    const one = await import("@/lib/auth/dashboardSession.js");
    const token = await one.createDashboardAuthToken();

    vi.resetModules(); // another instance: fresh process memory, same database
    const two = await import("@/lib/auth/dashboardSession.js");
    expect(await two.verifyDashboardAuthToken(token)).toBe(true);
    expect(fs.existsSync(path.join(dir, "jwt-secret"))).toBe(false);

    try { await global._dbAdapter?.instance?.close?.(); } catch {}
    delete global._dbAdapter;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
