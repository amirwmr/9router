import os from "node:os";
import crypto from "node:crypto";
import { getDatabaseUrl } from "../db/driver.js";

// Several instances share state only when they share a PostgreSQL database. With
// SQLite (the default) there is exactly one instance and every coordination helper
// in this folder collapses to a local no-op, so single-instance behaviour is the
// same as before.
export function isSharedDatabase() {
  return getDatabaseUrl() !== null;
}

// Stable for the life of the process, readable in logs and /api/health/ready.
// INSTANCE_ID (e.g. the pod name) wins over the generated one.
const state = (global.__clusterInstance ??= {
  id: process.env.INSTANCE_ID || `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`,
});

export function getInstanceId() {
  return state.id;
}
