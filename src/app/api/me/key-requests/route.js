import { NextResponse } from "next/server";
import {
  createKeyRequest, listKeyRequests, getTeamById, getUserById,
} from "@/lib/localDb";
import { resolvePrincipal } from "@/lib/auth/principal";
import { nameError, modelsError, parseTerms } from "@/lib/requests/terms.js";
import { resolveMemberTeam } from "@/lib/auth/teamChoice.js";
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
  const list = await listKeyRequests({ userId: principal.userId });
  // `granted` is what the key ended up with; the key string itself is only given by /claim
  const out = await Promise.all(list.map(async (r) => ({ ...r, teamName: r.teamId ? (await getTeamById(r.teamId))?.name || null : null })));
  return NextResponse.json({ requests: out });
}

const badRequest = (error, status = 400) => NextResponse.json({ error }, { status });

// What the person asked for, checked: { wanted: { name, purpose, models, limits, expiresAt } } or { error }.
function readRequestBody(body) {
  const name = String(body.name || "").trim();
  const purpose = String(body.purpose || "").trim();
  const invalidName = nameError(name);
  if (invalidName) return { error: invalidName };
  if (purpose.length < 5 || purpose.length > 1000) return { error: "Say what the key is for (5 to 1000 characters)" };

  const models = normalizeAllowList(body.models || []);
  const tooMany = modelsError(models);
  if (tooMany) return { error: tooMany };

  const parsed = parseTerms(body, { requireFuture: true });
  if (!parsed.ok) return { error: parsed.error };
  const { limits = {}, expiresAt = null } = parsed.terms;
  return { name, purpose, wanted: { models, limits, expiresAt } };
}

// POST /api/me/key-requests - { teamId?, name, purpose, models?: [], limits?: {}, expiresAt? }
export async function POST(request) {
  const { principal, error } = await requester(request);
  if (error) return error;
  const body = await request.json().catch(() => ({}));

  const read = readRequestBody(body);
  if (read.error) return badRequest(read.error);
  const { name, purpose, wanted } = read;

  // The team: one of mine, once teams exist.
  const team = await resolveMemberTeam(principal.userId, body.teamId);
  if (team.error) return badRequest(team.error, team.status);
  const { teamId } = team;

  let created;
  try {
    created = await createKeyRequest({ userId: principal.userId, teamId, name, purpose, wanted });
  } catch (e) {
    return badRequest(e.message, 429);
  }
  const user = await getUserById(principal.userId);
  emit({
    type: "keyRequest.created", requestId: created.id, userId: principal.userId, userName: user?.name || user?.username,
    teamId, name, purpose, ...wanted,
  });
  return NextResponse.json({ request: created }, { status: 201 });
}
