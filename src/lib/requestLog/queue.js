// Bounded in-memory queue that decouples request handling from log persistence.
// A full queue drops the new item and counts it: logging must never grow memory
// without bound, slow a proxied request or break it. An item with the same id as one
// still waiting replaces it (a streamed request is saved twice: started, finished).

export function createLogQueue({ maxItems = 1000, batchSize = 20, flushIntervalMs = 5000, process, onEvent = () => {} }) {
  const pending = new Map(); // id -> item, insertion ordered
  const stats = { enqueued: 0, replaced: 0, dropped: 0, written: 0, failed: 0, batches: 0 };
  let timer = null;
  let flushing = null;

  function limits() {
    return typeof maxItems === "function" ? maxItems() : maxItems;
  }

  function schedule() {
    const size = typeof batchSize === "function" ? batchSize() : batchSize;
    if (pending.size >= size) {
      if (timer) { clearTimeout(timer); timer = null; }
      flush().catch(() => {});
    } else if (!timer) {
      const wait = typeof flushIntervalMs === "function" ? flushIntervalMs() : flushIntervalMs;
      timer = setTimeout(() => { timer = null; flush().catch(() => {}); }, wait);
      timer.unref?.();
    }
  }

  function enqueue(id, item) {
    if (pending.has(id)) {
      pending.set(id, item);
      stats.replaced++;
      return "replaced";
    }
    if (pending.size >= limits()) {
      stats.dropped++;
      try { onEvent("dropped"); } catch { /* observers must not break logging */ }
      return "dropped";
    }
    pending.set(id, item);
    stats.enqueued++;
    schedule();
    return "queued";
  }

  async function drain() {
    const size = Math.max(1, typeof batchSize === "function" ? batchSize() : batchSize);
    while (pending.size > 0) {
      const batch = [];
      for (const [id, item] of pending) {
        batch.push(item);
        pending.delete(id);
        if (batch.length >= size) break;
      }
      stats.batches++;
      try {
        const result = await process(batch);
        const written = result?.written ?? batch.length;
        stats.written += written;
        try { onEvent("written", written); } catch { /* ignore */ }
      } catch (e) {
        stats.failed += batch.length;
        try { onEvent("failed", batch.length); } catch { /* ignore */ }
        console.error("[requestLog] batch failed:", e?.message || e);
      }
    }
  }

  /** Persist everything queued; concurrent callers share one run. */
  function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!flushing) flushing = drain().finally(() => { flushing = null; if (pending.size) schedule(); });
    return flushing;
  }

  return {
    enqueue,
    flush,
    depth: () => pending.size,
    stats: () => ({ ...stats, depth: pending.size }),
    clear: () => { pending.clear(); if (timer) { clearTimeout(timer); timer = null; } },
  };
}
