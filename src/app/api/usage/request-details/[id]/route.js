import { NextResponse } from "next/server";
import { getRequestDetailById } from "@/lib/requestDetailsDb";
import { resolveLogViewer, canViewLog, canViewBodies, stripIdentity } from "@/lib/requestLog/access";

/**
 * GET /api/usage/request-details/<id>
 * One log with its redacted request and response (fetched from the body store when
 * bodies are kept in S3). `?download=1` returns it as a JSON file for export.
 */
export async function GET(request, { params }) {
  try {
    const { id: rawId } = await params;
    let id;
    try { id = decodeURIComponent(rawId); } catch { return NextResponse.json({ error: "Not found" }, { status: 404 }); }
    const viewer = await resolveLogViewer(request);
    // Metadata first, so the access check runs before anything is fetched from the body
    // store; the bodies are only read for a viewer who may see them.
    let detail = await getRequestDetailById(id, { bodies: false });
    // Same answer for "missing" and "not yours": do not reveal other people's ids.
    if (!detail || !canViewLog(viewer, detail)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (canViewBodies(viewer)) {
      detail = (await getRequestDetailById(id)) || detail;
    } else {
      for (const key of ["request", "providerRequest", "providerResponse", "response", "requestHeaders"]) {
        if (detail[key] !== undefined) detail[key] = { redacted: true };
      }
      if (viewer.role === "anonymous") detail = stripIdentity(detail);
    }
    const headers = {};
    if (new URL(request.url).searchParams.get("download")) {
      const safe = String(detail.id).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
      headers["Content-Disposition"] = `attachment; filename="request-log-${safe}.json"`;
    }
    return new NextResponse(JSON.stringify(detail, null, 2), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
    });
  } catch (error) {
    console.error("[API] Failed to get request detail:", error);
    return NextResponse.json({ error: "Failed to fetch request detail" }, { status: 500 });
  }
}
