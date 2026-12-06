import { NextResponse } from "next/server";
import { getRequestDetailById } from "@/lib/requestDetailsDb";
import { resolveLogViewer, canViewLog, canViewBodies } from "@/lib/requestLog/access";

/**
 * GET /api/usage/request-details/<id>
 * One log with its redacted request and response (fetched from the body store when
 * bodies are kept in S3). `?download=1` returns it as a JSON file for export.
 */
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const detail = await getRequestDetailById(decodeURIComponent(id));
    const viewer = await resolveLogViewer(request);
    // Same answer for "missing" and "not yours": do not reveal other people's ids.
    if (!detail || !canViewLog(viewer, detail)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (!canViewBodies(viewer)) {
      for (const key of ["request", "providerRequest", "providerResponse", "response", "requestHeaders"]) {
        if (detail[key] !== undefined) detail[key] = { redacted: true };
      }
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
