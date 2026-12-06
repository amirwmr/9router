import { NextResponse } from "next/server";
import {
  createKeyRequest, listKeyRequests, getTeamsOfUser, countTeams, getTeamById, getUserById,
} from "@/lib/localDb";
import { resolvePrincipal } from "@/lib/auth/principal";
import { validateLimitsInput } from "@/lib/quota/limits.js";
import { normalizeAllowList } from "@/shared/utils/keyAccess.js";
import { emit } from "@/lib/notify/events.js";

export const dynamic = "force-dynamic";

// Only people who signed in through SSO have a user row to attach a request to.
async function requester(request) {
  const principal = await resolvePrincipal(request);
  if (!principal) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  if (!principal.userId) return { error: NextResponse.json({ error: "Key requests are for people who signed in through SSO" }, { status: 400 }) };
  return { principal };
}

// GET /api/me/key-requests - my requests and what became of them
export async function GET(request) {
  const { principal, error } = await requester(request);
  if (error) return error;
  const out = [];
  for (const r of await listKeyRequests({ userId: principal.userId })) {
    const team = r.teamId ? await getTeamById(r.teamId) : null;
    // `granted` is what the key ended up with; the key string itself is only given by /claim
    out.push({ ...r, teamName: team?.name || null });
  }
  return NextResponse.json({ requests: out });
}

// POST /api/me/key-requests - { teamId?, name, purpose, models?: [], limits?: {}, expiresAt? }
export async function POST(request) {
  const { principal, error } = await requester(request);
  if (error) return error;
  const body = await request.json().catch(() => ({}));

  const name = String(body.name || "").trim();
  const purpose = String(body.purpose || "").trim();
  if (!name || name.length > 100) return NextResponse.json({ error: "Name is required (up to 100 characters)" }, { status: 400 });
  if (purpose.length < 5 || purpose.length > 1000) return NextResponse.json({ error: "Say what the key is for (5 to 1000 characters)" }, { status: 400 });

  const models = normalizeAllowList(body.models || []);
  if (models.length > 50 || models.some((m) => m.length > 200)) return NextResponse.json({ error: "Too many or too long model names" }, { status: 400 });

  const checked = validateLimitsInput({ ...(body.limits || {}), ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt } : {}) }, { withExpiry: true });
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
  const { expiresAt = null, ...limits } = checked.value;
  if (expiresAt && new Date(expiresAt) <= new Date()) return NextResponse.json({ error: "The expiry date must be in the future" }, { status: 400 });

  // The team: one of mine, once teams exist.
  let teamId = null;
  if ((await countTeams()) > 0) {
    const mine = await getTeamsOfUser(principal.userId);
    if (mine.length === 0) return NextResponse.json({ error: "You are not in a team yet. Ask an administrator to add you to one." }, { status: 403 });
    const chosen = body.teamId ? mine.find((t) => t.id === body.teamId) : (mine.length === 1 ? mine[0] : null);
    if (!chosen) return NextResponse.json({ error: body.teamId ? "You are not a member of that team" : "teamId is required: you are in several teams" }, { status: 400 });
    teamId = chosen.id;
  }

  let created;
  try {
    created = await createKeyRequest({ userId: principal.userId, teamId, name, purpose, wanted: { models, limits, expiresAt } });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 429 });
  }
  const user = await getUserById(principal.userId);
  emit({
    type: "keyRequest.created", requestId: created.id, userId: principal.userId, userName: user?.name || user?.username,
    teamId, name, purpose, models, limits, expiresAt,
  });
  return NextResponse.json({ request: created }, { status: 201 });
}
