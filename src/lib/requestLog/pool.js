// A fixed number of workers pulling items off a list, each item processed once.
// Resolves when all items are done; the first rejection rejects.
export function runPool(items, limit, fn) {
  const list = Array.from(items);
  let next = 0;
  const worker = () => (next < list.length ? Promise.resolve(fn(list[next++])).then(worker) : undefined);
  return Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker)).then(() => undefined);
}

/** Resolve on the next turn of the event loop, so other requests run between two CPU-heavy steps. */
export const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));
