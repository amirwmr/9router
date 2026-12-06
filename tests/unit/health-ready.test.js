// GET /api/health/ready: 200 with a working database, 503 (and no connection details) without.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach, vi } from "vitest";

const saved = { DATA_DIR: process.env.DATA_DIR, DATABASE_URL: process.env.DATABASE_URL };
let dir;

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  vi.resetModules();
  vi.doUnmock("@/lib/db/driver.js");
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe("/api/health/ready", () => {
  it("is ready when the database answers", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ready-"));
    process.env.DATA_DIR = dir;
    delete process.env.DATABASE_URL;
    delete global._dbAdapter;
    vi.resetModules();
    const { GET } = await import("@/app/api/health/ready/route.js");
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.db.ok).toBe(true);
    expect(body.leader).toBe(true);
    expect(typeof body.instance).toBe("string");
  });

  it("is 503 when the database is unreachable, without leaking the reason", async () => {
    vi.resetModules();
    vi.doMock("@/lib/db/driver.js", () => ({
      getAdapter: async () => ({ driver: "postgres", ping: async () => { throw new Error("connect ECONNREFUSED 10.1.2.3:5432"); } }),
      getDatabaseUrl: () => null,
    }));
    const { GET } = await import("@/app/api/health/ready/route.js");
    const res = await GET();
    expect(res.status).toBe(503);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('"ok":false');
    expect(text).not.toContain("10.1.2.3");
  });
});
