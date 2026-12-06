import { NextResponse } from "next/server";
import { getApiKeys, getSettings, getTeamsOfUser, listTeamConnections, listMembers } from "@/lib/localDb";
import { resolvePrincipal } from "@/lib/auth/principal";
import { keyForCaller } from "@/lib/auth/keyView";
import { getUserUsage, getTeamUsage } from "@/lib/db/repos/userUsageRepo.js";
import { getQuotaStatus } from "@/lib/db/repos/quotaRepo.js";

export const dynamic = "force-dynamic";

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
  const keys = [];
  for (const k of rawKeys) keys.push({ ...keyForCaller(k, principal), quota: await getQuotaStatus("key", k.id, k.limits) });
  const usage = principal.userId ? await getUserUsage(principal.userId, { days: 30 }) : null;
  // The person's teams and what each team has used. Other teams are not visible, and
  // neither are the individual members' numbers.
  const teams = [];
  if (principal.userId) {
    for (const t of await getTeamsOfUser(principal.userId)) {
      const usage = await getTeamUsage(t.id, { days: 30 });
      delete usage.byUser;
      const connections = (await listTeamConnections(t.id)).filter((c) => c.isActive);
      const byProvider = {};
      for (const c of connections) byProvider[c.provider] = (byProvider[c.provider] || 0) + 1;
      teams.push({ id: t.id, name: t.name, description: t.description, memberCount: (await listMembers(t.id)).length, providers: byProvider, usage, quota: await getQuotaStatus("team", t.id, t.limits) });
    }
  }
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
