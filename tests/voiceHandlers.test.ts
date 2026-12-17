import { describe, expect, it, vi } from "vitest";
import { registerVoiceHandlers } from "../src/lib/voiceHandlers.ts";

function setup(allowed = true) {
  const handlers = new Map<string, (data: unknown) => Promise<void>>();
  const rooms = new Set<string>();
  const socket = {
    connected: true, rooms,
    on: (name: string, fn: (data: unknown) => Promise<void>) => handlers.set(name, fn),
    join: (id: string) => rooms.add(id),
    leave: (id: string) => rooms.delete(id),
    emit: vi.fn(),
  };
  const lifecycle = {
    canJoin: vi.fn(async () => ({ allowed, transcriptionEnabled: false })),
    start: vi.fn(async () => "session"),
    joined: vi.fn(), left: vi.fn(), endIfEmpty: vi.fn(), warm: vi.fn(),
  };
  registerVoiceHandlers(socket as any, "authenticated", new Set(), new Set(), lifecycle);
  const send = (event: string) => handlers.get(event)!({ channelId: "room", userId: "spoof", resume: true });
  return { socket, lifecycle, send };
}

describe("voice membership", () => {
  it("trusts the handshake identity and admits only once", async () => {
    const { send, socket, lifecycle } = setup();
    await send("webrtc:join");
    await send("webrtc:join");
    expect(lifecycle.canJoin).toHaveBeenCalledWith("room", "authenticated");
    expect(lifecycle.start).toHaveBeenCalledWith("room", "authenticated");
    expect(lifecycle.joined).toHaveBeenCalledTimes(1);
    expect(lifecycle.joined).toHaveBeenCalledWith("room", true);
    expect(socket.emit).toHaveBeenCalledWith("voice:session-active", { channelId: "room", sessionId: "session" });
    await send("webrtc:leave");
    await send("webrtc:leave");
    expect(lifecycle.left).toHaveBeenCalledTimes(1);
  });
  it("denies access and ignores a nonparticipant leave", async () => {
    const { socket, lifecycle, send } = setup(false);
    socket.rooms.add("room");
    await send("webrtc:join");
    await send("webrtc:leave");
    expect(socket.emit).toHaveBeenCalledWith("webrtc:join-denied", { channelId: "room" });
    expect(socket.rooms.has("room")).toBe(true);
    expect(lifecycle.left).not.toHaveBeenCalled();
  });
  it("cancels admission when leave overtakes authorization", async () => {
    const { socket, lifecycle, send } = setup();
    await Promise.all([send("webrtc:join"), send("webrtc:leave")]);
    expect(socket.rooms.size).toBe(0);
    expect(lifecycle.joined).not.toHaveBeenCalled();
  });
  it("suppresses late session prompts", async () => {
    const { socket, lifecycle, send } = setup();
    const join = send("webrtc:join");
    await Promise.resolve();
    await send("webrtc:leave");
    await join;
    expect(socket.emit).not.toHaveBeenCalled();
    expect(lifecycle.endIfEmpty).toHaveBeenCalledWith("room");
  });
});

it("shares overlapping checks but reauthorizes after leave", async () => {
  const { send, lifecycle } = setup();
  await Promise.all([send("webrtc:join"), send("webrtc:join")]);
  expect(lifecycle.canJoin).toHaveBeenCalledTimes(1);
  expect(lifecycle.start).toHaveBeenCalledTimes(1);
  await send("webrtc:leave");
  await send("webrtc:join");
  expect(lifecycle.canJoin).toHaveBeenCalledTimes(2);
});

it("ignores a stale grant after leave and a denied rejoin", async () => {
  const { socket, lifecycle, send } = setup(false);
  let grant!: () => void;
  lifecycle.canJoin.mockImplementationOnce(() => new Promise(resolve => {
    grant = () => resolve({ allowed: true, transcriptionEnabled: true });
  }));
  const stale = send("webrtc:join");
  await send("webrtc:leave");
  const retry = send("webrtc:join");
  grant();
  await Promise.all([stale, retry]);
  expect(lifecycle.canJoin).toHaveBeenCalledTimes(2);
  expect(socket.emit).toHaveBeenCalledWith("webrtc:join-denied", { channelId: "room" });
  expect(socket.rooms.size).toBe(0);
  expect(lifecycle.start).not.toHaveBeenCalled();
  expect(lifecycle.warm).not.toHaveBeenCalled();
});
