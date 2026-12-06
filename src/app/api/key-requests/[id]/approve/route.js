import { NextResponse } from "next/server";
import { approveKeyRequest, getKeyRequest, getUserById, getTeamById } from "@/lib/localDb";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { resolvePrincipal } from "@/lib/auth/principal";
import { validateLimitsInput } from "@/lib/quota/limits.js";
import { emit } from "@/lib/notify/events.js";

export const dynamic = "force-dynamic";

// POST /api/key-requests/[id]/approve - optionally { name?, teamId?, models?, limits?, expiresAt? }
// as last-minute edits. Creates the key for the requester (shown to them once, in their dashboard).
export async function POST(request, { params }) {
  const { id } = await params;
  const body = await request.json().catch(() => ({}));
  const grant = {};
  if (body.name) {
    grant.name = String(body.name).trim();
    if (grant.name.length > 100) return NextResponse.json({ error: "Name must be at most 100 characters" }, { status: 400 });
  }
  if (body.teamId !== undefined) grant.teamId = body.teamId || null;
  if (body.models !== undefined) {
    grant.models = Array.isArray(body.models) ? body.models : [];
    if (grant.models.length > 50 || grant.models.some((m) => String(m).length > 200)) return NextResponse.json({ error: "Too many or too long model names" }, { status: 400 });
  }
  if (body.limits !== undefined || body.expiresAt !== undefined) {
    const checked = validateLimitsInput({ ...(body.limits || {}), ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}) }, { withExpiry: true });
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
    const { expiresAt, ...limits } = checked.value;
    if (body.limits !== undefined) grant.limits = limits;
    if (expiresAt && new Date(expiresAt) <= new Date()) return NextResponse.json({ error: "The expiry date must be in the future" }, { status: 400 });
    if (expiresAt !== undefined) grant.expiresAt = expiresAt;
  }
  const principal = await resolvePrincipal(request);
  const decider = principal?.user ? (principal.user.name || principal.user.username) : "administrator";
  try {
    const approved = await approveKeyRequest(id, grant, { decidedBy: decider, machineId: await getConsistentMachineId() });
    const user = await getUserById(approved.userId);
    emit({
      type: "keyRequest.approved", requestId: id, userId: approved.userId, userName: user?.name || user?.username,
      teamName: approved.teamId ? (await getTeamById(approved.teamId))?.name : "", name: approved.granted?.name || approved.name, decidedBy: decider,
    });
    return NextResponse.json({ request: approved });
  } catch (e) {
    const status = /not found/i.test(e.message) ? 404 : /already/i.test(e.message) ? 409 : 400;
    return NextResponse.json({ error: e.message }, { status });
  }
}
