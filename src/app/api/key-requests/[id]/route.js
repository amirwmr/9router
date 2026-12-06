import { NextResponse } from "next/server";
import { getKeyRequest, editKeyRequest, getTeamById } from "@/lib/localDb";
import { validateLimitsInput } from "@/lib/quota/limits.js";

export const dynamic = "force-dynamic";

export async function GET(request, { params }) {
  const { id } = await params;
  const r = await getKeyRequest(id);
  return r ? NextResponse.json({ request: r }) : NextResponse.json({ error: "Request not found" }, { status: 404 });
}

// PATCH /api/key-requests/[id] - an administrator edits the terms of a pending request:
// { name?, teamId?, models?, limits?, expiresAt? }. Approving then grants the edited terms.
export async function PATCH(request, { params }) {
  const { id } = await params;
  const body = await request.json().catch(() => ({}));
  const patch = {};
  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name || name.length > 100) return NextResponse.json({ error: "Name is required (up to 100 characters)" }, { status: 400 });
    patch.name = name;
  }
  if (body.teamId !== undefined) {
    if (body.teamId && !(await getTeamById(body.teamId))) return NextResponse.json({ error: "Team not found" }, { status: 400 });
    patch.teamId = body.teamId || null;
  }
  if (body.models !== undefined) patch.models = Array.isArray(body.models) ? body.models : [];
  if (body.limits !== undefined || body.expiresAt !== undefined) {
    const checked = validateLimitsInput({ ...(body.limits || {}), ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}) }, { withExpiry: true });
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
    const { expiresAt, ...limits } = checked.value;
    if (body.limits !== undefined) patch.limits = limits;
    if (expiresAt !== undefined) patch.expiresAt = expiresAt;
  }
  const updated = await editKeyRequest(id, patch);
  if (!updated) return NextResponse.json({ error: "Request not found or already decided" }, { status: 404 });
  return NextResponse.json({ request: updated });
}
