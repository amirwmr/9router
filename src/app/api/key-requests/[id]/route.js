import { NextResponse } from "next/server";
import { getKeyRequest, editKeyRequest, getTeamById } from "@/lib/localDb";
import { nameError, parseTerms } from "@/lib/requests/terms.js";

export const dynamic = "force-dynamic";

const bad = (error) => NextResponse.json({ error }, { status: 400 });

export async function GET(request, { params }) {
  const { id } = await params;
  const r = await getKeyRequest(id);
  return r ? NextResponse.json({ request: r }) : NextResponse.json({ error: "Request not found" }, { status: 404 });
}

// The edit asked for: { name?, teamId?, models?, limits?, expiresAt? } -> { patch } or { error }.
async function patchFromBody(body) {
  const patch = {};
  if (body.name !== undefined) {
    patch.name = String(body.name).trim();
    const invalid = nameError(patch.name);
    if (invalid) return { error: invalid };
  }
  if (body.teamId !== undefined) {
    if (body.teamId && !(await getTeamById(body.teamId))) return { error: "Team not found" };
    patch.teamId = body.teamId || null;
  }
  if (body.models !== undefined) patch.models = Array.isArray(body.models) ? body.models : [];
  const parsed = parseTerms(body);
  if (!parsed.ok) return { error: parsed.error };
  return { patch: { ...patch, ...parsed.terms } };
}

// PATCH /api/key-requests/[id] - an administrator edits the terms of a pending request:
// { name?, teamId?, models?, limits?, expiresAt? }. Approving then grants the edited terms.
export async function PATCH(request, { params }) {
  const { id } = await params;
  const body = await request.json().catch(() => ({}));
  const { patch, error } = await patchFromBody(body);
  if (error) return bad(error);
  const updated = await editKeyRequest(id, patch);
  if (!updated) return NextResponse.json({ error: "Request not found or already decided" }, { status: 404 });
  return NextResponse.json({ request: updated });
}
