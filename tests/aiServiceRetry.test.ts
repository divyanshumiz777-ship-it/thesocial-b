import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Production: the assistant failed with "couldn't reach the assistant" when
// Render's edge answered the chat call with a body-less 429 while the
// free-tier chat-service was waking — 429 wasn't retried.
describe("callInternalService retries", () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    vi.resetModules();
    process.env.INTERNAL_SERVICE_TOKEN = "t";
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("retries a 429 and succeeds", async () => {
    const statuses = [429, 200];
    globalThis.fetch = vi.fn(async () => {
      const status = statuses.shift()!;
      return new Response(status === 200 ? '{"answer":"hi"}' : "", { status });
    }) as typeof fetch;
    const { callInternalService } = await import("../src/lib/aiServiceClient.ts");
    const result = await callInternalService("http://svc.test", "/internal/v1/chat", {
      method: "POST",
      body: {},
      retries: 2,
      retryDelayMs: 1,
    });
    expect(result.ok).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });

  it("does not retry a plain 404", async () => {
    globalThis.fetch = vi.fn(async () => new Response("", { status: 404 })) as typeof fetch;
    const { callInternalService } = await import("../src/lib/aiServiceClient.ts");
    const result = await callInternalService("http://svc2.test", "/x", { retries: 3, retryDelayMs: 1 });
    expect(result.ok).toBe(false);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("parses Retry-After as seconds or a date, capped at 30s", async () => {
    const { parseRetryAfter } = await import("../src/lib/aiServiceClient.ts");
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter("120")).toBe(30_000);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter("garbage")).toBeNull();
    const inFive = new Date(Date.now() + 5_000).toUTCString();
    expect(parseRetryAfter(inFive)).toBeGreaterThan(3_000);
  });
});
