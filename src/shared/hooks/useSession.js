"use client";

import { useEffect, useState } from "react";

// The signed-in person as the dashboard sees them: { role: "admin"|"user"|null, ... }.
// One request per page load, shared by every component that asks.
let cached = null;
let inflight = null;

function load() {
  if (cached) return Promise.resolve(cached);
  if (!inflight) {
    inflight = fetch("/api/auth/status", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({}))
      .then((data) => {
        cached = data;
        inflight = null;
        return data;
      });
  }
  return inflight;
}

export function useSession() {
  const [session, setSession] = useState(cached);
  useEffect(() => {
    let alive = true;
    load().then((d) => { if (alive) setSession(d); });
    return () => { alive = false; };
  }, []);
  return {
    session,
    loading: session === null,
    role: session?.role || null,
    isUser: session?.role === "user",
    isAdmin: session?.role === "admin",
  };
}
