// Counters and stream leases behind key / team limits.
//
// Everything that decides whether a request is let through lives here and goes through
// atomic SQL, so several instances on one PostgreSQL agree:
//   - requests per minute: `UPDATE ... SET requests = requests + 1 WHERE requests < ?`
//     and a changed-rows check (no read-then-write)
//   - tokens: `INSERT ... ON CONFLICT DO UPDATE SET tokens = tokens + excluded.tokens`
//   - concurrent streams: a lease row per open stream, counted under a per-scope lock
import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { periodKeys, crossedThreshold } from "../../quota/limits.js";
import { eachSerial } from "../helpers/serial.js";

const LEASE_TTL_MS = Number(process.env.QUOTA_LEASE_SECONDS) > 0 ? Number(process.env.QUOTA_LEASE_SECONDS) * 1000 : 30 * 60 * 1000;

const lockName = (scope, id) => `quota:${scope}:${id}`;

/** { day, month, total } token counters of a scope, as numbers (0 when no row). */
export async function getTokenCounters(scope, scopeId, now = new Date()) {
  const p = periodKeys(now);
  const db = await getAdapter();
  const rows = await db.all(
    `SELECT period, tokens, cacheRead, requests FROM quotaCounters WHERE scope = ? AND scopeId = ? AND period IN (?, ?, ?)`,
    [scope, scopeId, p.day, p.month, p.total]
  );
  const by = Object.fromEntries(rows.map((r) => [r.period, r]));
  const pick = (k) => ({ tokens: Number(by[k]?.tokens || 0), cacheRead: Number(by[k]?.cacheRead || 0), requests: Number(by[k]?.requests || 0) });
  return { day: pick(p.day), month: pick(p.month), total: pick(p.total) };
}

/**
 * Admit one request into this minute, atomically. Returns { ok, count }: not ok when
 * `limit` requests were already admitted in the minute, by any instance.
 */
export async function admitRequest(scope, scopeId, limit, now = new Date()) {
  const db = await getAdapter();
  const period = periodKeys(now).minute;
  await db.run(
    `INSERT INTO quotaCounters(scope, scopeId, period, tokens, cacheRead, requests) VALUES(?, ?, ?, 0, 0, 0) ON CONFLICT(scope, scopeId, period) DO NOTHING`,
    [scope, scopeId, period]
  );
  const res = await db.run(
    `UPDATE quotaCounters SET requests = requests + 1 WHERE scope = ? AND scopeId = ? AND period = ? AND requests < ?`,
    [scope, scopeId, period, limit]
  );
  // Old minute rows are dead weight: sweep them now and then (cheap, idempotent, any instance).
  if (Math.random() < 0.01) {
    const cutoff = periodKeys(new Date(now.getTime() - 3_600_000)).minute;
    await db.run(`DELETE FROM quotaCounters WHERE period LIKE 'r:%' AND period < ?`, [cutoff]).catch(() => {});
  }
  return { ok: (res?.changes ?? 0) > 0 };
}

/**
 * Take a stream slot, unless `limit` are already open. Serialised per scope by an
 * advisory lock (PostgreSQL) so two instances cannot both take the last slot.
 * @returns {Promise<{ ok: boolean, leaseId?: string }>}
 */
export async function acquireLease(scope, scopeId, limit, now = new Date()) {
  const db = await getAdapter();
  let out = { ok: false };
  await db.transaction(async () => {
    await db.lock(lockName(scope, scopeId));
    const nowIso = now.toISOString();
    await db.run(`DELETE FROM quotaLeases WHERE scope = ? AND scopeId = ? AND expiresAt <= ?`, [scope, scopeId, nowIso]);
    const row = await db.get(`SELECT COUNT(*) AS n FROM quotaLeases WHERE scope = ? AND scopeId = ?`, [scope, scopeId]);
    if (Number(row?.n || 0) >= limit) return;
    const id = uuidv4();
    await db.run(`INSERT INTO quotaLeases(id, scope, scopeId, expiresAt) VALUES(?, ?, ?, ?)`,
      [id, scope, scopeId, new Date(now.getTime() + LEASE_TTL_MS).toISOString()]);
    out = { ok: true, leaseId: id };
  });
  return out;
}

export async function releaseLease(leaseId) {
  if (!leaseId) return;
  const db = await getAdapter();
  await db.run(`DELETE FROM quotaLeases WHERE id = ?`, [leaseId]);
}

export async function countOpenLeases(scope, scopeId, now = new Date()) {
  const db = await getAdapter();
  const row = await db.get(`SELECT COUNT(*) AS n FROM quotaLeases WHERE scope = ? AND scopeId = ? AND expiresAt > ?`, [scope, scopeId, now.toISOString()]);
  return Number(row?.n || 0);
}

/**
 * Add a finished request to the day, month and total counters of a scope, and report
 * the 80 % / 100 % thresholds it crossed (so a warning goes out once per crossing,
 * whichever instance finished the request).
 * @param {object} limits  `{ dailyTokens, monthlyTokens, totalTokens }` of the scope
 * @returns {Promise<Array<{ limitKey, percent, used, limit }>>}
 */
export async function addUsage(scope, scopeId, { charged, cacheRead }, limits = {}, now = new Date()) {
  const db = await getAdapter();
  const p = periodKeys(now);
  const crossings = [];
  await db.transaction(async () => {
    await db.lock(lockName(scope, scopeId));
    const before = await getTokenCounters(scope, scopeId, now);
    await eachSerial([p.day, p.month, p.total], (period) => db.run(
      `INSERT INTO quotaCounters(scope, scopeId, period, tokens, cacheRead, requests) VALUES(?, ?, ?, ?, ?, 1)
       ON CONFLICT(scope, scopeId, period) DO UPDATE SET
         tokens = quotaCounters.tokens + excluded.tokens,
         cacheRead = quotaCounters.cacheRead + excluded.cacheRead,
         requests = quotaCounters.requests + 1`,
      [scope, scopeId, period, charged, cacheRead]
    ));
    const pairs = [["dailyTokens", "day"], ["monthlyTokens", "month"], ["totalTokens", "total"]];
    for (const [limitKey, bucket] of pairs) {
      const limit = limits[limitKey];
      const percent = crossedThreshold(before[bucket].tokens, before[bucket].tokens + charged, limit);
      if (percent) crossings.push({ limitKey, percent, used: before[bucket].tokens + charged, limit });
    }
  });
  return crossings;
}

/** Everything the dashboard shows about a scope's limits: limit, used, remaining. */
export async function getQuotaStatus(scope, scopeId, limits, now = new Date()) {
  const c = await getTokenCounters(scope, scopeId, now);
  const row = (limit, used) => ({ limit: limit ?? null, used, remaining: limit == null ? null : Math.max(0, limit - used) });
  return {
    dailyTokens: row(limits.dailyTokens, c.day.tokens),
    monthlyTokens: row(limits.monthlyTokens, c.month.tokens),
    totalTokens: row(limits.totalTokens, c.total.tokens),
    cacheReadTokens: { day: c.day.cacheRead, month: c.month.cacheRead, total: c.total.cacheRead },
    requests: { day: c.day.requests, month: c.month.requests, total: c.total.requests },
    rpm: limits.rpm ?? null,
    maxConcurrent: limits.maxConcurrent ?? null,
    openStreams: limits.maxConcurrent != null ? await countOpenLeases(scope, scopeId, now) : null,
  };
}

export { LIMIT_COLUMNS } from "../../quota/limits.js";
