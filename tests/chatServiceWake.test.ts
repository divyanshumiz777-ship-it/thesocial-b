import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The chat-service sleeps on Render's free tier; before a call someone is
// waiting on, the gateway polls its public /health until it's up instead of
// letting the first odd boot-time response fail the request.
describe("ensureChatServiceAwake", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    process.env.CHAT_SERVICE_URL = "http://chat.test";
    process.env.INTERNAL_SERVICE_TOKEN = "t";
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it("polls /health through failures until it answers, then reports the wait", async () => {
    const outcomes = [new Error("socket hang up"), new Response("bad gateway", { status: 502 }), new Response("ok", { status: 200 })];
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      calls.push(String(url));
      const next = outcomes.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }) as typeof fetch;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { ensureChatServiceAwake } = await import("../src/lib/chatServiceClient.ts");
    const pending = ensureChatServiceAwake(60_000);
    await vi.advanceTimersByTimeAsync(10_000);
    const waited = await pending;
    expect(calls).toEqual(["http://chat.test/health", "http://chat.test/health", "http://chat.test/health"]);
    expect(waited).toBeGreaterThan(0);
  });

  it("shares one wake-up between concurrent requests", async () => {
    let healthCalls = 0;
    globalThis.fetch = vi.fn(async () => {
      healthCalls += 1;
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const { ensureChatServiceAwake } = await import("../src/lib/chatServiceClient.ts");
    await Promise.all([ensureChatServiceAwake(), ensureChatServiceAwake(), ensureChatServiceAwake()]);
    expect(healthCalls).toBe(1);
  });

  it("doesn't poll when the service was seen healthy recently", async () => {
    const fetchSpy = vi.fn(async () => new Response("ok", { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const { ensureChatServiceAwake, markChatServiceHealthy } = await import("../src/lib/chatServiceClient.ts");
    markChatServiceHealthy();
    expect(await ensureChatServiceAwake()).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
