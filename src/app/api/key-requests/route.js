import { NextResponse } from "next/server";
import { listKeyRequests, getUserById, getTeamById } from "@/lib/localDb";

export const dynamic = "force-dynamic";

// GET /api/key-requests?status=pending|approved|rejected|cancelled - the queue and the history
export async function GET(request) {
  const status = new URL(request.url).searchParams.get("status") || undefined;
  const list = await listKeyRequests({ status });
  // Each person and team is read once, however many requests name them.
  const userIds = [...new Set(list.map((r) => r.userId))];
  const teamIds = [...new Set(list.map((r) => r.teamId).filter(Boolean))];
  const [users, teams] = await Promise.all([
    Promise.all(userIds.map((id) => getUserById(id))).then((rows) => new Map(userIds.map((id, i) => [id, rows[i]]))),
    Promise.all(teamIds.map((id) => getTeamById(id))).then((rows) => new Map(teamIds.map((id, i) => [id, rows[i]]))),
  ]);
  const out = list.map((r) => {
    const u = users.get(r.userId);
    return {
      ...r,
      userName: u?.name || u?.username || r.userId,
      userEmail: u?.email || "",
      teamName: r.teamId ? teams.get(r.teamId)?.name || null : null,
    };
  });
  return NextResponse.json({ requests: out });
}
