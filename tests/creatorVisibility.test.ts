import { describe, it, expect, vi, beforeEach } from "vitest";

// Hermetic model mocks: each query returns a chainable `.select().lean()`.
const chain = (value: unknown) => ({
  select: () => ({ lean: () => Promise.resolve(value) }),
});
const userFind = vi.fn();
const userFindById = vi.fn();
const followFind = vi.fn();
vi.mock("../src/models/User.ts", () => ({
  default: { find: (...a: unknown[]) => userFind(...a), findById: (...a: unknown[]) => userFindById(...a) },
}));
vi.mock("../src/models/Follow.ts", () => ({
  default: { find: (...a: unknown[]) => followFind(...a) },
}));

import { canViewCreatorContent, filterReelsVisibleTo } from "../src/lib/creatorVisibility";

const VIEWER = "64b000000000000000000001";
const PUBLIC = "64b000000000000000000002";
const BLOCKER = "64b000000000000000000003"; // blocked the viewer
const BLOCKED = "64b000000000000000000004"; // blocked BY the viewer
const PRIVATE = "64b000000000000000000005";
const FRIENDS_ONLY = "64b000000000000000000006";
const FOLLOWERS_ONLY = "64b000000000000000000007";
const DEACTIVATED = "64b000000000000000000008";
const DELETED = "64b000000000000000000009";
const STRANGER_FRIENDS_ONLY = "64b00000000000000000000a";

const reel = (id: string, creator: string, populated = true) => ({
  _id: id,
  creator_id: populated ? { _id: creator, name: "x" } : creator,
});

const vis = (v: string) => ({ privacy: { profileVisibility: v } });

beforeEach(() => {
  vi.clearAllMocks();
  userFind.mockReturnValue(
    chain([
      { _id: PUBLIC, settings: vis("public"), blockedUsers: [] },
      { _id: BLOCKER, settings: vis("public"), blockedUsers: [VIEWER] },
      { _id: BLOCKED, settings: vis("public"), blockedUsers: [] },
      { _id: PRIVATE, settings: vis("private"), blockedUsers: [] },
      { _id: FRIENDS_ONLY, settings: vis("friends"), blockedUsers: [] },
      { _id: FOLLOWERS_ONLY, settings: vis("followers"), blockedUsers: [] },
      { _id: DEACTIVATED, settings: vis("public"), blockedUsers: [], accountStatus: "deactivated" },
      { _id: DELETED, settings: vis("public"), blockedUsers: [], accountStatus: "deleted" },
      { _id: STRANGER_FRIENDS_ONLY, settings: vis("friends"), blockedUsers: [] },
    ]),
  );
  userFindById.mockReturnValue(chain({ _id: VIEWER, blockedUsers: [BLOCKED], friends: [FRIENDS_ONLY] }));
  followFind.mockReturnValue(chain([{ followee: FOLLOWERS_ONLY }]));
});

describe("canViewCreatorContent — the shared rule", () => {
  const base = {
    viewerId: VIEWER,
    creatorId: PUBLIC,
    visibility: "public" as const,
    blocked: false,
    isFriend: false,
    isFollower: false,
  };

  it("own content is always visible, even private / blocked flags", () => {
    expect(canViewCreatorContent({ ...base, creatorId: VIEWER, visibility: "private", blocked: true })).toBe(true);
  });
  it("a block in either direction hides everything", () => {
    expect(canViewCreatorContent({ ...base, blocked: true })).toBe(false);
  });
  it("deactivated creators are hidden; deleted ones keep their content up", () => {
    expect(canViewCreatorContent({ ...base, accountStatus: "deactivated" })).toBe(false);
    expect(canViewCreatorContent({ ...base, accountStatus: "deleted" })).toBe(true);
  });
  it("applies profile visibility", () => {
    expect(canViewCreatorContent({ ...base, visibility: "private" })).toBe(false);
    expect(canViewCreatorContent({ ...base, visibility: "friends" })).toBe(false);
    expect(canViewCreatorContent({ ...base, visibility: "friends", isFriend: true })).toBe(true);
    expect(canViewCreatorContent({ ...base, visibility: "followers", isFollower: true })).toBe(true);
    expect(canViewCreatorContent({ ...base, visibility: "followers", isFriend: true })).toBe(true);
    expect(canViewCreatorContent({ ...base, visibility: "followers" })).toBe(false);
  });
});

describe("filterReelsVisibleTo — feeds and explore lists", () => {
  it("keeps only reels the viewer may see, in the original order", async () => {
    const reels = [
      reel("r1", PUBLIC),
      reel("r2", BLOCKER),
      reel("r3", BLOCKED),
      reel("r4", PRIVATE),
      reel("r5", FRIENDS_ONLY, false), // unpopulated creator_id also works
      reel("r6", FOLLOWERS_ONLY),
      reel("r7", DEACTIVATED),
      reel("r8", DELETED),
      reel("r9", STRANGER_FRIENDS_ONLY),
      reel("r10", VIEWER),
    ];
    const out = await filterReelsVisibleTo(VIEWER, reels);
    expect(out.map((r) => r._id)).toEqual(["r1", "r5", "r6", "r8", "r10"]);
  });

  it("drops reels whose creator no longer exists", async () => {
    userFind.mockReturnValue(chain([]));
    const out = await filterReelsVisibleTo(VIEWER, [reel("r1", PUBLIC), { _id: "r2", creator_id: null }]);
    expect(out).toEqual([]);
  });

  it("fails closed: a lookup error leaves only the viewer's own reels", async () => {
    userFind.mockImplementation(() => {
      throw new Error("mongo down");
    });
    const out = await filterReelsVisibleTo(VIEWER, [reel("r1", PUBLIC), reel("r2", VIEWER)]);
    expect(out.map((r) => r._id)).toEqual(["r2"]);
  });

  it("does no lookups for an empty list", async () => {
    expect(await filterReelsVisibleTo(VIEWER, [])).toEqual([]);
    expect(userFind).not.toHaveBeenCalled();
  });
});
