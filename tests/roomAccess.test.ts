import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  channelFindById: vi.fn(),
  serverFindById: vi.fn(),
  memberExists: vi.fn(),
  conversationExists: vi.fn(),
  groupExists: vi.fn(),
}));

const lean = (value: unknown) => ({ select: () => ({ lean: () => Promise.resolve(value) }) });

vi.mock("../src/models/Channel.ts", () => ({ default: { findById: (...a: unknown[]) => m.channelFindById(...a) } }));
vi.mock("../src/models/DiscordServer.ts", () => ({ default: { findById: (...a: unknown[]) => m.serverFindById(...a) } }));
vi.mock("../src/models/ServerMember.ts", () => ({ default: { exists: (...a: unknown[]) => m.memberExists(...a) } }));
vi.mock("../src/models/Conversation.ts", () => ({ default: { exists: (...a: unknown[]) => m.conversationExists(...a) } }));
vi.mock("../src/models/Group.ts", () => ({ default: { exists: (...a: unknown[]) => m.groupExists(...a) } }));

import { canReadChannel, canJoinDmRoom } from "../src/lib/roomAccess.ts";

const USER = "507f1f77bcf86cd799439011";
const OTHER = "507f1f77bcf86cd799439099";
const CHANNEL = "507f1f77bcf86cd799439022";
const SERVER = "507f1f77bcf86cd799439033";

beforeEach(() => {
  Object.values(m).forEach((f) => f.mockReset());
  m.channelFindById.mockReturnValue(lean({ server: SERVER }));
  m.memberExists.mockResolvedValue(null);
  m.conversationExists.mockResolvedValue(null);
  m.groupExists.mockResolvedValue(null);
});

describe("canReadChannel", () => {
  it("allows anyone signed in to read a public server's channel", async () => {
    m.serverFindById.mockReturnValue(lean({ owner: OTHER, visibility: "public" }));
    expect(await canReadChannel(CHANNEL, USER)).toBe(true);
  });

  it("denies a private server's channel to a non-member", async () => {
    m.serverFindById.mockReturnValue(lean({ owner: OTHER, visibility: "private" }));
    expect(await canReadChannel(CHANNEL, USER)).toBe(false);
  });

  it("allows members and the owner of a private server", async () => {
    m.serverFindById.mockReturnValue(lean({ owner: OTHER, visibility: "invite-only" }));
    m.memberExists.mockResolvedValue({ _id: "x" });
    expect(await canReadChannel(CHANNEL, USER)).toBe(true);

    m.memberExists.mockResolvedValue(null);
    m.serverFindById.mockReturnValue(lean({ owner: USER, visibility: "private" }));
    expect(await canReadChannel(CHANNEL, USER)).toBe(true);
  });

  it("denies unknown channels, bad ids and lookup failures", async () => {
    m.channelFindById.mockReturnValue(lean(null));
    expect(await canReadChannel(CHANNEL, USER)).toBe(false);
    expect(await canReadChannel("not-an-id", USER)).toBe(false);
    expect(await canReadChannel(undefined, USER)).toBe(false);

    m.channelFindById.mockImplementation(() => {
      throw new Error("db down");
    });
    expect(await canReadChannel(CHANNEL, USER)).toBe(false);
  });

  it("fails closed when the membership lookup errors on a private server", async () => {
    m.serverFindById.mockReturnValue(lean({ owner: OTHER, visibility: "private" }));
    m.memberExists.mockRejectedValue(new Error("db down"));
    expect(await canReadChannel(CHANNEL, USER)).toBe(false);
  });
});

describe("canJoinDmRoom", () => {
  it("allows a participant of the 1:1 conversation or the group", async () => {
    m.conversationExists.mockResolvedValue({ _id: "c" });
    expect(await canJoinDmRoom(CHANNEL, USER)).toBe(true);

    m.conversationExists.mockResolvedValue(null);
    m.groupExists.mockResolvedValue({ _id: "g" });
    expect(await canJoinDmRoom(CHANNEL, USER)).toBe(true);
  });

  it("denies everyone else, and bad ids", async () => {
    expect(await canJoinDmRoom(CHANNEL, USER)).toBe(false);
    expect(await canJoinDmRoom("global", USER)).toBe(false);
    expect(m.conversationExists).toHaveBeenCalledWith({ _id: CHANNEL, participants: USER });
  });
});
