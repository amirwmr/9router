"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import Input from "./Input";
import Select from "./Select";
import Button from "./Button";

const num = (v) => (v === "" ? null : Number(v));

// What a person asks for: name, why, team, models, limits, expiry. Used for the request
// itself (people) and for the administrator's edit before approving (`initial`).
export default function KeyRequestForm({ teams = [], initial = {}, submitLabel = "Send request", withPurpose = true, onSubmit, busy = false }) {
  const [v, setV] = useState({
    name: initial.name || "",
    purpose: initial.purpose || "",
    teamId: initial.teamId || (teams.length === 1 ? teams[0].id : ""),
    models: (initial.models || []).join(", "),
    dailyTokens: initial.limits?.dailyTokens ?? "",
    monthlyTokens: initial.limits?.monthlyTokens ?? "",
    rpm: initial.limits?.rpm ?? "",
    expiresAt: initial.expiresAt ? initial.expiresAt.slice(0, 10) : "",
  });
  const set = (k) => (e) => setV({ ...v, [k]: e.target.value });

  const submit = () => onSubmit({
    name: v.name.trim(),
    purpose: v.purpose.trim(),
    teamId: v.teamId || null,
    models: v.models.split(",").map((s) => s.trim()).filter(Boolean),
    limits: { dailyTokens: num(v.dailyTokens), monthlyTokens: num(v.monthlyTokens), rpm: num(v.rpm) },
    expiresAt: v.expiresAt ? new Date(`${v.expiresAt}T23:59:59Z`).toISOString() : null,
  });

  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 md:grid-cols-2">
        <Input label="Key name" value={v.name} onChange={set("name")} placeholder="laptop, ci, …" />
        {teams.length > 0 && (
          <Select label="Team" value={v.teamId} onChange={set("teamId")} placeholder="Choose…" options={teams.map((t) => ({ value: t.id, label: t.name }))} />
        )}
        <Input label="Models wanted (comma separated, empty = all)" value={v.models} onChange={set("models")} placeholder="claude-sonnet-4-5, my-combo" />
        <Input label="Valid until" type="date" value={v.expiresAt} onChange={set("expiresAt")} />
        <Input label="Tokens per day" type="number" min="1" value={v.dailyTokens} onChange={set("dailyTokens")} placeholder="no limit" />
        <Input label="Tokens per month" type="number" min="1" value={v.monthlyTokens} onChange={set("monthlyTokens")} placeholder="no limit" />
        <Input label="Requests per minute" type="number" min="1" value={v.rpm} onChange={set("rpm")} placeholder="no limit" />
      </div>
      {withPurpose && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="key-request-purpose" className="text-sm font-medium text-text-main">What is it for?</label>
          <textarea id="key-request-purpose" rows={3} className="w-full p-2 text-sm bg-surface-2 rounded-[10px]" value={v.purpose} onChange={set("purpose")} />
        </div>
      )}
      <div><Button loading={busy} disabled={!v.name.trim() || (withPurpose && v.purpose.trim().length < 5)} onClick={submit}>{submitLabel}</Button></div>
    </div>
  );
}

KeyRequestForm.propTypes = {
  teams: PropTypes.array, initial: PropTypes.object, submitLabel: PropTypes.string,
  withPurpose: PropTypes.bool, onSubmit: PropTypes.func.isRequired, busy: PropTypes.bool,
};
