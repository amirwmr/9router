import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "./dom.js";
import { createElement as h } from "react";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { mockFetch, fail } from "./helpers.js";
import TeamsPage from "@/app/(dashboard)/dashboard/teams/page.js";

const team = { id: "t1", name: "Core", idpGroup: "/core", memberCount: 1, connectionCount: 1, keyCount: 2 };
const detail = {
  team: { ...team, limits: { dailyTokens: 100 } },
  members: [{ userId: "u1", name: "Ann", email: "ann@x.test", source: "manual" }, { userId: "u2", username: "bob", source: "idp" }],
  keys: [{ id: "k" }],
  quota: { dailyTokens: { used: 5, remaining: 95 } },
  usage: { totals: { requests: 3, promptTokens: 10, completionTokens: 20 }, byUser: { u1: { requests: 2, promptTokens: 1, completionTokens: 1 }, unattributed: { requests: 1, promptTokens: 0, completionTokens: 0 }, ghost: { requests: 0, promptTokens: 0, completionTokens: 0 } } },
};
const users = { users: [{ id: "u1", name: "Ann", email: "ann@x.test" }, { id: "u3", username: "cy", email: "cy@x.test" }] };
const providers = { connections: [{ id: "c1", name: "main", provider: "openai", teamId: "t1" }, { id: "c2", email: "e@x", provider: "x", teamShared: true }] };

let f;
beforeEach(() => {
  f = mockFetch({
    "GET /api/teams": { teams: [team] },
    "GET /api/users": users,
    "GET /api/providers": providers,
    "GET /api/teams/t1": detail,
    "POST /api/teams": { team: { id: "t2" } },
    "PUT /api/providers/*": {},
    "POST /api/teams/t1/members": {},
    "DELETE /api/teams/t1/members/u2": {},
    "PATCH /api/teams/t1": {},
    "DELETE /api/teams/t1": {},
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = async () => {
  render(h(TeamsPage));
  expect(await screen.findByText("Core")).toBeTruthy();
  fireEvent.click(screen.getByText("Open"));
  expect(await screen.findByText("Core: members")).toBeTruthy();
};

describe("Teams page", () => {
  it("lists the teams and opens one with its members, accounts, budget and usage", async () => {
    await open();
    expect(screen.getByText(/1 member\(s\) · 1 account\(s\) · 2 key\(s\) · follows group \/core/)).toBeTruthy();
    expect(screen.getByText("Bob".toLowerCase())).toBeTruthy();
    expect(screen.getByText("installation keys")).toBeTruthy();
    expect(screen.getByText("ghost")).toBeTruthy();
    expect(screen.getByText(/3 requests, 10 input \/ 20 output tokens · 1 key/)).toBeTruthy();
    expect(screen.getByText(/used 5, 95 left/)).toBeTruthy();
    fireEvent.click(screen.getByText("Close"));
    await waitFor(() => expect(screen.queryByText("Core: members")).toBeNull());
  });

  it("creates a team from the form and opens it", async () => {
    render(h(TeamsPage));
    expect(await screen.findByText("Core")).toBeTruthy();
    const create = screen.getByText("Create team");
    expect(create.closest("button").disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("platform"), { target: { value: "Ops" } });
    fireEvent.change(screen.getByPlaceholderText("/team/platform"), { target: { value: "/ops" } });
    fireEvent.click(create);
    await waitFor(() => expect(f.calls.some((c) => c.method === "POST" && c.path === "/api/teams" && c.body.name === "Ops" && c.body.idpGroup === "/ops")).toBe(true));
  });

  it("adds and removes a member", async () => {
    await open();
    const picker = screen.getAllByRole("combobox").find((s) => s.querySelector('option[value="u3"]'));
    fireEvent.change(picker, { target: { value: "u3" } });
    fireEvent.click(screen.getByText("Add"));
    await waitFor(() => expect(f.calls.some((c) => c.path === "/api/teams/t1/members" && c.body.userId === "u3")).toBe(true));
    fireEvent.click(screen.getAllByText("Remove")[1]);
    await waitFor(() => expect(f.calls.some((c) => c.method === "DELETE" && c.path === "/api/teams/t1/members/u2")).toBe(true));
  });

  it("moves an account to a team, to nobody, or to every team", async () => {
    await open();
    const selects = screen.getAllByRole("combobox").filter((s) => s.querySelector('option[value="__shared__"]'));
    fireEvent.change(selects[0], { target: { value: "__shared__" } });
    await waitFor(() => expect(f.calls.some((c) => c.path === "/api/providers/c1/team" && c.body.shared === true)).toBe(true));
    fireEvent.change(selects[1], { target: { value: "" } });
    await waitFor(() => expect(f.calls.some((c) => c.path === "/api/providers/c2/team" && c.body.teamId === null)).toBe(true));
  });

  it("saves the budget", async () => {
    await open();
    fireEvent.click(screen.getByText("Save limits"));
    await waitFor(() => expect(f.calls.some((c) => c.method === "PATCH" && c.path === "/api/teams/t1" && c.body.limits.dailyTokens === 100 && c.body.limits.rpm === null)).toBe(true));
  });

  it("deletes a team only after a confirmation", async () => {
    await open();
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    fireEvent.click(screen.getByText("Delete team"));
    expect(f.calls.some((c) => c.method === "DELETE" && c.path === "/api/teams/t1")).toBe(false);
    fireEvent.click(screen.getByText("Delete team"));
    await waitFor(() => expect(f.calls.some((c) => c.method === "DELETE" && c.path === "/api/teams/t1")).toBe(true));
    confirm.mockRestore();
  });

  it("shows an error from the server", async () => {
    f.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({ error: "boom" }) }));
    render(h(TeamsPage));
    expect(await screen.findByText("boom")).toBeTruthy();
  });

  it("shows an action's error and keeps the page", async () => {
    mockFetch({ "GET /api/teams": { teams: [] }, "GET /api/users": { users: [] }, "GET /api/providers": {}, "POST /api/teams": fail(400, "name taken") });
    render(h(TeamsPage));
    expect(await screen.findByText("No teams yet.")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("platform"), { target: { value: "X" } });
    fireEvent.click(screen.getByText("Create team"));
    expect(await screen.findByText("name taken")).toBeTruthy();
  });
});
