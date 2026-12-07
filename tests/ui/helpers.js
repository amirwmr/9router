// Shared by the screen tests: a fetch stand-in that answers by method and path.
import { vi } from "vitest";

/** routes: { "GET /api/teams": body | (url, init) => body | { status, body } } */
export function mockFetch(routes) {
  const calls = [];
  const fn = vi.fn(async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const path = String(url).split("?")[0];
    const key = `${method} ${path}`;
    calls.push({ method, path, body: init.body ? JSON.parse(init.body) : undefined });
    const route = routes[key] ?? Object.entries(routes).find(([k]) => k.endsWith("*") && key.startsWith(k.slice(0, -1)))?.[1];
    if (route === undefined) return { ok: false, status: 404, json: async () => ({ error: `no route ${key}` }) };
    const out = typeof route === "function" ? await route(url, init) : route;
    const status = out && out.__status ? out.__status : 200;
    const body = out && out.__status ? out.body : out;
    return { ok: status < 400, status, json: async () => body };
  });
  vi.stubGlobal("fetch", fn);
  fn.calls = calls;
  return fn;
}
export const fail = (status, error) => ({ __status: status, body: { error } });
