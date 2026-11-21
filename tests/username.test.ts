import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/models/User.ts", () => ({
  default: {
    findById: vi.fn(),
    findOne: vi.fn(),
    exists: vi.fn(),
    updateOne: vi.fn(),
    find: vi.fn(),
  },
}));
vi.mock("../src/lib/profileBroadcast.ts", () => ({ broadcastProfileChange: vi.fn() }));
vi.mock("../src/lib/cacheInvalidation.ts", () => ({
  invalidateAfterUserUpdate: vi.fn().mockResolvedValue(undefined),
  invalidateAfterServerUpdate: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/lib/chatServiceClient.ts", () => ({ syncUserToAssistantIndex: vi.fn() }));

import User from "../src/models/User.ts";
import { broadcastProfileChange } from "../src/lib/profileBroadcast.ts";
import {
  normalizeUsername,
  usernameError,
  usernameBaseFromName,
  usernameCandidates,
  isValidUsername,
} from "../src/lib/usernameRules.ts";
import { changeUsername, checkUsername, getUserByUsername } from "../src/controllers/userController.ts";

const ME = "507f1f77bcf86cd799439011";
const DAY = 24 * 60 * 60 * 1000;

function ctx(opts: { body?: unknown; query?: Record<string, string>; param?: Record<string, string> } = {}) {
  const calls: { body: any; status: number }[] = [];
  const c: any = {
    get: (key: string) => (key === "user" ? { id: ME } : undefined),
    req: {
      json: async () => {
        if (opts.body === undefined) throw new Error("no body");
        return opts.body;
      },
      query: (k: string) => opts.query?.[k],
      param: (k: string) => opts.param?.[k],
    },
    json: (b: any, status = 200) => {
      calls.push({ body: b, status });
      return { body: b, status };
    },
  };
  return { c, calls };
}

/** `User.find(...).distinct(...)` → the handles reported as taken. */
function takenHandles(handles: string[]) {
  (User.find as any).mockReturnValue({ distinct: vi.fn().mockResolvedValue(handles) });
}

beforeEach(() => {
  vi.clearAllMocks();
  takenHandles([]);
});

describe("username rules", () => {
  it("normalizes what people type", () => {
    expect(normalizeUsername("  @Maya.Designs ")).toBe("maya.designs");
    expect(normalizeUsername(42)).toBe("");
  });

  it("accepts ordinary handles", () => {
    for (const ok of ["maya", "maya.designs", "rohan_99", "a1b", "x".repeat(30)]) {
      expect(usernameError(ok)).toBeNull();
    }
  });

  it("rejects bad shapes with a reason a person can act on", () => {
    expect(usernameError("ab")).toMatch(/at least 3/);
    expect(usernameError("x".repeat(31))).toMatch(/at most 30/);
    expect(usernameError("maya!")).toMatch(/letters, numbers/);
    expect(usernameError("12345")).toMatch(/at least one letter/);
    expect(usernameError(".maya")).toMatch(/start or end/);
    expect(usernameError("maya.")).toMatch(/start or end/);
    expect(usernameError("ma..ya")).toMatch(/two periods/);
  });

  it("reserves staff and platform handles, including look-alike prefixes", () => {
    expect(usernameError("admin")).toMatch(/reserved/);
    expect(usernameError("thesocial")).toMatch(/reserved/);
    expect(usernameError("support_team")).toMatch(/reserved/);
    expect(usernameError("official.news")).toMatch(/reserved/);
  });

  it("builds a readable base from the display name, never from email", () => {
    expect(usernameBaseFromName("Divyanshu Mishra")).toBe("divyanshu_mishra");
    expect(usernameBaseFromName("José Álvarez")).toBe("jose_alvarez");
    expect(usernameBaseFromName("Al")).toBe("al");
    expect(usernameBaseFromName("दिव्यांश")).toBe("user");
    expect(usernameBaseFromName("Admin")).toBe("user");
    expect(usernameBaseFromName(undefined)).toBe("user");
  });

  it("only ever proposes valid candidates, the base first", () => {
    const list = usernameCandidates("divyanshu_mishra", 8);
    expect(list[0]).toBe("divyanshu_mishra");
    expect(list.length).toBe(8);
    expect(list.every(isValidUsername)).toBe(true);
    // A short base can't stand alone but numbered variants can.
    const short = usernameCandidates("al", 5);
    expect(short).not.toContain("al");
    expect(short.every((c) => c.startsWith("al") && isValidUsername(c))).toBe(true);
    // The generic base is never offered bare.
    expect(usernameCandidates("user", 4)).not.toContain("user");
    // Long bases are trimmed so suffixed variants still fit.
    expect(usernameCandidates("x".repeat(30), 6).every((c) => c.length <= 30)).toBe(true);
  });
});

describe("checkUsername", () => {
  it("reports an invalid handle without touching the database", async () => {
    const { c, calls } = ctx({ query: { username: "a!" } });
    await checkUsername(c);
    expect(calls[0].body).toMatchObject({ available: false });
    expect(User.findOne).not.toHaveBeenCalled();
  });

  it("says your own current handle is fine", async () => {
    (User.findOne as any).mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ _id: ME }) }) });
    const { c, calls } = ctx({ query: { username: "@Maya" } });
    await checkUsername(c);
    expect(calls[0].body).toEqual({ username: "maya", available: true, current: true });
  });

  it("offers free alternatives when someone else holds it", async () => {
    (User.findOne as any).mockReturnValue({ select: () => ({ lean: () => Promise.resolve({ _id: "someone-else" }) }) });
    const { c, calls } = ctx({ query: { username: "maya" } });
    await checkUsername(c);
    expect(calls[0].body.available).toBe(false);
    expect(calls[0].body.suggestions.length).toBeGreaterThan(0);
    expect(calls[0].body.suggestions.every(isValidUsername)).toBe(true);
  });
});

describe("changeUsername", () => {
  function meWith(overrides: Record<string, unknown> = {}) {
    (User.findById as any).mockReturnValue({
      select: vi.fn().mockResolvedValue({ _id: ME, name: "Maya", username: "maya_42", ...overrides }),
    });
  }

  it("rejects an invalid handle", async () => {
    const { c, calls } = ctx({ body: { username: "no spaces" } });
    await changeUsername(c);
    expect(calls[0].status).toBe(400);
    expect(calls[0].body.code).toBe("INVALID");
  });

  it("changes the handle, records the change and tells everyone", async () => {
    meWith();
    (User.exists as any).mockResolvedValue(null);
    (User.updateOne as any).mockResolvedValue({ modifiedCount: 1 });
    const { c, calls } = ctx({ body: { username: "@Maya.Designs" } });
    await changeUsername(c);
    expect(calls[0]).toEqual({ body: { username: "maya.designs", changesLeft: 1 }, status: 200 });
    const [filter, update] = (User.updateOne as any).mock.calls[0];
    expect(filter).toEqual({ _id: ME });
    expect(update.$set).toEqual({ username: "maya.designs" });
    expect(update.$push.usernameChangedAt.$each).toHaveLength(1);
    expect(broadcastProfileChange).toHaveBeenCalledWith(expect.objectContaining({ username: "maya.designs" }));
  });

  it("is a no-op when the handle is unchanged", async () => {
    meWith();
    const { c, calls } = ctx({ body: { username: "Maya_42" } });
    await changeUsername(c);
    expect(calls[0]).toEqual({ body: { username: "maya_42" }, status: 200 });
    expect(User.updateOne).not.toHaveBeenCalled();
  });

  it("refuses a handle someone else holds, with suggestions", async () => {
    meWith();
    (User.exists as any).mockResolvedValue({ _id: "other" });
    const { c, calls } = ctx({ body: { username: "maya" } });
    await changeUsername(c);
    expect(calls[0].status).toBe(409);
    expect(calls[0].body.code).toBe("TAKEN");
    expect(Array.isArray(calls[0].body.suggestions)).toBe(true);
    expect(User.updateOne).not.toHaveBeenCalled();
  });

  it("treats losing a race on the unique index as taken", async () => {
    meWith();
    (User.exists as any).mockResolvedValue(null);
    (User.updateOne as any).mockRejectedValue({ code: 11000, keyPattern: { username: 1 } });
    const { c, calls } = ctx({ body: { username: "maya" } });
    await changeUsername(c);
    expect(calls[0].status).toBe(409);
    expect(calls[0].body.code).toBe("TAKEN");
  });

  it("allows two changes per 14 days, then says when the next is possible", async () => {
    const now = Date.now();
    meWith({ usernameChangedAt: [new Date(now - 20 * DAY), new Date(now - 10 * DAY), new Date(now - 2 * DAY)] });
    const { c, calls } = ctx({ body: { username: "maya.new" } });
    await changeUsername(c);
    expect(calls[0].status).toBe(429);
    expect(calls[0].body.code).toBe("COOLDOWN");
    // The older of the two recent changes (10 days ago) frees up in 4 days.
    const retryIn = new Date(calls[0].body.retryAt).getTime() - now;
    expect(Math.round(retryIn / DAY)).toBe(4);
    expect(User.updateOne).not.toHaveBeenCalled();
  });

  it("doesn't count changes older than 14 days", async () => {
    const now = Date.now();
    meWith({ usernameChangedAt: [new Date(now - 30 * DAY), new Date(now - 15 * DAY)] });
    (User.exists as any).mockResolvedValue(null);
    (User.updateOne as any).mockResolvedValue({ modifiedCount: 1 });
    const { c, calls } = ctx({ body: { username: "maya.new" } });
    await changeUsername(c);
    expect(calls[0].status).toBe(200);
    expect(calls[0].body.changesLeft).toBe(1);
  });
});

describe("getUserByUsername", () => {
  it("resolves a handle, ignoring case and a leading @", async () => {
    (User.findOne as any).mockReturnValue({
      select: () => ({ lean: () => Promise.resolve({ _id: ME, username: "maya" }) }),
    });
    const { c, calls } = ctx({ param: { username: "@Maya" } });
    await getUserByUsername(c);
    expect(calls[0]).toEqual({ body: { userId: ME, username: "maya" }, status: 200 });
    expect((User.findOne as any).mock.calls[0][0]).toMatchObject({ username: "maya" });
  });

  it("404s on junk without querying", async () => {
    const { c, calls } = ctx({ param: { username: "../../etc" } });
    await getUserByUsername(c);
    expect(calls[0].status).toBe(404);
    expect(User.findOne).not.toHaveBeenCalled();
  });
});
