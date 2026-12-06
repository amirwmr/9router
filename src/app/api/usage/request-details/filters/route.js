import { NextResponse } from "next/server";
import { getDistinctProviders, getDistinctModels, getDistinctApiKeys } from "@/lib/requestDetailsDb";
import { resolveLogViewer, logScopeFor } from "@/lib/requestLog/access";

/** GET /api/usage/request-details/filters: values for the log filter drop-downs. */
export async function GET(request) {
  try {
    // Restricted viewers do not get the global lists (they would leak other users' keys).
    const viewer = await resolveLogViewer(request);
    if (logScopeFor(viewer)) return NextResponse.json({ providers: [], models: [], apiKeys: [] });
    const [providers, models, apiKeys] = await Promise.all([getDistinctProviders(), getDistinctModels(), getDistinctApiKeys()]);
    return NextResponse.json({ providers, models, apiKeys });
  } catch (error) {
    console.error("[API] Failed to get request log filters:", error);
    return NextResponse.json({ error: "Failed to fetch filters" }, { status: 500 });
  }
}
