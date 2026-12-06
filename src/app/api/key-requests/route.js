import { NextResponse } from "next/server";
import { listKeyRequests, getUserById, getTeamById } from "@/lib/localDb";

export const dynamic = "force-dynamic";

// GET /api/key-requests?status=pending|approved|rejected|cancelled - the queue and the history
export async function GET(request) {
  const status = new URL(request.url).searchParams.get("status") || undefined;
  const list = await listKeyRequests({ status });
  const users = new Map();
  const teams = new Map();
  const out = [];
  for (const r of list) {
    if (!users.has(r.userId)) users.set(r.userId, await getUserById(r.userId));
    if (r.teamId && !teams.has(r.teamId)) teams.set(r.teamId, await getTeamById(r.teamId));
    const u = users.get(r.userId);
    out.push({
      ...r,
      userName: u?.name || u?.username || r.userId,
      userEmail: u?.email || "",
      teamName: r.teamId ? teams.get(r.teamId)?.name || null : null,
    });
  }
  return NextResponse.json({ requests: out });
}
