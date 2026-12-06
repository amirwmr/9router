// Secret redaction for anything that is persisted or shown as a request log.
// Pure functions, no I/O, safe to import from the engine and from the app.

export const REDACTED = "[REDACTED]";

// Header names (lowercase) that are always removed, plus any name containing one of
// the fragments below (x-goog-api-key, anthropic-api-key, x-amz-security-token, ...).
const HEADER_EXACT = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);
const HEADER_FRAGMENTS = ["api-key", "apikey", "token", "secret", "password", "credential", "session", "signature"];

// Object keys (normalised: lowercase, no - or _) whose value is a credential.
const KEY_EXACT = new Set([
  "authorization", "proxyauthorization", "cookie", "setcookie", "password", "passwd",
  "apikey", "xapikey", "accesstoken", "refreshtoken", "idtoken", "clientsecret",
  "secret", "secretkey", "secretaccesskey", "accesskeyid", "sessiontoken", "privatekey",
  "credentials", "bearer",
]);

// Values that look like credentials, wherever they appear in free text.
const VALUE_PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, `Bearer ${REDACTED}`],
  [/\bsk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
];

// A structured value under these keys is a credential as a whole. Under other sensitive
// names (a tool schema property called "password") objects are walked, not replaced.
const WHOLE_VALUE_KEYS = new Set(["authorization", "proxyauthorization", "cookie", "setcookie", "credentials"]);

const MAX_SCAN_CHARS = 2_000_000; // longer strings are scanned in their head only
const MAX_DEPTH = 40;

function normaliseKey(key) {
  return String(key).toLowerCase().replace(/[-_\s]/g, "");
}

export function isSensitiveHeader(name) {
  const n = String(name).toLowerCase();
  if (HEADER_EXACT.has(n)) return true;
  return HEADER_FRAGMENTS.some((f) => n.includes(f));
}

function isSensitiveKey(key) {
  const n = normaliseKey(key);
  if (KEY_EXACT.has(n)) return true;
  // keep "max_tokens", "input_tokens", "tokens" (usage counts); drop anything token-like
  // that names a credential.
  return /(?:^|[a-z])(?:apikey|secret|password|passwd)$/.test(n) || /(?:access|refresh|id|session|auth|bearer)token$/.test(n);
}

function scan(text) {
  let out = text;
  for (const [re, replacement] of VALUE_PATTERNS) out = out.replace(re, replacement);
  return out;
}

// Long strings (a 10 MB prompt) are scanned in pieces so the cost stays bounded per call, but
// every piece is scanned: a key at the end of a long body must not survive. Pieces are cut at
// whitespace or punctuation (a credential contains none), so no key is split across two.
export function redactString(value) {
  if (typeof value !== "string" || value.length === 0) return value;
  if (value.length <= MAX_SCAN_CHARS) return scan(value);
  const parts = [];
  let start = 0;
  while (start < value.length) {
    let end = Math.min(start + MAX_SCAN_CHARS, value.length);
    if (end < value.length) {
      const window = value.slice(Math.max(start, end - 4096), end);
      const cut = window.search(/[\s"',;:(){}[\]<>](?=[^\s"',;:(){}[\]<>]*$)/);
      if (cut >= 0) end = Math.max(start, end - 4096) + cut + 1;
    }
    parts.push(scan(value.slice(start, end)));
    start = end;
  }
  return parts.join("");
}

// Query parameters that carry a credential (Gemini `?key=`, OAuth `access_token`, ...).
const SENSITIVE_QUERY = /^(key|api[-_]?key|apikey|access[-_]?token|token|auth|signature|sig|secret|password|client[-_]?secret|x-goog-api-key)$/i;

/** A URL with credential-carrying query values replaced, for logs and files. Never throws. */
export function redactUrl(url) {
  if (typeof url !== "string" || !url) return url;
  try {
    const u = new URL(url);
    if (u.username || u.password) { u.username = ""; u.password = ""; }
    const params = new URLSearchParams();
    for (const [name, v] of u.searchParams) params.append(name, SENSITIVE_QUERY.test(name) ? REDACTED : redactString(v));
    u.search = params.toString();
    return u.toString();
  } catch {
    return redactString(url);
  }
}

/** Headers as a plain object (Headers, Map-like entries or object) with secrets replaced. */
export function redactHeaders(headers) {
  if (!headers) return {};
  let entries;
  if (typeof headers.entries === "function" && !Array.isArray(headers)) entries = [...headers.entries()];
  else entries = Object.entries(headers);
  const out = {};
  for (const [name, value] of entries) {
    const text = Array.isArray(value) ? value.join(", ") : String(value);
    out[name] = isSensitiveHeader(name) ? REDACTED : redactString(text);
  }
  return out;
}

/**
 * Deep copy with credential-named keys replaced and credential-looking strings
 * scrubbed. Cycles and absurd depth are cut. Never throws.
 */
// Is `x`, stored under the key `k`, a credential that is replaced as a whole?
function isCredentialValue(k, x) {
  if (!isSensitiveKey(k) || x === null || x === undefined || x === "") return false;
  return typeof x !== "object" || WHOLE_VALUE_KEYS.has(normaliseKey(k));
}

export function redactDeep(value, { scanStrings = true } = {}) {
  const seen = new WeakSet();

  // One member of an object: headers, URLs and credentials are special, the rest is walked.
  const member = (k, x, depth) => {
    const lower = k.toLowerCase();
    if (lower === "headers" && x && typeof x === "object") return redactHeaders(x);
    if (lower === "url" && typeof x === "string") return redactUrl(x);
    return isCredentialValue(k, x) ? REDACTED : walk(x, depth + 1);
  };

  const walkObject = (v, depth) => {
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v instanceof Date) return v.toISOString();
    if (typeof v.toJSON === "function") return walk(v.toJSON(), depth + 1);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, member(k, x, depth)]));
  };

  const walk = (v, depth) => {
    if (typeof v === "string") return scanStrings ? redactString(v) : v;
    if (v === null || typeof v !== "object") return v;
    if (depth > MAX_DEPTH) return "[TOO_DEEP]";
    if (seen.has(v)) return "[CIRCULAR]";
    seen.add(v);
    try {
      return walkObject(v, depth);
    } finally {
      seen.delete(v);
    }
  };
  try {
    return walk(value, 0);
  } catch {
    return REDACTED;
  }
}
