"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, Button, Input, Badge } from "@/shared/components";
import KeyRequestForm from "@/shared/components/KeyRequestForm";

async function api(url, init) {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
const json = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const limitsText = (l = {}) => [
  l.dailyTokens != null && `${Number(l.dailyTokens).toLocaleString()}/day`,
  l.monthlyTokens != null && `${Number(l.monthlyTokens).toLocaleString()}/month`,
  l.rpm != null && `${l.rpm} req/min`,
].filter(Boolean).join(", ") || "no limits";

// What was decided about a request, in one line: who, why, and what the key got.
function decisionText(r) {
  const who = r.decidedBy ? `by ${r.decidedBy}` : "";
  const why = r.decisionReason ? `: ${r.decisionReason}` : "";
  if (!r.granted) return who + why;
  const models = r.granted.models?.length ? `, models ${r.granted.models.join(", ")}` : "";
  return `${who}${why} · granted ${limitsText(r.granted.limits)}${models}`;
}

export default function KeyRequestsPage() {
  const [data, setData] = useState(null);
  const [teams, setTeams] = useState([]);
  const [hook, setHook] = useState("");
  const [hookMsg, setHookMsg] = useState("");
  const [editing, setEditing] = useState(null);
  const [rejecting, setRejecting] = useState(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let alive = true;
    Promise.all([api("/api/key-requests"), api("/api/teams"), api("/api/settings")])
      .then(([r, t, s]) => { if (alive) { setData(r.requests); setTeams(t.teams); setHook(s.notifyWebhookUrl || ""); } })
      .catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [tick]);

  const act = async (fn) => {
    setError("");
    try { await fn(); } catch (e) { setError(e.message); }
    reload();
  };

  if (!data) return <p className="text-text-muted">{error || "Loading…"}</p>;
  const pending = data.filter((r) => r.status === "pending");
  const history = data.filter((r) => r.status !== "pending");

  return (
    <div className="flex flex-col gap-6">
      {error && <p className="text-sm text-red-500">{error}</p>}

      <Card title="Notifications" subtitle="A Mattermost or Slack incoming webhook. It hears about new requests, decisions, keys at 80% and 100% of a token limit, and keys that expire within a week.">
        <div className="flex items-end gap-2">
          <Input label="Webhook URL" value={hook} onChange={(e) => setHook(e.target.value)} placeholder="https://chat.example.com/hooks/…" />
          <Button size="sm" onClick={() => act(async () => { await api("/api/settings", json("PATCH", { notifyWebhookUrl: hook })); setHookMsg("Saved"); })}>Save</Button>
          <Button size="sm" variant="outline" onClick={() => act(async () => { await api("/api/notify/test", { method: "POST" }); setHookMsg("Test message sent"); })}>Send test</Button>
          {hookMsg && <span className="text-xs text-text-muted pb-2">{hookMsg}</span>}
        </div>
      </Card>

      <Card title={`Waiting for a decision (${pending.length})`}>
        {pending.length === 0 && <p className="text-sm text-text-muted">Nothing is waiting.</p>}
        <div className="flex flex-col divide-y divide-border-subtle">
          {pending.map((r) => (
            <div key={r.id} className="py-3 flex flex-col gap-2">
              <div className="flex flex-wrap items-start gap-3">
                <div className="min-w-0 flex-1 text-sm">
                  <div className="font-medium">{r.name} <span className="text-xs text-text-muted">from {r.userName}{r.userEmail ? ` (${r.userEmail})` : ""}{r.teamName ? ` · team ${r.teamName}` : ""}</span></div>
                  <div className="text-xs text-text-muted whitespace-pre-wrap">{r.purpose}</div>
                  <div className="text-xs mt-1">Wants: models {r.wanted.models?.length ? r.wanted.models.join(", ") : "all"} · {limitsText(r.wanted.limits)}{r.wanted.expiresAt ? ` · until ${r.wanted.expiresAt.slice(0, 10)}` : ""}</div>
                </div>
                <Button size="xs" variant="outline" onClick={() => setEditing(editing === r.id ? null : r.id)}>{editing === r.id ? "Close editor" : "Edit"}</Button>
                <Button size="xs" variant="success" onClick={() => act(async () => { await api(`/api/key-requests/${r.id}/approve`, json("POST", {})); })}>Approve</Button>
                <Button size="xs" variant="danger" onClick={() => setRejecting(rejecting === r.id ? null : r.id)}>Reject</Button>
              </div>
              {editing === r.id && (
                <div className="p-3 rounded-lg bg-surface-2">
                  <KeyRequestForm teams={teams} withPurpose={false} submitLabel="Approve with these terms"
                    initial={{ name: r.name, teamId: r.teamId, models: r.wanted.models, limits: r.wanted.limits, expiresAt: r.wanted.expiresAt }}
                    onSubmit={(f) => act(async () => { await api(`/api/key-requests/${r.id}/approve`, json("POST", { name: f.name, teamId: f.teamId, models: f.models, limits: f.limits, expiresAt: f.expiresAt })); setEditing(null); })} />
                </div>
              )}
              {rejecting === r.id && (
                <div className="flex items-end gap-2">
                  <Input label="Reason (the requester reads it)" value={reason} onChange={(e) => setReason(e.target.value)} />
                  <Button size="sm" variant="danger" disabled={!reason.trim()} onClick={() => act(async () => { await api(`/api/key-requests/${r.id}/reject`, json("POST", { reason })); setRejecting(null); setReason(""); })}>Reject request</Button>
                </div>
              )}
            </div>
          ))}
        </div>
      </Card>

      <Card title="History">
        {history.length === 0 && <p className="text-sm text-text-muted">No decided requests yet.</p>}
        <table className="w-full text-left text-xs">
          <tbody>
            {history.map((r) => (
              <tr key={r.id} className="border-t border-border-subtle align-top">
                <td className="py-1.5 pr-2">{new Date(r.createdAt).toLocaleDateString()}</td>
                <td className="pr-2">{r.name}<div className="text-text-muted">{r.userName}{r.teamName ? ` · ${r.teamName}` : ""}</div></td>
                <td className="pr-2"><Badge>{r.status}</Badge></td>
                <td className="text-text-muted">{decisionText(r)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
