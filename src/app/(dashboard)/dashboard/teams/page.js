"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, Button, Input, Badge, Select } from "@/shared/components";
import LimitsForm from "@/shared/components/LimitsForm";

const fmt = (n) => Number(n || 0).toLocaleString();

async function api(url, init) {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
// Who a usage row belongs to: a member's name, the installation's own keys, or the raw id.
function usageLabel(uid, member) {
  if (member) return member.name || member.username;
  return uid === "unattributed" ? "installation keys" : uid;
}
const json = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export default function TeamsPage() {
  const [teams, setTeams] = useState(null);
  const [users, setUsers] = useState([]);
  const [connections, setConnections] = useState([]);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [form, setForm] = useState({ name: "", description: "", idpGroup: "" });
  const [error, setError] = useState("");
  const [addUser, setAddUser] = useState("");

  const guard = async (fn) => {
    setError("");
    try { return await fn(); } catch (e) { setError(e.message); return null; }
  };

  const [tick, setTick] = useState(0);
  const loadAll = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let alive = true;
    Promise.all([api("/api/teams"), api("/api/users"), api("/api/providers"), selected ? api(`/api/teams/${selected}`) : Promise.resolve(null)])
      .then(([t, u, c, d]) => {
        if (!alive) return;
        setTeams(t.teams);
        setUsers(u.users);
        setConnections(c.connections || []);
        setDetail(d);
      })
      .catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [tick, selected]);

  const refresh = async () => loadAll();
  const create = () => guard(async () => {
    const { team } = await api("/api/teams", json("POST", form));
    setForm({ name: "", description: "", idpGroup: "" });
    setSelected(team.id);
    loadAll();
  });
  const assign = (connId, value) => guard(async () => {
    const body = value === "__shared__" ? { shared: true } : { teamId: value || null };
    await api(`/api/providers/${connId}/team`, json("PUT", body));
    await refresh();
  });

  if (!teams) return <p className="text-text-muted">{error || "Loading…"}</p>;
  const memberIds = new Set((detail?.members || []).map((m) => m.userId));
  const candidates = users.filter((u) => !memberIds.has(u.id));

  return (
    <div className="flex flex-col gap-6">
      {error && <p className="text-sm text-red-500">{error}</p>}

      <Card title="Teams" subtitle="A team has members and its own provider accounts. A key of a team can use only those accounts (and the ones marked shared).">
        <div className="flex flex-col divide-y divide-border-subtle">
          {teams.length === 0 && <p className="text-sm text-text-muted pb-2">No teams yet.</p>}
          {teams.map((t) => (
            <div key={t.id} className="flex flex-wrap items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{t.name}</div>
                <div className="text-xs text-text-muted">
                  {t.memberCount} member(s) · {t.connectionCount} account(s) · {t.keyCount} key(s){t.idpGroup ? ` · follows group ${t.idpGroup}` : ""}
                </div>
              </div>
              <Button size="xs" variant={selected === t.id ? "primary" : "outline"} onClick={() => { setDetail(null); setSelected(selected === t.id ? null : t.id); }}>
                {selected === t.id ? "Close" : "Open"}
              </Button>
            </div>
          ))}
        </div>
        <div className="grid gap-3 md:grid-cols-4 items-end mt-4">
          <Input label="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="platform" />
          <Input label="Description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          <Input label="IdP group (optional)" value={form.idpGroup} onChange={(e) => setForm({ ...form, idpGroup: e.target.value })} placeholder="/team/platform" />
          <Button disabled={!form.name.trim()} onClick={create}>Create team</Button>
        </div>
      </Card>

      {detail && (
        <>
          <Card title={`${detail.team.name}: members`} subtitle={detail.team.idpGroup ? `Members of the group "${detail.team.idpGroup}" are added at sign-in and removed when they leave it.` : ""}>
            <div className="flex flex-col divide-y divide-border-subtle">
              {detail.members.map((m) => (
                <div key={m.userId} className="flex items-center gap-3 py-1.5 text-sm">
                  <span className="flex-1">{m.name || m.username || m.email}<span className="text-xs text-text-muted"> {m.email}</span></span>
                  <Badge>{m.source}</Badge>
                  <Button size="xs" variant="outline" onClick={() => guard(async () => { await api(`/api/teams/${detail.team.id}/members/${m.userId}`, { method: "DELETE" }); await refresh(); })}>Remove</Button>
                </div>
              ))}
              {detail.members.length === 0 && <p className="text-sm text-text-muted">No members.</p>}
            </div>
            <div className="flex items-end gap-2 mt-3">
              <Select label="Add a person" value={addUser} onChange={(e) => setAddUser(e.target.value)} placeholder="Choose…"
                options={candidates.map((u) => ({ value: u.id, label: `${u.name || u.username} (${u.email || u.username})` }))} />
              <Button disabled={!addUser} onClick={() => guard(async () => { await api(`/api/teams/${detail.team.id}/members`, json("POST", { userId: addUser })); setAddUser(""); await refresh(); })}>Add</Button>
            </div>
          </Card>

          <Card title={`${detail.team.name}: provider accounts`} subtitle="Each account belongs to at most one team, or is shared by every team.">
            <div className="flex flex-col divide-y divide-border-subtle">
              {connections.map((c) => {
                const value = c.teamShared ? "__shared__" : (c.teamId || "");
                return (
                  <div key={c.id} className="flex items-center gap-3 py-1.5 text-sm">
                    <span className="flex-1">{c.name || c.displayName || c.email || c.id} <span className="text-xs text-text-muted">{c.provider}</span></span>
                    <select className="bg-surface-2 rounded px-2 py-1 text-xs" value={value} onChange={(e) => assign(c.id, e.target.value)}>
                      <option value="">No team</option>
                      <option value="__shared__">Shared by every team</option>
                      {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                  </div>
                );
              })}
              {connections.length === 0 && <p className="text-sm text-text-muted">No provider accounts yet.</p>}
            </div>
          </Card>

          <Card title={`${detail.team.name}: budget`} subtitle="Shared by every key of the team. Empty = no limit.">
            <LimitsForm key={JSON.stringify(detail.team.limits)} limits={detail.team.limits} quota={detail.quota}
              onSave={(limits) => guard(async () => { await api(`/api/teams/${detail.team.id}`, json("PATCH", { limits })); await refresh(); })} />
          </Card>

          <Card title={`${detail.team.name}: usage (30 days)`}>
            <p className="text-sm">{fmt(detail.usage.totals.requests)} requests, {fmt(detail.usage.totals.promptTokens)} input / {fmt(detail.usage.totals.completionTokens)} output tokens · {detail.keys.length} key(s)</p>
            <table className="w-full text-left text-xs mt-2">
              <thead className="text-text-muted"><tr><th className="py-1">Member</th><th>Requests</th><th>Input</th><th>Output</th></tr></thead>
              <tbody>
                {Object.entries(detail.usage.byUser).map(([uid, v]) => {
                  const m = detail.members.find((x) => x.userId === uid);
                  return <tr key={uid} className="border-t border-border-subtle"><td className="py-1">{usageLabel(uid, m)}</td><td>{fmt(v.requests)}</td><td>{fmt(v.promptTokens)}</td><td>{fmt(v.completionTokens)}</td></tr>;
                })}
              </tbody>
            </table>
          </Card>

          <div>
            <Button variant="danger" size="sm" onClick={() => { if (window.confirm(`Delete team "${detail.team.name}"? Its keys are switched off and its accounts released.`)) void guard(async () => { await api(`/api/teams/${detail.team.id}`, { method: "DELETE" }); setDetail(null); setSelected(null); loadAll(); }); }}>Delete team</Button>
          </div>
        </>
      )}
    </div>
  );
}
