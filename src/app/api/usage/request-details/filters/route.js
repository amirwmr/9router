import { NextResponse } from "next/server";
import { getDistinctProviders, getDistinctModels, getDistinctApiKeys } from "@/lib/requestDetailsDb";
import { resolveLogViewer, logScopeFor } from "@/lib/requestLog/access";

/** GET /api/usage/request-details/filters: values for the log filter drop-downs. */
export async function GET(request) {
  try {
    // A restricted viewer gets the values that occur in their own logs only (the global
    // lists would leak other people's keys).
    const viewer = await resolveLogViewer(request);
    const scope = logScopeFor(viewer);
    const [providers, models, apiKeys] = await Promise.all([getDistinctProviders(scope), getDistinctModels(scope), getDistinctApiKeys(scope)]);
    return NextResponse.json({ providers, models, apiKeys });
  } catch (error) {
    console.error("[API] Failed to get request log filters:", error);
    return NextResponse.json({ error: "Failed to fetch filters" }, { status: 500 });
  }
}
