// Progressive lockout for dashboard login.
//
// One instance (SQLite): counters live in memory and reset on restart.
// Several instances on one PostgreSQL: the counters live in the shared database,
// otherwise an attacker gets the allowed number of attempts once per instance.
import { hasTrustedPeerHeaders } from "./trustedPeer.js";
import { getAdapter } from "../db/driver.js";
import { makeKv } from "../db/helpers/kvStore.js";
import { isSharedDatabase } from "../cluster/instance.js";

const MAX_FAILS_BEFORE_LOCK = 5;
const LOCK_STEPS_MS = [30_000, 120_000, 600_000, 1_800_000]; // 30s, 2m, 10m, 30m
const FAIL_WINDOW_MS = 60 * 60 * 1000; // 1h since last fail → auto reset

const attempts = new Map(); // ip → { fails, lockUntil, lockLevel, lastFailAt } (single instance)
const sharedAttempts = makeKv("loginAttempts");

function now() { return Date.now(); }

// An entry whose window expired and is not locked any more counts as absent.
function liveEntry(e, at = now()) {
  if (!e) return null;
  if (e.lastFailAt && at - e.lastFailAt > FAIL_WINDOW_MS && (!e.lockUntil || at >= e.lockUntil)) return null;
  return e;
}

function lockState(e, at = now()) {
  if (!e || !e.lockUntil) return { locked: false };
  const remaining = e.lockUntil - at;
  if (remaining <= 0) return { locked: false };
  return { locked: true, retryAfter: Math.ceil(remaining / 1000) };
}

function entryAfterFail(previous, at = now()) {
  const e = previous ? { ...previous } : { fails: 0, lockUntil: 0, lockLevel: 0, lastFailAt: 0 };
  e.fails += 1;
  e.lastFailAt = at;
  if (e.fails >= MAX_FAILS_BEFORE_LOCK) {
    const step = LOCK_STEPS_MS[Math.min(e.lockLevel, LOCK_STEPS_MS.length - 1)];
    e.lockUntil = at + step;
    e.lockLevel += 1;
    e.fails = 0;
  }
  return e;
}

// Read-modify-write of one client's entry, serialised across instances.
async function updateShared(ip, fn) {
  const db = await getAdapter();
  return db.withAdvisoryLock(`login:${ip}`, async () => fn(liveEntry(await sharedAttempts.get(ip))), { timeoutMs: 5000 });
}

export async function checkLock(ip) {
  if (isSharedDatabase()) return lockState(liveEntry(await sharedAttempts.get(ip)));
  const e = liveEntry(attempts.get(ip));
  if (!e) attempts.delete(ip);
  return lockState(e);
}

export async function recordFail(ip) {
  let e;
  if (isSharedDatabase()) {
    e = await updateShared(ip, async (current) => {
      const next = entryAfterFail(current);
      await sharedAttempts.set(ip, next);
      return next;
    });
  } else {
    e = entryAfterFail(liveEntry(attempts.get(ip)));
    attempts.set(ip, e);
  }
  return { remainingBeforeLock: Math.max(0, MAX_FAILS_BEFORE_LOCK - e.fails) };
}

export async function recordSuccess(ip) {
  if (isSharedDatabase()) await sharedAttempts.remove(ip);
  else attempts.delete(ip);
}

export function getClientIp(request) {
  // Trusted only when custom-server.js proves it stamped the header from the TCP socket;
  // otherwise a client could rotate the value to escape its own lockout bucket.
  if (hasTrustedPeerHeaders(request)) {
    const realIp = request.headers.get("x-9r-real-ip");
    if (realIp) return realIp;
  }
  // Behind a trusted reverse proxy that overwrites XFF with the real client IP.
  if (process.env.TRUST_PROXY === "true") {
    const xff = request.headers.get("x-forwarded-for");
    if (xff) return xff.split(",")[0].trim();
  }
  // Direct exposure without custom-server: single bucket so spoofed XFF
  // rotation cannot escape the limiter.
  return "unknown";
}
