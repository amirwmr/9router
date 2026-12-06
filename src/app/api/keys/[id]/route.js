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

// PUT /api/keys/[id] - Update key (users: switch their own key on/off; admins: also the allow-list and the owner)
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { isActive, access, ownerUserId, teamId, limits } = body;

    const { scope, key: existing } = await loadVisibleKey(request, id);
    if (!existing) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }

    const updateData = {};
    // A person who was taken out of the team cannot switch the team's key back on.
    if (scope && isActive === true && existing.teamId && !(await isMember(existing.teamId, scope.userId))) {
      return NextResponse.json({ error: "You are no longer a member of this key's team" }, { status: 403 });
    }
    if (isActive !== undefined) {
      if (typeof isActive !== "boolean") {
        return NextResponse.json({ error: "isActive must be true or false" }, { status: 400 });
      }
      if (scope) {
        // A person cannot undo what an administrator switched off.
        if (isActive && existing.disabledByAdmin) {
          return NextResponse.json({ error: "This key was disabled by an administrator" }, { status: 403 });
        }
      } else {
        updateData.disabledByAdmin = !isActive;
      }
      updateData.isActive = isActive;
    }
    if (access !== undefined || ownerUserId !== undefined || teamId !== undefined || limits !== undefined) {
      if (scope) return NextResponse.json({ error: "Administrator access required" }, { status: 403 });
    }
    if (access !== undefined) {
      const checked = validateKeyAccessInput(access);
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
      updateData.access = checked.value;
    }
    if (limits !== undefined) {
      const checked = validateLimitsInput(limits, { withExpiry: true });
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
      updateData.limits = checked.value;
    }
    if (ownerUserId !== undefined) updateData.ownerUserId = ownerUserId || null;
    if (teamId !== undefined) {
      if (teamId && !(await getTeamById(teamId))) return NextResponse.json({ error: "Team not found" }, { status: 400 });
      updateData.teamId = teamId || null;
    }

    const updated = await updateApiKey(id, updateData);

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
