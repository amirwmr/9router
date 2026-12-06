// Which team a new key (or key request) of a person belongs to.
import { countTeams, getTeamsOfUser, getTeamById } from "@/lib/localDb";

function pickTeam(mine, wantedId) {
  if (wantedId) return mine.find((t) => t.id === wantedId) || null;
  return mine.length === 1 ? mine[0] : null;
}

/**
 * The team for a person's own key: one of the teams they are in, once teams exist at all.
 * @returns {Promise<{ teamId: string|null } | { status: number, error: string }>}
 */
export async function resolveMemberTeam(userId, wantedId) {
  if ((await countTeams()) === 0) return { teamId: null };
  const mine = await getTeamsOfUser(userId);
  if (mine.length === 0) return { status: 403, error: "You are not in a team yet. Ask an administrator to add you to one." };
  const chosen = pickTeam(mine, wantedId);
  if (chosen) return { teamId: chosen.id };
  return { status: 400, error: wantedId ? "You are not a member of that team" : "teamId is required: you are in several teams" };
}

/** The team for a key an administrator creates: any existing team, or none. */
export async function resolveAdminTeam(wantedId) {
  if (!wantedId) return { teamId: null };
  if (!(await getTeamById(wantedId))) return { status: 400, error: "Team not found" };
  return { teamId: wantedId };
}
