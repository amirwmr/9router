// Leader election of the background jobs: single instance (always leader) and shared database
// (advisory lock on a dedicated connection, retried on a timer), with the database stubbed.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const db = vi.hoisted(() => ({ shared: false, adapter: null }));

vi.mock("@/lib/cluster/instance.js", () => ({ isSharedDatabase: () => db.shared }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => db.adapter }));

let leader;

async function load() {
  vi.resetModules();
  delete global.__clusterLeader;
  process.env.LEADER_RETRY_MS = "1000";
  leader = await import("@/lib/cluster/leader.js");
}

function makeHandle({ alive = true } = {}) {
  return { alive, check: vi.fn(async function check() { return this.alive; }), release: vi.fn(async () => {}) };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  db.shared = false;
  db.adapter = null;
  await load();
});

afterEach(async () => {
  await leader.stopLeaderElection();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete global.__clusterLeader;
  delete process.env.LEADER_RETRY_MS;
});

describe("without a shared database", () => {
  it("starts a job at once, is always the leader and reports it", () => {
    const start = vi.fn();
    leader.registerLeaderJob("refresh", { start, stop: vi.fn() });
    expect(start).toHaveBeenCalledTimes(1);
    expect(leader.isLeader()).toBe(true);
    expect(leader.getLeaderStatus()).toMatchObject({ shared: false, leader: true, since: null, jobs: [{ name: "refresh", running: true }] });
  });

  it("replaces a job of the same name and stops the previous one", () => {
    const first = { start: vi.fn(), stop: vi.fn() };
    const second = { start: vi.fn(), stop: vi.fn() };
    leader.registerLeaderJob("refresh", first);
    leader.registerLeaderJob("refresh", second);
    expect(first.stop).toHaveBeenCalledTimes(1);
    expect(second.start).toHaveBeenCalledTimes(1);
  });

  it("unregisters a job, stopping it, and ignores an unknown name", () => {
    const job = { start: vi.fn(), stop: vi.fn() };
    leader.registerLeaderJob("refresh", job);
    leader.unregisterLeaderJob("refresh");
    leader.unregisterLeaderJob("nothing");
    expect(job.stop).toHaveBeenCalledTimes(1);
    expect(leader.getLeaderStatus().jobs).toEqual([]);
  });

  it("survives a job that throws on start or on stop", () => {
    leader.registerLeaderJob("bad", { start: () => { throw new Error("no start"); }, stop: () => { throw new Error("no stop"); } });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("job bad failed to start: no start"));
    expect(leader.getLeaderStatus().jobs).toEqual([{ name: "bad", running: false }]);
    leader.registerLeaderJob("worse", { start: vi.fn(), stop: () => { throw new Error("no stop") } });
    leader.unregisterLeaderJob("worse");
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("job worse failed to stop: no stop"));
  });

  it("does not start an election", async () => {
    leader.startLeaderElection();
    await vi.advanceTimersByTimeAsync(5000);
    expect(leader.getLeaderStatus().since).toBeNull();
  });
});

describe("with a shared database", () => {
  beforeEach(() => { db.shared = true; });

  it("starts its jobs once the lock is won, also those registered afterwards", async () => {
    const handle = makeHandle();
    db.adapter = { tryAcquireLeadership: vi.fn(async () => handle) };
    const early = { start: vi.fn(), stop: vi.fn() };
    leader.registerLeaderJob("early", early);
    expect(early.start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(early.start).toHaveBeenCalledTimes(1);
    expect(leader.isLeader()).toBe(true);
    expect(leader.getLeaderStatus().since).toEqual(expect.any(String));
    const late = { start: vi.fn(), stop: vi.fn() };
    leader.registerLeaderJob("late", late);
    expect(late.start).toHaveBeenCalledTimes(1);
  });

  it("stays a follower and retries every interval while another instance leads", async () => {
    db.adapter = { tryAcquireLeadership: vi.fn(async () => null) };
    const job = { start: vi.fn(), stop: vi.fn() };
    leader.registerLeaderJob("refresh", job);
    await vi.advanceTimersByTimeAsync(3500);
    expect(db.adapter.tryAcquireLeadership).toHaveBeenCalledTimes(4);
    expect(job.start).not.toHaveBeenCalled();
    expect(leader.isLeader()).toBe(false);
  });

  it("takes over when the previous leader goes away", async () => {
    const answers = [null, makeHandle()];
    db.adapter = { tryAcquireLeadership: vi.fn(async () => answers.shift() ?? null) };
    const job = { start: vi.fn(), stop: vi.fn() };
    leader.registerLeaderJob("refresh", job);
    await vi.advanceTimersByTimeAsync(0);
    expect(job.start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(job.start).toHaveBeenCalledTimes(1);
  });

  it("stops the jobs when the connection check fails and when the lock reports a loss", async () => {
    const handle = makeHandle();
    let onLost;
    db.adapter = { tryAcquireLeadership: vi.fn(async (_name, cb) => { onLost = cb; return handle; }) };
    const job = { start: vi.fn(), stop: vi.fn() };
    leader.registerLeaderJob("refresh", job);
    await vi.advanceTimersByTimeAsync(0);
    handle.alive = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(job.stop).toHaveBeenCalledTimes(1);
    expect(leader.isLeader()).toBe(false);
    onLost();
    expect(job.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps trying after an election round fails", async () => {
    const answers = [new Error("db down"), makeHandle()];
    db.adapter = { tryAcquireLeadership: vi.fn(async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; }) };
    leader.startLeaderElection();
    await vi.advanceTimersByTimeAsync(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("election round failed: db down"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(leader.isLeader()).toBe(true);
  });

  it("does not start two rounds at once and starts the election only once", async () => {
    let release;
    db.adapter = { tryAcquireLeadership: vi.fn(() => new Promise((r) => { release = r; })) };
    leader.startLeaderElection();
    leader.startLeaderElection();
    await vi.advanceTimersByTimeAsync(3000);
    expect(db.adapter.tryAcquireLeadership).toHaveBeenCalledTimes(1);
    release(null);
  });

  it("gives the role up on purpose and releases the lock", async () => {
    const handle = makeHandle();
    db.adapter = { tryAcquireLeadership: vi.fn(async () => handle) };
    const job = { start: vi.fn(), stop: vi.fn() };
    leader.registerLeaderJob("refresh", job);
    await vi.advanceTimersByTimeAsync(0);
    await leader.stopLeaderElection();
    expect(handle.release).toHaveBeenCalledTimes(1);
    expect(job.stop).toHaveBeenCalledTimes(1);
    expect(leader.isLeader()).toBe(false);
  });
});
