import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { subscribe } from "../../cluster/events.js";
import { createLogQueue, approxBytes } from "../../requestLog/queue.js";
import { runPool, yieldToEventLoop } from "../../requestLog/pool.js";
import { eachSerial, mapSerial } from "../helpers/serial.js";
import { buildLogRecord } from "../../requestLog/record.js";
import { bodyStoreKind, putBodies, getBodies } from "../../requestLog/bodyStore.js";
import { getQueueLimits, getRetentionDays, shouldScrubValues } from "../../requestLog/config.js";
import { createHash } from "node:crypto";
import { isSensitiveHeader } from "open-sse/utils/redact.js";

const DEFAULT_MAX_RECORDS = 200;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_MAX_JSON_SIZE = 5 * 1024;
const CONFIG_CACHE_TTL_MS = 5000;

let cachedConfig = null;
let cachedConfigTs = 0;

// A settings change on any instance makes the cached config stale at once.
subscribe("settings", () => { cachedConfig = null; cachedConfigTs = 0; });

async function getObservabilityConfig() {
  if (cachedConfig && (Date.now() - cachedConfigTs) < CONFIG_CACHE_TTL_MS) return cachedConfig;
  try {
    const { getSettings } = await import("./settingsRepo.js");
    const settings = await getSettings();
    const envRequestLogs = process.env.ENABLE_REQUEST_LOGS;
    if (envRequestLogs !== undefined) {
      const enabled = envRequestLogs.toLowerCase() === "true";
      cachedConfig = {
        enabled,
        maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
        batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
        flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
        maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
      };
      cachedConfigTs = Date.now();
      return cachedConfig;
    }
    const envFallback = process.env.OBSERVABILITY_ENABLED !== "false";
    const uiFlag = typeof settings.enableObservability === "boolean";
    const enabled = uiFlag
      ? settings.enableObservability
      : envFallback;

    cachedConfig = {
      enabled,
      maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
      batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
      flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
      maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
    };
  } catch {
    cachedConfig = {
      enabled: false,
      maxRecords: DEFAULT_MAX_RECORDS,
      batchSize: DEFAULT_BATCH_SIZE,
      flushIntervalMs: DEFAULT_FLUSH_INTERVAL_MS,
      maxJsonSize: DEFAULT_MAX_JSON_SIZE,
    };
  }
  cachedConfigTs = Date.now();
  return cachedConfig;
}

// ---- request log write path -------------------------------------------------------

// Legacy helper kept for its test: removes (not masks) credential headers.
function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !isSensitiveHeader(k)));
}

export const __test__ = { sanitizeHeaders };

const logObservers = new Set();

/** Observer for metrics: called with (event, n) where event is dropped|written|failed|bodyFailed. */
export function registerRequestLogObserver(fn) {
  logObservers.add(fn);
  return () => logObservers.delete(fn);
}

function emit(event, n = 1) {
  for (const fn of logObservers) {
    try { fn(event, n); } catch { /* observers must not break logging */ }
  }
}

const extraStats = { bodyFailed: 0 };

const KEY_CACHE_TTL_MS = 60_000;
const KEY_CACHE_MAX = 500;
const keyCache = new Map(); // sha256(raw key) -> { info, at }
subscribe("apiKeys", () => keyCache.clear());

// Who the presented key belongs to. Reads the whole row so an `ownerUserId` column
// (added by the users feature) is picked up when it exists and ignored when it does not.
async function resolveKeyInfo(rawKey) {
  if (!rawKey || typeof rawKey !== "string") return null;
  const hash = createHash("sha256").update(rawKey).digest("hex");
  const hit = keyCache.get(hash);
  if (hit && Date.now() - hit.at < KEY_CACHE_TTL_MS) return hit.info;
  let info = null;
  try {
    const db = await getAdapter();
    const row = await db.get(`SELECT * FROM apiKeys WHERE key = ?`, [rawKey]);
    if (row) info = { id: row.id, name: row.name, ownerUserId: row.ownerUserId ?? null, teamId: row.teamId ?? null };
  } catch { /* leave unattributed */ }
  if (keyCache.size >= KEY_CACHE_MAX) keyCache.delete(keyCache.keys().next().value);
  keyCache.set(hash, { info, at: Date.now() });
  return info;
}

function generateDetailId(model) {
  const timestamp = new Date().toISOString();
  const random = Math.random().toString(36).substring(2, 8);
  const modelPart = model ? model.replace(/[^a-zA-Z0-9-]/g, "-") : "unknown";
  return `${timestamp}-${random}-${modelPart}`;
}

const COLUMNS = [
  "id", "timestamp", "provider", "model", "connectionId", "status", "data",
  "apiKeyId", "apiKeyName", "ownerUserId", "requestedModel", "endpoint", "httpStatus",
  "inputTokens", "outputTokens", "cachedTokens", "cacheCreationTokens", "reasoningTokens",
  "latencyMs", "ttftMs", "clientIp", "userAgent", "bodyStore", "bodyKey", "bodyBytes", "teamId",
];
const UPDATE_LIST = COLUMNS.filter((c) => c !== "id").map((c) => `${c} = excluded.${c}`).join(", ");
const UPSERT_SQL = `INSERT INTO requestDetails(${COLUMNS.join(", ")}) VALUES(${COLUMNS.map(() => "?").join(", ")}) ON CONFLICT(id) DO UPDATE SET ${UPDATE_LIST}`;

async function existingBodyKeys(db, ids) {
  if (!ids.length) return new Map();
  const rows = await db.all(`SELECT id, bodyKey FROM requestDetails WHERE bodyKey IS NOT NULL AND id IN (${ids.map(() => "?").join(",")})`, ids);
  return new Map(rows.map((r) => [r.id, r.bodyKey]));
}

async function processBatch(items) {
  const db = await getAdapter();
  const config = await getObservabilityConfig();
  const kind = bodyStoreKind();
  const limits = getQueueLimits();
  const scrub = shouldScrubValues();

  const records = await mapSerial(items, async (item) => {
    if (!item.id) item.id = generateDetailId(item.model);
    if (!item.timestamp) item.timestamp = new Date().toISOString();
    const key = await resolveKeyInfo(item.apiKey);
    const record = buildLogRecord(item, {
      key,
      maxBodyBytes: kind === "s3" ? limits.maxBodyBytes : config.maxJsonSize,
      previewChars: kind === "s3" ? 2000 : 200,
      scrub,
    });
    // Redacting a large prompt is CPU work: let other requests run in between.
    await yieldToEventLoop();
    return record;
  });

  if (kind === "s3") {
    const keys = await existingBodyKeys(db, records.map((r) => r.meta.id));
    await runPool(records, 4, async (rec) => {
      rec.bodyStore = "s3";
      rec.bodyKey = keys.get(rec.meta.id) || null;
      if (rec.meta.interim) return; // bodies of a streamed request arrive with its completion
      try {
        const { key, bytes } = await putBodies({ id: rec.meta.id, timestamp: rec.meta.timestamp, bodies: rec.bodies, existingKey: rec.bodyKey });
        rec.bodyKey = key;
        rec.bodyBytes = bytes;
      } catch (e) {
        extraStats.bodyFailed++;
        emit("bodyFailed");
        rec.meta.bodyError = "store_failed";
        console.error("[requestLog] body store write failed:", e?.message || e);
      }
    });
  }

  await db.transaction(async () => {
    await eachSerial(records, (rec) => {
      const c = rec.columns;
      const inline = kind === "db";
      const data = stringifyJson(inline ? { ...rec.meta, ...rec.bodies } : rec.meta);
      return db.run(UPSERT_SQL, [
        c.id, c.timestamp, c.provider, c.model, c.connectionId, c.status, data,
        c.apiKeyId, c.apiKeyName, c.ownerUserId, c.requestedModel, c.endpoint, c.httpStatus,
        c.inputTokens, c.outputTokens, c.cachedTokens, c.cacheCreationTokens, c.reasoningTokens,
        c.latencyMs, c.ttftMs, c.clientIp, c.userAgent,
        inline ? "db" : "s3", rec.bodyKey || null, rec.bodyBytes ?? null, c.teamId ?? null,
      ]);
    });

    // The old count cap only applies to the plain database store with no retention
    // policy: trimming rows of an object store would orphan their objects.
    if (kind === "db" && getRetentionDays() === 0) {
      const cnt = await db.get(`SELECT COUNT(*) as c FROM requestDetails`);
      if (cnt && cnt.c > config.maxRecords) {
        await db.run(
          `DELETE FROM requestDetails WHERE id IN (SELECT id FROM requestDetails ORDER BY timestamp ASC LIMIT ?)`,
          [cnt.c - config.maxRecords]
        );
      }
    }
  });
  return { written: records.length };
}

const queue = createLogQueue({
  maxItems: () => getQueueLimits().maxItems,
  maxBytes: () => getQueueLimits().maxQueueBytes,
  sizeOf: approxBytes,
  batchSize: () => cachedConfig?.batchSize || DEFAULT_BATCH_SIZE,
  flushIntervalMs: () => cachedConfig?.flushIntervalMs || DEFAULT_FLUSH_INTERVAL_MS,
  process: processBatch,
  onEvent: emit,
});

/** Persist everything queued now (shutdown, tests). */
export function flushRequestLogs() {
  return queue.flush();
}

export function getRequestLogStats() {
  return { ...queue.stats(), bodyFailed: extraStats.bodyFailed, bodyStore: bodyStoreKind(), retentionDays: getRetentionDays() };
}

/**
 * Queue a request for the log. Returns quickly and never throws: when logging is off
 * nothing happens, when the queue is full the record is dropped and counted.
 */
export async function saveRequestDetail(detail) {
  try {
    const config = await getObservabilityConfig();
    if (!config.enabled || !detail) return;
    if (!detail.id) detail.id = generateDetailId(detail.model);
    if (!detail.timestamp) detail.timestamp = new Date().toISOString();
    queue.enqueue(detail.id, detail);
  } catch (e) {
    console.error("[requestDetailsRepo] enqueue failed:", e?.message || e);
  }
}

// ---- read path ---------------------------------------------------------------------

const LIST_COLUMNS = `id, timestamp, provider, model, requestedModel, connectionId, status, httpStatus, endpoint, apiKeyId, apiKeyName, ownerUserId, teamId, inputTokens, outputTokens, cachedTokens, cacheCreationTokens, reasoningTokens, latencyMs, ttftMs, clientIp, userAgent, bodyStore, bodyKey, CASE WHEN inputTokens IS NULL THEN data ELSE NULL END AS legacy`;

const likeEscape = (s) => String(s).replace(/[!%_]/g, (c) => `!${c}`);

// Fields of the original (pre-columns) row format that carry prompts, answers and headers.
const LEGACY_BODY_FIELDS = ["request", "providerRequest", "providerResponse", "response", "requestHeaders", "responseHeaders", "headers", "messages", "input", "output"];

function summaryFromRow(row) {
  if (row.legacy !== null && row.legacy !== undefined) {
    // Rows written before the metadata columns existed keep everything in one JSON blob,
    // prompts and answers included. A list is metadata only, whoever asks: blank every body
    // field (the detail route, with its access check, is the only way to read them).
    const legacy = parseJson(row.legacy, {}) || {};
    for (const field of LEGACY_BODY_FIELDS) {
      if (legacy[field] !== undefined) legacy[field] = { redacted: true };
    }
    return legacy;
  }
  return {
    id: row.id,
    timestamp: row.timestamp,
    provider: row.provider,
    model: row.model,
    requestedModel: row.requestedModel,
    connectionId: row.connectionId,
    status: row.status,
    httpStatus: row.httpStatus,
    endpoint: row.endpoint,
    apiKeyId: row.apiKeyId,
    apiKeyName: row.apiKeyName,
    ownerUserId: row.ownerUserId,
    teamId: row.teamId ?? null,
    clientIp: row.clientIp,
    userAgent: row.userAgent,
    tokens: {
      prompt_tokens: row.inputTokens || 0,
      completion_tokens: row.outputTokens || 0,
      cached_tokens: row.cachedTokens || 0,
      cache_creation_input_tokens: row.cacheCreationTokens || 0,
      reasoning_tokens: row.reasoningTokens || 0,
    },
    latency: { ttft: row.ttftMs || 0, total: row.latencyMs || 0 },
    bodyStore: row.bodyStore || "db",
  };
}

/**
 * Filtered, paged list of log summaries (no bodies).
 * filter: provider, model, connectionId, status, httpStatus, apiKeyId, apiKeyName,
 *   ownerUserId, teamId, endpoint, q (text over metadata), startDate, endDate, page, pageSize,
 *   scope ({ ownerUserId } | { apiKeyIds: [...] } from requestLog/access.js).
 */
// Filters that are one equality: filter name -> column.
const EQUALITY_FILTERS = {
  provider: "provider", connectionId: "connectionId", status: "status", apiKeyId: "apiKeyId",
  apiKeyName: "apiKeyName", ownerUserId: "ownerUserId", endpoint: "endpoint", teamId: "teamId",
};
const SEARCH_COLUMNS = ["id", "provider", "model", "requestedModel", "endpoint", "apiKeyName", "clientIp", "userAgent"];

// The text search: every metadata column, case-insensitive, `%` and `_` taken literally.
function searchCondition(q) {
  const like = `%${likeEscape(String(q).toLowerCase())}%`;
  const tests = SEARCH_COLUMNS.map((c) => `LOWER(${c}) LIKE ? ESCAPE '!'`).join(" OR ");
  return { sql: `(${tests})`, params: SEARCH_COLUMNS.map(() => like) };
}

// " AND <scope condition>" and its parameters for the drop-down queries; nothing without a scope.
function scopeFragment(scope) {
  if (!scope) return { extra: "", params: [] };
  const cond = scopeCondition(scope);
  return { extra: ` AND ${cond.sql}`, params: cond.params };
}

// Who may see which rows: a scope that names nothing matches nothing, never everything.
function scopeCondition({ ownerUserId, apiKeyIds }) {
  const parts = [];
  const params = [];
  if (ownerUserId) { parts.push("ownerUserId = ?"); params.push(ownerUserId); }
  if (Array.isArray(apiKeyIds) && apiKeyIds.length) {
    parts.push(`apiKeyId IN (${apiKeyIds.map(() => "?").join(",")})`);
    params.push(...apiKeyIds);
  }
  return { sql: parts.length ? `(${parts.join(" OR ")})` : "1 = 0", params };
}

// The WHERE conditions of a list request and their parameters.
function filterConditions(filter) {
  const conds = [];
  const params = [];
  const add = (sql, ...values) => { conds.push(sql); params.push(...values); };

  for (const [name, column] of Object.entries(EQUALITY_FILTERS)) {
    if (filter[name]) add(`${column} = ?`, filter[name]);
  }
  if (filter.model) add("(model = ? OR requestedModel = ?)", filter.model, filter.model);
  if (filter.httpStatus) add("httpStatus = ?", Number(filter.httpStatus));
  if (filter.startDate) add("timestamp >= ?", new Date(filter.startDate).toISOString());
  if (filter.endDate) add("timestamp <= ?", new Date(filter.endDate).toISOString());
  for (const extra of [filter.q && searchCondition(filter.q), filter.scope && scopeCondition(filter.scope)].filter(Boolean)) {
    add(extra.sql, ...extra.params);
  }
  return { conds, params };
}

export async function getRequestDetails(filter = {}) {
  const db = await getAdapter();
  const { conds, params } = filterConditions(filter);

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const cntRow = await db.get(`SELECT COUNT(*) as c FROM requestDetails ${where}`, params);
  const totalItems = cntRow ? cntRow.c : 0;

  const page = filter.page || 1;
  const pageSize = filter.pageSize || 50;
  const totalPages = Math.ceil(totalItems / pageSize);
  const offset = (page - 1) * pageSize;

  const rows = await db.all(
    `SELECT ${LIST_COLUMNS} FROM requestDetails ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  const details = rows.map(summaryFromRow);

  return {
    details,
    pagination: { page, pageSize, totalItems, totalPages, hasNext: page < totalPages, hasPrev: page > 1 },
  };
}

export async function getDistinctProviders(scope = null) {
  const db = await getAdapter();
  const { extra, params } = scopeFragment(scope);
  const rows = await db.all(`SELECT DISTINCT provider FROM requestDetails WHERE provider IS NOT NULL${extra} ORDER BY provider ASC`, params);
  return rows.map((r) => r.provider);
}

// Reads the bodies kept in the object store into `detail`; failures are recorded on it, never thrown.
async function attachStoredBodies(detail, row) {
  if (!row.bodyKey) {
    if (!detail.bodyError) detail.bodyPending = true;
    return;
  }
  try {
    const stored = await getBodies(row.bodyKey);
    if (stored) Object.assign(detail, stored);
    else detail.bodyError = "object_missing";
  } catch (e) {
    detail.bodyError = "fetch_failed";
    console.error("[requestLog] body fetch failed:", e?.message || e);
  }
}

/**
 * One log with its bodies. Bodies kept in an object store are fetched now; if that
 * fails the metadata is still returned with `bodyError` set.
 */
export async function getRequestDetailById(id, { bodies = true } = {}) {
  const db = await getAdapter();
  const row = await db.get(`SELECT data, bodyStore, bodyKey, apiKeyId, ownerUserId, teamId FROM requestDetails WHERE id = ?`, [id]);
  const detail = row ? parseJson(row.data, null) : null;
  if (!detail) return null;
  if (row.bodyStore === "s3" && bodies) await attachStoredBodies(detail, row);
  // Ownership as stored, for the access check (the log's own data repeats it).
  detail.apiKeyId = detail.apiKeyId ?? row.apiKeyId ?? null;
  detail.ownerUserId = detail.ownerUserId ?? row.ownerUserId ?? null;
  detail.teamId = detail.teamId ?? row.teamId ?? null;
  return detail;
}

export async function getDistinctApiKeys(scope = null) {
  const db = await getAdapter();
  const { extra, params } = scopeFragment(scope);
  const rows = await db.all(`SELECT DISTINCT apiKeyId, apiKeyName FROM requestDetails WHERE apiKeyId IS NOT NULL${extra} ORDER BY apiKeyName ASC`, params);
  return rows.map((r) => ({ id: r.apiKeyId, name: r.apiKeyName }));
}

export async function getDistinctModels(scope = null) {
  const db = await getAdapter();
  const { extra, params } = scopeFragment(scope);
  const rows = await db.all(`SELECT DISTINCT model FROM requestDetails WHERE model IS NOT NULL${extra} ORDER BY model ASC`, params);
  return rows.map((r) => r.model);
}

const _shutdownHandler = async () => {
  await queue.flush();
};

function ensureShutdownHandler() {
  process.off("beforeExit", _shutdownHandler);
  process.off("SIGINT", _shutdownHandler);
  process.off("SIGTERM", _shutdownHandler);
  process.off("exit", _shutdownHandler);

  process.on("beforeExit", _shutdownHandler);
  process.on("SIGINT", _shutdownHandler);
  process.on("SIGTERM", _shutdownHandler);
  process.on("exit", _shutdownHandler);
}

ensureShutdownHandler();
