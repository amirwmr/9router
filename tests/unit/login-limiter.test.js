// Progressive lockout of the dashboard login: counting, the lock steps, the one-hour window,
// the caller's address, and the shared-database variant with a small stand-in for the kv table.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const env = vi.hoisted(() => ({ shared: false, trusted: false, rows: new Map(), kvRows: new Map() }));

vi.mock("@/lib/auth/trustedPeer.js", () => ({ hasTrustedPeerHeaders: () => env.trusted }));
vi.mock("@/lib/cluster/instance.js", () => ({ isSharedDatabase: () => env.shared }));
vi.mock("@/lib/db/helpers/kvStore.js", () => ({
  makeKv: () => ({
    get: async (k) => (env.rows.has(k) ? JSON.parse(env.rows.get(k)) : null),
    remove: async (k) => { env.rows.delete(k); },
    getAll: async () => Object.fromEntries([...env.rows].map(([k, v]) => [k, JSON.parse(v)])),
  }),
}));
vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: async () => ({
    get: async (_sql, [, key]) => (env.rows.has(key) ? { value: env.rows.get(key) } : undefined),
    run: async (sql, params) => {
      if (sql.startsWith("UPDATE")) {
        const [value, , key, old] = params;
        if (env.rows.get(key) !== old) return { changes: 0 };
        env.rows.set(key, value);
        return { changes: 1 };
      }
      const [, key, value] = params;
      if (env.rows.has(key)) return { changes: 0 };
      env.rows.set(key, value);
      return { changes: 1 };
    },
  }),
}));

const { checkLock, recordFail, recordSuccess, getClientIp } = await import("@/lib/auth/loginLimiter.js");
const headers = (h) => ({ headers: { get: (k) => h[k] ?? null } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-06T12:00:00Z"));
  env.shared = false;
  env.trusted = false;
  env.rows.clear();
});
afterEach(() => { vi.useRealTimers(); delete process.env.TRUST_PROXY; });

describe.each([["one instance", false], ["shared database", true]])("lockout, %s", (_name, shared) => {
  beforeEach(() => { env.shared = shared; });

  it("counts failures down to the lock and then reports the wait", async () => {
    const ip = shared ? "10.0.0.1" : "10.0.0.2";
    expect(await checkLock(ip)).toEqual({ locked: false });
    const left = [];
    for (let i = 0; i < 5; i += 1) left.push((await recordFail(ip)).remainingBeforeLock);
    expect(left).toEqual([4, 3, 2, 1, 5]);
    expect(await checkLock(ip)).toEqual({ locked: true, retryAfter: 30 });
    vi.advanceTimersByTime(31_000);
    expect(await checkLock(ip)).toEqual({ locked: false });
  });

  it("lengthens the lock at every level and caps it", async () => {
    const ip = shared ? "10.0.1.1" : "10.0.1.2";
    const waits = [];
    for (let level = 0; level < 6; level += 1) {
      for (let i = 0; i < 5; i += 1) await recordFail(ip);
      waits.push((await checkLock(ip)).retryAfter);
      vi.advanceTimersByTime(1_900_000);
    }
    expect(waits).toEqual([30, 120, 600, 1800, 1800, 1800]);
  });

  it("forgets a success, and failures older than an hour", async () => {
    const ip = shared ? "10.0.2.1" : "10.0.2.2";
    await recordFail(ip);
    await recordSuccess(ip);
    expect((await recordFail(ip)).remainingBeforeLock).toBe(4);
    vi.advanceTimersByTime(61 * 60_000);
    expect((await recordFail(ip)).remainingBeforeLock).toBe(4);
  });
});

describe("the shared variant", () => {
  it("clears expired entries now and then", async () => {
    env.shared = true;
    vi.setSystemTime(new Date("2027-06-01T00:00:00Z"));
    env.rows.set("old", JSON.stringify({ fails: 2, lockUntil: 0, lockLevel: 0, lastFailAt: Date.now() - 2 * 3600_000 }));
    await recordFail("fresh");
    await vi.advanceTimersByTimeAsync(10);
    expect(env.rows.has("old")).toBe(false);
    expect(env.rows.has("fresh")).toBe(true);
  });
});

describe("client address", () => {
  it("trusts the stamped header only when the server proved it", () => {
    env.trusted = true;
    expect(getClientIp(headers({ "x-9r-real-ip": "1.2.3.4" }))).toBe("1.2.3.4");
    env.trusted = false;
    expect(getClientIp(headers({ "x-9r-real-ip": "1.2.3.4" }))).toBe("unknown");
  });

  it("takes the first forwarded address only behind a trusted proxy", () => {
    const req = headers({ "x-forwarded-for": "5.6.7.8, 10.0.0.1" });
    expect(getClientIp(req)).toBe("unknown");
    process.env.TRUST_PROXY = "true";
    expect(getClientIp(req)).toBe("5.6.7.8");
    expect(getClientIp(headers({}))).toBe("unknown");
  });
});
