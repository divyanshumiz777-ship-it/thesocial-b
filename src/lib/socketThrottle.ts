// Throttles for socket broadcasts that go to a whole room. Each used to send
// one frame per member per event, which made them top costs in the load test.

/**
 * Typing: a client re-sends "typing:start" while its user keeps typing.
 * Receivers keep an indicator for 5 s, so re-broadcasting at most every
 * `ms` per user and room is invisible to them. `end` reports whether a start
 * was broadcast, so "typing:stop" is only sent when someone saw a start.
 */
export function createTypingThrottle(ms = 2500, now = () => Date.now()) {
  const sentAt = new Map<string, number>();
  return {
    shouldBroadcast(key: string) {
      const t = now();
      const last = sentAt.get(key);
      if (last !== undefined && t - last < ms) return false;
      sentAt.set(key, t);
      return true;
    },
    end: (key: string) => sentAt.delete(key),
    forgetUser(userId: string) {
      for (const key of sentAt.keys()) if (key.endsWith(`-${userId}`)) sentAt.delete(key);
    },
  };
}

export type RoomKind = "server" | "channel";

/**
 * Live "N here" counts. Every join and leave used to send both
 * server:member-count and channel:member-count to the whole room at once.
 * Now each room gets only its own event type (clients ignore the other),
 * at most once per `ms`, with the latest count. A room whose kind is unknown
 * still gets both, as before.
 */
export function createRoomCountBatcher(
  // A promise when the count has to be gathered from other processes
  // (lib/clusterRooms.ts); a plain number on a single process.
  count: (roomId: string) => number | Promise<number>,
  emit: (roomId: string, event: "server:member-count" | "channel:member-count", payload: Record<string, unknown>) => void,
  ms = 1000,
) {
  const kinds = new Map<string, RoomKind>();
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const send = (roomId: string, n: number) => {
    const kind = kinds.get(roomId);
    if (kind !== "channel") emit(roomId, "server:member-count", { serverId: roomId, count: n });
    if (kind !== "server") emit(roomId, "channel:member-count", { channelId: roomId, count: n });
    // A room queued again meanwhile keeps its kind for that flush.
    if (!n && !pending.has(roomId)) kinds.delete(roomId);
  };
  const flush = () => {
    timer = undefined;
    const rooms = [...pending];
    pending.clear();
    for (const roomId of rooms) {
      const n = count(roomId);
      if (typeof n === "number") send(roomId, n);
      else n.then((value) => send(roomId, value), (err) => console.error("room count failed:", err));
    }
  };
  return (roomId: string, kind?: RoomKind) => {
    if (kind) kinds.set(roomId, kind);
    pending.add(roomId);
    timer ??= setTimeout(flush, ms);
  };
}
