// Bounded in-memory queue that decouples request handling from log persistence.
// A full queue drops the new item and counts it: logging must never grow memory
// without bound, slow a proxied request or break it. An item with the same id as one
// still waiting replaces it (a streamed request is saved twice: started, finished).

/**
 * Rough size in bytes of a request log item (string lengths plus a small overhead per node).
 * Walks the structure instead of serialising it, so it costs no copy of a large body, and
 * stops counting once `cap` is passed.
 */
// The bytes of one node of the structure on its own; its children go to `push`.
function nodeBytes(v, seen, push) {
  if (typeof v === "string") return v.length;
  if (v === null || v === undefined) return 0;
  if (typeof v !== "object") return 8;
  if (seen.has(v)) return 0;
  seen.add(v);
  if (typeof v.byteLength === "number") return v.byteLength;
  if (Array.isArray(v)) { v.forEach((item) => push(item)); return 16; }
  const keys = Object.keys(v);
  keys.forEach((k) => push(v[k]));
  return 16 + keys.reduce((n, k) => n + k.length, 0);
}

export function approxBytes(value, cap = Infinity) {
  const stack = [value];
  const seen = new Set();
  const push = (x) => stack.push(x);
  let total = 0;
  while (stack.length && total <= cap) total += nodeBytes(stack.pop(), seen, push);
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

  // The next batch, removed from the queue.
  function takeBatch() {
    const size = Math.max(1, typeof batchSize === "function" ? batchSize() : batchSize);
    const batch = [];
    for (const [id, item] of pending) {
      batch.push(item);
      pending.delete(id);
      forget(id);
      if (batch.length >= size) break;
    }
    return batch;
  }

  // Write batches one after the other until the queue is empty.
  function drain() {
    if (pending.size === 0) return Promise.resolve();
    const batch = takeBatch();
    stats.batches++;
    return Promise.resolve()
      .then(() => process(batch))
      .then((result) => {
        const written = result?.written ?? batch.length;
        stats.written += written;
        try { onEvent("written", written); } catch { /* ignore */ }
      }, (e) => {
        stats.failed += batch.length;
        try { onEvent("failed", batch.length); } catch { /* ignore */ }
        console.error("[requestLog] batch failed:", e?.message || e);
      })
      .then(drain);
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
