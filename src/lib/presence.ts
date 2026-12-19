export type PresenceStatus = "online" | "idle" | "dnd";
export type PresenceEvent = { userId: string; online: boolean; status?: PresenceStatus; ts: number };

/**
 * Presence goes to every connected socket, so sending each connect/disconnect
 * on its own costs one frame per online user per change: it grows with the
 * square of the users online and was the biggest cost left in the load test.
 * Changes are collected for `ms` and sent as one "presence:batch"; the latest
 * state per user wins, which is all clients keep anyway.
 */
export function batchPresence(emit: (updates: PresenceEvent[]) => void, ms = 1000) {
  const pending = new Map<string, PresenceEvent>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (event: PresenceEvent) => {
    pending.set(event.userId, event);
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      const updates = [...pending.values()];
      pending.clear();
      emit(updates);
    }, ms);
  };
}
type Entry = {
  sockets: Map<string, PresenceStatus>;
  status: PresenceStatus;
  timer?: ReturnType<typeof setTimeout>;
};

export function createPresence(
  publish: (event: { userId: string; online: boolean; status?: PresenceStatus; ts: number }) => void,
  persist: (userId: string, at: Date) => Promise<void>,
) {
  const onlineUsers = new Map<string, Entry>();

  function updatePresence(userId: string, socketId: string, status: PresenceStatus | null, immediate = false) {
    const previous = onlineUsers.get(userId);
    if (status === null && !previous?.sockets.has(socketId)) return;
    const entry: Entry = previous ?? { sockets: new Map(), status: "online" };
    if (status && entry.sockets.get(socketId) === status) return;
    clearTimeout(entry.timer);
    if (status) entry.sockets.set(socketId, status);
    else entry.sockets.delete(socketId);

    if (entry.sockets.size) {
      const states = new Set(entry.sockets.values());
      const next = states.has("dnd") ? "dnd" : states.has("online") ? "online" : "idle";
      if (previous && entry.status === next) return;
      entry.status = next;
      onlineUsers.set(userId, entry);
      publish({ userId, online: true, status: next, ts: Date.now() });
      return;
    }

    // A new entry gives this departure its own identity, even if another
    // reconnect and departure happen while Mongo is still writing.
    const pending: Entry = { sockets: new Map(), status: entry.status };
    onlineUsers.set(userId, pending);
    const at = new Date();
    const finish = async () => {
      try {
        await persist(userId, at);
      } catch {
        console.error("Failed to persist offline presence");
      }
      if (onlineUsers.get(userId) !== pending || pending.sockets.size) return;
      onlineUsers.delete(userId);
      publish({ userId, online: false, ts: Date.now() });
    };
    if (immediate) void finish();
    else pending.timer = setTimeout(finish, 2000);
  }

  function snapshot() {
    const onlineUserIds: string[] = [];
    const statuses: Record<string, PresenceStatus> = Object.create(null);
    for (const [id, entry] of onlineUsers) {
      onlineUserIds.push(id);
      // Web and mobile default listed users to online. Send only overrides.
      if (entry.status !== "online") statuses[id] = entry.status;
    }
    return { onlineUserIds, statuses, ts: Date.now() };
  }

  return { onlineUsers, updatePresence, snapshot };
}
