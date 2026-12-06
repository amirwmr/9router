import { NextResponse } from "next/server";
import { getUserById, updateUser, getApiKeys, listUsers, getSettings } from "@/lib/localDb";
import { parseDays } from "@/lib/util/text.js";
import { effectiveRole } from "@/lib/auth/roles";
import { isPasswordLoginBlocked } from "@/lib/auth/passwordLogin";
import { getUserUsage } from "@/lib/db/repos/userUsageRepo.js";

export const dynamic = "force-dynamic";

// GET /api/users/[id] - one person with their keys and usage
export async function GET(request, { params }) {
  const { id } = await params;
  const user = await getUserById(id);
  if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 });
  const url = new URL(request.url);
  const days = parseDays(url.searchParams.get("days"));
  return NextResponse.json({
    user,
    keys: await getApiKeys({ ownerUserId: id }),
    usage: await getUserUsage(id, { days }),
  });
}

// PATCH /api/users/[id] - { role: "admin"|"user"|null (back to config), disabled: boolean }
export async function PATCH(request, { params }) {
  const { id } = await params;
  const body = await request.json().catch(() => ({}));
  const existing = await getUserById(id);
  if (!existing) return NextResponse.json({ error: "User not found" }, { status: 404 });
  const patch = {};
  if (Object.hasOwn(body, "role")) {
    if (body.role !== null && body.role !== "admin" && body.role !== "user") {
      return NextResponse.json({ error: "role must be admin, user or null" }, { status: 400 });
    }
    patch.role = body.role;
  }
  if (Object.hasOwn(body, "disabled")) patch.disabled = body.disabled === true;

  // Do not lock everybody out: when the change leaves no enabled administrator and the
  // password login cannot step in, the dashboard could only be repaired by editing the database.
  const settings = await getSettings();
  if (settings.requireLogin !== false && isPasswordLoginBlocked(settings)) {
    const after = (u) => {
      const next = u.id === id ? { ...u, ...(Object.hasOwn(patch, "disabled") ? { disabled: patch.disabled } : {}) } : u;
      if (u.id === id && Object.hasOwn(patch, "role")) {
        if (patch.role === null) next.roleLocked = false;
        else { next.role = patch.role; next.roleLocked = true; }
      }
      return !next.disabled && effectiveRole(next, settings).role === "admin";
    };
    const stillAdmin = (await listUsers()).some(after);
    if (!stillAdmin) {
      return NextResponse.json(
        { error: "This would leave no administrator who can sign in. Promote another person first." },
        { status: 409 },
      );
    }
  }
  const user = await updateUser(id, patch);
  return NextResponse.json({ user });
}
