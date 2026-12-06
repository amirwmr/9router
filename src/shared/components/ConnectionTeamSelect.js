"use client";

import { useEffect, useState } from "react";
import PropTypes from "prop-types";
import Select from "./Select";

// Who may use this connection: nobody's team (installation keys only), one team, or
// every team ("shared"). Saved as soon as it changes. Hidden until a team exists.
export default function ConnectionTeamSelect({ connection }) {
  const [teams, setTeams] = useState(null);
  const initial = connection?.teamShared ? "__shared__" : (connection?.teamId || "");
  const [value, setValue] = useState(initial);
  const [status, setStatus] = useState("");

  useEffect(() => {
    fetch("/api/teams", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { teams: [] }))
      .then((d) => setTeams(d.teams || []))
      .catch(() => setTeams([]));
  }, []);

  if (!teams || teams.length === 0 || !connection?.id) return null;

  const change = async (e) => {
    const next = e.target.value;
    setValue(next);
    setStatus("Saving…");
    const body = next === "__shared__" ? { shared: true } : { teamId: next || null };
    const res = await fetch(`/api/providers/${connection.id}/team`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    setStatus(res.ok ? "Saved" : "Could not save");
  };

  return (
    <Select
      label="Team"
      value={value}
      onChange={change}
      hint={status || "Keys of a team can use only their team's accounts and the shared ones."}
      options={[
        { value: "", label: "No team (installation keys only)" },
        { value: "__shared__", label: "Shared by every team" },
        ...teams.map((t) => ({ value: t.id, label: t.name })),
      ]}
    />
  );
}

ConnectionTeamSelect.propTypes = { connection: PropTypes.object };
