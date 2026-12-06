import { NextResponse } from "next/server";
import { getApiKeys, getSettings, getTeamsOfUser, listTeamConnections, listMembers } from "@/lib/localDb";
import { resolvePrincipal } from "@/lib/auth/principal";
import { keyForCaller } from "@/lib/auth/keyView";
import { getUserUsage, getTeamUsage } from "@/lib/db/repos/userUsageRepo.js";
import { getQuotaStatus } from "@/lib/db/repos/quotaRepo.js";

export const dynamic = "force-dynamic";

// One of the person's teams: its size, which providers it has accounts for, and what it used.
async function summariseTeam(t) {
  const [usage, allConnections, members, quota] = await Promise.all([
    getTeamUsage(t.id, { days: 30 }), listTeamConnections(t.id), listMembers(t.id), getQuotaStatus("team", t.id, t.limits),
  ]);
  delete usage.byUser;
  const providers = {};
  for (const c of allConnections.filter((x) => x.isActive)) providers[c.provider] = (providers[c.provider] || 0) + 1;
  return { id: t.id, name: t.name, description: t.description, memberCount: members.length, providers, usage, quota };
}

// GET /api/me - the signed-in person, their keys and their usage
export async function GET(request) {
  const principal = await resolvePrincipal(request);
  if (!principal) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const settings = await getSettings();
  const user = principal.user
    ? { id: principal.user.id, username: principal.user.username, email: principal.user.email, name: principal.user.name, groups: principal.user.groups }
    : null;
  const rawKeys = principal.userId ? await getApiKeys({ ownerUserId: principal.userId }) : [];
  // Each key with what is left of its limits.
  const keys = await Promise.all(rawKeys.map(async (k) => ({ ...keyForCaller(k, principal), quota: await getQuotaStatus("key", k.id, k.limits) })));
  const usage = principal.userId ? await getUserUsage(principal.userId, { days: 30 }) : null;
  // The person's teams and what each team has used. Other teams are not visible, and
  // neither are the individual members' numbers.
  const teams = principal.userId ? await Promise.all((await getTeamsOfUser(principal.userId)).map(summariseTeam)) : [];
  return NextResponse.json({
    teams,
    role: principal.role,
    roleSource: principal.roleSource || null,
    user,
    keys,
    usage,
    selfService: settings.userKeySelfService !== false,
  });
}
