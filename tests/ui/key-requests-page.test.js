import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "./dom.js";
import { createElement as h } from "react";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { mockFetch, fail } from "./helpers.js";
import KeyRequestsPage from "@/app/(dashboard)/dashboard/key-requests/page.js";

const pending = { id: "r1", status: "pending", name: "ci key", userName: "Ann", userEmail: "ann@x.test", teamName: "Core", teamId: "t1", purpose: "builds", wanted: { models: ["m1", "m2"], limits: { dailyTokens: 1000, monthlyTokens: 5000, rpm: 10 }, expiresAt: "2027-01-01T00:00:00Z" } };
const open2 = { id: "r2", status: "pending", name: "plain", userName: "Bob", purpose: "x", wanted: { limits: {} } };
const approved = { id: "r3", status: "approved", name: "old", userName: "Cy", teamName: "Core", createdAt: "2026-11-01T00:00:00Z", decidedBy: "admin", decisionReason: "ok", granted: { models: ["m"], limits: { dailyTokens: 5 } } };
const rejected = { id: "r4", status: "rejected", name: "no", userName: "Di", createdAt: "2026-11-02T00:00:00Z", decidedBy: "admin", decisionReason: "too much" };
const noDecider = { id: "r5", status: "cancelled", name: "gone", userName: "Ed", createdAt: "2026-11-03T00:00:00Z" };

let f;
beforeEach(() => {
  f = mockFetch({
    "GET /api/key-requests": { requests: [pending, open2, approved, rejected, noDecider] },
    "GET /api/teams": { teams: [{ id: "t1", name: "Core" }] },
    "GET /api/settings": { notifyWebhookUrl: "https://chat/hook" },
    "PATCH /api/settings": {}, "POST /api/notify/test": {}, "POST /api/key-requests/*": {},
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Key requests page", () => {
  it("shows what is waiting and what was decided", async () => {
    render(h(KeyRequestsPage));
    expect(await screen.findByText("Waiting for a decision (2)")).toBeTruthy();
    expect(screen.getByText(/Wants: models m1, m2 · 1,000\/day, 5,000\/month, 10 req\/min · until 2027-01-01/)).toBeTruthy();
    expect(screen.getByText(/Wants: models all · no limits/)).toBeTruthy();
    expect(screen.getByText(/by admin: ok · granted 5\/day, models m/)).toBeTruthy();
    expect(screen.getByText("by admin: too much")).toBeTruthy();
    expect(screen.getByDisplayValue("https://chat/hook")).toBeTruthy();
  });

  it("approves a request as asked", async () => {
    render(h(KeyRequestsPage));
    expect(await screen.findByText("Waiting for a decision (2)")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Approve")[0]);
    await waitFor(() => expect(f.calls.some((c) => c.path === "/api/key-requests/r1/approve")).toBe(true));
  });

  it("approves with edited terms", async () => {
    render(h(KeyRequestsPage));
    expect(await screen.findByText("Waiting for a decision (2)")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Edit")[0]);
    fireEvent.change(screen.getByDisplayValue("1000"), { target: { value: "2000" } });
    fireEvent.click(screen.getByText("Approve with these terms"));
    await waitFor(() => {
      const call = f.calls.find((c) => c.path === "/api/key-requests/r1/approve" && c.body.limits);
      expect(call.body).toMatchObject({ name: "ci key", teamId: "t1", models: ["m1", "m2"], limits: { dailyTokens: 2000, monthlyTokens: 5000, rpm: 10 } });
    });
  });

  it("rejects only with a reason", async () => {
    render(h(KeyRequestsPage));
    expect(await screen.findByText("Waiting for a decision (2)")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Reject")[0]);
    const send = screen.getByText("Reject request");
    expect(send.closest("button").disabled).toBe(true);
    fireEvent.change(screen.getByText(/Reason \(the requester/).parentElement.querySelector("input"), { target: { value: "no budget" } });
    fireEvent.click(send);
    await waitFor(() => expect(f.calls.find((c) => c.path === "/api/key-requests/r1/reject").body.reason).toBe("no budget"));
  });

  it("saves and tests the webhook", async () => {
    render(h(KeyRequestsPage));
    expect(await screen.findByText("Waiting for a decision (2)")).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText(/chat.example.com/), { target: { value: "https://new/hook" } });
    fireEvent.click(screen.getByText("Save"));
    expect(await screen.findByText("Saved")).toBeTruthy();
    fireEvent.click(screen.getByText("Send test"));
    expect(await screen.findByText("Test message sent")).toBeTruthy();
    expect(f.calls.find((c) => c.method === "PATCH").body.notifyWebhookUrl).toBe("https://new/hook");
  });

  it("shows an error of an action and an empty list", async () => {
    mockFetch({ "GET /api/key-requests": { requests: [] }, "GET /api/teams": { teams: [] }, "GET /api/settings": {}, "POST /api/notify/test": fail(502, "webhook refused") });
    render(h(KeyRequestsPage));
    expect(await screen.findByText("Nothing is waiting.")).toBeTruthy();
    expect(screen.getByText("No decided requests yet.")).toBeTruthy();
    fireEvent.click(screen.getByText("Send test"));
    expect(await screen.findByText("webhook refused")).toBeTruthy();
  });

  it("shows the loading error", async () => {
    mockFetch({ "GET /api/key-requests": fail(403, "admins only"), "GET /api/teams": {}, "GET /api/settings": {} });
    render(h(KeyRequestsPage));
    expect(await screen.findByText("admins only")).toBeTruthy();
  });
});
