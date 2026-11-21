import { Context } from "hono";
import { getIoInstance } from "../config/socket.ts";
import mongoose from "mongoose";
import User from "../models/User.ts";
import { isInactiveAccount } from "../lib/accountStatus.ts";
import { canSeeLastSeen } from "../lib/lastSeenPrivacy.ts";

// Called from a `pagehide` listener via `fetch(..., { keepalive: true })` —
// the one signal that reliably survives an abrupt tab/browser close, unlike
// a normal fetch which the browser can abort mid-flight once the page is
// gone. sendBeacon can't carry an Authorization header, which is why this
// is a keepalive fetch instead (see socketManager.ts's pagehide listener).
//
// Forcibly disconnecting the user's own socket(s) — rather than reaching
// into onlineUsers/markOffline directly — reuses the existing, already
// battle-tested disconnect pipeline (server.ts's socket.on("disconnect", ...))
// instead of duplicating its bookkeeping (typing-timeout cleanup, room
// counts, voice/group-call teardown) here. That handler special-cases the
// "server namespace disconnect" reason this produces to skip the normal
// 45s offline grace period, matching the explicit user:logout signal.
// Scoped to the ONE socket that is actually going away, when the client tells
// us which. `in(userId).disconnectSockets(true)` killed EVERY socket the user
// had — so closing or navigating away in any one tab tore down a call running
// in a DIFFERENT tab, and on a phone browser simply backgrounding the page did
// the same to the call in it. Presence stays correct because server.ts's
// markOffline is refcounted per socket: it decrements and returns early while
// the user still has others connected, and finalizes only on the last one.
export const markSelfOffline = async (c: Context) => {
  const userId = c.get("user").id;
  let socketId: string | undefined;
  try {
    const body = await c.req.json().catch(() => ({}));
    socketId = body?.socketId;
  } catch {
    /* no body — fall through to the legacy path below */
  }

  try {
    const io = getIoInstance();
    if (socketId) {
      // Every socket is in a room named after its own id, and this goes
      // through the adapter so it still works across replicas. Ownership is
      // verified first: without that check any authenticated user could
      // disconnect any other user's socket just by guessing its id.
      const [target] = await io.in(socketId).fetchSockets();
      if (!target || !target.rooms.has(userId)) {
        return c.json({ success: true });
      }
      io.in(socketId).disconnectSockets(true);
    }
    // No socketId (an older client): deliberately do NOT disconnect anything.
    // The 45s presence grace period and the socket's own ping timeout still
    // mark them offline shortly after; that is a far better failure mode than
    // dropping every session this user has, calls included.
  } catch (err) {
    // Best-effort — if Socket.IO isn't up, the ping-timeout/grace-period
    // fallback still eventually marks them offline, just not instantly.
    console.error("markSelfOffline: failed to disconnect socket:", err);
  }
  return c.json({ success: true });
};

/**
 * POST /api/v1/presence/last-seen { userIds: string[] } — the only place
 * another user's last-seen time is served, so their privacy choice
 * (settings.privacy.lastSeenVisibility, lib/lastSeenPrivacy.ts) is applied
 * in exactly one spot. Hidden, blocked (either way) or deactivated -> null.
 * Batched so a list of people costs one request.
 */
export const getLastSeen = async (c: Context) => {
  const viewerId: string = c.get("user").id;
  let body: { userIds?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Send { userIds: [...] }" }, 400);
  }
  const ids = Array.isArray(body?.userIds)
    ? [...new Set(body.userIds.map(String).filter((id) => mongoose.Types.ObjectId.isValid(id)))].slice(0, 100)
    : [];
  if (ids.length === 0) return c.json({ lastSeen: {} });

  try {
    const [viewer, targets] = await Promise.all([
      User.findById(viewerId).select("friends blockedUsers").lean<{ friends?: unknown[]; blockedUsers?: unknown[] } | null>(),
      User.find({ _id: { $in: ids } })
        .select("lastSeen settings.privacy.lastSeenVisibility blockedUsers accountStatus")
        .lean<any[]>(),
    ]);
    const friendIds = new Set((viewer?.friends ?? []).map(String));
    const blockedByMe = new Set((viewer?.blockedUsers ?? []).map(String));

    const lastSeen: Record<string, string | null> = {};
    for (const id of ids) lastSeen[id] = null;
    for (const t of targets) {
      const id = String(t._id);
      const hidden =
        isInactiveAccount(t) ||
        blockedByMe.has(id) ||
        (t.blockedUsers ?? []).some((b: unknown) => String(b) === viewerId) ||
        !canSeeLastSeen(t, viewerId, friendIds.has(id));
      lastSeen[id] = hidden || !t.lastSeen ? null : new Date(t.lastSeen).toISOString();
    }
    return c.json({ lastSeen });
  } catch (err) {
    console.error("getLastSeen failed:", err);
    return c.json({ error: "Couldn't load last seen" }, 500);
  }
};
