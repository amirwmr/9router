// Small string/number helpers shared by routes and libraries.

/** The string without trailing `/` characters. A scan, not a regex: no backtracking on long input. */
export function trimTrailingSlashes(value) {
  const s = String(value ?? "");
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
}

/** `?days=` query value as a whole number of days between 0 and `max` (default 30 when missing or not a number). */
export function parseDays(value, { fallback = 30, max = 365 } = {}) {
  const n = Number.parseInt(value || String(fallback), 10) || fallback;
  return Math.min(Math.max(n, 0), max);
}
