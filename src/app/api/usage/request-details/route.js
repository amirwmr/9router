import { NextResponse } from "next/server";
import { getRequestDetails } from "@/lib/requestDetailsDb";
import { resolveLogViewer, logScopeFor, stripIdentity } from "@/lib/requestLog/access";

/**
 * GET /api/usage/request-details
 * Query: page, pageSize (1-100), provider, model, connectionId, status (success|error),
 *   httpStatus, apiKeyId, apiKeyName, ownerUserId, endpoint, q (text over metadata),
 *   startDate, endDate.
 * Returns log summaries without bodies; open one with /api/usage/request-details/<id>.
 */
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);

    const pageRaw = parseInt(searchParams.get("page"));
    const page = Number.isNaN(pageRaw) ? 1 : pageRaw;
    const pageSizeRaw = parseInt(searchParams.get("pageSize"));
    const pageSize = Number.isNaN(pageSizeRaw) ? 20 : pageSizeRaw;

    if (page < 1) {
      return NextResponse.json({ error: "Page must be >= 1" }, { status: 400 });
    }
    if (pageSize < 1 || pageSize > 100) {
      return NextResponse.json({ error: "PageSize must be between 1 and 100" }, { status: 400 });
    }

    const filter = { page, pageSize };
    for (const name of ["provider", "model", "connectionId", "status", "httpStatus", "apiKeyId", "apiKeyName", "ownerUserId", "teamId", "endpoint", "q", "startDate", "endDate"]) {
      const v = searchParams.get(name);
      if (v) filter[name] = v;
    }
    for (const name of ["startDate", "endDate"]) {
      if (filter[name] && Number.isNaN(new Date(filter[name]).getTime())) {
        return NextResponse.json({ error: `${name} is not a valid date` }, { status: 400 });
      }
    }

    // Admins see everything; a restricted viewer only gets their own logs.
    const viewer = await resolveLogViewer(request);
    const scope = logScopeFor(viewer);
    if (scope) filter.scope = scope;

    const result = await getRequestDetails(filter);
    if (viewer.role === "anonymous") result.details = (result.details || []).map(stripIdentity);
    return NextResponse.json(result);
  } catch (error) {
    console.error("[API] Failed to get request details:", error);
    return NextResponse.json({ error: "Failed to fetch request details" }, { status: 500 });
  }
}
