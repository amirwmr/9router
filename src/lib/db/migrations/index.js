// Migration registry — append new entries when schema changes.
// Each migration: { version: number, name: string, up(db): Promise<void> | void }
// `db` is the async adapter (await every call); write portable SQL, see docs/DATABASE.md.
// Versions MUST be unique and monotonically increasing.
import m001 from "./001-initial.js";

export const MIGRATIONS = [m001].sort((a, b) => a.version - b.version);

export function latestVersion() {
  return MIGRATIONS.length ? MIGRATIONS[MIGRATIONS.length - 1].version : 0;
}
