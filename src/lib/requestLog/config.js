// Request log settings from the environment. Read lazily so tests and operators can
// change them without a module reload.

// The string without leading and trailing `/`, by scanning (a regex with two alternatives backtracks).
function trimSlashes(value) {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "/") start++;
  while (end > start && value[end - 1] === "/") end--;
  return value.slice(start, end);
}

function int(name, def, { min = 0 } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= min ? n : def;
}

function bool(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  return /^(1|true|yes|on)$/i.test(raw);
}

export function getBodyStoreKind() {
  const v = String(process.env.REQUEST_LOG_BODY_STORE || "db").trim().toLowerCase();
  return v === "s3" ? "s3" : "db";
}

/** Days to keep logs; 0 means unlimited (the default, as before). */
export function getRetentionDays() {
  return int("REQUEST_LOG_RETENTION_DAYS", 0);
}

export function getRetentionIntervalMs() {
  return int("REQUEST_LOG_RETENTION_INTERVAL_MS", 24 * 60 * 60 * 1000, { min: 1000 });
}

export function getRetentionBatchSize() {
  return int("REQUEST_LOG_RETENTION_BATCH", 500, { min: 1 });
}

export function getQueueLimits() {
  return {
    maxItems: int("REQUEST_LOG_QUEUE_MAX", 1000, { min: 1 }),
    // Items hold whole request and response bodies: bound the queue by size too, or a slow
    // database or object store with large (image) payloads could hold gigabytes.
    maxQueueBytes: int("REQUEST_LOG_QUEUE_MAX_MB", 64, { min: 1 }) * 1024 * 1024,
    // A single body is cut here before it is stored (S3 mode). In DB mode the
    // observability "max JSON size" setting still applies, as before.
    maxBodyBytes: int("REQUEST_LOG_MAX_BODY_KB", 4096, { min: 1 }) * 1024,
  };
}

export function shouldScrubValues() {
  return bool("REQUEST_LOG_REDACT_VALUES", true);
}

export function getS3Config() {
  const endpoint = process.env.REQUEST_LOG_S3_ENDPOINT || "";
  const region = process.env.REQUEST_LOG_S3_REGION || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1";
  return {
    endpoint,
    bucket: process.env.REQUEST_LOG_S3_BUCKET || "",
    prefix: trimSlashes(String(process.env.REQUEST_LOG_S3_PREFIX || "request-logs")),
    region,
    // Custom endpoints (MinIO, Ceph, Garage) almost always want path-style.
    pathStyle: bool("REQUEST_LOG_S3_PATH_STYLE", Boolean(endpoint)),
    caFile: process.env.REQUEST_LOG_S3_CA_FILE || "",
    timeoutMs: int("REQUEST_LOG_S3_TIMEOUT_MS", 15000, { min: 100 }),
    accessKeyId: process.env.AWS_ACCESS_KEY_ID || "",
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "",
    sessionToken: process.env.AWS_SESSION_TOKEN || "",
  };
}
