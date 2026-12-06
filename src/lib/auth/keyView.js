// A key string is a credential. The person it belongs to sees it once (when it is created,
// rotated or claimed); after that lists show a masked form. Administrators see keys as before.
export function maskKeyString(key) {
  const s = String(key || "");
  return s.length > 14 ? `${s.slice(0, 7)}…${s.slice(-4)}` : "…";
}

export function keyForCaller(key, scope) {
  if (!scope || !key) return key;
  return { ...key, key: maskKeyString(key.key), masked: true };
}
