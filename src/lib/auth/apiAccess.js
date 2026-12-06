import { trimTrailingSlashes } from "@/lib/util/text.js";

// What a signed-in person who is NOT an administrator may reach.
//
// Everything under /api that is not public (src/dashboardGuard.js) is administrator-only
// unless it is listed here. The list is explicit on purpose: a new route is admin-only
// until somebody decides otherwise, and tests/unit/user-api-access.test.js fails when a
// route file appears that is not classified.
//
// Routes listed here still have to scope their own data to the caller (see
// src/lib/auth/principal.js): the guard only decides who may call them.

const ANY = ["GET", "POST", "PUT", "PATCH", "DELETE"];

export const USER_API_RULES = [
  // The signed-in person's own profile, keys, team and usage.
  { pattern: /^\/api\/me(\/[^/]+)*$/, methods: ANY },
  // Keys: the handlers return only the caller's own.
  { pattern: /^\/api\/keys$/, methods: ["GET", "POST"] },
  { pattern: /^\/api\/keys\/[^/]+$/, methods: ["GET", "PUT", "DELETE"] },
  { pattern: /^\/api\/keys\/[^/]+\/rotate$/, methods: ["POST"] },
  // Request logs: read-only, and the handlers scope every answer to the logs of the
  // caller's own keys (src/lib/requestLog/access.js). The queue/store counters
  // (/stats) stay administrator-only.
  { pattern: /^\/api\/usage\/request-details$/, methods: ["GET"] },
  { pattern: /^\/api\/usage\/request-details\/filters$/, methods: ["GET"] },
  { pattern: /^\/api\/usage\/request-details\/(?!stats$|filters$)[^/]+$/, methods: ["GET"] },
];

export function isUserApi(method, pathname) {
  const m = String(method || "GET").toUpperCase();
  const p = pathname.length > 1 ? trimTrailingSlashes(pathname) : pathname;
  return USER_API_RULES.some((r) => r.methods.includes(m) && r.pattern.test(p));
}

// Dashboard pages a non-administrator may open.
export const USER_PAGE_PREFIXES = ["/dashboard/my"];

export function isUserPage(pathname) {
  return USER_PAGE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export const USER_HOME = "/dashboard/my";
