import { NextResponse } from "next/server";
import {
  getTeamById, updateTeam, deleteTeam, listMembers, listTeamConnections, getApiKeys,
} from "@/lib/localDb";
import { getTeamUsage } from "@/lib/db/repos/userUsageRepo.js";
import { parseDays } from "@/lib/util/text.js";
import { getQuotaStatus } from "@/lib/db/repos/quotaRepo.js";
import { validateLimitsInput } from "@/lib/quota/limits.js";

export const dynamic = "force-dynamic";

// GET /api/teams/[id] - members, connections (no secrets), keys and 30-day usage
export async function GET(request, { params }) {
  const { id } = await params;
  const team = await getTeamById(id);
  if (!team) return NextResponse.json({ error: "Team not found" }, { status: 404 });
  const days = parseDays(new URL(request.url).searchParams.get("days"));
  const connections = (await listTeamConnections(id)).map((c) => ({
    id: c.id, provider: c.provider, name: c.displayName || c.name || c.email || c.id, isActive: c.isActive, testStatus: c.testStatus || null,
  }));
  const keys = (await getApiKeys({ teamId: id })).map((k) => ({
    id: k.id, name: k.name, isActive: k.isActive, ownerUserId: k.ownerUserId, createdAt: k.createdAt,
  }));
  return NextResponse.json({
    team,
    members: await listMembers(id),
    connections,
    keys,
    usage: await getTeamUsage(id, { days }),
    quota: await getQuotaStatus("team", id, team.limits),
  });
}

// PATCH /api/teams/[id] - { name?, description?, idpGroup? }
export async function PATCH(request, { params }) {
  const { id } = await params;
  if (!(await getTeamById(id))) return NextResponse.json({ error: "Team not found" }, { status: 404 });
  const body = await request.json().catch(() => ({}));
  if (body.limits !== undefined) {
    const checked = validateLimitsInput(body.limits);
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
    body.limits = checked.value;
  }
  try {
    return NextResponse.json({ team: await updateTeam(id, body) });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
}

// DELETE /api/teams/[id] - switches the team's keys off, releases its connections
export async function DELETE(request, { params }) {
  const { id } = await params;
  const ok = await deleteTeam(id);
  if (!ok) return NextResponse.json({ error: "Team not found" }, { status: 404 });
  return NextResponse.json({ message: "Team deleted" });
}
