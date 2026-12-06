import { NextResponse } from "next/server";
import { listTeams, createTeam, listMembers, listTeamConnections, getApiKeys } from "@/lib/localDb";

export const dynamic = "force-dynamic";

// GET /api/teams - every team with its counts (administrators only, by the guard)
export async function GET() {
  const teams = await listTeams();
  const keys = await getApiKeys();
  const out = await Promise.all(teams.map(async (t) => {
    const [members, connections] = await Promise.all([listMembers(t.id), listTeamConnections(t.id)]);
    return { ...t, memberCount: members.length, connectionCount: connections.length, keyCount: keys.filter((k) => k.teamId === t.id).length };
  }));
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
