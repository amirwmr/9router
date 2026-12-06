import fs from "node:fs";
import path from "node:path";
import { LEGACY_FILES, DB_DIR } from "./paths.js";
import { TABLES, buildCreateTableSql, SCHEMA_VERSION } from "./schema.js";
import { MIGRATIONS, latestVersion } from "./migrations/index.js";
import { readMeta, writeMeta } from "./helpers/metaStore.js";
import { upsertSql } from "./helpers/upsert.js";
import { eachSerial } from "./helpers/serial.js";
import { makeBackupDir, backupFile, backupDbLite, pruneOldBackups } from "./backup.js";
import { getAppVersion } from "./version.js";
import { stringifyJson } from "./helpers/jsonCol.js";

const KV_UPSERT = upsertSql("kv", ["scope", "key", "value"]);

// Marker file: prevents re-importing legacy JSON when user wipes data.sqlite.
const MIGRATED_MARKER = path.join(DB_DIR, ".migrated-from-json");

// Track per-adapter so reusing same adapter skips re-run, but new adapter (after reset) re-runs.
const _migratedAdapters = new WeakSet();

// Thrown when row-count assertion fails. Outer transaction rolls back,
// legacy db.json kept intact, marker not written → next boot retries.
export class MigrationAborted extends Error {
  constructor(message, droppedRows) {
    super(message);
    this.name = "MigrationAborted";
    this.droppedRows = droppedRows;
  }
}

// Insert rows one-by-one, collect failures, then assert COUNT(*) matches input length.
async function importWithAssertion(adapter, tableName, rows, insertFn, rowMeta) {
  const dropped = [];
  // Each row in its own savepoint: on PostgreSQL a failed statement would
  // otherwise abort the whole surrounding transaction.
  await eachSerial(rows, (row) => adapter.transaction(() => insertFn(row))
    .catch((err) => { dropped.push({ ...rowMeta(row), reason: err.message }); }));
  const inserted = (await adapter.get(`SELECT COUNT(*) as c FROM ${tableName}`))?.c ?? 0;
  if (inserted !== rows.length) {
    console.warn(`[DB][migrate] ${tableName} row-count mismatch: expected ${rows.length}, got ${inserted}. Dropped:`, dropped);
    throw new MigrationAborted(`${tableName} row-count mismatch: expected ${rows.length}, got ${inserted}`, dropped);
  }
}

function readJsonSafe(file) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, "utf-8")); } catch { return null; }
}

async function isFreshDb(adapter) {
  // Table _meta may not exist yet on truly fresh DB
  try {
    const row = await adapter.get(`SELECT COUNT(*) as c FROM _meta`);
    return !row || row.c === 0;
  } catch {
    return true;
  }
}

// ─── Versioned migrations runner (skip-version safe) ─────────────────────
async function runVersionedMigrations(adapter) {
  // Bootstrap _meta first so we can read schemaVersion
  await adapter.exec(buildCreateTableSql("_meta", TABLES._meta));

  const current = Number.parseInt(await readMeta(adapter, "schemaVersion", "0"), 10) || 0;
  const target = latestVersion();
  if (current >= target) return { applied: 0, from: current, to: current };

  const pending = MIGRATIONS.filter((m) => m.version > current);
  await eachSerial(pending, async (m) => {
    await adapter.transaction(async () => {
      await m.up(adapter);
      await writeMeta(adapter, "schemaVersion", m.version);
    });
    console.log(`[DB][migrate] applied #${m.version} ${m.name}`);
  });
  return { applied: pending.length, from: current, to: pending.length ? pending.at(-1).version : current };
}

// ─── Auto-sync (additive only): add missing tables/columns/indexes ───────
// SQLite ADD COLUMN cannot carry PRIMARY KEY / UNIQUE: those only exist at create time.
function columnDefForAdd(colDef) {
  return colDef
    .replace(/PRIMARY KEY( AUTOINCREMENT)?/i, "")
    .replace(/UNIQUE/i, "")
    .trim();
}

async function addColumn(adapter, tableName, colName, colDef) {
  try {
    await adapter.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${columnDefForAdd(colDef)}`);
    console.log(`[DB][sync] +column ${tableName}.${colName}`);
  } catch (e) {
    console.warn(`[DB][sync] add column ${tableName}.${colName} failed: ${e.message}`);
  }
}

async function syncTable(adapter, tableName, def) {
  // Create table if absent
  await adapter.exec(buildCreateTableSql(tableName, def));

  // Identifier case is not significant (PostgreSQL folds it), so compare lowercase.
  const existingNames = new Set((await adapter.tableColumns(tableName)).map((n) => n.toLowerCase()));
  const missing = Object.entries(def.columns).filter(([colName]) => !existingNames.has(colName.toLowerCase()));
  await eachSerial(missing, ([colName, colDef]) => addColumn(adapter, tableName, colName, colDef));

  // Indexes (idempotent)
  await eachSerial(def.indexes || [], (idx) => adapter.exec(idx).catch(() => {}));
}

async function syncSchemaFromTables(adapter) {
  await eachSerial(Object.entries(TABLES), ([tableName, def]) => syncTable(adapter, tableName, def));
}

// ─── Legacy JSON import (one-time) ───────────────────────────────────────
async function importLegacyMain(adapter, data) {
  if (!data || typeof data !== "object") return;

  if (data.settings) {
    await adapter.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(data.settings)]);
  }

  await importWithAssertion(adapter, "providerConnections", data.providerConnections || [], async (c) => {
    const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
    await adapter.run(
      upsertSql("providerConnections", ["id", "provider", "authType", "name", "email", "priority", "isActive", "data", "createdAt", "updatedAt"]),
      [id, provider, authType || "oauth", name || null, email || null, priority || null, isActive === false ? 0 : 1, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
    );
  }, (c) => ({ id: c.id ?? null, provider: c.provider ?? null, name: c.name ?? null }));

  await importWithAssertion(adapter, "providerNodes", data.providerNodes || [], async (n) => {
    const { id, type, name, createdAt, updatedAt, ...rest } = n;
    await adapter.run(
      upsertSql("providerNodes", ["id", "type", "name", "data", "createdAt", "updatedAt"]),
      [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
    );
  }, (n) => ({ id: n.id ?? null, type: n.type ?? null, name: n.name ?? null }));

  await importWithAssertion(adapter, "proxyPools", data.proxyPools || [], async (p) => {
    const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
    await adapter.run(
      upsertSql("proxyPools", ["id", "isActive", "testStatus", "data", "createdAt", "updatedAt"]),
      [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
    );
  }, (p) => ({ id: p.id ?? null }));

  await importWithAssertion(adapter, "apiKeys", data.apiKeys || [], async (k) => {
    await adapter.run(
      upsertSql("apiKeys", ["id", "key", "name", "machineId", "isActive", "createdAt"]),
      [k.id, k.key, k.name || null, k.machineId || null, k.isActive === false ? 0 : 1, k.createdAt || new Date().toISOString()]
    );
  }, (k) => ({ id: k.id ?? null, name: k.name ?? null }));

  await importWithAssertion(adapter, "combos", data.combos || [], async (c) => {
    await adapter.run(
      upsertSql("combos", ["id", "name", "kind", "models", "createdAt", "updatedAt"]),
      [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
    );
  }, (c) => ({ id: c.id ?? null, name: c.name ?? null }));

  const kvRows = [
    ...Object.entries(data.modelAliases || {}).map(([alias, model]) => ["modelAliases", alias, model]),
    ...(data.customModels || []).map((m) => ["customModels", `${m.providerAlias}|${m.id}|${m.type || "llm"}`, m]),
    ...Object.entries(data.mitmAlias || {}).map(([tool, mappings]) => ["mitmAlias", tool, mappings || {}]),
    ...Object.entries(data.pricing || {}).map(([provider, models]) => ["pricing", provider, models || {}]),
  ];
  await eachSerial(kvRows, ([scope, key, value]) => adapter.run(KV_UPSERT, [scope, key, stringifyJson(value)]));
}

async function importLegacyUsage(adapter, data) {
  if (!data || typeof data !== "object") return;
  await eachSerial(data.history || [], (e) => {
    const t = e.tokens || {};
    return adapter.run(
      `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        e.timestamp || new Date().toISOString(),
        e.provider || null, e.model || null, e.connectionId || null, e.apiKey || null, e.endpoint || null,
        t.prompt_tokens || t.input_tokens || 0,
        t.completion_tokens || t.output_tokens || 0,
        e.cost || 0,
        e.status || "ok",
        stringifyJson(t),
        stringifyJson({}),
      ]
    );
  });
  await eachSerial(Object.entries(data.dailySummary || {}), ([dateKey, day]) =>
    adapter.run(upsertSql("usageDaily", ["dateKey", "data"]), [dateKey, stringifyJson(day)]));
  if (typeof data.totalRequestsLifetime === "number") {
    await writeMeta(adapter, "totalRequestsLifetime", data.totalRequestsLifetime);
  }
}

async function importLegacyDisabled(adapter, data) {
  if (!data || typeof data.disabled !== "object") return;
  await eachSerial(Object.entries(data.disabled), ([provider, ids]) =>
    adapter.run(KV_UPSERT, ["disabledModels", provider, stringifyJson(ids || [])]));
}

async function importLegacyDetails(adapter, data) {
  if (!data || !Array.isArray(data.records)) return;
  await eachSerial(data.records, (r) => adapter.run(
    upsertSql("requestDetails", ["id", "timestamp", "provider", "model", "connectionId", "status", "data"]),
    [r.id, r.timestamp || new Date().toISOString(), r.provider || null, r.model || null, r.connectionId || null, r.status || null, stringifyJson(r)]
  ));
}

// ─── Main entry ──────────────────────────────────────────────────────────
// With several instances starting together on one PostgreSQL, the schema work
// below (CREATE TABLE, ALTER TABLE, version stamping, one-time JSON import) must
// run in one place at a time. The first instance does the work; the others wait,
// then find the schema current and fall through.
export async function runMigrationOnce(adapter) {
  if (_migratedAdapters.has(adapter)) return;
  _migratedAdapters.add(adapter);
  if (typeof adapter.withAdvisoryLock === "function") {
    return adapter.withAdvisoryLock("schema-migration", () => migrate(adapter), { timeoutMs: 120_000 });
  }
  return migrate(adapter);
}

async function migrate(adapter) {

  // Capture freshness BEFORE migrations stamp _meta (otherwise we'd misclassify
  // a brand-new DB as non-fresh once schemaVersion is written).
  const fresh = await isFreshDb(adapter);

  // Prune stale backups every boot so old oversized backups shrink to KEEP.
  pruneOldBackups();

  // Bootstrap _meta so we can read the stored backup schema version below
  // (runVersionedMigrations also ensures this, but we need it earlier here).
  await adapter.exec(buildCreateTableSql("_meta", TABLES._meta));

  // Detect a pending schema change via the central SCHEMA_VERSION const.
  // A lightweight backup is taken BEFORE any schema mutation below.
  const storedSchemaVer = Number.parseInt(await readMeta(adapter, "backupSchemaVersion", "0"), 10) || 0;
  const schemaChanging = !fresh && storedSchemaVer < SCHEMA_VERSION;
  if (schemaChanging && adapter.dialect !== "sqlite") {
    // File backups copy a SQLite file. On a database server, backups (pg_dump,
    // PITR, snapshots) are the operator's job, so there is nothing to do here.
    console.log(`[DB][migrate] schema ${storedSchemaVer} → ${SCHEMA_VERSION}: file backup skipped on ${adapter.dialect} (use the database's own backups)`);
  } else if (schemaChanging) {
    try {
      const backupDir = makeBackupDir(`schema-${storedSchemaVer}-to-${SCHEMA_VERSION}`);
      await backupDbLite(adapter, backupDir);
      pruneOldBackups();
      console.log(`[DB][migrate] pre-schema backup ${storedSchemaVer} → ${SCHEMA_VERSION}: ${backupDir}`);
    } catch (e) {
      console.warn(`[DB][migrate] pre-schema backup failed (continuing): ${e.message}`);
    }
  }

  // 1. Always run versioned migrations chain (skip-version safe)
  await runVersionedMigrations(adapter);

  // 2. Additive sync (auto add missing columns/indexes declared in TABLES)
  await syncSchemaFromTables(adapter);

  // Stamp the schema version we just reached so future boots skip re-backup.
  await writeMeta(adapter, "backupSchemaVersion", SCHEMA_VERSION);

  // 3. One-time legacy JSON import (only if DB was fresh on entry)
  const alreadyImported = fs.existsSync(MIGRATED_MARKER);
  const legacyMain = readJsonSafe(LEGACY_FILES.main);
  const legacyUsage = readJsonSafe(LEGACY_FILES.usage);
  const legacyDisabled = readJsonSafe(LEGACY_FILES.disabled);
  const legacyDetails = readJsonSafe(LEGACY_FILES.details);
  const hasLegacy = !!(legacyMain || legacyUsage || legacyDisabled || legacyDetails);

  if (fresh && hasLegacy && !alreadyImported) {
    const t0 = Date.now();
    const backupDir = makeBackupDir("migrate-from-json");
    for (const f of Object.values(LEGACY_FILES)) backupFile(f, backupDir);

    try {
      await adapter.transaction(async () => {
        await importLegacyMain(adapter, legacyMain);
        await importLegacyUsage(adapter, legacyUsage);
        await importLegacyDisabled(adapter, legacyDisabled);
        await importLegacyDetails(adapter, legacyDetails);
        await writeMeta(adapter, "appVersion", getAppVersion());
        await writeMeta(adapter, "backupSchemaVersion", SCHEMA_VERSION);
        await writeMeta(adapter, "migratedAt", new Date().toISOString());
      });
    } catch (err) {
      if (err instanceof MigrationAborted) {
        console.error(`[DB][migrate] aborted: ${err.message} | legacy JSON kept | backup: ${backupDir}`);
        return;
      }
      throw err;
    }

    try { fs.writeFileSync(MIGRATED_MARKER, new Date().toISOString()); } catch {}
    pruneOldBackups();
    console.log(`[DB][migrate] JSON → SQLite in ${Date.now() - t0}ms | legacy JSON kept at DATA_DIR | backup: ${backupDir}`);
    return;
  }

  // Track app version for informational purposes only. App version bumps no
  // longer trigger a DB backup — only real schema changes (SCHEMA_VERSION) do.
  const newVer = getAppVersion();
  const oldVer = await readMeta(adapter, "appVersion", null);
  if (oldVer !== newVer) await writeMeta(adapter, "appVersion", newVer);
}
