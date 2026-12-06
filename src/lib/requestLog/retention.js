// Retention for request logs: a leader-only daily job deletes rows older than
// REQUEST_LOG_RETENTION_DAYS together with their stored bodies, in batches.
import { getAdapter } from "../db/driver.js";
import { registerLeaderJob, unregisterLeaderJob } from "../cluster/leader.js";
import { deleteBodies } from "./bodyStore.js";
import { runPool, yieldToEventLoop } from "./pool.js";
import { untilDone } from "../db/helpers/serial.js";
import { getBodyStoreKind, getRetentionBatchSize, getRetentionDays, getRetentionIntervalMs, getS3Config } from "./config.js";

const JOB = "request-log-retention";
const INITIAL_DELAY_MS = 60_000;
const MAX_BATCHES_PER_RUN = 200;

/**
 * Delete logs older than `days` (default from the environment). Objects go first;
 * a row whose object could not be deleted stays for the next run, so no object is
 * orphaned and nothing is retried in a loop.
 * When the object store is not configured at all (the deployment went back to the `db`
 * store, or the bucket setting was removed) the objects cannot be reached: those rows are
 * deleted anyway, so the retention period is honoured for the database, and counted as
 * `orphaned` so the operator knows objects are left behind. When the store is configured
 * but a delete fails (e.g. the key lacks DeleteObject), the row stays and one summary
 * warning is logged per run, not one line per row.
 * @returns {{ rows: number, objects: number, failed: number, orphaned: number, batches: number }}
 */
export async function purgeExpiredLogs({ days = getRetentionDays(), now = Date.now(), batchSize = getRetentionBatchSize(), maxBatches = MAX_BATCHES_PER_RUN, removeBody = deleteBodies, storeReachable = getBodyStoreKind() === "s3" && !!getS3Config().bucket } = {}) {
  const result = { rows: 0, objects: 0, failed: 0, orphaned: 0, batches: 0 };
  const failures = { skipped: new Set(), firstError: null };
  if (!days || days <= 0) return result;
  const cutoff = new Date(now - days * 86_400_000).toISOString();
  const db = await getAdapter();

  // Rows whose objects are gone (or unreachable by design), so the rows may go too.
  const objectsGone = (rows) => {
    const deletable = [];
    return runPool(rows, 8, async (r) => {
      if (!r.bodyKey) { deletable.push(r.id); return; }
      if (!storeReachable) { result.orphaned++; deletable.push(r.id); return; }
      try { await removeBody(r.bodyKey); result.objects++; deletable.push(r.id); } catch (e) {
        result.failed++;
        failures.skipped.add(r.id);
        failures.firstError ??= e;
      }
    }).then(() => deletable);
  };

  // One batch; true when there is nothing more to do now.
  const purgeBatch = async () => {
    if (result.batches >= maxBatches) return true;
    const candidates = await db.all(
      `SELECT id, bodyKey FROM requestDetails WHERE timestamp < ? ORDER BY timestamp ASC LIMIT ?`,
      [cutoff, batchSize + failures.skipped.size]
    );
    const rows = candidates.filter((r) => !failures.skipped.has(r.id)).slice(0, batchSize);
    if (!rows.length) return true;
    result.batches++;

    const deletable = await objectsGone(rows);
    if (deletable.length) {
      await db.run(`DELETE FROM requestDetails WHERE id IN (${deletable.map(() => "?").join(",")})`, deletable);
      result.rows += deletable.length;
    }
    if (rows.length < batchSize) return true;
    await yieldToEventLoop();
    return false;
  };

  await untilDone(purgeBatch);
  if (result.failed) console.error(`[requestLog] retention: ${result.failed} object deletes failed, their rows are kept (first error: ${failures.firstError?.message || failures.firstError}). Check that the S3 key may DeleteObject.`);
  if (result.orphaned) console.warn(`[requestLog] retention: removed ${result.orphaned} log rows whose body objects could not be reached (object store not configured); delete those objects by hand.`);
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
    if (r.rows || r.failed || r.orphaned) console.log(`[requestLog] retention: removed ${r.rows} logs, ${r.objects} objects, ${r.failed} failures`);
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
