// Delivers notification events to one incoming webhook (Mattermost, Slack, or anything
// that accepts {"text": "..."}). The URL is a setting (`notifyWebhookUrl`); without it
// events are dropped silently. Delivery is best effort: a short timeout and two retries,
// never anything that can slow down or fail the request that caused the event.
import { getSettings } from "../db/repos/settingsRepo.js";
import { getUserById } from "../db/repos/usersRepo.js";
import { getTeamById } from "../db/repos/teamsRepo.js";
import { onNotify } from "./events.js";

export function isValidWebhookUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === "https:" || u.protocol === "http:";
  } catch { return false; }
}

const fmt = (n) => Number(n).toLocaleString("en-US");

function limitsText(l = {}) {
  const parts = [];
  if (l.dailyTokens != null) parts.push(`${fmt(l.dailyTokens)} tokens/day`);
  if (l.monthlyTokens != null) parts.push(`${fmt(l.monthlyTokens)} tokens/month`);
  if (l.totalTokens != null) parts.push(`${fmt(l.totalTokens)} tokens total`);
  if (l.rpm != null) parts.push(`${l.rpm} req/min`);
  if (l.maxConcurrent != null) parts.push(`${l.maxConcurrent} streams`);
  return parts.join(", ");
}

/** One short text per event; `link` is appended when the gateway knows its public URL. */
export function formatEvent(e, { baseUrl = "" } = {}) {
  const at = (path) => (baseUrl ? `\n${baseUrl.replace(/\/+$/, "")}${path}` : "");
  switch (e.type) {
    case "keyRequest.created": {
      const wants = [e.models?.length ? `models: ${e.models.join(", ")}` : "", limitsText(e.limits), e.expiresAt ? `until ${e.expiresAt.slice(0, 10)}` : ""].filter(Boolean).join("; ");
      return `:key: New key request from ${e.userName}${e.teamName ? ` (team ${e.teamName})` : ""}: "${e.name}"${e.purpose ? `\nPurpose: ${e.purpose}` : ""}${wants ? `\nWants: ${wants}` : ""}${at("/dashboard/key-requests")}`;
    }
    case "keyRequest.approved":
      return `:white_check_mark: Key request "${e.name}" from ${e.userName} approved by ${e.decidedBy || "an administrator"}${e.teamName ? ` for team ${e.teamName}` : ""}.`;
    case "keyRequest.rejected":
      return `:no_entry: Key request "${e.name}" from ${e.userName} rejected by ${e.decidedBy || "an administrator"}${e.reason ? `: ${e.reason}` : "."}`;
    case "quota.threshold": {
      const who = e.scope === "team" ? `Team ${e.scopeName}` : `Key ${e.scopeName}`;
      const icon = e.percent >= 100 ? ":rotating_light:" : ":warning:";
      return `${icon} ${who} is at ${e.percent}% of its ${e.label} (${fmt(e.used)} of ${fmt(e.limit)} tokens)${e.resetAt ? `, resets ${e.resetAt}` : ""}.`;
    }
    case "key.expiring":
      return `:hourglass: Key "${e.keyName}"${e.ownerName ? ` of ${e.ownerName}` : ""}${e.teamName ? ` (team ${e.teamName})` : ""} expires on ${String(e.expiresAt).slice(0, 10)}.${at("/dashboard/endpoint")}`;
    case "test":
      return `:white_check_mark: Test notification from the gateway.`;
    default:
      return `Gateway event ${e.type}`;
  }
}

export async function postWebhook(url, text, { fetchImpl = fetch, timeoutMs = 5000, retries = 2 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return { ok: true, status: res.status };
      lastError = new Error(`webhook answered ${res.status}`);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) break; // our fault: do not retry
    } catch (e) {
      lastError = e;
    }
    if (attempt < retries) await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
  }
  return { ok: false, error: lastError?.message || "failed" };
}

// Names for the events that only carry ids.
async function enrich(event) {
  const out = { ...event };
  if (event.userId && !out.userName) {
    const u = await getUserById(event.userId);
    out.userName = u?.name || u?.username || u?.email || event.userId;
  }
  if (event.ownerUserId && !out.ownerName) {
    const u = await getUserById(event.ownerUserId);
    out.ownerName = u?.name || u?.username || u?.email || "";
  }
  if (event.teamId && !out.teamName) out.teamName = (await getTeamById(event.teamId))?.name || "";
  return out;
}

export async function deliver(event, deps = {}) {
  const settings = await getSettings();
  const url = settings.notifyWebhookUrl;
  if (!url || !isValidWebhookUrl(url)) return { skipped: true };
  const baseUrl = process.env.BASE_URL || process.env.NEXT_PUBLIC_BASE_URL || "";
  const text = formatEvent(await enrich(event), { baseUrl });
  const result = await postWebhook(url, text, deps);
  if (!result.ok) console.warn(`[Notify] webhook failed: ${result.error}`);
  return result;
}

let stop = null;
/** Connect the event hub to the webhook (once per process). */
export function startWebhookTransport() {
  if (stop) return;
  stop = onNotify((event) => deliver(event));
}
