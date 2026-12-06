"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Modal } from "@/shared/components";
import LimitsForm from "@/shared/components/LimitsForm";

function summary(limits = {}) {
  const parts = [];
  if (limits.dailyTokens != null) parts.push(`${limits.dailyTokens.toLocaleString()}/day`);
  if (limits.monthlyTokens != null) parts.push(`${limits.monthlyTokens.toLocaleString()}/month`);
  if (limits.totalTokens != null) parts.push(`${limits.totalTokens.toLocaleString()} total`);
  if (limits.rpm != null) parts.push(`${limits.rpm} req/min`);
  if (limits.maxConcurrent != null) parts.push(`${limits.maxConcurrent} streams`);
  if (limits.expiresAt) parts.push(`expires ${new Date(limits.expiresAt).toLocaleDateString()}`);
  return parts.length ? parts.join(" · ") : "no limits";
}

// Limits of one API key on the Endpoint page: one line, and an editor in a modal.
export default function KeyLimitsControl({ apiKey, onChanged }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState({ limits: apiKey.limits, quota: null });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const openEditor = async () => {
    setOpen(true);
    const res = await fetch(`/api/keys/${apiKey.id}`, { cache: "no-store" });
    if (res.ok) {
      const d = await res.json();
      setData({ limits: d.key.limits, quota: d.quota });
    }
  };
  const save = async (limits) => {
    setSaving(true);
    setError("");
    const res = await fetch(`/api/keys/${apiKey.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ limits }) });
    const d = await res.json().catch(() => ({}));
    setSaving(false);
    if (!res.ok) { setError(d.error || "Could not save"); return; }
    setData({ limits: d.key.limits, quota: null });
    setOpen(false);
    onChanged?.(d.key);
  };

  return (
    <div className="mt-1 text-xs text-text-muted flex items-center gap-2">
      <span>Limits: {summary(data.limits)}</span>
      <button className="text-primary hover:underline" onClick={openEditor}>Edit</button>
      <Modal isOpen={open} title={`Limits of "${apiKey.name}"`} onClose={() => setOpen(false)} size="lg">
        {error && <p className="text-sm text-red-500 mb-2">{error}</p>}
        <LimitsForm key={JSON.stringify(data.limits)} limits={data.limits} quota={data.quota} withExpiry saving={saving} onSave={save} />
      </Modal>
    </div>
  );
}

KeyLimitsControl.propTypes = { apiKey: PropTypes.object.isRequired, onChanged: PropTypes.func };
