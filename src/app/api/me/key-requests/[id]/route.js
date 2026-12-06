import { NextResponse } from "next/server";
import { cancelKeyRequest } from "@/lib/localDb";
import { resolvePrincipal } from "@/lib/auth/principal";

// DELETE /api/me/key-requests/[id] - withdraw a request nobody has decided yet
export async function DELETE(request, { params }) {
  const principal = await resolvePrincipal(request);
  if (!principal?.userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  if (!(await cancelKeyRequest(id, principal.userId))) return NextResponse.json({ error: "No such pending request" }, { status: 404 });
  return NextResponse.json({ message: "Request withdrawn" });
}
