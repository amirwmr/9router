// Async facade over the synchronous SQLite adapters (better-sqlite3, bun:sqlite,
// node:sqlite, sql.js).
//
// The database layer exposes one async contract for every backend:
//
//   run(sql, params)   -> Promise<{ changes }>
//   get(sql, params)   -> Promise<row | undefined>
//   all(sql, params)   -> Promise<row[]>
//   exec(sql)          -> Promise<void>
//   transaction(fn)    -> Promise<fn's result>   (fn may be async)
//   lock(name)         -> Promise<void>          (no-op here, see below)
//
// The SQLite drivers themselves stay synchronous and untouched; this wrapper only
// turns their calls into promises. The one thing that needs real work is the
// transaction: a SQLite connection is a single shared resource, so while an async
// transaction callback awaits, an unrelated statement from another request must
// not run on the same connection (it would silently join the open transaction).
// Transactions are therefore serialised, and plain statements issued from
// outside a transaction wait for the open one to finish. Statements issued from
// inside the callback (including after an `await`) are recognised through
// AsyncLocalStorage and run immediately.
import { AsyncLocalStorage } from "node:async_hooks";

export function wrapSqliteAsync(sync) {
  const txContext = new AsyncLocalStorage();
  let openTx = null; // promise that settles when the running top-level transaction ends
  let spCounter = 0;

  async function waitForOpenTx() {
    while (openTx && !txContext.getStore()) await openTx;
  }

  const adapter = {
    driver: sync.driver,
    dialect: "sqlite",
    raw: sync.raw,

    async run(sql, params = []) {
      if (openTx) await waitForOpenTx();
      return sync.run(sql, params);
    },
    async get(sql, params = []) {
      if (openTx) await waitForOpenTx();
      return sync.get(sql, params);
    },
    async all(sql, params = []) {
      if (openTx) await waitForOpenTx();
      return sync.all(sql, params);
    },
    async exec(sql) {
      if (openTx) await waitForOpenTx();
      return sync.exec(sql);
    },

    async transaction(fn) {
      const nested = !!txContext.getStore();
      let release = null;
      if (!nested) {
        while (openTx) await openTx;
        openTx = new Promise((resolve) => { release = resolve; });
      }
      const sp = `sp_${++spCounter}`;
      try {
        sync.exec(`SAVEPOINT ${sp}`);
        let result;
        try {
          result = await txContext.run(txContext.getStore() || { top: true }, () => fn());
        } catch (e) {
          try { sync.exec(`ROLLBACK TO ${sp}`); sync.exec(`RELEASE ${sp}`); } catch {}
          throw e;
        }
        sync.exec(`RELEASE ${sp}`);
        return result;
      } finally {
        if (!nested) {
          openTx = null;
          release();
        }
      }
    },

    // Row/table locks only matter when several connections write concurrently.
    // SQLite transactions are already serialised above, so this is a no-op; the
    // PostgreSQL adapter takes a transaction-scoped advisory lock instead.
    async lock() {},

    // Column names of a table, for additive schema sync.
    async tableColumns(table) {
      return (await adapter.all(`PRAGMA table_info(${table})`)).map((r) => r.name);
    },

    async ping() { sync.get("SELECT 1 AS ok"); return true; },
    checkpoint: sync.checkpoint?.bind(sync),
    close: sync.close?.bind(sync),
  };
  return adapter;
}
