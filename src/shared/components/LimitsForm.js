"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import Input from "./Input";
import Button from "./Button";

const FIELDS = [
  { key: "dailyTokens", label: "Tokens per day (UTC)" },
  { key: "monthlyTokens", label: "Tokens per month (UTC)" },
  { key: "totalTokens", label: "Tokens in total" },
  { key: "rpm", label: "Requests per minute" },
  { key: "maxConcurrent", label: "Streams at the same time" },
];

const toInput = (v) => (v == null ? "" : String(v));
// <input type="datetime-local"> wants local time without a zone.
const toLocal = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

// Limits editor for a key (with expiry) or a team. Empty = no limit. Tokens are
// input + output + cache creation; cache reads are shown but not charged.
export default function LimitsForm({ limits = {}, quota = null, withExpiry = false, onSave, saving = false }) {
  const [values, setValues] = useState(() => ({
    ...Object.fromEntries(FIELDS.map((f) => [f.key, toInput(limits[f.key])])),
    expiresAt: toLocal(limits.expiresAt),
  }));

  const submit = () => {
    const out = {};
    for (const f of FIELDS) out[f.key] = values[f.key] === "" ? null : Number(values[f.key]);
    if (withExpiry) out.expiresAt = values.expiresAt ? new Date(values.expiresAt).toISOString() : null;
    onSave(out);
  };

  const used = (k) => quota?.[k]?.used;
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        {FIELDS.map((f) => (
          <div key={f.key}>
            <Input label={f.label} type="number" min="1" value={values[f.key]} placeholder="no limit"
              onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} />
            {used(f.key) !== undefined && (
              <p className="text-[11px] text-text-muted mt-1">used {Number(used(f.key)).toLocaleString()}{quota[f.key].remaining != null ? `, ${Number(quota[f.key].remaining).toLocaleString()} left` : ""}</p>
            )}
          </div>
        ))}
        {withExpiry && (
          <Input label="Expires" type="datetime-local" value={values.expiresAt} onChange={(e) => setValues({ ...values, expiresAt: e.target.value })} />
        )}
      </div>
      <div><Button size="sm" loading={saving} onClick={submit}>Save limits</Button></div>
    </div>
  );
}

LimitsForm.propTypes = {
  limits: PropTypes.object,
  quota: PropTypes.object,
  withExpiry: PropTypes.bool,
  onSave: PropTypes.func.isRequired,
  saving: PropTypes.bool,
};
