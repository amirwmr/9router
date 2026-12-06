import { TABLES } from "../schema.js";

// Primary-key columns of a declared table, read from its schema definition.
function primaryKeyColumns(table) {
  const def = TABLES[table];
  if (!def) throw new Error(`[DB] unknown table ${table}`);
  if (def.primaryKey) {
    const open = def.primaryKey.indexOf("(");
    const close = def.primaryKey.indexOf(")", open);
    if (open !== -1 && close > open + 1) return def.primaryKey.slice(open + 1, close).split(",").map((c) => c.trim());
  }
  const pk = Object.entries(def.columns).find(([, v]) => /PRIMARY KEY/i.test(v));
  if (!pk) throw new Error(`[DB] table ${table} has no primary key`);
  return [pk[0]];
}

/**
 * Portable "insert or replace the row with the same primary key".
 *
 * Replaces SQLite's `INSERT OR REPLACE`, which has no PostgreSQL equivalent. Binds
 * one `?` per column, in the order given.
 *
 *   await db.run(upsertSql("combos", ["id", "name", "kind"]), [id, name, kind]);
 */
export function upsertSql(table, columns) {
  const pk = primaryKeyColumns(table);
  const updates = columns.filter((c) => !pk.includes(c)).map((c) => `${c} = excluded.${c}`);
  const conflict = updates.length ? `DO UPDATE SET ${updates.join(", ")}` : "DO NOTHING";
  return `INSERT INTO ${table}(${columns.join(", ")}) VALUES(${columns.map(() => "?").join(", ")}) ON CONFLICT(${pk.join(", ")}) ${conflict}`;
}
