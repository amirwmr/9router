// Bounded in-memory queue that decouples request handling from log persistence.
// A full queue drops the new item and counts it: logging must never grow memory
// without bound, slow a proxied request or break it. An item with the same id as one
// still waiting replaces it (a streamed request is saved twice: started, finished).

/**
 * Rough size in bytes of a request log item (string lengths plus a small overhead per node).
 * Walks the structure instead of serialising it, so it costs no copy of a large body, and
 * stops counting once `cap` is passed.
 */
export function approxBytes(value, cap = Infinity) {
  let total = 0;
  const stack = [value];
  const seen = new Set();
  while (stack.length && total <= cap) {
    const v = stack.pop();
    if (typeof v === "string") { total += v.length; continue; }
    if (v === null || v === undefined) continue;
    if (typeof v === "object") {
      if (seen.has(v)) continue;
      seen.add(v);
      if (typeof v.byteLength === "number") { total += v.byteLength; continue; }
      total += 16;
      if (Array.isArray(v)) { for (const x of v) stack.push(x); } else { for (const k of Object.keys(v)) { total += k.length; stack.push(v[k]); } }
      continue;
    }
    total += 8;
  }
  return total;
}

export function createLogQueue({ maxItems = 1000, maxBytes = Infinity, sizeOf = null, batchSize = 20, flushIntervalMs = 5000, process, onEvent = () => {} }) {
  const pending = new Map(); // id -> item, insertion ordered
  const sizes = new Map();   // id -> approximate bytes of the pending item
  let pendingBytes = 0;
  const byteLimit = () => (typeof maxBytes === "function" ? maxBytes() : maxBytes);
  const sizeFor = (item) => {
    if (!sizeOf) return 0;
    try { return sizeOf(item, byteLimit() + 1); } catch { return 0; }
  };
  const forget = (id) => { pendingBytes -= sizes.get(id) || 0; sizes.delete(id); };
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
    const size = sizeFor(item);
    if (pending.has(id)) {
      // A replacement that would push the queue past its byte limit is dropped; the item
      // already waiting (the started record of a streamed request) stays.
      if (pendingBytes - (sizes.get(id) || 0) + size > byteLimit()) {
        stats.dropped++;
        try { onEvent("dropped"); } catch { /* observers must not break logging */ }
        return "dropped";
      }
      forget(id);
      pending.set(id, item);
      sizes.set(id, size); pendingBytes += size;
      stats.replaced++;
      return "replaced";
    }
    if (pending.size >= limits() || pendingBytes + size > byteLimit()) {
      stats.dropped++;
      try { onEvent("dropped"); } catch { /* observers must not break logging */ }
      return "dropped";
    }
    pending.set(id, item);
    sizes.set(id, size); pendingBytes += size;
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
        forget(id);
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
    stats: () => ({ ...stats, depth: pending.size, bytes: pendingBytes }),
    clear: () => { pending.clear(); sizes.clear(); pendingBytes = 0; if (timer) { clearTimeout(timer); timer = null; } },
  };
}
