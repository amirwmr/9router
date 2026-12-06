import { NextResponse } from "next/server";
import { approveKeyRequest, getUserById, getTeamById } from "@/lib/localDb";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { resolvePrincipal } from "@/lib/auth/principal";
import { emit } from "@/lib/notify/events.js";
import { modelsError, parseTerms } from "@/lib/requests/terms.js";

export const dynamic = "force-dynamic";

const bad = (error) => NextResponse.json({ error }, { status: 400 });

// The terms an administrator changes while approving: { name?, teamId?, models?, limits?, expiresAt? }.
// Returns { grant } or { error }.
function grantFromBody(body) {
  const grant = {};
  if (body.name) {
    grant.name = String(body.name).trim();
    if (grant.name.length > 100) return { error: "Name must be at most 100 characters" };
  }
  if (body.teamId !== undefined) grant.teamId = body.teamId || null;
  if (body.models !== undefined) {
    grant.models = Array.isArray(body.models) ? body.models : [];
    const tooMany = modelsError(grant.models);
    if (tooMany) return { error: tooMany };
  }
  const parsed = parseTerms(body, { requireFuture: true });
  if (!parsed.ok) return { error: parsed.error };
  return { grant: { ...grant, ...parsed.terms } };
}

// The status of a refused approval: not found 404, already decided 409, anything else 400.
function statusOf(message) {
  if (/not found/i.test(message)) return 404;
  return /already/i.test(message) ? 409 : 400;
}

// POST /api/key-requests/[id]/approve - optionally { name?, teamId?, models?, limits?, expiresAt? }
// as last-minute edits. Creates the key for the requester (shown to them once, in their dashboard).
export async function POST(request, { params }) {
  const { id } = await params;
  const body = await request.json().catch(() => ({}));
  const { grant, error } = grantFromBody(body);
  if (error) return bad(error);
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
    return NextResponse.json({ error: e.message }, { status: statusOf(e.message) });
  }
}
