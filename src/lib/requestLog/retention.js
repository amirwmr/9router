// Retention for request logs: a leader-only daily job deletes rows older than
// REQUEST_LOG_RETENTION_DAYS together with their stored bodies, in batches.
import { getAdapter } from "../db/driver.js";
import { registerLeaderJob, unregisterLeaderJob } from "../cluster/leader.js";
import { deleteBodies } from "./bodyStore.js";
import { getRetentionBatchSize, getRetentionDays, getRetentionIntervalMs } from "./config.js";

const JOB = "request-log-retention";
const INITIAL_DELAY_MS = 60_000;
const MAX_BATCHES_PER_RUN = 200;

async function pool(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const item = items[i++]; await fn(item); }
  }));
}

/**
 * Delete logs older than `days` (default from the environment). Objects go first;
 * a row whose object could not be deleted stays for the next run, so no object is
 * orphaned and nothing is retried in a loop.
 * @returns {{ rows: number, objects: number, failed: number, batches: number }}
 */
export async function purgeExpiredLogs({ days = getRetentionDays(), now = Date.now(), batchSize = getRetentionBatchSize(), maxBatches = MAX_BATCHES_PER_RUN, removeBody = deleteBodies } = {}) {
  const result = { rows: 0, objects: 0, failed: 0, batches: 0 };
  if (!days || days <= 0) return result;
  const cutoff = new Date(now - days * 86_400_000).toISOString();
  const db = await getAdapter();
  const skipped = new Set();

  while (result.batches < maxBatches) {
    const candidates = await db.all(
      `SELECT id, bodyKey FROM requestDetails WHERE timestamp < ? ORDER BY timestamp ASC LIMIT ?`,
      [cutoff, batchSize + skipped.size]
    );
    const rows = candidates.filter((r) => !skipped.has(r.id)).slice(0, batchSize);
    if (!rows.length) break;
    result.batches++;

    const deletable = [];
    await pool(rows, 8, async (r) => {
      if (!r.bodyKey) { deletable.push(r.id); return; }
      try { await removeBody(r.bodyKey); result.objects++; deletable.push(r.id); } catch (e) {
        result.failed++;
        skipped.add(r.id);
        console.error("[requestLog] retention: object delete failed:", e?.message || e);
      }
    });
    if (deletable.length) {
      await db.run(`DELETE FROM requestDetails WHERE id IN (${deletable.map(() => "?").join(",")})`, deletable);
      result.rows += deletable.length;
    }
    if (rows.length < batchSize) break;
    await new Promise((r) => setImmediate(r));
  }
  return result;
}

let timers = { initial: null, interval: null };

function stopTimers() {
  if (timers.initial) clearTimeout(timers.initial);
  if (timers.interval) clearInterval(timers.interval);
  timers = { initial: null, interval: null };
}

async function runOnce() {
  try {
    const r = await purgeExpiredLogs();
    if (r.rows || r.failed) console.log(`[requestLog] retention: removed ${r.rows} logs, ${r.objects} objects, ${r.failed} failures`);
  } catch (e) {
    console.error("[requestLog] retention run failed:", e?.message || e);
  }
}

/** Register the job; it runs on the elected leader only (on SQLite: this instance). */
export function startRequestLogRetention({ initialDelayMs = INITIAL_DELAY_MS } = {}) {
  if (getRetentionDays() <= 0) return false;
  registerLeaderJob(JOB, {
    start: () => {
      stopTimers();
      timers.initial = setTimeout(runOnce, initialDelayMs);
      timers.interval = setInterval(runOnce, getRetentionIntervalMs());
      timers.initial.unref?.();
      timers.interval.unref?.();
    },
    stop: stopTimers,
  });
  return true;
}

export function stopRequestLogRetention() {
  unregisterLeaderJob(JOB);
  stopTimers();
}
