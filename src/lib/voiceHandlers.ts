import type { Socket } from "socket.io";

interface VoiceLifecycle {
  canJoin(channelId: string, userId: string): Promise<{ allowed: boolean; transcriptionEnabled: boolean }>;
  joined(channelId: string, resume: boolean): void;
  start(channelId: string, userId: string): Promise<string | null>;
  warm(): void;
  left(channelId: string): Promise<void>;
  endIfEmpty(channelId: string): Promise<void>;
}

export function registerVoiceHandlers(
  socket: Socket,
  userId: string,
  joinedRooms: Set<string>,
  voiceRooms: Set<string>,
  lifecycle: VoiceLifecycle,
) {
  // A leave or a newer join can overtake the asynchronous permission check.
  // Keep a token through session creation so stale consent prompts cannot leak.
  const attempts = new Map<string, symbol>();
  socket.on("webrtc:join", async (data: { channelId: string; resume?: boolean }) => {
    const channelId = data?.channelId;
    if (typeof channelId !== "string" || !channelId) return;
    if (voiceRooms.has(channelId) && socket.rooms.has(channelId)) return;
    const token = Symbol();
    attempts.set(channelId, token);
    const current = () => socket.connected && attempts.get(channelId) === token;
    const access = await lifecycle.canJoin(channelId, userId);
    if (!current()) return;
    if (!access.allowed) {
      attempts.delete(channelId);
      socket.emit("webrtc:join-denied", { channelId });
      return;
    }
    socket.join(channelId);
    joinedRooms.add(channelId);
    voiceRooms.add(channelId);
    lifecycle.joined(channelId, data.resume === true);
    const sessionId = await lifecycle.start(channelId, userId);
    if (!current() || !socket.rooms.has(channelId)) {
      if (socket.connected) await lifecycle.endIfEmpty(channelId);
      return;
    }
    if (sessionId) socket.emit("voice:session-active", { channelId, sessionId });
    if (access.transcriptionEnabled) lifecycle.warm();
  });

  socket.on("webrtc:leave", async (data: { channelId: string }) => {
    const channelId = data?.channelId;
    attempts.delete(channelId);
    if (!voiceRooms.delete(channelId)) return;
    joinedRooms.delete(channelId);
    await socket.leave(channelId);
    await lifecycle.left(channelId);
  });
}
