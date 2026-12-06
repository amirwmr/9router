# Storage layer

All persistent state lives in one relational database behind `src/lib/db/`. SQLite is the default (no configuration); PostgreSQL is used when `DATABASE_URL` is a `postgres://` or `postgresql://` URL (see README, "Use PostgreSQL").

## Layout

| Path | Role |
| --- | --- |
| `driver.js` | Picks the backend and returns the shared adapter (`await getAdapter()`). SQLite: `bun:sqlite` → `better-sqlite3` → `node:sqlite` → `sql.js`. PostgreSQL: only when `DATABASE_URL` is set; a failed connection is an error, never a silent fallback to SQLite. |
| `adapters/asyncSqlite.js` | Wraps the synchronous SQLite drivers in the async interface below and serialises transactions. |
| `adapters/postgresAdapter.js` | `pg` pool implementation of the same interface. |
| `dialect.js` | The whole SQLite → PostgreSQL translation, tested in `tests/unit/db-dialect.test.js`. |
| `schema.js` | Declarative `TABLES` (SQLite dialect). `SCHEMA_VERSION` must be bumped on every schema change. |
| `migrate.js`, `migrations/` | Versioned migrations, then an additive sync of missing tables, columns and indexes. |
| `repos/*.js` | One repository per entity; the public API is re-exported by `index.js`. |

## Adapter interface

Every method returns a promise, on every backend:

```js
const db = await getAdapter();
await db.run(sql, params);          // { changes }
await db.get(sql, params);          // row | undefined
await db.all(sql, params);          // row[]
await db.exec(ddlScript);           // no params, may hold several statements
await db.transaction(async () => {  // commit on return, roll back on throw
  await db.lock("name");            // serialise a read-modify-write (see below)
  const row = await db.get(...);
  await db.run(...);
});
await db.tableColumns("apiKeys");   // column names
```

- Inside a `transaction` callback, plain `db.run/get/all` calls use the transaction's connection, also after an `await`. A nested `transaction` is a savepoint, so one failing statement can be caught without aborting the outer transaction.
- Write placeholders as `?`. The adapter binds NUL-free strings only (NUL bytes are stripped for both backends).
- Row keys are the camelCase names declared in `schema.js` on both backends. (PostgreSQL folds unquoted identifiers to lowercase; the adapter maps them back using `TABLES`.) Aliases in your own SQL (`AS n`) should be lowercase.
- `COUNT(*)` and `SUM(...)` come back as JavaScript numbers.

## Read-modify-write needs `db.lock(name)`

SQLite transactions are serialised by the adapter, so a read followed by a write inside one transaction cannot interleave with another writer. On PostgreSQL (READ COMMITTED, several pooled connections, possibly several instances) it can, and the last writer silently wins. Call `await db.lock("<scope>")` first thing in any transaction that reads a row and writes it back. It is a no-op on SQLite and a transaction-scoped advisory lock on PostgreSQL. Prefer a single atomic statement where one exists (`UPDATE ... SET n = n + 1`). Keep the scope as narrow as the data it protects (`providerConnections:<id>`, `usage:day:<date>`), not one name per table, for anything on the per-request path: a global scope serialises every request of every instance.

## Writing portable SQL

Use the common subset and the helpers; extend `dialect.js` only as a last resort.

- Upsert: `upsertSql(table, columns)` from `helpers/upsert.js`, or an explicit `INSERT ... ON CONFLICT(col) DO UPDATE SET col = excluded.col`. Never `INSERT OR REPLACE` (the PostgreSQL adapter refuses it). `INSERT OR IGNORE` is translated.
- No `PRAGMA`, `sqlite_master`, `rowid`, `datetime('now')`, `json_extract`, `GLOB`, `strftime`. Store JSON as `TEXT` and parse it in JavaScript (`helpers/jsonCol.js`); store timestamps as ISO strings.
- No `?` inside string literals you build by hand, no unquoted reserved words as column names.
- `LIKE` is case-sensitive on PostgreSQL and case-insensitive for ASCII on SQLite. Do not rely on either.
- `ORDER BY` on text uses the database collation; do not rely on a particular order of non-ASCII text.

## Adding or changing a table or column

1. Edit `TABLES` in `schema.js` (SQLite dialect: `TEXT`, `INTEGER`, `REAL`, `INTEGER PRIMARY KEY AUTOINCREMENT`; the PostgreSQL adapter maps them to `TEXT`, `BIGINT`, `DOUBLE PRECISION`, identity). New columns are added to existing databases automatically at start; give them a `DEFAULT` or allow `NULL`.
2. Bump `SCHEMA_VERSION`.
3. For anything the additive sync cannot do (drop, rename, change a type, backfill data), add a numbered file in `migrations/` and register it in `migrations/index.js`. Its `up(db)` receives the async adapter and must use portable SQL.
4. Camel-case column names are fine; keep the declared spelling in `schema.js`, it is what rows are keyed by.

## Testing

`tests/unit/db-repos-backends.test.js` runs the repositories on SQLite always and on PostgreSQL when `TEST_DATABASE_URL` is set:

```bash
docker run --rm -d --name pgtest -e POSTGRES_PASSWORD=pg -p 55432:5432 postgres:18
TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/postgres npx vitest run unit/db-repos-backends.test.js
docker rm -f pgtest
```

Each run creates its own schema and drops it afterwards.
