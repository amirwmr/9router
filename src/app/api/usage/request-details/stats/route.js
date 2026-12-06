import { NextResponse } from "next/server";
import { getRequestLogStats } from "@/lib/requestDetailsDb";
import { resolveLogViewer } from "@/lib/requestLog/access";

/** GET /api/usage/request-details/stats: queue and body-store counters of this instance. */
export async function GET(request) {
  const viewer = await resolveLogViewer(request);
  if (viewer.role !== "admin") return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return NextResponse.json(getRequestLogStats());
}
