import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "./dom.js";
import { createElement as h } from "react";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { mockFetch, fail } from "./helpers.js";
import MyPage from "@/app/(dashboard)/dashboard/my/page.js";

const quota = { dailyTokens: { limit: 1000, used: 200, remaining: 800 }, monthlyTokens: { limit: 5000, used: 1, remaining: 4999 }, totalTokens: { limit: 9, used: 1, remaining: 8 }, rpm: 5, maxConcurrent: 2 };
const me = {
  role: "user", selfService: true, user: { name: "Ann", email: "ann@x.test" },
  teams: [
    { id: "t1", name: "Core", description: "core team", memberCount: 2, providers: { openai: 2 }, quota, usage: { totals: { requests: 7, promptTokens: 1, completionTokens: 2 } } },
    { id: "t2", name: "Ops", memberCount: 1, providers: {}, usage: { totals: {} } },
  ],
  keys: [
    { id: "k1", name: "laptop", key: "sk-abcdefghijklmnopqrstuvwxyz", isActive: true, teamId: "t1", quota, limits: { expiresAt: "2027-01-01T00:00:00Z" } },
    { id: "k2", name: "old", key: "short", isActive: false },
  ],
  usage: { totals: { requests: 3, promptTokens: 10, completionTokens: 20 }, byModel: { "gpt-x": { requests: 3, promptTokens: 10, completionTokens: 20 } } },
};
const requests = [
  { id: "r1", name: "ci", status: "pending", createdAt: "2026-12-01T00:00:00Z", purpose: "builds", teamName: "Core" },
  { id: "r2", name: "no", status: "rejected", createdAt: "2026-12-01T00:00:00Z", purpose: "x", decisionReason: "too big" },
  { id: "r3", name: "yes", status: "approved", decidedBy: "root", claimed: false, createdAt: "2026-12-01T00:00:00Z", purpose: "x" },
  { id: "r4", name: "done", status: "approved", claimed: true, createdAt: "2026-12-01T00:00:00Z", purpose: "x" },
];

let f;
const routes = (extra = {}) => ({
  "GET /api/me": me, "GET /api/me/key-requests": { requests },
  "POST /api/keys": { id: "k3", key: "sk-new-key" }, "POST /api/keys/k1/rotate": { id: "k1", key: "sk-rotated" },
  "PUT /api/keys/*": {}, "DELETE /api/keys/*": {}, "POST /api/me/key-requests": {}, "DELETE /api/me/key-requests/*": {},
  "POST /api/me/key-requests/r3/claim": { id: "k9", key: "sk-claimed" },
  ...extra,
});
beforeEach(() => { f = mockFetch(routes()); Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const ready = () => screen.findByText("Your keys");

describe("My keys page", () => {
  it("shows the person, their teams, keys, requests and usage", async () => {
    render(h(MyPage));
    await ready();
    expect(screen.getByText("Team Core")).toBeTruthy();
    expect(screen.getByText(/2 × openai/)).toBeTruthy();
    expect(screen.getByText(/none assigned yet/)).toBeTruthy();
    expect(screen.getAllByText(/200 of 1,000 tokens used today \(800 left\)/).length).toBe(2);
    expect(screen.getByText("sk-abcde…wxyz")).toBeTruthy();
    expect(screen.getByText("short")).toBeTruthy();
    expect(screen.getByText("Rejected: too big")).toBeTruthy();
    expect(screen.getByText(/Approved by root\. Show the key once/)).toBeTruthy();
    expect(screen.getByText(/The key was shown already/)).toBeTruthy();
    expect(screen.getByText(/3 requests, 10 input tokens, 20 output tokens/)).toBeTruthy();
  });

  it("creates a key, shows it once and copies it", async () => {
    render(h(MyPage));
    await ready();
    const create = screen.getByText("Create key");
    expect(create.closest("button").disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("laptop, ci, …"), { target: { value: " ci " } });
    const team = screen.getAllByRole("combobox")[0];
    fireEvent.change(team, { target: { value: "t2" } });
    fireEvent.click(create);
    expect(await screen.findByText("sk-new-key")).toBeTruthy();
    expect(f.calls.find((c) => c.path === "/api/keys" && c.method === "POST").body).toEqual({ name: "ci", teamId: "t2" });
    fireEvent.click(screen.getAllByText("Copy")[1]);
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith("sk-new-key"));
    fireEvent.click(screen.getByText("Hide"));
    await waitFor(() => expect(screen.queryByText("sk-new-key")).toBeNull());
  });

  it("rotates and deletes only after a confirmation, and switches a key", async () => {
    const ask = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    render(h(MyPage));
    await ready();
    fireEvent.click(screen.getAllByText("Rotate")[0]);
    expect(f.calls.some((c) => c.path.endsWith("/rotate"))).toBe(false);
    fireEvent.click(screen.getAllByText("Rotate")[0]);
    expect(await screen.findByText("sk-rotated")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Delete")[1]);
    await waitFor(() => expect(f.calls.some((c) => c.method === "DELETE" && c.path === "/api/keys/k2")).toBe(true));
    fireEvent.click(screen.getByText("Enable"));
    await waitFor(() => expect(f.calls.find((c) => c.method === "PUT" && c.path === "/api/keys/k2").body).toEqual({ isActive: true }));
    ask.mockRestore();
  });

  it("asks for a key, withdraws a request and claims an approved one", async () => {
    render(h(MyPage));
    await ready();
    fireEvent.click(screen.getByText("New request"));
    fireEvent.change(screen.getAllByPlaceholderText("laptop, ci, …")[1], { target: { value: "bot" } });
    fireEvent.change(screen.getByLabelText("What is it for?"), { target: { value: "nightly jobs" } });
    fireEvent.click(screen.getByText("Send request"));
    await waitFor(() => expect(f.calls.find((c) => c.method === "POST" && c.path === "/api/me/key-requests").body).toMatchObject({ name: "bot", purpose: "nightly jobs" }));
    fireEvent.click(screen.getByText("Withdraw"));
    await waitFor(() => expect(f.calls.some((c) => c.method === "DELETE" && c.path === "/api/me/key-requests/r1")).toBe(true));
    fireEvent.click(screen.getByText("Show my key"));
    expect(await screen.findByText("sk-claimed")).toBeTruthy();
  });

  it("explains when key creation is off and when there is no usage", async () => {
    mockFetch(routes({ "GET /api/me": { ...me, selfService: false, keys: [], teams: [], usage: { totals: { requests: 0 } } }, "GET /api/me/key-requests": { requests: [] } }));
    render(h(MyPage));
    expect(await screen.findByText(/Creating keys is turned off/)).toBeTruthy();
    expect(screen.getByText("You have no keys yet.")).toBeTruthy();
    expect(screen.getAllByText("No requests yet.").length).toBe(2);
  });

  it("shows an error from an action and a failed load", async () => {
    mockFetch(routes({ "POST /api/keys": fail(400, "limit reached") }));
    render(h(MyPage));
    await ready();
    fireEvent.change(screen.getByPlaceholderText("laptop, ci, …"), { target: { value: "x" } });
    fireEvent.click(screen.getByText("Create key"));
    expect(await screen.findByText("limit reached")).toBeTruthy();
    cleanup();
    mockFetch({ "GET /api/me": fail(401, "no"), "GET /api/me/key-requests": {} });
    render(h(MyPage));
    expect(await screen.findByText("Could not load your account.")).toBeTruthy();
  });
});
