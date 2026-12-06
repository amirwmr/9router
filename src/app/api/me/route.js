import { NextResponse } from "next/server";
import { getApiKeys, getSettings } from "@/lib/localDb";
import { resolvePrincipal } from "@/lib/auth/principal";
import { getUserUsage } from "@/lib/db/repos/userUsageRepo.js";

export const dynamic = "force-dynamic";

// GET /api/me - the signed-in person, their keys and their usage
export async function GET(request) {
  const principal = await resolvePrincipal(request);
  if (!principal) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const settings = await getSettings();
  const user = principal.user
    ? { id: principal.user.id, username: principal.user.username, email: principal.user.email, name: principal.user.name, groups: principal.user.groups }
    : null;
  const keys = principal.userId ? await getApiKeys({ ownerUserId: principal.userId }) : [];
  const usage = principal.userId ? await getUserUsage(principal.userId, { days: 30 }) : null;
  return NextResponse.json({
    role: principal.role,
    roleSource: principal.roleSource || null,
    user,
    keys,
    usage,
    selfService: settings.userKeySelfService !== false,
  });
}
