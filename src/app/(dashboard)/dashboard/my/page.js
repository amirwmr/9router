"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, Button, Input, Badge, Select } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import KeyRequestForm from "@/shared/components/KeyRequestForm";

function maskKey(key) {
  return key && key.length > 14 ? `${key.slice(0, 8)}…${key.slice(-4)}` : key;
}

function fmt(n) {
  return Number(n || 0).toLocaleString();
}

// "1,200 of 5,000 tokens used today" for each limit that is set.
function quotaLines(q) {
  if (!q) return [];
  const lines = [];
  for (const [k, label] of [["dailyTokens", "today"], ["monthlyTokens", "this month"], ["totalTokens", "in total"]]) {
    if (q[k]?.limit != null) lines.push(`${fmt(q[k].used)} of ${fmt(q[k].limit)} tokens used ${label} (${fmt(q[k].remaining)} left)`);
  }
  if (q.rpm != null) lines.push(`${q.rpm} requests per minute`);
  if (q.maxConcurrent != null) lines.push(`${q.maxConcurrent} streams at the same time`);
  return lines;
}

export default function MyPage() {
  const [me, setMe] = useState(null);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [teamId, setTeamId] = useState("");
  const [fresh, setFresh] = useState(null); // { id, key } shown right after create / rotate
  const { copy } = useCopyToClipboard(2000);

  const [requests, setRequests] = useState([]);
  const [showRequest, setShowRequest] = useState(false);
  const [tick, setTick] = useState(0);
  const load = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let alive = true;
    Promise.all([fetch("/api/me", { cache: "no-store" }), fetch("/api/me/key-requests", { cache: "no-store" })])
      .then(async ([res, rq]) => {
        if (!res.ok) throw new Error("Could not load your account.");
        const data = await res.json();
        const reqs = rq.ok ? (await rq.json()).requests : [];
        return [data, reqs];
      })
      .then(([data, reqs]) => { if (alive) { setMe(data); setRequests(reqs); } })
      .catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [tick]);

  const call = async (url, init) => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch(url, init);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      return data;
    } catch (e) {
      setError(e.message);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    if (!name.trim()) return;
    const data = await call("/api/keys", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: name.trim(), ...(teamId ? { teamId } : {}) }) });
    if (data) { setFresh({ id: data.id, key: data.key }); setName(""); load(); }
  };
  const rotate = async (id) => {
    if (!window.confirm("Rotate this key? The current key stops working immediately.")) return;
    const data = await call(`/api/keys/${id}/rotate`, { method: "POST" });
    if (data) { setFresh({ id: data.id, key: data.key }); load(); }
  };
  const sendRequest = async (form) => {
    const data = await call("/api/me/key-requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form) });
    if (data) { setShowRequest(false); load(); }
  };
  const withdraw = async (id) => {
    await call(`/api/me/key-requests/${id}`, { method: "DELETE" });
    load();
  };
  const claim = async (id) => {
    const data = await call(`/api/me/key-requests/${id}/claim`, { method: "POST" });
    if (data) { setFresh({ id: data.id, key: data.key }); load(); }
  };
  const toggle = async (k) => {
    await call(`/api/keys/${k.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ isActive: !k.isActive }) });
    load();
  };
  const remove = async (id) => {
    if (!window.confirm("Delete this key? This cannot be undone.")) return;
    await call(`/api/keys/${id}`, { method: "DELETE" });
    load();
  };

  if (!me) return <p className="text-text-muted">{error || "Loading…"}</p>;
  const baseUrl = typeof window !== "undefined" ? `${window.location.origin}/v1` : "/v1";
  const usage = me.usage;

  return (
    <div className="flex flex-col gap-6">
      <Card title={me.user?.name || me.user?.username || "Your account"} subtitle={me.user?.email || ""}>
        <div className="flex flex-wrap items-center gap-2 text-sm text-text-muted">
          <Badge>{me.role}</Badge>
          <span>Endpoint:</span>
          <code className="px-1.5 py-0.5 rounded bg-bg font-mono text-xs">{baseUrl}</code>
          <Button size="xs" variant="ghost" onClick={() => copy(baseUrl)}>Copy</Button>
        </div>
      </Card>

      {error && <p className="text-sm text-red-500">{error}</p>}

      {me.teams.map((t) => (
        <Card key={t.id} title={`Team ${t.name}`} subtitle={t.description || `${t.memberCount} member(s)`}>
          <div className="text-sm text-text-muted">
            Accounts: {Object.keys(t.providers).length ? Object.entries(t.providers).map(([p, n]) => `${n} × ${p}`).join(", ") : "none assigned yet"}.
            {quotaLines(t.quota).length > 0 && <> Team budget: {quotaLines(t.quota).join(" · ")}.</>}
            {" "}Team usage, last 30 days: {fmt(t.usage.totals.requests)} requests, {fmt(t.usage.totals.promptTokens)} input / {fmt(t.usage.totals.completionTokens)} output tokens.
          </div>
        </Card>
      ))}

      {fresh && (
        <Card title="Your new key" subtitle="Copy it now. It is shown here only until you leave this page.">
          <div className="flex items-center gap-2">
            <code className="flex-1 px-2 py-1 rounded bg-bg font-mono text-xs break-all">{fresh.key}</code>
            <Button size="sm" onClick={() => copy(fresh.key)}>Copy</Button>
            <Button size="sm" variant="ghost" onClick={() => setFresh(null)}>Hide</Button>
          </div>
        </Card>
      )}

      <Card title="Your keys" subtitle="Use a key as the API key of Claude Code, an SDK or any OpenAI-compatible client.">
        {me.keys.length === 0 && <p className="text-sm text-text-muted mb-3">You have no keys yet.</p>}
        <div className="flex flex-col divide-y divide-border-subtle">
          {me.keys.map((k) => (
            <div key={k.id} className="flex flex-wrap items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{k.name}</div>
                <code className="text-xs text-text-muted font-mono">{maskKey(k.key)}</code>
              </div>
              {k.teamId && <span className="text-xs text-text-muted">{(me.teams.find((t) => t.id === k.teamId) || {}).name || "team"}</span>}
              {quotaLines(k.quota).length > 0 && (
                <div className="basis-full text-[11px] text-text-muted">{quotaLines(k.quota).join(" · ")}{k.limits?.expiresAt ? ` · expires ${new Date(k.limits.expiresAt).toLocaleDateString()}` : ""}</div>
              )}
              <Badge>{k.isActive ? "active" : "disabled"}</Badge>
              <Button size="xs" variant="outline" disabled={busy} onClick={() => toggle(k)}>{k.isActive ? "Disable" : "Enable"}</Button>
              <Button size="xs" variant="outline" disabled={busy} onClick={() => rotate(k.id)}>Rotate</Button>
              <Button size="xs" variant="danger" disabled={busy} onClick={() => remove(k.id)}>Delete</Button>
            </div>
          ))}
        </div>
        {me.selfService ? (
          <div className="flex items-end gap-2 mt-4">
            <Input label="New key name" value={name} onChange={(e) => setName(e.target.value)} placeholder="laptop, ci, …" />
            {me.teams.length > 1 && (
              <Select label="Team" value={teamId} onChange={(e) => setTeamId(e.target.value)} placeholder="Choose…" options={me.teams.map((t) => ({ value: t.id, label: t.name }))} />
            )}
            <Button disabled={busy || !name.trim()} onClick={create}>Create key</Button>
          </div>
        ) : (
          <p className="text-sm text-text-muted mt-4">Creating keys is turned off. Ask an administrator for a key.</p>
        )}
      </Card>

      <Card title="Request a key" subtitle="Ask an administrator for a key with the models, limits and expiry you need. You are told here when it is decided."
        action={<Button size="xs" variant="outline" onClick={() => setShowRequest((v) => !v)}>{showRequest ? "Close" : "New request"}</Button>}>
        {showRequest && <KeyRequestForm teams={me.teams} busy={busy} onSubmit={sendRequest} />}
        <div className="flex flex-col divide-y divide-border-subtle mt-2">
          {requests.length === 0 && !showRequest && <p className="text-sm text-text-muted">No requests yet.</p>}
          {requests.map((r) => (
            <div key={r.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
              <div className="min-w-0 flex-1">
                <div className="font-medium">{r.name}{r.teamName ? <span className="text-xs text-text-muted"> · {r.teamName}</span> : null}</div>
                <div className="text-xs text-text-muted">{new Date(r.createdAt).toLocaleString()} · {r.purpose}</div>
                {r.status === "rejected" && <div className="text-xs text-red-500">Rejected: {r.decisionReason}</div>}
                {r.status === "approved" && <div className="text-xs text-green-600">Approved{r.decidedBy ? ` by ${r.decidedBy}` : ""}.{r.claimed ? " The key was shown already; find it under Your keys." : " Show the key once, then copy it."}</div>}
              </div>
              <Badge>{r.status}</Badge>
              {r.status === "approved" && !r.claimed && <Button size="xs" disabled={busy} onClick={() => claim(r.id)}>Show my key</Button>}
              {r.status === "pending" && <Button size="xs" variant="outline" disabled={busy} onClick={() => withdraw(r.id)}>Withdraw</Button>}
            </div>
          ))}
        </div>
      </Card>

      <Card title="Your usage" subtitle="Last 30 days, requests made with your keys.">
        {!usage || usage.totals.requests === 0 ? (
          <p className="text-sm text-text-muted">No requests yet.</p>
        ) : (
          <div className="flex flex-col gap-4 text-sm">
            <div>
              {fmt(usage.totals.requests)} requests, {fmt(usage.totals.promptTokens)} input tokens, {fmt(usage.totals.completionTokens)} output tokens
            </div>
            <table className="w-full text-left text-xs">
              <thead className="text-text-muted"><tr><th className="py-1">Model</th><th>Requests</th><th>Input</th><th>Output</th></tr></thead>
              <tbody>
                {Object.entries(usage.byModel).map(([m, v]) => (
                  <tr key={m} className="border-t border-border-subtle"><td className="py-1 font-mono">{m}</td><td>{fmt(v.requests)}</td><td>{fmt(v.promptTokens)}</td><td>{fmt(v.completionTokens)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
