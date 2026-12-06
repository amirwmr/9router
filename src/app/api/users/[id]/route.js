import { NextResponse } from "next/server";
import { getUserById, updateUser, getApiKeys } from "@/lib/localDb";
import { getUserUsage } from "@/lib/db/repos/userUsageRepo.js";

export const dynamic = "force-dynamic";

// GET /api/users/[id] - one person with their keys and usage
export async function GET(request, { params }) {
  const { id } = await params;
  const user = await getUserById(id);
  if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 });
  const url = new URL(request.url);
  const days = Math.min(Math.max(parseInt(url.searchParams.get("days") || "30", 10) || 30, 0), 365);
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
  const user = await updateUser(id, patch);
  return NextResponse.json({ user });
}
