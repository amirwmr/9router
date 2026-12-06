import { NextResponse } from "next/server";
import { getApiKeyById, rotateApiKey } from "@/lib/localDb";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { userScope } from "@/lib/auth/principal";

export const dynamic = "force-dynamic";

// POST /api/keys/[id]/rotate - issue a new key string; the old one stops working at once.
export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const existing = await getApiKeyById(id);
    const scope = await userScope(request);
    if (!existing || (scope && existing.ownerUserId !== scope.userId)) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }
    const rotated = await rotateApiKey(id, await getConsistentMachineId());
    return NextResponse.json({ key: rotated.key, id: rotated.id, name: rotated.name });
  } catch (error) {
    console.log("Error rotating key:", error);
    return NextResponse.json({ error: "Failed to rotate key" }, { status: 500 });
  }
}
