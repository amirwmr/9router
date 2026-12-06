import { NextResponse } from "next/server";
import { getTeamById, getUserById, addMember } from "@/lib/localDb";

// POST /api/teams/[id]/members - { userId }
export async function POST(request, { params }) {
  const { id } = await params;
  if (!(await getTeamById(id))) return NextResponse.json({ error: "Team not found" }, { status: 404 });
  const { userId } = await request.json().catch(() => ({}));
  if (!userId || !(await getUserById(userId))) return NextResponse.json({ error: "User not found" }, { status: 404 });
  await addMember(id, userId, "manual");
  return NextResponse.json({ message: "Member added" }, { status: 201 });
}
