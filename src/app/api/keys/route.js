import { NextResponse } from "next/server";
import { getApiKeys, createApiKey, getSettings } from "@/lib/localDb";
import { resolveMemberTeam, resolveAdminTeam } from "@/lib/auth/teamChoice.js";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { resolvePrincipal, userScope } from "@/lib/auth/principal";
import { keyForCaller } from "@/lib/auth/keyView";

export const dynamic = "force-dynamic";

// GET /api/keys - List API keys (an administrator sees all, a user only their own)
export async function GET(request) {
  try {
    const scope = await userScope(request);
    const keys = await getApiKeys(scope ? { ownerUserId: scope.userId } : {});
    return NextResponse.json({ keys: keys.map((k) => keyForCaller(k, scope)) });
  } catch (error) {
    console.log("Error fetching keys:", error);
    return NextResponse.json({ error: "Failed to fetch keys" }, { status: 500 });
  }
}

// POST /api/keys - Create new API key
export async function POST(request) {
  try {
    const body = await request.json();
    const { name } = body;

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    const principal = await resolvePrincipal(request);
    const isUser = principal && principal.role !== "admin";
    if (isUser) {
      const settings = await getSettings();
      if (settings.userKeySelfService === false) {
        return NextResponse.json({ error: "Creating keys is disabled. Ask an administrator." }, { status: 403 });
      }
    }

    // Every key of a person belongs to one of their teams (once teams exist at all);
    // an administrator may also create a key for any team, or none.
    const team = isUser ? await resolveMemberTeam(principal.userId, body.teamId) : await resolveAdminTeam(body.teamId);
    if (team.error) return NextResponse.json({ error: team.error }, { status: team.status });
    const { teamId } = team;

    // Always get machineId from server
    const machineId = await getConsistentMachineId();
    const apiKey = await createApiKey(name, machineId, { ownerUserId: principal?.userId || null, teamId });

    return NextResponse.json({
      key: apiKey.key,
      name: apiKey.name,
      id: apiKey.id,
      machineId: apiKey.machineId,
      teamId: apiKey.teamId,
    }, { status: 201 });
  } catch (error) {
    console.log("Error creating key:", error);
    return NextResponse.json({ error: "Failed to create key" }, { status: 500 });
  }
}
