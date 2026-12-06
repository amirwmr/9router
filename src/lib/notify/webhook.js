// Delivers notification events to one incoming webhook (Mattermost, Slack, or anything
// that accepts {"text": "..."}). The URL is a setting (`notifyWebhookUrl`); without it
// events are dropped silently. Delivery is best effort: a short timeout and two retries,
// never anything that can slow down or fail the request that caused the event.
import { getSettings } from "../db/repos/settingsRepo.js";
import { getUserById } from "../db/repos/usersRepo.js";
import { getTeamById } from "../db/repos/teamsRepo.js";
import { onNotify } from "./events.js";
import { untilDone, sleep } from "../db/helpers/serial.js";
import { trimTrailingSlashes } from "../util/text.js";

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
const NEUTRALISED = { "@": "@\u200b", "<": "\u2039", ">": "\u203a", "`": "'", "|": "\u2223" };

export function safeText(value, max = 200) {
  let s = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  if (s.length > max) s = `${s.slice(0, max - 1)}…`;
  s = s.replace(/[@<>`|]/g, (c) => NEUTRALISED[c]);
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

// `render(value)` when there is a value, else "": keeps optional pieces out of nested templates.
const part = (value, render) => (value ? render(value) : "");
const text = (v, max) => safeText(v, max);
const day = (iso) => String(iso).slice(0, 10);
const decider = (e) => (e.decidedBy ? text(e.decidedBy, 100) : "an administrator");

const FORMATTERS = {
  "keyRequest.created": (e, at) => {
    const wants = [
      part(e.models?.length, () => `models: ${text(e.models.slice(0, 20).join(", "), 300)}`),
      limitsText(e.limits),
      part(e.expiresAt, (d) => `until ${day(d)}`),
    ].filter(Boolean).join("; ");
    const team = part(e.teamName, (n) => ` (team ${text(n, 100)})`);
    const purpose = part(e.purpose, (p) => `\nPurpose: ${text(p, 300)}`);
    const wantsLine = part(wants, (w) => `\nWants: ${w}`);
    return `:key: New key request from ${text(e.userName, 100)}${team}: ${text(e.name, 100)}${purpose}${wantsLine}${at("/dashboard/key-requests")}`;
  },
  "keyRequest.approved": (e) => {
    const team = part(e.teamName, (n) => ` for team ${text(n, 100)}`);
    return `:white_check_mark: Key request ${text(e.name, 100)} from ${text(e.userName, 100)} approved by ${decider(e)}${team}.`;
  },
  "keyRequest.rejected": (e) => {
    const reason = part(e.reason, (r) => `: ${text(r, 300)}`) || ".";
    return `:no_entry: Key request ${text(e.name, 100)} from ${text(e.userName, 100)} rejected by ${decider(e)}${reason}`;
  },
  "quota.threshold": (e) => {
    const who = e.scope === "team" ? `Team ${text(e.scopeName, 100)}` : `Key ${text(e.scopeName, 100)}`;
    const icon = e.percent >= 100 ? ":rotating_light:" : ":warning:";
    const resets = part(e.resetAt, (r) => `, resets ${String(r).slice(0, 25)}`);
    return `${icon} ${who} is at ${Number(e.percent)}% of its ${text(e.label, 60)} (${fmt(e.used)} of ${fmt(e.limit)} tokens)${resets}.`;
  },
  "key.expiring": (e, at) => {
    const owner = part(e.ownerName, (n) => ` of ${text(n, 100)}`);
    const team = part(e.teamName, (n) => ` (team ${text(n, 100)})`);
    return `:hourglass: Key ${text(e.keyName, 100)}${owner}${team} expires on ${day(e.expiresAt)}.${at("/dashboard/endpoint")}`;
  },
  test: () => ":white_check_mark: Test notification from the gateway.",
};

/** One short text per event; `link` is appended when the gateway knows its public URL. */
export function formatEvent(e, { baseUrl = "" } = {}) {
  const at = (path) => part(baseUrl, (b) => `\n${trimTrailingSlashes(b)}${path}`);
  const format = FORMATTERS[e.type];
  return format ? format(e, at) : `Gateway event ${text(e.type, 60)}`;
}

export async function postWebhook(url, text, { fetchImpl = fetch, timeoutMs = 5000, retries = 2 } = {}) {
  let lastError;
  let delivered = null;
  // One attempt; true ends the loop (delivered, or the receiver refused for good).
  const attempt = async (n) => {
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(timeoutMs),
        // A webhook URL is a bearer secret: never follow it to another host.
        redirect: "manual",
      });
      if (res.ok) { delivered = { ok: true, status: res.status }; return true; }
      lastError = new Error(`webhook answered ${res.status}`);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return true; // our fault: do not retry
    } catch (e) {
      lastError = e;
    }
    if (n < retries) await sleep(300 * (n + 1));
    return false;
  };
  await untilDone(attempt, retries + 1);
  return delivered || { ok: false, error: lastError?.message || "failed" };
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
