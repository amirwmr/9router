import { NextResponse } from "next/server";
import { listUsers, getApiKeys, getSettings } from "@/lib/localDb";
import { effectiveRole, getAdminRules } from "@/lib/auth/roles";

export const dynamic = "force-dynamic";

// GET /api/users - everybody who signed in through SSO (administrators only, by the guard)
export async function GET() {
  const [users, keys, settings] = await Promise.all([listUsers(), getApiKeys(), getSettings()]);
  const keyCount = {};
  for (const k of keys) if (k.ownerUserId) keyCount[k.ownerUserId] = (keyCount[k.ownerUserId] || 0) + 1;
  const rules = getAdminRules(settings);
  return NextResponse.json({
    users: users.map((u) => {
      const { role, source } = effectiveRole(u, settings);
      return { ...u, effectiveRole: role, roleSource: source, keyCount: keyCount[u.id] || 0 };
    }),
    adminRules: { users: rules.users, groups: rules.groups, claim: rules.claim },
  });
}
