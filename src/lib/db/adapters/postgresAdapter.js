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
import { eachSerial, untilDone, sleep } from "../helpers/serial.js";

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
  const n = Number.parseInt(process.env[name] || "", 10);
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
        if (oid === INT8 || oid === NUMERIC) return Number;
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

const CHANNEL_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const LISTEN_BACKOFF_MAX_MS = 5000;

export class LockTimeoutError extends Error {
  constructor(name, timeoutMs) {
    super(`timed out after ${timeoutMs}ms waiting for lock "${name}"`);
    this.name = "LockTimeoutError";
    this.lockName = name;
  }
}

export async function createPostgresAdapter(url) {
  const poolConfig = buildPoolConfig(url);
  const pool = new pg.Pool(poolConfig);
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

  // One dedicated connection carries every LISTEN of this process and reconnects by
  // itself with a capped backoff.
  const listeners = new Map(); // channel -> Set<handler>
  let listenClient = null;
  let listenConnecting = null;
  let listenerBackoff = 250;
  let closing = false;

  function fanOut(channel, payload) {
    for (const fn of listeners.get(channel) || []) {
      try { fn(payload); } catch (e) { console.warn(`[DB] listener for ${channel} failed: ${e.message}`); }
    }
  }

  // Self-rescheduling: every failed attempt (server still down, auth error) plans the
  // next one, so the listener comes back whenever the database does.
  let reconnectTimer = null;
  function scheduleReconnect() {
    if (closing || reconnectTimer || listenClient) return;
    const delay = listenerBackoff;
    listenerBackoff = Math.min(listenerBackoff * 2, LISTEN_BACKOFF_MAX_MS);
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (closing || listenClient) return;
      try {
        await ensureListener();
        // Notifications sent while we were deaf are gone: tell every subscriber.
        for (const ch of listeners.keys()) fanOut(ch, null);
      } catch {
        scheduleReconnect();
      }
    }, delay);
    reconnectTimer.unref?.();
  }

  function ensureListener() {
    if (listenClient) return Promise.resolve();
    if (!listenConnecting) {
      listenConnecting = (async () => {
        const c = new pg.Client({ ...poolConfig, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
        const drop = () => {
          if (listenClient !== c) return;
          listenClient = null;
          scheduleReconnect();
        };
        c.on("notification", (m) => fanOut(m.channel, m.payload ?? ""));
        c.on("error", drop);
        c.on("end", drop);
        try {
          await c.connect();
          await eachSerial([...listeners.keys()], (ch) => c.query(`LISTEN ${ch}`));
        } catch (e) {
          c.end().catch(() => {});
          throw e;
        }
        listenClient = c;
        listenerBackoff = 250;
      })().finally(() => { listenConnecting = null; });
    }
    return listenConnecting;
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
      await store.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`9router:tx:${name}`]);
    },

    // ── Cluster coordination (several instances on one database) ───────────────
    // These use session-level advisory locks and LISTEN/NOTIFY, so they work through
    // any PostgreSQL, but not through a transaction-pooling proxy (PgBouncer in
    // transaction mode): connect those through a session-mode port.

    // Run fn while holding a cluster-wide mutex called `name`. Waits up to timeoutMs
    // (LockTimeoutError after that). The lock is tied to its own connection, outside the
    // pool (so waiters can never starve the queries that fn itself needs), and is freed
    // even if this process dies mid-way.
    async withAdvisoryLock(name, fn, { timeoutMs = 60_000, pollMs = 100 } = {}) {
      const key = `9router:lock:${name}`;
      // TCP keepalive: a NAT or proxy that drops an idle connection would silently
      // release the lock while fn() still runs.
      const client = new pg.Client({ ...poolConfig, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
      client.on("error", () => {}); // a dead lock connection surfaces through the query below
      await client.connect();
      let held = false;
      try {
        const deadline = Date.now() + timeoutMs;
        await untilDone(async () => {
          const { rows } = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [key]);
          held = rows[0].ok;
          if (held) return true;
          if (Date.now() >= deadline) throw new LockTimeoutError(name, timeoutMs);
          await sleep(pollMs);
          return false;
        });
        return await fn();
      } finally {
        if (held) {
          try { await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]); } catch {}
        }
        // Closing the connection frees the lock server-side even if the unlock failed.
        await client.end().catch(() => {});
      }
    },

    // Try to become the single holder of `name`. Resolves to null when someone else
    // holds it, otherwise to a handle that keeps a dedicated connection open; the
    // role is lost when that connection ends (process death, network, restart), at
    // which point onLost() is called and another instance can take over.
    async tryAcquireLeadership(name, onLost) {
      const key = `9router:leader:${name}`;
      const client = new pg.Client({ ...poolConfig, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
      let lost = false;
      const markLost = () => {
        if (lost) return;
        lost = true;
        try { onLost?.(); } catch {}
      };
      client.on("error", markLost);
      client.on("end", markLost);
      try {
        await client.connect();
        const { rows } = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [key]);
        if (!rows[0].ok) {
          lost = true; // not ours: do not report a loss
          await client.end().catch(() => {});
          return null;
        }
      } catch (e) {
        lost = true;
        await client.end().catch(() => {});
        throw e;
      }
      return {
        // Round trip on the held connection; a dead one marks the role as lost.
        async check() {
          if (lost) return false;
          try { await client.query("SELECT 1"); return true; } catch { markLost(); return false; }
        },
        async release() {
          if (lost) return;
          lost = true;
          try { await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]); } catch {}
          await client.end().catch(() => {});
        },
      };
    },

    // Publish a message to every instance listening on `channel` (including this
    // one). Inside a transaction it is delivered at COMMIT.
    async notify(channel, payload = "") {
      if (!CHANNEL_RE.test(channel)) throw new Error(`[DB] invalid channel name: ${channel}`);
      await target().query("SELECT pg_notify($1, $2)", [channel, String(payload)]);
    },

    // Subscribe to a channel. handler(payload) gets the string passed to notify(),
    // or null after the listener connection had to be re-established (messages sent
    // meanwhile are lost, so treat null as "anything may have changed"). Returns an
    // unsubscribe function.
    async listen(channel, handler) {
      if (!CHANNEL_RE.test(channel)) throw new Error(`[DB] invalid channel name: ${channel}`);
      let set = listeners.get(channel);
      const first = !set;
      if (!set) { set = new Set(); listeners.set(channel, set); }
      set.add(handler);
      try {
        await ensureListener();
      } catch (e) {
        scheduleReconnect(); // the handler stays registered and starts receiving once the database is back
        throw e;
      }
      if (first && listenClient) await listenClient.query(`LISTEN ${channel}`);
      return () => { set.delete(handler); };
    },

    async tableColumns(table) {
      const res = await target().query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`,
        [table.toLowerCase()],
      );
      return res.rows.map((r) => r.column_name);
    },

    async ping() { await pool.query("SELECT 1"); return true; },
    async close() {
      closing = true;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (listenClient) { const c = listenClient; listenClient = null; await c.end().catch(() => {}); }
      await pool.end();
    },
  };
  return adapter;
}
