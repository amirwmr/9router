import { isMetricsEnabled } from "@/lib/metrics/registry.js";
import { renderMetrics } from "@/lib/metrics/index.js";
import { authorizeMetrics } from "@/lib/metrics/auth.js";
import { isLocalRequest } from "@/dashboardGuard";

export const dynamic = "force-dynamic";

// Prometheus scrape endpoint. Public to the dashboard guard (see PUBLIC_API_PATHS)
// because it authenticates itself: bearer METRICS_TOKEN, never the dashboard cookie.
export async function GET(request) {
  if (!isMetricsEnabled()) return new Response("Not found", { status: 404 });
  const auth = authorizeMetrics({ headers: request.headers, isLocal: isLocalRequest(request) });
  if (!auth.ok) {
    return new Response(auth.reason, { status: auth.status, headers: { "WWW-Authenticate": "Bearer" } });
  }
  const { body, contentType } = await renderMetrics();
  return new Response(body, { headers: { "Content-Type": contentType, "Cache-Control": "no-store" } });
}
