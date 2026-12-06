// A tiny in-process event hub for things an administrator may want to hear about
// (a quota running out, a key request, a key about to expire). Producers call emit();
// transports (the notification webhook) subscribe. Nothing here keeps state that
// matters across instances: the producers emit exactly once cluster-wide (they act on
// the database change that causes the event), so every instance can have the same
// listeners.
const listeners = (global.__notifyListeners ??= new Set());

export function onNotify(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Fire and forget: a failing listener never affects the request that caused the event. */
export function emit(event) {
  for (const fn of listeners) {
    try {
      Promise.resolve(fn(event)).catch((e) => console.warn(`[Notify] listener failed: ${e.message}`));
    } catch (e) {
      console.warn(`[Notify] listener failed: ${e.message}`);
    }
  }
}
