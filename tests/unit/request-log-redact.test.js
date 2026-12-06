import { describe, it, expect } from "vitest";
import { redactHeaders, redactDeep, redactString, isSensitiveHeader, REDACTED } from "open-sse/utils/redact.js";

describe("redactHeaders", () => {
  it("removes credential headers and keeps the rest", () => {
    const out = redactHeaders({
      Authorization: "Bearer abc.def.ghi", "X-Api-Key": "sk-ant-secretsecretsecret1234", Cookie: "a=b",
      "x-goog-api-key": "AIza", "anthropic-version": "2023-06-01", "User-Agent": "claude-cli", "Content-Type": "application/json",
    });
    expect(out.Authorization).toBe(REDACTED);
    expect(out["X-Api-Key"]).toBe(REDACTED);
    expect(out.Cookie).toBe(REDACTED);
    expect(out["x-goog-api-key"]).toBe(REDACTED);
    expect(out["anthropic-version"]).toBe("2023-06-01");
    expect(out["User-Agent"]).toBe("claude-cli");
  });
  it("accepts a Headers instance", () => {
    const h = new Headers({ authorization: "Bearer zzzzzzzzzzzz", accept: "text/event-stream" });
    expect(redactHeaders(h)).toEqual({ authorization: REDACTED, accept: "text/event-stream" });
  });
  it("classifies names", () => {
    expect(isSensitiveHeader("Set-Cookie")).toBe(true);
    expect(isSensitiveHeader("x-amz-security-token")).toBe(true);
    expect(isSensitiveHeader("content-length")).toBe(false);
  });
});

describe("redactDeep", () => {
  it("redacts credential keys at any depth and nested headers", () => {
    const out = redactDeep({
      model: "m", max_tokens: 100, usage: { input_tokens: 5 },
      providerRequest: { headers: { Authorization: "Bearer topsecrettoken", "x-trace": "1" }, api_key: "k-123", client_secret: "s", refresh_token: "r" },
      credentials: { accessToken: "a", projectId: "p" },
    });
    expect(out.max_tokens).toBe(100);
    expect(out.usage.input_tokens).toBe(5);
    expect(out.providerRequest.headers.Authorization).toBe(REDACTED);
    expect(out.providerRequest.headers["x-trace"]).toBe("1");
    expect(out.providerRequest.api_key).toBe(REDACTED);
    expect(out.providerRequest.client_secret).toBe(REDACTED);
    expect(out.providerRequest.refresh_token).toBe(REDACTED);
    expect(out.credentials).toBe(REDACTED);
  });
  it("walks a tool schema property named password instead of replacing it", () => {
    const out = redactDeep({ tools: [{ input_schema: { properties: { password: { type: "string" } } } }] });
    expect(out.tools[0].input_schema.properties.password).toEqual({ type: "string" });
  });
  it("scrubs credential-looking strings in free text", () => {
    const text = "use sk-ant-api03-abcdefghijklmnopqrstuvwx and Bearer abcdefghijklmnop then AKIAABCDEFGHIJKLMNOP ok";
    const out = redactString(text);
    expect(out).not.toMatch(/abcdefghijklmnopqrstuvwx/);
    expect(out).not.toMatch(/AKIAABCDEFGHIJKLMNOP/);
    expect(out).toContain("Bearer " + REDACTED);
    expect(out.startsWith("use ")).toBe(true);
  });
  it("survives cycles and does not mutate its input", () => {
    const a = { name: "a", authorization: "Bearer xxxxxxxxxxxx" };
    a.self = a;
    const out = redactDeep(a);
    expect(out.authorization).toBe(REDACTED);
    expect(a.authorization).toBe("Bearer xxxxxxxxxxxx");
    expect(out.self).toBeTruthy();
  });
});
