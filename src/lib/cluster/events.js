// Cross-instance event bus on PostgreSQL LISTEN/NOTIFY.
//
// Instances keep a few short-lived in-process caches (pricing, observability
// config, dashboard stats). When one instance changes the underlying data it
// publishes an event and every instance, itself included, reacts locally. Without
// a shared database publish() only reaches this process, which is what a single
// instance needs.
//
//   subscribe("pricing", () => { cache = null; });   // at module load, cheap
//   publish("pricing");                                // after the write committed
//
// Subscribers receive (data, { local }) where `local` is true when this instance
// published it. A `null` data means "the listener connection was re-established and
// events may have been missed": drop the cache.
import { getAdapter } from "../db/driver.js";
import { isSharedDatabase, getEventOrigin } from "./instance.js";

const CHANNEL = "ninerouter_events";

const state = (global.__clusterEvents ??= {
  handlers: new Map(), // type -> Set<fn>
  started: null,
});

function dispatch(type, data, local) {
  for (const fn of state.handlers.get(type) || []) {
    try { fn(data, { local }); } catch (e) { console.warn(`[Events] handler for ${type} failed: ${e.message}`); }
  }
}

export function subscribe(type, fn) {
  let set = state.handlers.get(type);
  if (!set) { set = new Set(); state.handlers.set(type, set); }
  set.add(fn);
  return () => set.delete(fn);
}

/**
 * Start listening for events from other instances. Safe to call repeatedly; does
 * nothing without a shared database. Not called at import time so that building
 * or inspecting the app never opens a connection.
 */
// One function object, so a retried start registers it only once.
function onNotification(payload) {
  if (payload === null) {
    for (const type of state.handlers.keys()) dispatch(type, null, false);
    return;
  }
  let msg;
  try { msg = JSON.parse(payload); } catch { return; }
  if (!msg?.type || msg.from === getEventOrigin()) return; // own events were dispatched at publish time
  dispatch(msg.type, msg.data ?? {}, false);
}

export function startClusterEvents() {
  if (!isSharedDatabase() || state.started) return state.started || Promise.resolve();
  state.started = (async () => {
    const adapter = await getAdapter();
    await adapter.listen(CHANNEL, onNotification);
  })().catch((e) => {
    state.started = null;
    console.warn(`[Events] cannot listen: ${e.message}`);
  });
  return state.started;
}

/** Tell every instance (and this one) that `type` changed. Never throws. */
export async function publish(type, data = {}) {
  dispatch(type, data, true);
  if (!isSharedDatabase()) return;
  try {
    const adapter = await getAdapter();
    await adapter.notify(CHANNEL, JSON.stringify({ type, data, from: getEventOrigin() }));
  } catch (e) {
    console.warn(`[Events] publish ${type} failed: ${e.message}`);
  }
}
