import { NextResponse } from "next/server";
import { assignConnection } from "@/lib/localDb";

export const dynamic = "force-dynamic";

// PUT /api/providers/[id]/team - { teamId: string|null, shared?: boolean }
// A connection belongs to at most one team, or is shared by every team when an
// administrator says so. { teamId: null, shared: false } releases it.
export async function PUT(request, { params }) {
  const { id } = await params;
  const body = await request.json().catch(() => ({}));
  const shared = body.shared === true;
  const teamId = shared ? null : (body.teamId || null);
  try {
    const conn = await assignConnection(id, { teamId, shared });
    return NextResponse.json({ id: conn.id, teamId: conn.teamId || null, shared: conn.teamShared === true });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: /not found/i.test(e.message) ? 404 : 400 });
  }
}
