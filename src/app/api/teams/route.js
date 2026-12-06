import { NextResponse } from "next/server";
import { listTeams, createTeam, listMembers, listTeamConnections, getApiKeys } from "@/lib/localDb";

export const dynamic = "force-dynamic";

// GET /api/teams - every team with its counts (administrators only, by the guard)
export async function GET() {
  const teams = await listTeams();
  const keys = await getApiKeys();
  const out = [];
  for (const t of teams) {
    out.push({
      ...t,
      memberCount: (await listMembers(t.id)).length,
      connectionCount: (await listTeamConnections(t.id)).length,
      keyCount: keys.filter((k) => k.teamId === t.id).length,
    });
  }
  return NextResponse.json({ teams: out });
}

// POST /api/teams - { name, description?, idpGroup? }
export async function POST(request) {
  const body = await request.json().catch(() => ({}));
  try {
    return NextResponse.json({ team: await createTeam(body) }, { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
}
