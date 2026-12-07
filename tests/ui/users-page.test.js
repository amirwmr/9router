import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "./dom.js";
import { createElement as h } from "react";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { mockFetch, fail } from "./helpers.js";
import UsersPage from "@/app/(dashboard)/dashboard/users/page.js";

const users = {
  adminRules: { users: ["root"], groups: [] },
  users: [
    { id: "u1", name: "Ann", username: "ann", email: "ann@x.test", effectiveRole: "admin", roleSource: "config", roleLocked: false, keyCount: 2, lastLoginAt: "2026-12-01T10:00:00Z" },
    { id: "u2", username: "bob", email: "bob", effectiveRole: "user", roleSource: "manual", roleLocked: true, disabled: true, keyCount: 0 },
  ],
};
const settings = { adminUsers: ["root", "ann"], adminGroups: "devs", groupsClaim: "groups" };
const detail = { user: { name: "Ann" }, keys: [{ name: "laptop" }, { name: "ci" }], usage: { totals: { requests: 5, promptTokens: 1000, completionTokens: 2000 }, byModel: { "gpt-x": { requests: 5, promptTokens: 1, completionTokens: 2 } } } };

let f;
beforeEach(() => {
  f = mockFetch({
    "GET /api/users": users, "GET /api/settings": settings, "PATCH /api/users/*": {}, "GET /api/users/u1": detail, "PATCH /api/settings": {},
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Users page", () => {
  it("lists people with their role, source and state", async () => {
    render(h(UsersPage));
    expect(await screen.findByText("Ann")).toBeTruthy();
    expect(screen.getByText("from ADMIN_USERS / ADMIN_GROUPS")).toBeTruthy();
    expect(screen.getByText("disabled")).toBeTruthy();
    expect(screen.getByDisplayValue("root, ann")).toBeTruthy();
    expect(screen.getByDisplayValue("devs")).toBeTruthy();
  });

  it("changes roles, the lock and the switch", async () => {
    render(h(UsersPage));
    expect(await screen.findByText("Ann")).toBeTruthy();
    fireEvent.click(screen.getByText("Make user"));
    fireEvent.click(screen.getByText("Make admin"));
    fireEvent.click(screen.getByText("Use rules"));
    fireEvent.click(screen.getByText("Enable"));
    fireEvent.click(screen.getByText("Disable"));
    await waitFor(() => expect(f.calls.filter((c) => c.method === "PATCH" && c.path.startsWith("/api/users/")).map((c) => JSON.stringify(c.body))).toEqual([
      '{"role":"user"}', '{"role":"admin"}', '{"role":null}', '{"disabled":false}', '{"disabled":true}',
    ]));
  });

  it("shows the keys and usage of a person and closes them", async () => {
    render(h(UsersPage));
    expect(await screen.findByText("Ann")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Keys & usage")[0]);
    expect(await screen.findByText("Ann: keys and usage (30 days)")).toBeTruthy();
    expect(screen.getByText(/2 key\(s\): laptop, ci/)).toBeTruthy();
    expect(screen.getByText("gpt-x")).toBeTruthy();
    fireEvent.click(screen.getByText("Close"));
    await waitFor(() => expect(screen.queryByText("gpt-x")).toBeNull());
  });

  it("saves the admin rules", async () => {
    render(h(UsersPage));
    expect(await screen.findByText("Ann")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("ai-gateway-admins"), { target: { value: "ops" } });
    fireEvent.click(screen.getByText("Save"));
    expect(await screen.findByText(/Saved\. Roles are recomputed/)).toBeTruthy();
    expect(f.calls.find((c) => c.method === "PATCH" && c.path === "/api/settings").body.adminGroups).toBe("ops");
  });

  it("warns when no rule exists and shows a failed update", async () => {
    mockFetch({ "GET /api/users": { ...users, adminRules: { users: [], groups: [] }, users: [users.users[1]] }, "GET /api/settings": fail(500, "x"), "PATCH /api/users/*": fail(400, "last administrator"), "PATCH /api/settings": fail(500, "x") });
    render(h(UsersPage));
    expect(await screen.findByText(/No admin rule is configured/)).toBeTruthy();
    fireEvent.click(screen.getByText("Enable"));
    expect(await screen.findByText("last administrator")).toBeTruthy();
    fireEvent.click(screen.getByText("Save"));
    expect(await screen.findByText("Could not save")).toBeTruthy();
  });

  it("says when nobody has signed in and when loading fails", async () => {
    mockFetch({ "GET /api/users": { adminRules: { users: [], groups: [] }, users: [] }, "GET /api/settings": {} });
    render(h(UsersPage));
    expect(await screen.findByText("Nobody has signed in through SSO yet.")).toBeTruthy();
    cleanup();
    mockFetch({ "GET /api/users": fail(500, "x"), "GET /api/settings": {} });
    render(h(UsersPage));
    expect(await screen.findByText("Could not load users.")).toBeTruthy();
  });
});
