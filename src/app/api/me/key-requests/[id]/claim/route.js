import { NextResponse } from "next/server";
import { claimKeyRequest } from "@/lib/localDb";
import { resolvePrincipal } from "@/lib/auth/principal";

export const dynamic = "force-dynamic";

// POST /api/me/key-requests/[id]/claim - the key string of an approved request, once.
// After that the key is listed masked; rotate it to get a new string.
export async function POST(request, { params }) {
  const principal = await resolvePrincipal(request);
  if (!principal?.userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  const key = await claimKeyRequest(id, principal.userId);
  if (!key) return NextResponse.json({ error: "Nothing to claim: the request is not approved, or the key was already shown" }, { status: 404 });
  return NextResponse.json({ key: key.key, id: key.id, name: key.name }, { headers: { "Cache-Control": "no-store" } });
}
