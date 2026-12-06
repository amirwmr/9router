// Optional hook for running more than one instance against shared storage: given
// (provider, credentials, lockKey, refreshFn) it decides whether and where refreshFn
// runs (e.g. under a cluster-wide lock after re-reading the stored tokens). The engine
// stays storage-agnostic; the app installs one at startup. With none installed,
// refreshFn runs directly, as before. Kept in its own module so the hook survives
// anything that replaces oauthCredentialManager.js.
//
// Shared through `global`: the app's bundle and the engine may load separate copies.
const holder = (globalThis.__oauthRefreshCoordinator ??= { fn: null });

export function setRefreshCoordinator(coordinator) {
  holder.fn = typeof coordinator === "function" ? coordinator : null;
}

export function getRefreshCoordinator() {
  return holder.fn;
}
