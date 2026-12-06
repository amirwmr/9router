import { NextResponse } from "next/server";
import { getAdapter } from "@/lib/db/driver.js";
import { getInstanceId } from "@/lib/cluster/instance.js";
import { getLeaderStatus } from "@/lib/cluster/leader.js";

export const dynamic = "force-dynamic";

const CHECK_TIMEOUT_MS = 3000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Readiness probe: 200 only when this instance can reach its database. Liveness stays
// on /api/health, which never touches the database, so an outage of the database makes
// instances unready (taken out of the load balancer) instead of restarting them.
// The body carries no connection details; the cause is logged.
export async function GET() {
  const startedAt = Date.now();
  const instance = getInstanceId();
  try {
    const db = await withTimeout(getAdapter(), CHECK_TIMEOUT_MS);
    await withTimeout(db.ping(), CHECK_TIMEOUT_MS);
    const { leader } = getLeaderStatus();
    return NextResponse.json(
      { ok: true, instance, db: { ok: true, driver: db.driver, latencyMs: Date.now() - startedAt }, leader },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.warn(`[Health] not ready: ${error.message}`);
    return NextResponse.json(
      { ok: false, instance, db: { ok: false } },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
