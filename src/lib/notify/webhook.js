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

/**
 * Text that a person typed (key name, purpose, user name, team name), made safe for a chat
 * webhook: one line, cut to `max`, shown as a code span, and nothing in it can notify
 * people (@all, @here, @channel, <!channel>, <@U1>) or turn into a link, a mention or a
 * fake line. Code spans are not parsed as markdown by Mattermost or Slack; the characters
 * that would still be interpreted are replaced as well.
 */
export function safeText(value, max = 200) {
  let s = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  if (s.length > max) s = `${s.slice(0, max - 1)}…`;
  s = s.replace(/@/g, "@\u200b").replace(/</g, "\u2039").replace(/>/g, "\u203a").replace(/`/g, "'").replace(/\|/g, "\u2223");
  return `\`${s}\``;
}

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
  const t = (v, max) => safeText(v, max);
  switch (e.type) {
    case "keyRequest.created": {
      const wants = [e.models?.length ? `models: ${t(e.models.slice(0, 20).join(", "), 300)}` : "", limitsText(e.limits), e.expiresAt ? `until ${String(e.expiresAt).slice(0, 10)}` : ""].filter(Boolean).join("; ");
      return `:key: New key request from ${t(e.userName, 100)}${e.teamName ? ` (team ${t(e.teamName, 100)})` : ""}: ${t(e.name, 100)}${e.purpose ? `\nPurpose: ${t(e.purpose, 300)}` : ""}${wants ? `\nWants: ${wants}` : ""}${at("/dashboard/key-requests")}`;
    }
    case "keyRequest.approved":
      return `:white_check_mark: Key request ${t(e.name, 100)} from ${t(e.userName, 100)} approved by ${e.decidedBy ? t(e.decidedBy, 100) : "an administrator"}${e.teamName ? ` for team ${t(e.teamName, 100)}` : ""}.`;
    case "keyRequest.rejected":
      return `:no_entry: Key request ${t(e.name, 100)} from ${t(e.userName, 100)} rejected by ${e.decidedBy ? t(e.decidedBy, 100) : "an administrator"}${e.reason ? `: ${t(e.reason, 300)}` : "."}`;
    case "quota.threshold": {
      const who = e.scope === "team" ? `Team ${t(e.scopeName, 100)}` : `Key ${t(e.scopeName, 100)}`;
      const icon = e.percent >= 100 ? ":rotating_light:" : ":warning:";
      return `${icon} ${who} is at ${Number(e.percent)}% of its ${t(e.label, 60)} (${fmt(e.used)} of ${fmt(e.limit)} tokens)${e.resetAt ? `, resets ${String(e.resetAt).slice(0, 25)}` : ""}.`;
    }
    case "key.expiring":
      return `:hourglass: Key ${t(e.keyName, 100)}${e.ownerName ? ` of ${t(e.ownerName, 100)}` : ""}${e.teamName ? ` (team ${t(e.teamName, 100)})` : ""} expires on ${String(e.expiresAt).slice(0, 10)}.${at("/dashboard/endpoint")}`;
    case "test":
      return `:white_check_mark: Test notification from the gateway.`;
    default:
      return `Gateway event ${t(e.type, 60)}`;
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
        // A webhook URL is a bearer secret: never follow it to another host.
        redirect: "manual",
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
