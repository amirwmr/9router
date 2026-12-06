// PostgreSQL adapter (node-postgres). Selected by driver.js when DATABASE_URL is a
// postgres:// or postgresql:// URL.
//
// Same async contract as the SQLite wrapper (see asyncSqlite.js). The repositories
// are written in the SQLite dialect; dialect.js translates the handful of
// differences, and this file handles the rest:
//
//  - Identifiers are not quoted, so PostgreSQL folds `providerConnections` to
//    `providerconnections`. Result keys are mapped back to the camelCase names
//    declared in schema.js TABLES, so repo code sees the same rows on both backends.
//  - BIGINT and NUMERIC come back as JS numbers (node-postgres returns strings),
//    so COUNT(*) / SUM(...) behave like SQLite.
//  - A transaction owns one pooled connection. Statements issued inside its
//    callback (also after an `await`) are routed to that connection through
//    AsyncLocalStorage, so repo code needs no client plumbing.
import fs from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import { TABLES } from "../schema.js";
import { translateSql, translateScript } from "../dialect.js";
import { redactDatabaseUrl } from "../redact.js";

const INT8 = 20;
const NUMERIC = 1700;

// lowercase name -> declared camelCase name, derived from the declarative schema so
// a column added to TABLES needs no change here.
const CAMEL_COLUMNS = (() => {
  const map = new Map();
  for (const def of Object.values(TABLES)) {
    for (const col of Object.keys(def.columns)) {
      if (col !== col.toLowerCase()) map.set(col.toLowerCase(), col);
    }
  }
  return map;
})();

function mapRow(row) {
  if (!row) return row;
  const out = {};
  for (const key of Object.keys(row)) out[CAMEL_COLUMNS.get(key) ?? key] = row[key];
  return out;
}

function intFromEnv(name, fallback) {
  const n = parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function buildPoolConfig(url) {
  const config = {
    connectionString: url,
    max: intFromEnv("DATABASE_POOL_MAX", 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: intFromEnv("DATABASE_CONNECT_TIMEOUT_MS", 10_000),
    // Aborts a runaway statement server-side instead of holding a connection forever.
    statement_timeout: intFromEnv("DATABASE_STATEMENT_TIMEOUT_MS", 30_000),
    application_name: process.env.DATABASE_APPLICATION_NAME || "9router",
    types: {
      getTypeParser(oid, format) {
        if (oid === INT8 || oid === NUMERIC) return (v) => Number(v);
        return pg.types.getTypeParser(oid, format);
      },
    },
  };
  // TLS: `sslmode=` in the URL and the standard PGSSLMODE env are handled by
  // node-postgres. PGSSLROOTCERT (a CA bundle file, e.g. a private CA) is added here.
  const rootCert = process.env.PGSSLROOTCERT;
  if (rootCert && !/sslmode=disable/i.test(url) && process.env.PGSSLMODE !== "disable") {
    config.ssl = { ca: fs.readFileSync(rootCert, "utf8"), rejectUnauthorized: true };
  }
  return config;
}

const guarded = new WeakSet();
function guardClient(client) {
  if (guarded.has(client)) return;
  guarded.add(client);
  client.on("error", (e) => console.warn(`[DB] PostgreSQL client error: ${e.message}`));
}

export async function createPostgresAdapter(url) {
  const pool = new pg.Pool(buildPoolConfig(url));
  // An idle client can be dropped by the server (restart, failover). Do not crash.
  pool.on("error", (e) => console.warn(`[DB] idle PostgreSQL client error: ${e.message}`));

  // Fail fast at startup with a clear message instead of on the first request.
  try {
    await pool.query("SELECT 1");
  } catch (e) {
    await pool.end().catch(() => {});
    throw new Error(`cannot connect to ${redactDatabaseUrl(url)}: ${e.message}`);
  }

  const txContext = new AsyncLocalStorage();
  let spCounter = 0;

  const target = () => txContext.getStore()?.client ?? pool;

  async function query(sql, params) {
    const t = translateSql(sql);
    if (t.skip) return { rows: [], rowCount: 0 };
    return target().query({ text: t.text, values: params });
  }

  const adapter = {
    driver: "postgres",
    dialect: "postgres",
    raw: pool,

    async run(sql, params = []) {
      const res = await query(sql, params);
      return { changes: res.rowCount ?? 0 };
    },
    async get(sql, params = []) {
      const res = await query(sql, params);
      return mapRow(res.rows[0]);
    },
    async all(sql, params = []) {
      const res = await query(sql, params);
      return res.rows.map(mapRow);
    },
    async exec(sql) {
      const script = translateScript(sql);
      if (script) await target().query(script);
    },

    async transaction(fn) {
      const parent = txContext.getStore();
      if (parent) {
        // Nested: a savepoint on the same connection, so a failure inside (e.g. one
        // bad row in a bulk import) rolls back only that part.
        const sp = `sp_${++spCounter}`;
        await parent.client.query(`SAVEPOINT ${sp}`);
        try {
          const result = await txContext.run(parent, () => fn());
          await parent.client.query(`RELEASE SAVEPOINT ${sp}`);
          return result;
        } catch (e) {
          try {
            await parent.client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
            await parent.client.query(`RELEASE SAVEPOINT ${sp}`);
          } catch {}
          throw e;
        }
      }
      const client = await pool.connect();
      // A checked-out client is no longer covered by the pool's idle-client handler:
      // a backend killed or a failover between two statements would emit an unhandled
      // 'error' event and crash the process. The failing statement still rejects.
      guardClient(client);
      let broken = false;
      try {
        await client.query("BEGIN");
        const result = await txContext.run({ client }, () => fn());
        await client.query("COMMIT");
        return result;
      } catch (e) {
        try { await client.query("ROLLBACK"); } catch { broken = true; }
        throw e;
      } finally {
        client.release(broken);
      }
    },

    // Serialises read-modify-write sections across connections and instances: a
    // transaction-scoped advisory lock keyed by name, released at COMMIT/ROLLBACK.
    // Must be called inside transaction().
    async lock(name) {
      const store = txContext.getStore();
      if (!store) throw new Error("[DB] lock() must be called inside transaction()");
      await store.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`9router:${name}`]);
    },

    async tableColumns(table) {
      const res = await target().query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`,
        [table.toLowerCase()],
      );
      return res.rows.map((r) => r.column_name);
    },

    async ping() { await pool.query("SELECT 1"); return true; },
    async close() { await pool.end(); },
  };
  return adapter;
}
