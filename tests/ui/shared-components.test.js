import { describe, it, expect, vi, afterEach } from "vitest";
import "./dom.js";
import { createElement as h } from "react";
import { render, screen, waitFor, fireEvent, cleanup, renderHook } from "@testing-library/react";
import { mockFetch, fail } from "./helpers.js";
import KeyLimitsControl from "@/app/(dashboard)/dashboard/endpoint/components/KeyLimitsControl.js";
import ConnectionTeamSelect from "@/shared/components/ConnectionTeamSelect.js";
import LimitsForm from "@/shared/components/LimitsForm.js";
import KeyRequestForm from "@/shared/components/KeyRequestForm.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("KeyLimitsControl", () => {
  const apiKey = { id: "k1", name: "ci", limits: { dailyTokens: 1500, monthlyTokens: 9000, totalTokens: 1, rpm: 4, maxConcurrent: 2, expiresAt: "2027-01-01T00:00:00Z" } };

  it("summarises the limits on one line, 'no limits' when there are none", () => {
    render(h(KeyLimitsControl, { apiKey }));
    expect(screen.getByText(/1,500\/day · 9,000\/month · 1 total · 4 req\/min · 2 streams · expires/)).toBeTruthy();
    cleanup();
    render(h(KeyLimitsControl, { apiKey: { id: "k2", name: "x" } }));
    expect(screen.getByText("Limits: no limits")).toBeTruthy();
  });

  it("opens the editor with the current usage, saves and reports the new key", async () => {
    const f = mockFetch({
      "GET /api/keys/k1": { key: { limits: { dailyTokens: 1500 } }, quota: { dailyTokens: { used: 10, remaining: 1490 } } },
      "PUT /api/keys/k1": { key: { limits: { dailyTokens: 99 } } },
    });
    const onChanged = vi.fn();
    render(h(KeyLimitsControl, { apiKey, onChanged }));
    fireEvent.click(screen.getByText("Edit"));
    expect(await screen.findByText(/used 10, 1,490 left/)).toBeTruthy();
    fireEvent.change(screen.getAllByPlaceholderText("no limit")[0], { target: { value: "99" } });
    fireEvent.click(screen.getByText("Save limits"));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ limits: { dailyTokens: 99 } }));
    expect(f.calls.find((c) => c.method === "PUT").body.limits.dailyTokens).toBe(99);
    expect(await screen.findByText("Limits: 99/day")).toBeTruthy();
  });

  it("shows the server's error and keeps the editor open", async () => {
    mockFetch({ "GET /api/keys/k1": fail(500, "x"), "PUT /api/keys/k1": fail(400, "limit too low") });
    render(h(KeyLimitsControl, { apiKey }));
    fireEvent.click(screen.getByText("Edit"));
    expect(await screen.findByText("Save limits")).toBeTruthy();
    fireEvent.click(screen.getByText("Save limits"));
    expect(await screen.findByText("limit too low")).toBeTruthy();
  });
});

describe("ConnectionTeamSelect", () => {
  it("shows nothing without teams or without a saved connection", async () => {
    mockFetch({ "GET /api/teams": { teams: [] } });
    const { container } = render(h(ConnectionTeamSelect, { connection: { id: "c1" } }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container.innerHTML).toBe("");
    cleanup();
    mockFetch({ "GET /api/teams": fail(403, "no") });
    const second = render(h(ConnectionTeamSelect, { connection: { id: "c1" } }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(second.container.innerHTML).toBe("");
  });

  it("saves a change as soon as it is made", async () => {
    const f = mockFetch({ "GET /api/teams": { teams: [{ id: "t1", name: "Core" }] }, "PUT /api/providers/c1/team": {} });
    render(h(ConnectionTeamSelect, { connection: { id: "c1", teamShared: true } }));
    const select = await screen.findByRole("combobox");
    expect(select.value).toBe("__shared__");
    fireEvent.change(select, { target: { value: "t1" } });
    expect(await screen.findByText("Saved")).toBeTruthy();
    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(f.calls.filter((c) => c.method === "PUT").map((c) => c.body)).toEqual([{ teamId: "t1" }, { teamId: null }]));
    fireEvent.change(select, { target: { value: "__shared__" } });
    await waitFor(() => expect(f.calls.at(-1).body).toEqual({ shared: true }));
  });

  it("says when saving failed", async () => {
    mockFetch({ "GET /api/teams": { teams: [{ id: "t1", name: "Core" }] }, "PUT /api/providers/c1/team": fail(500, "x") });
    render(h(ConnectionTeamSelect, { connection: { id: "c1", teamId: "t1" } }));
    const select = await screen.findByRole("combobox");
    fireEvent.change(select, { target: { value: "" } });
    expect(await screen.findByText("Could not save")).toBeTruthy();
  });
});

describe("LimitsForm and KeyRequestForm", () => {
  it("turns empty fields into no limit and the expiry into a date", () => {
    const onSave = vi.fn();
    render(h(LimitsForm, { limits: { rpm: 5, expiresAt: "2027-03-04T10:30:00Z" }, withExpiry: true, onSave }));
    fireEvent.click(screen.getByText("Save limits"));
    const out = onSave.mock.calls[0][0];
    expect(out).toMatchObject({ dailyTokens: null, rpm: 5, maxConcurrent: null });
    expect(out.expiresAt).toBe("2027-03-04T10:30:00.000Z");
    cleanup();
    const second = vi.fn();
    render(h(LimitsForm, { onSave: second, withExpiry: true }));
    fireEvent.click(screen.getByText("Save limits"));
    expect(second.mock.calls[0][0].expiresAt).toBeNull();
  });

  it("builds a request from the form, the single team chosen by itself", () => {
    const onSubmit = vi.fn();
    render(h(KeyRequestForm, { teams: [{ id: "t1", name: "Core" }], onSubmit }));
    const button = screen.getByText("Send request").closest("button");
    expect(button.disabled).toBe(true);
    const inputs = screen.getAllByRole("textbox");
    fireEvent.change(inputs[0], { target: { value: " bot " } });
    fireEvent.change(inputs[1], { target: { value: "m1, ,m2" } });
    fireEvent.change(screen.getByLabelText("What is it for?"), { target: { value: "  nightly  " } });
    fireEvent.change(screen.getAllByPlaceholderText("no limit")[0], { target: { value: "50" } });
    fireEvent.click(button);
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ name: "bot", purpose: "nightly", teamId: "t1", models: ["m1", "m2"], expiresAt: null, limits: { dailyTokens: 50, monthlyTokens: null, rpm: null } });
  });

  it("fills in terms to edit and sends the expiry as the end of that day", () => {
    const onSubmit = vi.fn();
    render(h(KeyRequestForm, { withPurpose: false, submitLabel: "Approve", initial: { name: "k", models: ["a"], limits: { rpm: 3 }, expiresAt: "2027-02-01T00:00:00Z" }, onSubmit }));
    fireEvent.click(screen.getByText("Approve"));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ name: "k", teamId: null, models: ["a"], limits: { rpm: 3, dailyTokens: null }, expiresAt: "2027-02-01T23:59:59.000Z" });
  });
});

describe("useSession", () => {
  it("asks once and tells who is signed in", async () => {
    vi.resetModules();
    const f = mockFetch({ "GET /api/auth/status": { role: "admin" } });
    const { useSession } = await import("@/shared/hooks/useSession.js");
    const first = renderHook(() => useSession());
    expect(first.result.current.loading).toBe(true);
    await waitFor(() => expect(first.result.current.isAdmin).toBe(true));
    expect(first.result.current).toMatchObject({ role: "admin", isUser: false, loading: false });
    renderHook(() => useSession());
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("treats a failing status call as nobody", async () => {
    vi.resetModules();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const { useSession } = await import("@/shared/hooks/useSession.js");
    const hook = renderHook(() => useSession());
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    expect(hook.result.current.role).toBeNull();
  });
});
