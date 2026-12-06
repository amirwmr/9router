// Leader election for background jobs that must run on one instance only
// (OAuth token pre-refresh, quota pings, host-bound features).
//
// With a shared PostgreSQL the leader is whoever holds a session-level advisory
// lock on a dedicated connection. If the leader dies, its connection closes and
// PostgreSQL frees the lock at once; the other instances retry every few seconds
// and one of them takes over. Without a shared database this instance is always
// the leader and jobs start synchronously, as they did before.
import { getAdapter } from "../db/driver.js";
import { isSharedDatabase } from "./instance.js";

const LEADER_LOCK = "leader";
const RETRY_MS = Number(process.env.LEADER_RETRY_MS) > 0 ? Number(process.env.LEADER_RETRY_MS) : 5000;

// Shared through `global`: Next bundles and the custom server load their own copy
// of this module, but there must be one election per process.
const state = (global.__clusterLeader ??= {
  leader: false,
  handle: null,
  timer: null,
  trying: false,
  jobs: new Map(), // name -> { start, stop, running }
  since: null,
});

function log(msg) { console.log(`[Leader] ${msg}`); }

function runJob(name, job) {
  if (job.running) return;
  job.running = true;
  try { job.start(); } catch (e) { job.running = false; console.warn(`[Leader] job ${name} failed to start: ${e.message}`); }
}

function stopJob(name, job) {
  if (!job.running) return;
  job.running = false;
  try { job.stop?.(); } catch (e) { console.warn(`[Leader] job ${name} failed to stop: ${e.message}`); }
}

function becomeLeader(handle) {
  state.leader = true;
  state.handle = handle;
  state.since = new Date().toISOString();
  log("this instance is now the leader");
  for (const [name, job] of state.jobs) runJob(name, job);
}

function loseLeadership() {
  if (!state.leader) return;
  state.leader = false;
  state.handle = null;
  state.since = null;
  log("leadership lost");
  for (const [name, job] of state.jobs) stopJob(name, job);
}

async function tick() {
  if (state.trying) return;
  state.trying = true;
  try {
    if (state.leader) {
      // A dead connection is also reported by its error event; the round trip
      // catches the silent cases (network partition, proxy idle timeout).
      if (state.handle && !(await state.handle.check())) loseLeadership();
      return;
    }
    const adapter = await getAdapter();
    const handle = await adapter.tryAcquireLeadership(LEADER_LOCK, loseLeadership);
    if (handle) becomeLeader(handle);
  } catch (e) {
    console.warn(`[Leader] election round failed: ${e.message}`);
  } finally {
    state.trying = false;
  }
}

function ensureElection() {
  if (state.timer) return;
  state.timer = setInterval(() => { void tick(); }, RETRY_MS);
  state.timer.unref?.();
  void tick();
}

/**
 * Run `start()` while this instance is the leader and `stop()` when it is not.
 * Idempotent per name; registering again replaces the callbacks. Without a shared
 * database the job starts immediately and synchronously.
 */
export function registerLeaderJob(name, { start, stop }) {
  const previous = state.jobs.get(name);
  if (previous) stopJob(name, previous);
  const job = { start, stop, running: false };
  state.jobs.set(name, job);
  if (!isSharedDatabase()) { runJob(name, job); return; }
  ensureElection();
  if (state.leader) runJob(name, job);
}

export function unregisterLeaderJob(name) {
  const job = state.jobs.get(name);
  if (!job) return;
  stopJob(name, job);
  state.jobs.delete(name);
}

export function isLeader() {
  return isSharedDatabase() ? state.leader : true;
}

export function getLeaderStatus() {
  return {
    shared: isSharedDatabase(),
    leader: isLeader(),
    since: state.since,
    jobs: [...state.jobs].map(([name, job]) => ({ name, running: job.running })),
  };
}

// Start the election without registering a job, so /api/health/ready can report a
// role. Called once at server start.
export function startLeaderElection() {
  if (isSharedDatabase()) ensureElection();
}

// Give the role up on purpose (graceful shutdown, tests): another instance can
// take over on its next round instead of after a timeout.
export async function stopLeaderElection() {
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  const handle = state.handle;
  loseLeadership();
  if (handle) await handle.release();
}
