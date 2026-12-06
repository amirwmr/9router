import { getProviderConnections } from "@/lib/localDb";
import { getTeamById } from "@/lib/db/repos/teamsRepo.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import { getRequestContext, connectionVisibleToTeam } from "./requestContext.js";

/**
 * When a request of a team key finds no account, say so in terms the person can act on:
 * the provider has accounts, just none that belong to the key's team (or are shared).
 * Returns null when the caller has no team or the provider has no account at all.
 */
export async function teamNoAccountMessage(provider) {
  const teamId = getRequestContext()?.teamId;
  if (!teamId) return null;
  const providerId = resolveProviderId(provider);
  const all = await getProviderConnections({ provider: providerId, isActive: true });
  if (all.length === 0 || all.some((c) => connectionVisibleToTeam(c, teamId))) return null;
  const team = await getTeamById(teamId);
  return `Your team "${team?.name || teamId}" has no ${providerId} account. Ask an administrator to assign one to the team.`;
}
