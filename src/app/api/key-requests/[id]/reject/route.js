import { NextResponse } from "next/server";
import { rejectKeyRequest, getKeyRequest, getUserById, getTeamById } from "@/lib/localDb";
import { resolvePrincipal } from "@/lib/auth/principal";
import { emit } from "@/lib/notify/events.js";

export const dynamic = "force-dynamic";

// POST /api/key-requests/[id]/reject - { reason } (required: the requester reads it)
export async function POST(request, { params }) {
  const { id } = await params;
  const body = await request.json().catch(() => ({}));
  const reason = String(body.reason || "").trim();
  if (!reason) return NextResponse.json({ error: "Give a reason: the requester will read it" }, { status: 400 });
  if (reason.length > 1000) return NextResponse.json({ error: "The reason is too long" }, { status: 400 });
  const principal = await resolvePrincipal(request);
  const decider = principal?.user ? (principal.user.name || principal.user.username) : "administrator";
  const rejected = await rejectKeyRequest(id, { decidedBy: decider, reason });
  if (!rejected) {
    return NextResponse.json({ error: (await getKeyRequest(id)) ? "Request is already decided" : "Request not found" }, { status: (await getKeyRequest(id)) ? 409 : 404 });
  }
  const user = await getUserById(rejected.userId);
  emit({
    type: "keyRequest.rejected", requestId: id, userId: rejected.userId, userName: user?.name || user?.username,
    teamName: rejected.teamId ? (await getTeamById(rejected.teamId))?.name : "", name: rejected.name, decidedBy: decider, reason,
  });
  return NextResponse.json({ request: rejected });
}
