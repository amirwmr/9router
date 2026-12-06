#!/usr/bin/env node
// One-shot copy of a 9router SQLite data file into an EMPTY PostgreSQL database.
//
//   node scripts/migrate-sqlite-to-postgres.mjs --from ~/.9router/db/data.sqlite --to postgres://user:pass@host:5432/9router
//
// Options
//   --from <file>   SQLite file (default: $DATA_DIR/db/data.sqlite or ~/.9router/db/data.sqlite)
//   --to <url>      PostgreSQL URL (default: $DATABASE_URL)
//   --dry-run       read the source and check the target, copy no data
//
// What it does
//   1. creates the schema in the target (same migrations the app runs at start)
//   2. refuses to continue unless every data table in the target is empty
//   3. copies every table in ONE transaction, then compares row counts per table
//      before committing; any mismatch or error rolls the whole copy back
//
// The source file is opened read-only and never modified. Stop 9router before
// running it so no write lands in the SQLite file after the copy.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const out = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--from") out.from = argv[++i];
    else if (a === "--to") out.to = argv[++i];
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "-h" || a === "--help") out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

function usage() {
  console.log("usage: node scripts/migrate-sqlite-to-postgres.mjs --from <data.sqlite> --to <postgres-url> [--dry-run]");
}

// Read-only access to the source with whichever SQLite driver is installed.
async function openSource(file) {
  try {
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(file, { readonly: true, fileMustExist: true });
    return { all: (sql) => db.prepare(sql).all(), close: () => db.close() };
  } catch {}
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    return { all: (sql) => db.prepare(sql).all(), close: () => db.close() };
  } catch {}
  const { default: initSqlJs } = await import("sql.js");
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(file));
  return {
    all: (sql) => {
      const stmt = db.prepare(sql);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      stmt.free();
      return rows;
    },
    close: () => db.close(),
  };
}

const quote = (name) => `"${name.replace(/"/g, '""')}"`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return usage();

  const dataDir = process.env.DATA_DIR || path.join(os.homedir(), ".9router");
  const from = args.from || path.join(dataDir, "db", "data.sqlite");
  const to = args.to || process.env.DATABASE_URL;
  if (!to || !/^postgres(ql)?:\/\//i.test(to)) {
    usage();
    throw new Error("--to (or DATABASE_URL) must be a postgres:// URL");
  }
  if (!fs.existsSync(from)) throw new Error(`source file not found: ${from}`);

  // The app's migration code looks for legacy JSON files in DATA_DIR. Point it at an
  // empty directory so nothing but the SQLite file is ever imported.
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "9router-pgmigrate-"));

  const { TABLES } = await import(path.join(root, "src/lib/db/schema.js"));
  const { stripNullBytes } = await import(path.join(root, "src/lib/db/helpers/nullBytes.js"));
  const { redactDatabaseUrl } = await import(path.join(root, "src/lib/db/redact.js"));
  const { createPostgresAdapter } = await import(path.join(root, "src/lib/db/adapters/postgresAdapter.js"));
  const { runMigrationOnce } = await import(path.join(root, "src/lib/db/migrate.js"));

  console.log(`source: ${from}`);
  console.log(`target: ${redactDatabaseUrl(to)}`);

  const source = await openSource(from);
  const target = await createPostgresAdapter(to);
  try {
    // 1. Schema in the target (idempotent, same code path as the app's startup).
    await runMigrationOnce(target);

    // 2. The target must hold no data. _meta is the app's own bookkeeping and is
    //    always populated by step 1.
    const tables = Object.keys(TABLES);
    const dataTables = tables.filter((t) => t !== "_meta");
    const occupied = [];
    for (const t of dataTables) {
      const { n } = await target.get(`SELECT COUNT(*) AS n FROM ${t}`);
      if (n > 0) occupied.push(`${t} (${n} rows)`);
    }
    if (occupied.length) {
      throw new Error(`target database is not empty: ${occupied.join(", ")}. Use an empty database; nothing was changed.`);
    }

    // 3. Source inventory.
    const plan = [];
    for (const t of tables) {
      const exists = source.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${t}'`).length > 0;
      if (!exists) { plan.push({ table: t, columns: [], count: 0, skipped: true }); continue; }
      const srcCols = new Set(source.all(`PRAGMA table_info(${t})`).map((c) => c.name));
      const columns = Object.keys(TABLES[t].columns).filter((c) => srcCols.has(c));
      const count = source.all(`SELECT COUNT(*) AS n FROM ${t}`)[0].n;
      plan.push({ table: t, columns, count: Number(count) });
    }

    // _meta is bookkeeping of the source's own schema: keep only the lifetime counter.
    const metaFilter = (rows) => rows.filter((r) => r.key === "totalRequestsLifetime");

    if (args.dryRun) {
      for (const p of plan) console.log(`  ${p.table.padEnd(20)} ${p.skipped ? "(missing in source)" : `${p.count} rows`}`);
      console.log("dry run: no data copied (the empty schema is created in the target if it was missing)");
      return;
    }

    const results = [];
    await target.transaction(async () => {
      for (const p of plan) {
        if (p.skipped || p.count === 0 || p.columns.length === 0) { results.push({ ...p, copied: 0 }); continue; }
        const cols = p.columns;
        // Read the source in pages so a large usageHistory / requestDetails table is
        // never held in memory whole.
        const PAGE = 5000;
        let copied = 0;
        try {
          for (let offset = 0; offset < p.count; offset += PAGE) {
            const rows = source.all(`SELECT ${cols.join(", ")} FROM ${p.table} ORDER BY rowid LIMIT ${PAGE} OFFSET ${offset}`);
            const wanted = p.table === "_meta" ? metaFilter(rows) : rows;
            // ON CONFLICT DO NOTHING covers _meta rows already stamped by the schema step.
            const batch = Math.max(1, Math.min(500, Math.floor(60000 / cols.length)));
            for (let i = 0; i < wanted.length; i += batch) {
              const slice = wanted.slice(i, i + batch);
              const params = [];
              const values = slice.map((row) => {
                const ph = cols.map((c) => { params.push(stripNullBytes(row[c] ?? null)); return "?"; });
                return `(${ph.join(", ")})`;
              });
              await target.run(`INSERT INTO ${p.table}(${cols.join(", ")}) VALUES ${values.join(", ")} ON CONFLICT DO NOTHING`, params);
            }
            copied += wanted.length;
          }
        } catch (e) {
          throw new Error(`copying table ${p.table} failed: ${e.message}`);
        }
        results.push({ ...p, copied });
      }

      // Identity column: continue numbering after the highest copied id.
      await target.run(
        `SELECT setval(pg_get_serial_sequence('usagehistory', 'id'), COALESCE((SELECT MAX(id) FROM usageHistory), 1), (SELECT MAX(id) IS NOT NULL FROM usageHistory))`,
      );

      // 4. Verify before commit: a mismatch throws and rolls everything back.
      for (const r of results) {
        const { n } = await target.get(`SELECT COUNT(*) AS n FROM ${r.table}`);
        // _meta also holds the schema stamps the target wrote itself, so it is not compared.
        if (r.table !== "_meta" && n !== r.count) {
          throw new Error(`row count mismatch in ${r.table}: source ${r.count}, target ${n}`);
        }
        r.target = n;
      }
    });

    for (const r of results) {
      console.log(`  ${r.table.padEnd(20)} source ${String(r.count).padStart(8)}  target ${String(r.target ?? 0).padStart(8)}${r.skipped ? "  (missing in source)" : ""}`);
    }
    console.log("done: all row counts match. Start 9router with DATABASE_URL set to use the new database.");
  } finally {
    source.close();
    await target.close();
  }
}

main().catch((e) => {
  console.error(`error: ${e.message}`);
  process.exit(1);
});
