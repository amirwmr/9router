import { NextResponse } from "next/server";
import { deleteApiKey, getApiKeyById, updateApiKey, getTeamById, isMember } from "@/lib/localDb";
import { validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { userScope } from "@/lib/auth/principal";
import { keyForCaller } from "@/lib/auth/keyView";
import { validateLimitsInput } from "@/lib/quota/limits.js";
import { getQuotaStatus } from "@/lib/db/repos/quotaRepo.js";

// A person who is not an administrator reaches only their own keys; to them a key
// owned by somebody else does not exist.
async function loadVisibleKey(request, id) {
  const key = await getApiKeyById(id);
  if (!key) return { scope: null, key: null };
  const scope = await userScope(request);
  if (scope && key.ownerUserId !== scope.userId) return { scope, key: null };
  return { scope, key };
}

// GET /api/keys/[id] - Get single key
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const { scope, key } = await loadVisibleKey(request, id);
    if (!key) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }
    return NextResponse.json({ key: keyForCaller(key, scope), quota: await getQuotaStatus("key", key.id, key.limits) });
  } catch (error) {
    console.log("Error fetching key:", error);
    return NextResponse.json({ error: "Failed to fetch key" }, { status: 500 });
  }
}

const fail = (status, error) => NextResponse.json({ error }, { status });

// The on/off part of an update: { data } to apply, or { status, error } to answer with.
async function switchChange(isActive, existing, scope) {
  if (isActive === undefined) return { data: {} };
  // A person who was taken out of the team cannot switch the team's key back on.
  if (scope && isActive === true && existing.teamId && !(await isMember(existing.teamId, scope.userId))) {
    return { status: 403, error: "You are no longer a member of this key's team" };
  }
  if (typeof isActive !== "boolean") return { status: 400, error: "isActive must be true or false" };
  if (!scope) return { data: { isActive, disabledByAdmin: !isActive } };
  // A person cannot undo what an administrator switched off.
  if (isActive && existing.disabledByAdmin) return { status: 403, error: "This key was disabled by an administrator" };
  return { data: { isActive } };
}

// The administrator-only part: allow-list, limits, owner and team.
async function adminChanges({ access, ownerUserId, teamId, limits }) {
  const data = {};
  if (access !== undefined) {
    const checked = validateKeyAccessInput(access);
    if (!checked.ok) return { status: 400, error: checked.error };
    data.access = checked.value;
  }
  if (limits !== undefined) {
    const checked = validateLimitsInput(limits, { withExpiry: true });
    if (!checked.ok) return { status: 400, error: checked.error };
    data.limits = checked.value;
  }
  if (ownerUserId !== undefined) data.ownerUserId = ownerUserId || null;
  if (teamId !== undefined) {
    if (teamId && !(await getTeamById(teamId))) return { status: 400, error: "Team not found" };
    data.teamId = teamId || null;
  }
  return { data };
}

// PUT /api/keys/[id] - Update key (users: switch their own key on/off; admins: also the allow-list and the owner)
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();

    const { scope, key: existing } = await loadVisibleKey(request, id);
    if (!existing) return fail(404, "Key not found");

    const switched = await switchChange(body.isActive, existing, scope);
    if (switched.error) return fail(switched.status, switched.error);

    const asksAdminFields = [body.access, body.ownerUserId, body.teamId, body.limits].some((v) => v !== undefined);
    if (asksAdminFields && scope) return fail(403, "Administrator access required");
    const admin = await adminChanges(body);
    if (admin.error) return fail(admin.status, admin.error);

    const updated = await updateApiKey(id, { ...switched.data, ...admin.data });
    return NextResponse.json({ key: keyForCaller(updated, scope) });
  } catch (error) {
    console.log("Error updating key:", error);
    return NextResponse.json({ error: "Failed to update key" }, { status: 500 });
  }
}

// DELETE /api/keys/[id] - Delete API key
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const { key } = await loadVisibleKey(request, id);
    if (!key) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }

    const deleted = await deleteApiKey(id);
    if (!deleted) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }

    return NextResponse.json({ message: "Key deleted successfully" });
  } catch (error) {
    console.log("Error deleting key:", error);
    return NextResponse.json({ error: "Failed to delete key" }, { status: 500 });
  }
}
