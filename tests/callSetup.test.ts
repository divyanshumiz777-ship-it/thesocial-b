import { expect, it, vi } from "vitest";
import { mediaReady } from "../src/lib/dmCallService.ts";
import {
  canSignalRoom, groupCallMediaReady, leaveGroupCall, rejoinGroupCall, startOrJoinGroupCall,
} from "../src/lib/groupCallService.ts";
import { getTurnCredentials } from "../src/controllers/webrtcController.ts";
import redis from "../src/lib/redis.ts";

vi.mock("../src/controllers/notificationController.ts", () => ({}));
vi.mock("../src/controllers/dmController.ts", () => ({}));
vi.mock("../src/lib/redis.ts", () => ({
  default: { exists: async () => 0, multi: vi.fn(), del: async () => 1, set: vi.fn(async () => "OK") },
}));
vi.mock("../src/models/DMCall.ts", () => ({ default: {
  findOne: () => ({
    select: vi.fn().mockReturnThis(), read: vi.fn().mockReturnThis(),
    lean: async () => ({ caller: "a", callee: "b" }),
  }),
} }));
const id = "123456789012345678901234";
vi.mock("../src/models/Group.ts", () => ({ default: {
  findById: () => ({ select: () => ({ lean: async () => ({ participants: [id] }) }) }),
} }));
vi.mock("../src/models/GroupCall.ts", () => ({ default: {
  findOne: () => {
    const call = { _id: id, groupId: id, joinedParticipants: [id], startedAt: new Date() };
    return { ...call, read: async () => call };
  },
  findOneAndUpdate: async () => null,
} }));

it("batches readiness after authorization and requires an exclusive claim", async () => {
  const tx = {
    sadd: vi.fn().mockReturnThis(), expire: vi.fn().mockReturnThis(),
    smembers: vi.fn().mockReturnThis(),
    exec: vi.fn(async () => [[null, 1], [null, 1], [null, ["a", "b"]]]),
  };
  vi.mocked(redis.multi).mockReturnValue(tx as any);
  const emit = vi.fn();
  const io = { sockets: { adapter: { rooms: new Map() } }, to: () => ({ emit }) } as any;
  await mediaReady(io, "outsider", { callId: id });
  expect(redis.multi).not.toHaveBeenCalled();
  await mediaReady(io, "a", { callId: id });
  expect(tx.exec).toHaveBeenCalledTimes(1);
  expect(tx.expire).toHaveBeenCalledTimes(1);
  expect(redis.set).toHaveBeenCalledWith(expect.any(String), "1", "EX", expect.any(Number), "NX");
  expect(emit).toHaveBeenCalledWith("webrtc:user-joined", { userId: "b" });
  vi.mocked(redis.set).mockResolvedValueOnce(null);
  await mediaReady(io, "b", { callId: id });
  expect(emit).toHaveBeenCalledTimes(1);
  tx.exec.mockResolvedValueOnce([[null, 1], [null, 1], [null, ["a"]]]);
  await mediaReady(io, "a", { callId: id });
  expect(redis.set).toHaveBeenCalledTimes(2);
  expect(emit).toHaveBeenCalledTimes(1);
});

it.each(["global", id])("rejects group readiness and leave in ordinary room %s", async room => {
  const emit = vi.fn();
  const socket = { rooms: new Set([room]), leave: vi.fn() };
  const io = { to: () => ({ emit }) } as any;
  groupCallMediaReady(io, socket as any, id, { groupCallId: room });
  await leaveGroupCall(io, socket as any, id, { groupCallId: room });
  expect(socket.leave).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
  expect(canSignalRoom(socket as any, "user", new Set([room]), new Set(), room)).toBe(false);
});

it("skips cluster fanout for a newly started group call", async () => {
  const io = { in: vi.fn() };
  const socket = { rooms: new Set<string>(), join: vi.fn(), emit: vi.fn() };
  expect(await startOrJoinGroupCall(io as any, socket as any, id, { groupId: id, type: "voice" })).toBe(id);
  expect(io.in).not.toHaveBeenCalled();
  expect(socket.join).toHaveBeenCalledWith(id);
});

it.each(["join", "rejoin"])("permits tracked group signaling only during membership after %s", async mode => {
  const rooms = new Set<string>();
  const socket = {
    rooms, join: (room: string) => rooms.add(room), leave: (room: string) => rooms.delete(room), emit: vi.fn(),
  } as any;
  const emit = vi.fn();
  const io = { to: () => ({ emit }) } as any;
  const data = { groupCallId: id };
  const signal = () => canSignalRoom(socket, "user", new Set([id]), new Set(), id);
  if (mode === "join") {
    await startOrJoinGroupCall(io, socket, id, { groupId: id, type: "voice" });
  } else {
    await rejoinGroupCall(io, socket, id, data);
  }
  expect(signal()).toBe(true);
  emit.mockClear();
  groupCallMediaReady(io, socket, id, data);
  expect(emit).toHaveBeenCalledWith("webrtc:user-joined", { userId: id });
  if (mode === "join") {
    await leaveGroupCall(io, socket, id, data);
    rooms.add(id); // Room membership alone cannot restore the grant.
  } else {
    rooms.delete(id); // Adapter eviction when the call ends.
  }
  expect(signal()).toBe(false);
  groupCallMediaReady(io, socket, id, data);
  expect(emit).toHaveBeenCalledTimes(1);
});

it("preserves voice and DM signaling while excluding ordinary rooms", () => {
  const socket = { rooms: new Set([id, "global"]) } as any;
  expect(canSignalRoom(socket, "user", new Set([id]), new Set([id]), id)).toBe(true);
  expect(canSignalRoom(socket, "user", new Set(), new Set(), id)).toBe(true);
  expect(canSignalRoom(socket, "user", new Set(), new Set(), "global")).toBe(false);
  expect(canSignalRoom(socket, id, new Set(), new Set(), id)).toBe(false);
});

it("issues separate uncached TURN responses", async () => {
  vi.stubEnv("CLOUDFLARE_TURN_KEY_ID", "test");
  vi.stubEnv("CLOUDFLARE_TURN_API_TOKEN", "test");
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ iceServers: [{ username: "first" }] }))
    .mockResolvedValueOnce(Response.json({ iceServers: [{ username: "second" }] }));
  vi.stubGlobal("fetch", fetcher);
  try {
    const contexts = [0, 1].map(() => ({ header: vi.fn(), json: vi.fn() }));
    await Promise.all(contexts.map(c => getTurnCredentials(c as any)));
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const c of contexts) expect(c.header).toHaveBeenCalledWith("Cache-Control", "private, no-store");
    expect(contexts[0].json).toHaveBeenCalledWith({ iceServers: [{ username: "first" }] });
    expect(contexts[1].json).toHaveBeenCalledWith({ iceServers: [{ username: "second" }] });
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
