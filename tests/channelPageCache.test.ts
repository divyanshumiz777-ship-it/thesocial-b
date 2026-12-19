import { describe, it, expect, vi, beforeEach } from "vitest";

const store = new Map<string, unknown>();
vi.mock("../src/lib/redis.ts", () => ({
  default: {},
  cache: {
    // A real round trip through Redis turns ObjectIds and Dates into strings.
    get: vi.fn(async (key: string) => (store.has(key) ? JSON.parse(JSON.stringify(store.get(key))) : null)),
    setIfReady: vi.fn(async (key: string, value: unknown) => {
      store.set(key, value);
      return true;
    }),
    del: vi.fn(async (key: string) => store.delete(key)),
  },
}));

import { cache } from "../src/lib/redis.ts";
import { dropOpeningPages, openingPage, TTL_S } from "../src/lib/channelPageCache.ts";
import { channelOpeningPageKey } from "../src/lib/cacheKeys.ts";

const CHANNEL = "507f1f77bcf86cd799439def";
const at = (s: number) => new Date(Date.UTC(2026, 11, 19, 12, 0, s));
const row = (id: string, s: number) => ({ _id: id, createdAt: at(s) });
const ids = (rows: { _id: unknown }[]) => rows.map((r) => r._id);

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
});

describe("openingPage", () => {
  it("reads Mongo on a miss and stores the page for a few seconds", async () => {
    const read = vi.fn(async () => [row("b", 20), row("a", 10)]);
    expect(ids(await openingPage(CHANNEL, 30, read))).toEqual(["b", "a"]);
    expect(read).toHaveBeenCalledWith();
    expect(cache.setIfReady).toHaveBeenCalledWith(channelOpeningPageKey(CHANNEL, 30), expect.any(Array), TTL_S);
  });

  it("on a hit reads only messages since the newest cached one, 3 s back", async () => {
    store.set(channelOpeningPageKey(CHANNEL, 30), [row("b", 20), row("a", 10)]);
    const read = vi.fn(async () => []);
    expect(ids(await openingPage(CHANNEL, 30, read))).toEqual(["b", "a"]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][0]).toEqual(at(17));
    expect(cache.setIfReady).not.toHaveBeenCalled();
  });

  it("puts new messages on top, without duplicates, and keeps the page size", async () => {
    store.set(channelOpeningPageKey(CHANNEL, 30), [row("c", 30), row("b", 20), row("a", 10)]);
    // "c" again (inside the 3 s window), plus two messages sent since.
    const read = vi.fn(async () => [row("e", 50), row("d", 40), row("c", 30)]);
    const page = await openingPage(CHANNEL, 30, read);
    expect(ids(page)).toEqual(["e", "d", "c", "b", "a"]);

    const small = vi.fn(async () => [row("e", 50), row("d", 40)]);
    store.set(channelOpeningPageKey(CHANNEL, 50), [row("c", 30), row("b", 20)]);
    expect((await openingPage(CHANNEL, 50, small)).length).toBe(4);
  });

  it("caps the merged page at the limit", async () => {
    const limit = 30;
    const cached = Array.from({ length: limit }, (_, i) => row(`old${i}`, 100 - i));
    store.set(channelOpeningPageKey(CHANNEL, limit), cached);
    const page = await openingPage(CHANNEL, limit, async () => [row("new", 200)]);
    expect(page.length).toBe(limit);
    expect(page[0]._id).toBe("new");
    expect(page.at(-1)?._id).toBe(`old${limit - 2}`);
  });

  it("never caches other page sizes or empty channels", async () => {
    await openingPage(CHANNEL, 7, async () => [row("a", 1)]);
    await openingPage(CHANNEL, 30, async () => []);
    expect(cache.get).not.toHaveBeenCalledWith(channelOpeningPageKey(CHANNEL, 7));
    expect(cache.setIfReady).not.toHaveBeenCalled();
  });

  it("dropOpeningPages deletes every cached size of the channel", async () => {
    store.set(channelOpeningPageKey(CHANNEL, 30), [row("a", 1)]);
    store.set(channelOpeningPageKey(CHANNEL, 50), [row("a", 1)]);
    store.set(channelOpeningPageKey("other", 30), [row("a", 1)]);
    await dropOpeningPages(CHANNEL);
    expect([...store.keys()]).toEqual([channelOpeningPageKey("other", 30)]);
  });
});
