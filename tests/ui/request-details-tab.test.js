import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "./dom.js";
import { createElement as h } from "react";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";
import { mockFetch, fail } from "./helpers.js";
import RequestDetailsTab from "@/app/(dashboard)/dashboard/usage/components/RequestDetailsTab.js";

const rows = [
  { id: "a1", timestamp: "2026-12-01T10:00:00Z", model: "gpt-x", requestedModel: "my-combo", provider: "openai", apiKeyName: "ci", ownerUserId: "u1", status: "success", httpStatus: 200, endpoint: "/v1/chat/completions", clientIp: "1.2.3.4", userAgent: "curl", tokens: { prompt_tokens: 10, completion_tokens: 5, cached_tokens: 2, cache_creation_input_tokens: 1 }, latency: { ttft: 12, total: 99 } },
  { id: "a2", timestamp: "2026-12-01T11:00:00Z", model: "gpt-y", provider: "custom-node", status: "error", tokens: {}, latency: {} },
];
const full = {
  requestHeaders: { "user-agent": "curl" }, request: { messages: [] }, providerRequest: { a: 1 }, providerResponse: "raw text",
  response: { content: "hello", thinking: "hm", tool_calls: [{ id: "t" }] },
};

let f;
const routes = (extra = {}) => ({
  "GET /api/usage/providers": { providers: [{ id: "openai", name: "OpenAI" }] },
  "GET /api/provider-nodes": { nodes: [{ id: "custom-node", name: "My node" }] },
  "GET /api/usage/request-details/filters": { models: ["gpt-x"], apiKeys: [{ id: "k1", name: "ci" }, { id: "k2" }] },
  "GET /api/usage/request-details": { details: rows, pagination: { page: 1, pageSize: 20, totalItems: 2, totalPages: 1 } },
  "GET /api/usage/request-details/a1": full,
  ...extra,
});
beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); f = mockFetch(routes()); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Request details tab", () => {
  it("lists the logs with key, status and tokens", async () => {
    render(h(RequestDetailsTab));
    expect(await screen.findByText("gpt-y")).toBeTruthy();
    expect(screen.getByText("ci", { selector: "td" })).toBeTruthy();
    expect(screen.getByText("200")).toBeTruthy();
    expect(screen.getByText("error")).toBeTruthy();
    expect(screen.getByText("My node")).toBeTruthy();
    expect(screen.getAllByText("TTFT:")[0].parentElement.textContent).toContain("12ms");
  });

  it("filters by key, model, status and search, and clears the filters", async () => {
    render(h(RequestDetailsTab));
    expect(await screen.findByText("gpt-y")).toBeTruthy();
    expect(await screen.findByRole("option", { name: "ci" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "k1" } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-x" } });
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "error" } });
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "1.2.3" } });
    await waitFor(() => {
      const last = f.calls.filter((c) => c.path === "/api/usage/request-details").length;
      expect(last).toBeGreaterThan(1);
    });
    const urls = f.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith("/api/usage/request-details?"));
    expect(urls.at(-1)).toMatch(/apiKeyId=k1/);
    expect(urls.at(-1)).toMatch(/model=gpt-x/);
    expect(urls.at(-1)).toMatch(/status=error/);
    expect(urls.at(-1)).toMatch(/q=1\.2\.3/);
    fireEvent.click(screen.getByText("Clear Filters"));
    await waitFor(() => expect(screen.getByLabelText("Search").value).toBe(""));
  });

  it("opens a log and shows the stored request, response and export link", async () => {
    render(h(RequestDetailsTab));
    expect(await screen.findByText("gpt-y")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Detail")[0]);
    expect(await screen.findByText("hello")).toBeTruthy();
    expect(screen.getByText("my-combo")).toBeTruthy();
    expect(screen.getByText(/owner u1/)).toBeTruthy();
    expect(screen.getByText(/HTTP 200/)).toBeTruthy();
    expect(screen.getByText(/1\.2\.3\.4 · curl/)).toBeTruthy();
    expect(screen.getByText("Tool calls")).toBeTruthy();
    expect(screen.getByText("Export JSON").getAttribute("href")).toBe("/api/usage/request-details/a1?download=1");
    expect(screen.getByText("0. Client Request Headers")).toBeTruthy();
  });

  it("explains a body that is missing, unreadable or still pending", async () => {
    mockFetch(routes({ "GET /api/usage/request-details/a1": { bodyError: "object_missing" }, "GET /api/usage/request-details/a2": { bodyError: "read_failed" } }));
    render(h(RequestDetailsTab));
    expect(await screen.findByText("gpt-y")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Detail")[0]);
    expect(await screen.findByText(/were not found/)).toBeTruthy();
    fireEvent.click(screen.getAllByText("Detail")[1]);
    expect(await screen.findByText(/could not be read from the body store/)).toBeTruthy();
    cleanup();
    mockFetch(routes({ "GET /api/usage/request-details/a1": { bodyPending: true } }));
    render(h(RequestDetailsTab));
    expect(await screen.findByText("gpt-y")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Detail")[0]);
    expect(await screen.findByText(/still running/)).toBeTruthy();
  });

  it("shows why a log could not be opened", async () => {
    mockFetch(routes({ "GET /api/usage/request-details/a1": fail(404, "x"), "GET /api/usage/request-details/a2": fail(500, "x") }));
    render(h(RequestDetailsTab));
    expect(await screen.findByText("gpt-y")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Detail")[0]);
    expect(await screen.findByText("Log not found")).toBeTruthy();
    fireEvent.click(screen.getAllByText("Detail")[1]);
    expect(await screen.findByText("Failed to load log")).toBeTruthy();
  });

  it("shows an empty list", async () => {
    mockFetch(routes({ "GET /api/usage/request-details": { details: [], pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } } }));
    render(h(RequestDetailsTab));
    expect(await screen.findByText("No request details found")).toBeTruthy();
  });
});
