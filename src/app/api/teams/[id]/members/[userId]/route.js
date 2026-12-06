import { NextResponse } from "next/server";
import { removeMember } from "@/lib/localDb";

// DELETE /api/teams/[id]/members/[userId] - also switches off that person's keys of this team
export async function DELETE(request, { params }) {
  const { id, userId } = await params;
  const removed = await removeMember(id, userId);
  if (!removed) return NextResponse.json({ error: "Not a member" }, { status: 404 });
  return NextResponse.json({ message: "Member removed" });
}
