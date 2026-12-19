import type { Server } from "socket.io";

/**
 * Socket counts per room across every backend process. `io.sockets.adapter
 * .rooms` only knows this process's sockets; with several workers a room's
 * members are spread over all of them. Each call asks the other processes
 * for their local counts (one serverSideEmit through the Redis adapter for
 * every room requested in the same tick) and adds this process's own.
 *
 * Cheaper than fetchSockets(), which ships every socket's data and rooms.
 * If a process doesn't answer within the adapter's request timeout, the
 * counts from the ones that did are used.
 */
const EVENT = "thesocial:room-sizes";

export function createClusterRoomSizes(io: Server) {
  const local = (roomId: string) => io.sockets.adapter.rooms.get(roomId)?.size ?? 0;

  io.on(EVENT, (rooms: unknown, ack: unknown) => {
    if (typeof ack !== "function" || !Array.isArray(rooms)) return;
    (ack as (sizes: number[]) => void)(rooms.map((r) => (typeof r === "string" ? local(r) : 0)));
  });

  async function sizes(rooms: string[]): Promise<number[]> {
    const totals = rooms.map(local);
    let replies: unknown[];
    try {
      replies = await io.serverSideEmitWithAck(EVENT, rooms);
    } catch (err) {
      replies = ((err as { responses?: unknown[] }).responses ?? []) as unknown[];
    }
    for (const reply of replies) {
      if (!Array.isArray(reply)) continue;
      reply.forEach((n, i) => {
        if (i < totals.length) totals[i] += Number(n) || 0;
      });
    }
    return totals;
  }

  // Calls made in the same tick share one request.
  let queue: { roomId: string; resolve: (n: number) => void }[] | null = null;
  function size(roomId: string): Promise<number> {
    return new Promise((resolve) => {
      if (!queue) {
        const batch: { roomId: string; resolve: (n: number) => void }[] = [];
        queue = batch;
        queueMicrotask(() => {
          queue = null;
          const rooms = [...new Set(batch.map((q) => q.roomId))];
          sizes(rooms).then(
            (counts) => {
              const byRoom = new Map(rooms.map((r, i) => [r, counts[i]]));
              for (const q of batch) q.resolve(byRoom.get(q.roomId) ?? 0);
            },
            () => {
              for (const q of batch) q.resolve(local(q.roomId));
            },
          );
        });
      }
      queue.push({ roomId, resolve });
    });
  }

  return { size, sizes, local };
}

type RoomKind = "server" | "channel";
const DIRTY_EVENT = "thesocial:room-counts-dirty";

/** Which worker publishes a room's live count (stable for a given N). */
export function roomCountOwner(roomId: string, workers: number): number {
  let hash = 2166136261;
  for (let i = 0; i < roomId.length; i++) {
    hash ^= roomId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % Math.max(1, workers);
}

/**
 * Live "N here" counts with several workers. Every worker sending each room
 * its own once-a-second count would multiply those frames by the number of
 * workers, so each room has one owner worker: the others tell it which of
 * its rooms changed (one message per target every `ms`), and only the owner
 * runs `batcher` (lib/socketThrottle.ts's createRoomCountBatcher, counting
 * cluster-wide and emitting to the whole room).
 */
export function routeRoomCounts(
  io: Server,
  { index, workers, batcher, ms = 250 }: {
    index: number;
    workers: number;
    batcher: (roomId: string, kind?: RoomKind) => void;
    ms?: number;
  },
) {
  io.on(DIRTY_EVENT, (target: unknown, entries: unknown) => {
    if (target !== index || !Array.isArray(entries)) return;
    for (const entry of entries) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
      const kind = entry[1] === "server" || entry[1] === "channel" ? entry[1] : undefined;
      batcher(entry[0], kind);
    }
  });

  const outgoing = new Map<number, Map<string, RoomKind | null>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    for (const [target, rooms] of outgoing) io.serverSideEmit(DIRTY_EVENT, target, [...rooms]);
    outgoing.clear();
  };

  return (roomId: string, kind?: RoomKind) => {
    const owner = roomCountOwner(roomId, workers);
    if (owner === index) {
      batcher(roomId, kind);
      return;
    }
    let rooms = outgoing.get(owner);
    if (!rooms) outgoing.set(owner, (rooms = new Map()));
    rooms.set(roomId, kind ?? rooms.get(roomId) ?? null);
    timer ??= setTimeout(flush, ms);
  };
}
