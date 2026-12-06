// Sequential async helpers. The database layer often has to do things one after the other
// (statements of one transaction share a connection, a retry waits for the previous attempt),
// and says so here instead of with an `await` inside a loop.

/** Run `fn(item, index)` for each item, one at a time, in order. Stops at the first rejection. */
export function eachSerial(items, fn) {
  return Array.from(items).reduce((chain, item, index) => chain.then(() => fn(item, index)), Promise.resolve());
}

/** Like `Array.map`, but one call at a time and in order; resolves to the results. */
export function mapSerial(items, fn) {
  const out = [];
  return eachSerial(items, async (item, index) => { out.push(await fn(item, index)); }).then(() => out);
}

/**
 * Call `step()` until it resolves to a truthy value (or `attempts` is used up), one call
 * after the other. Resolves to the last value.
 */
export function untilDone(step, attempts = Infinity, index = 0) {
  return Promise.resolve(step(index)).then((value) => (value || index + 1 >= attempts ? value : untilDone(step, attempts, index + 1)));
}

/** Resolve after `ms` milliseconds. */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Call `fn(item)` for each item in turn and resolve to the first truthy result, without calling it
 * for the rest; resolves to null when every call returned something falsy.
 */
export function firstResult(items, fn) {
  return Array.from(items).reduce((chain, item) => chain.then((found) => found || fn(item)), Promise.resolve(null));
}
