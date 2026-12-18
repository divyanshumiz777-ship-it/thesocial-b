import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  channelAggregate: vi.fn(),
  memberExists: vi.fn(),
  conversationExists: vi.fn(),
  groupExists: vi.fn(),
}));


vi.mock("../src/models/Channel.ts", () => ({ default: { aggregate: (...a: unknown[]) => m.channelAggregate(...a) } }));
vi.mock("../src/models/DiscordServer.ts", () => ({ default: { collection: { name: "discordservers" } } }));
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
  m.memberExists.mockResolvedValue(null);
  m.conversationExists.mockResolvedValue(null);
  m.groupExists.mockResolvedValue(null);
});

describe("canReadChannel", () => {
  it("allows anyone signed in to read a public server's channel", async () => {
    m.channelAggregate.mockResolvedValue([{ _id: SERVER, owner: OTHER, visibility: "public" }]);
    expect(await canReadChannel(CHANNEL, USER)).toBe(true);
  });

  it("denies a private server's channel to a non-member", async () => {
    m.channelAggregate.mockResolvedValue([{ _id: SERVER, owner: OTHER, visibility: "private" }]);
    expect(await canReadChannel(CHANNEL, USER)).toBe(false);
  });

  it("shares simultaneous history and pins checks only for the same viewer", async () => {
    m.channelAggregate.mockResolvedValue([{ _id: SERVER, owner: OTHER, visibility: "private" }]);
    m.memberExists.mockResolvedValue(null);
    expect(await Promise.all([
      canReadChannel(CHANNEL, OTHER), canReadChannel(CHANNEL, OTHER), canReadChannel(CHANNEL, USER),
    ])).toEqual([true, true, false]);
    expect(m.channelAggregate).toHaveBeenCalledTimes(2);
    m.memberExists.mockResolvedValue({ _id: "x" });
    expect(await canReadChannel(CHANNEL, USER)).toBe(true);
    expect(m.channelAggregate).toHaveBeenCalledTimes(3);
  });

  it("allows members and the owner of a private server", async () => {
    m.channelAggregate.mockResolvedValue([{ _id: SERVER, owner: OTHER, visibility: "invite-only" }]);
    m.memberExists.mockResolvedValue({ _id: "x" });
    expect(await canReadChannel(CHANNEL, USER)).toBe(true);

    m.memberExists.mockResolvedValue(null);
    m.channelAggregate.mockResolvedValue([{ _id: SERVER, owner: USER, visibility: "private" }]);
    expect(await canReadChannel(CHANNEL, USER)).toBe(true);
  });

  it("denies unknown channels, bad ids and lookup failures", async () => {
    m.channelAggregate.mockResolvedValue([]);
    expect(await canReadChannel(CHANNEL, USER)).toBe(false);
    expect(await canReadChannel("not-an-id", USER)).toBe(false);
    expect(await canReadChannel(undefined, USER)).toBe(false);

    m.channelAggregate.mockImplementation(() => {
      throw new Error("db down");
    });
    expect(await canReadChannel(CHANNEL, USER)).toBe(false);
  });

  it("fails closed when the membership lookup errors on a private server", async () => {
    m.channelAggregate.mockResolvedValue([{ _id: SERVER, owner: OTHER, visibility: "private" }]);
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
