"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, Button, Badge, Input } from "@/shared/components";

const SOURCE_LABEL = {
  manual: "set by an administrator",
  config: "from ADMIN_USERS / ADMIN_GROUPS",
  legacy: "no admin rules configured: everyone who signs in is an administrator",
  default: "",
};

function fmt(n) {
  return Number(n || 0).toLocaleString();
}

export default function UsersPage() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState(null);
  const [rules, setRules] = useState({ adminUsers: "", adminGroups: "", groupsClaim: "" });
  const [saved, setSaved] = useState("");

  const [tick, setTick] = useState(0);
  const load = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let alive = true;
    Promise.all([fetch("/api/users", { cache: "no-store" }), fetch("/api/settings", { cache: "no-store" })])
      .then(async ([u, s]) => {
        if (!u.ok) throw new Error("Could not load users.");
        const users = await u.json();
        const st = s.ok ? await s.json() : null;
        if (!alive) return;
        setData(users);
        if (st) {
          const list = (v) => (Array.isArray(v) ? v.join(", ") : v || "");
          setRules({ adminUsers: list(st.adminUsers), adminGroups: list(st.adminGroups), groupsClaim: st.groupsClaim || "" });
        }
      })
      .catch((e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [tick]);

  const patch = async (id, body) => {
    const res = await fetch(`/api/users/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) setError((await res.json().catch(() => ({}))).error || "Update failed");
    load();
  };
  const open = async (id) => {
    const res = await fetch(`/api/users/${id}`, { cache: "no-store" });
    if (res.ok) setDetail(await res.json());
  };
  const saveRules = async () => {
    const res = await fetch("/api/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(rules) });
    setSaved(res.ok ? "Saved. Roles are recomputed on the next request." : "Could not save");
    load();
  };

  if (!data) return <p className="text-text-muted">{error || "Loading…"}</p>;
  const strict = data.adminRules.users.length + data.adminRules.groups.length > 0;

  return (
    <div className="flex flex-col gap-6">
      <Card title="Who is an administrator" subtitle="Environment variables ADMIN_USERS / ADMIN_GROUPS are merged with these.">
        {!strict && (
          <p className="text-sm text-amber-600 dark:text-amber-400 mb-3">
            No admin rule is configured, so every person who signs in through SSO is an administrator (the behaviour before multi-user). Add a rule to switch to strict mode.
          </p>
        )}
        <div className="grid gap-3 md:grid-cols-3">
          <Input label="Admin usernames or emails" value={rules.adminUsers} onChange={(e) => setRules({ ...rules, adminUsers: e.target.value })} placeholder="alice, bob@example.com" />
          <Input label="Admin groups" value={rules.adminGroups} onChange={(e) => setRules({ ...rules, adminGroups: e.target.value })} placeholder="ai-gateway-admins" />
          <Input label="Groups claim" value={rules.groupsClaim} onChange={(e) => setRules({ ...rules, groupsClaim: e.target.value })} placeholder="groups" />
        </div>
        <div className="flex items-center gap-3 mt-3">
          <Button size="sm" onClick={saveRules}>Save</Button>
          {saved && <span className="text-xs text-text-muted">{saved}</span>}
        </div>
      </Card>

      {error && <p className="text-sm text-red-500">{error}</p>}

      <Card title="People" subtitle="Everyone who has signed in through OIDC or SAML. The password login is not listed: it is the break-glass administrator.">
        {data.users.length === 0 && <p className="text-sm text-text-muted">Nobody has signed in through SSO yet.</p>}
        <div className="flex flex-col divide-y divide-border-subtle">
          {data.users.map((u) => (
            <div key={u.id} className="flex flex-wrap items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{u.name || u.username || u.email}{u.disabled && <span className="ml-2 text-xs text-red-500">disabled</span>}</div>
                <div className="text-xs text-text-muted">{u.username}{u.email && u.email !== u.username ? ` · ${u.email}` : ""} · {u.keyCount} key(s){u.lastLoginAt ? ` · last sign-in ${new Date(u.lastLoginAt).toLocaleString()}` : ""}</div>
                {SOURCE_LABEL[u.roleSource] && <div className="text-[11px] text-text-muted">{SOURCE_LABEL[u.roleSource]}</div>}
              </div>
              <Badge>{u.effectiveRole}</Badge>
              <Button size="xs" variant="outline" onClick={() => patch(u.id, { role: u.effectiveRole === "admin" ? "user" : "admin" })}>
                Make {u.effectiveRole === "admin" ? "user" : "admin"}
              </Button>
              {u.roleLocked && <Button size="xs" variant="ghost" onClick={() => patch(u.id, { role: null })}>Use rules</Button>}
              <Button size="xs" variant="outline" onClick={() => patch(u.id, { disabled: !u.disabled })}>{u.disabled ? "Enable" : "Disable"}</Button>
              <Button size="xs" variant="ghost" onClick={() => open(u.id)}>Keys & usage</Button>
            </div>
          ))}
        </div>
      </Card>

      {detail && (
        <Card title={`${detail.user.name || detail.user.username}: keys and usage (30 days)`} action={<Button size="xs" variant="ghost" onClick={() => setDetail(null)}>Close</Button>}>
          <div className="text-sm mb-2">{detail.keys.length} key(s): {detail.keys.map((k) => k.name).join(", ") || "none"}</div>
          <div className="text-sm">
            {fmt(detail.usage.totals.requests)} requests, {fmt(detail.usage.totals.promptTokens)} input / {fmt(detail.usage.totals.completionTokens)} output tokens
          </div>
          <table className="w-full text-left text-xs mt-2">
            <tbody>
              {Object.entries(detail.usage.byModel).map(([m, v]) => (
                <tr key={m} className="border-t border-border-subtle"><td className="py-1 font-mono">{m}</td><td>{fmt(v.requests)}</td><td>{fmt(v.promptTokens)}</td><td>{fmt(v.completionTokens)}</td></tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
