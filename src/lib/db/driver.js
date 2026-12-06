import fs from "node:fs";
import { ensureDirs, DATA_FILE } from "./paths.js";
import { stripNullBytes } from "./helpers/nullBytes.js";
import { wrapSqliteAsync } from "./adapters/asyncSqlite.js";
import { redactDatabaseUrl } from "./redact.js";

// Use global to survive Next.js dev hot-reload (module state resets on reload)
if (!global._dbAdapter) global._dbAdapter = { instance: null, initPromise: null, logged: false };
const state = global._dbAdapter;

// PostgreSQL is opt-in: it is used only when DATABASE_URL is a postgres:// URL.
// There is deliberately no fallback to SQLite when the connection fails, because
// silently starting on an empty local file would split the data in two.
export function getDatabaseUrl() {
  const url = (process.env.DATABASE_URL || "").trim();
  return /^postgres(ql)?:\/\//i.test(url) ? url : null;
}

async function createPostgres(url) {
  const { createPostgresAdapter } = await import("./adapters/postgresAdapter.js");
  return createPostgresAdapter(url);
}

async function tryBunSqlite() {
  // Bun runtime only — built-in, no install needed
  if (!process.versions.bun) return null;
  try {
    const { createBunSqliteAdapter } = await import("./adapters/bunSqliteAdapter.js");
    return await createBunSqliteAdapter(DATA_FILE);
  } catch (e) {
    console.warn(`[DB] bun:sqlite unavailable: ${e.message}`);
    return null;
  }
}

async function tryBetterSqlite() {
  // Skip on Bun — better-sqlite3 native bindings unsupported
  if (process.versions.bun) return null;
  // Skip on Node >= 24: the native addon SIGSEGVs on load there, which is a
  // process-level crash the try/catch below cannot recover from. node:sqlite covers it.
  const [nodeMajor] = process.versions.node.split(".").map(Number);
  if (nodeMajor >= 24) return null;
  try {
    const { createBetterSqliteAdapter } = await import("./adapters/betterSqliteAdapter.js");
    return createBetterSqliteAdapter(DATA_FILE);
  } catch (e) {
    console.warn(`[DB] better-sqlite3 unavailable: ${e.message}`);
    return null;
  }
}

async function tryNodeSqlite() {
  // Built-in since Node 22.5.0 — no install needed. Skip under Bun (no node:sqlite).
  if (process.versions.bun) return null;
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj < 22 || (maj === 22 && min < 5)) return null;
  try {
    const { createNodeSqliteAdapter } = await import("./adapters/nodeSqliteAdapter.js");
    return await createNodeSqliteAdapter(DATA_FILE);
  } catch (e) {
    console.warn(`[DB] node:sqlite unavailable: ${e.message}`);
    return null;
  }
}

async function trySqlJs() {
  try {
    const { createSqlJsAdapter } = await import("./adapters/sqljsAdapter.js");
    return await createSqlJsAdapter(DATA_FILE);
  } catch (e) {
    console.warn(`[DB] sql.js unavailable: ${e.message}`);
    return null;
  }
}

/**
 * Make every bound string NUL-safe, once, for all drivers.
 *
 * SQLite stores TEXT as a NUL-terminated C string, so a bound string with an
 * embedded NUL is rejected by better-sqlite3 ("String contains null byte") and
 * silently truncated by node:sqlite (PostgreSQL rejects it too). Values that carry raw bytes — a model id
 * or endpoint from the request, tool output, a diff — can contain one, and the
 * write then either aborts the flush worker or loses the tail without a
 * trace. Sanitising at the binding boundary covers every driver and every
 * column type with a single rule, instead of one call site at a time.
 *
 * @param {object} adapter
 * @returns {object} adapter with NUL-safe run/get/all
 */
function withNullByteSafeParams(adapter) {
  const clean = (params) => (Array.isArray(params) ? params.map(stripNullBytes) : params);
  return {
    ...adapter,
    run: (sql, params = []) => adapter.run(sql, clean(params)),
    get: (sql, params = []) => adapter.get(sql, clean(params)),
    all: (sql, params = []) => adapter.all(sql, clean(params)),
  };
}

// An existing SQLite install that gets a DATABASE_URL (a PaaS or .env injecting it for
// another service, a copied compose file) would otherwise start on an empty PostgreSQL
// database and look like data loss. Refuse unless the operator says it is intended.
function sqliteFileHasData() {
  try { return fs.statSync(DATA_FILE).size > 0; } catch { return false; }
}

// "Empty" = never initialised, or schema only (a dry run of the migration script creates it).
async function postgresHoldsData(adapter) {
  if (!(await adapter.tableColumns("_meta")).length) return false;
  for (const t of ["settings", "providerConnections", "apiKeys", "usageHistory", "combos", "providerNodes"]) {
    if (!(await adapter.tableColumns(t)).length) continue;
    const row = await adapter.get(`SELECT COUNT(*) AS n FROM ${t}`);
    if (Number(row?.n) > 0) return true;
  }
  return false;
}

async function refuseEmptyPostgresOverSqlite(adapter) {
  if (/^(1|true|yes)$/i.test(process.env.DATABASE_ALLOW_EMPTY || "")) return;
  if (!sqliteFileHasData()) return;
  if (await postgresHoldsData(adapter)) return;
  try { await adapter.close?.(); } catch {}
  throw new Error(
    `[DB] DATABASE_URL points at an empty PostgreSQL database, but ${DATA_FILE} already holds a SQLite database. ` +
    `Starting would hide your existing data. To move it, run: ` +
    `node scripts/migrate-sqlite-to-postgres.mjs --from ${DATA_FILE} (target taken from DATABASE_URL). ` +
    `To start fresh on PostgreSQL anyway, set DATABASE_ALLOW_EMPTY=true; to keep using SQLite, unset DATABASE_URL.`
  );
}

async function initAdapter() {
  ensureDirs();
  const pgUrl = getDatabaseUrl();
  let adapter;
  if (pgUrl) {
    adapter = await createPostgres(pgUrl);
    await refuseEmptyPostgresOverSqlite(adapter);
  } else {
    // Order per runtime:
    //   Bun:  bun:sqlite → sql.js
    //   Node: better-sqlite3 → node:sqlite (≥22.5) → sql.js
    let sync = await tryBunSqlite();
    if (!sync) sync = await tryBetterSqlite();
    if (!sync) sync = await tryNodeSqlite();
    if (!sync) sync = await trySqlJs();
    if (!sync) throw new Error("[DB] No SQLite driver available (bun/better/node/sql.js all failed)");
    adapter = wrapSqliteAsync(sync);
  }

  adapter = withNullByteSafeParams(adapter);

  if (!state.logged) {
    const where = pgUrl ? redactDatabaseUrl(pgUrl) : `file: ${DATA_FILE}`;
    console.log(`[DB] Driver: ${adapter.driver} | ${where}`);
    state.logged = true;
  }

  const { runMigrationOnce } = await import("./migrate.js");
  await runMigrationOnce(adapter);
  return adapter;
}

export async function getAdapter() {
  if (state.instance) return state.instance;
  if (!state.initPromise) {
    state.initPromise = initAdapter().then(
      (a) => { state.instance = a; return a; },
      (e) => {
        // Do not cache a failed start: the next call retries, so a database that was
        // down at boot is picked up as soon as it is back, without a restart.
        state.initPromise = null;
        throw e;
      },
    );
  }
  return state.initPromise;
}

export function getAdapterSync() {
  if (!state.instance) throw new Error("[DB] adapter not initialized — await getAdapter() first");
  return state.instance;
}
