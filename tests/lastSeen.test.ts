import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/models/User.ts", () => ({
  default: { findById: vi.fn(), find: vi.fn(), findByIdAndUpdate: vi.fn() },
}));
vi.mock("../src/config/socket.ts", () => ({ getIoInstance: vi.fn() }));
vi.mock("../src/lib/cacheInvalidation.ts", () => ({
  invalidateAfterUserUpdate: vi.fn().mockResolvedValue(undefined),
  invalidateAfterServerUpdate: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/lib/chatServiceClient.ts", () => ({ syncUserToAssistantIndex: vi.fn() }));

import User from "../src/models/User.ts";
import { canSeeLastSeen, lastSeenVisibilityOf } from "../src/lib/lastSeenPrivacy.ts";
import { getLastSeen } from "../src/controllers/presenceController.ts";
import { updateUserSettings } from "../src/controllers/userController.ts";

const ME = "507f1f77bcf86cd799439011";
const FRIEND = "507f1f77bcf86cd799439012";
const STRANGER = "507f1f77bcf86cd799439013";
const SEEN = new Date("2026-11-20T10:00:00.000Z");

function ctx(body: unknown) {
  const calls: { body: any; status: number }[] = [];
  const c: any = {
    get: (k: string) => (k === "user" ? { id: ME } : undefined),
    req: { json: async () => body },
    json: (b: any, status = 200) => {
      calls.push({ body: b, status });
      return { body: b, status };
    },
  };
  return { c, calls };
}

const lean = (v: unknown) => ({ select: () => ({ lean: () => Promise.resolve(v) }) });

beforeEach(() => vi.clearAllMocks());

describe("last-seen visibility rule", () => {
  const user = (v?: string) => ({ _id: FRIEND, settings: { privacy: { lastSeenVisibility: v } } });

  it("defaults to everyone", () => {
    expect(lastSeenVisibilityOf({})).toBe("everyone");
    expect(lastSeenVisibilityOf(user("junk"))).toBe("everyone");
  });

  it("everyone / friends / nobody", () => {
    expect(canSeeLastSeen(user("everyone"), STRANGER, false)).toBe(true);
    expect(canSeeLastSeen(user("friends"), ME, true)).toBe(true);
    expect(canSeeLastSeen(user("friends"), STRANGER, false)).toBe(false);
    expect(canSeeLastSeen(user("nobody"), ME, true)).toBe(false);
  });

  it("you always see your own", () => {
    expect(canSeeLastSeen({ _id: ME, settings: { privacy: { lastSeenVisibility: "nobody" } } }, ME, false)).toBe(true);
  });
});

describe("POST /presence/last-seen", () => {
  function setup(targets: any[], viewer: any = { friends: [FRIEND], blockedUsers: [] }) {
    (User.findById as any).mockReturnValue(lean(viewer));
    (User.find as any).mockReturnValue(lean(targets));
  }

  it("applies each person's choice", async () => {
    setup([
      { _id: FRIEND, lastSeen: SEEN, settings: { privacy: { lastSeenVisibility: "friends" } } },
      { _id: STRANGER, lastSeen: SEEN, settings: { privacy: { lastSeenVisibility: "friends" } } },
    ]);
    const { c, calls } = ctx({ userIds: [FRIEND, STRANGER] });
    await getLastSeen(c);
    expect(calls[0].body.lastSeen).toEqual({ [FRIEND]: SEEN.toISOString(), [STRANGER]: null });
  });

  it("hides it for 'nobody', blocked (either way) and deactivated accounts", async () => {
    const OTHER = "507f1f77bcf86cd799439014";
    const GONE = "507f1f77bcf86cd799439015";
    setup(
      [
        { _id: FRIEND, lastSeen: SEEN, settings: { privacy: { lastSeenVisibility: "nobody" } } },
        { _id: STRANGER, lastSeen: SEEN, blockedUsers: [ME] },
        { _id: OTHER, lastSeen: SEEN },
        { _id: GONE, lastSeen: SEEN, accountStatus: "deactivated" },
      ],
      { friends: [FRIEND], blockedUsers: [OTHER] },
    );
    const { c, calls } = ctx({ userIds: [FRIEND, STRANGER, OTHER, GONE] });
    await getLastSeen(c);
    expect(Object.values(calls[0].body.lastSeen).every((v) => v === null)).toBe(true);
  });

  it("ignores junk ids and caps the batch", async () => {
    setup([]);
    const many = Array.from({ length: 150 }, (_, i) => `507f1f77bcf86cd7994${String(i).padStart(5, "0")}`);
    const { c, calls } = ctx({ userIds: ["nope", ...many] });
    await getLastSeen(c);
    const asked = (User.find as any).mock.calls[0][0]._id.$in;
    expect(asked).toHaveLength(100);
    expect(asked).not.toContain("nope");
    expect(Object.keys(calls[0].body.lastSeen)).toHaveLength(100);
  });
});

describe("privacy settings are saved field by field", () => {
  it("writes only valid, dotted privacy fields", async () => {
    (User.findByIdAndUpdate as any).mockReturnValue({ select: vi.fn().mockResolvedValue({ settings: {} }) });
    const { c } = ctx({ privacy: { lastSeenVisibility: "friends", profileVisibility: "bogus", isAdmin: true } });
    await updateUserSettings(c);
    const update = (User.findByIdAndUpdate as any).mock.calls[0][1].$set;
    expect(update).toEqual({ "settings.privacy.lastSeenVisibility": "friends" });
  });
});
