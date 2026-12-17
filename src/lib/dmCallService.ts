import { PushSubscription } from "../models/PushSubscription.ts";
import type { Server, Socket } from "socket.io";
import mongoose from "mongoose";
import Conversation from "../models/Conversation.ts";
import Message from "../models/Message.ts";
import User from "../models/User.ts";
import DMCall, { IDMCall } from "../models/DMCall.ts";
import redis from "./redis.ts";
import {
  createNotification,
  sendNotificationViaSocket,
} from "../controllers/notificationController.ts";
import { emitConversationActivity } from "../controllers/dmController.ts";

/**
 * 1:1 DM voice/video calling — ring/accept/reject/cancel/end lifecycle.
 *
 * The actual WebRTC signaling (offer/answer/ICE) reuses the EXISTING
 * webrtc:offer/webrtc:answer/webrtc:ice-candidate relay handlers in
 * server.ts unchanged — those only check room membership, not what kind of
 * room it is. This module's job is entirely the call-specific part those
 * handlers don't do: who's allowed to call whom, ringing/timeout/busy
 * semantics, and putting exactly the two right sockets into a shared room
 * once (and only once) the callee accepts.
 *
 * Deliberately NOT reusing webrtc:join/leave or canJoinVoiceChannel from the
 * community voice-channel feature — those are permission-gated by SERVER
 * membership, which has no meaning for a DM. Keeping this fully separate
 * avoids adding channel/DM branching into code that took real effort to get
 * right for the community case.
 */

const CALL_RING_TIMEOUT_MS = 45_000;

// Every handler below answers an optional Socket.IO acknowledgement. Old
// clients never pass one (ack stays undefined, nothing changes for them);
// current ones use it to retry call:end until the server has actually
// processed it — see the "call:end silently never arrived" note on endCall.
export type CallAck = (res: Record<string, unknown>) => void;

// callId -> ring-timeout handle. In-memory, single-process — same tier as
// server.ts's own onlineUsers/joinedRooms/voiceConsent maps. A restart
// mid-ring drops the timer, and that row used to stay "ringing" forever —
// NOT cosmetic: inviteCall's busy check matches it, so neither person could
// call or be called again until someone edited the database. The reaper at
// the bottom of this file now finalizes any ring that outlived its timeout.
const callTimers = new Map<string, ReturnType<typeof setTimeout>>();

// A ringing call is only ever "stale" once it is past its own timeout by this
// margin — the margin keeps the reaper from racing a live ring timer that is
// about to fire on another instance.
const STALE_RING_SLACK_MS = 15_000;
// How long an ACCEPTED call may have nobody at all in its room before it is
// declared dead. Covers the reconnect + call:sync window after a backend
// restart, when every socket reconnects and rejoins within a few seconds.
const ORPHANED_CALL_GRACE_MS = 30_000;
// Rows this far gone are settled SILENTLY — status only, no call-log message,
// no missed-call push, no events. The first deploy of the reaper finds every
// row every past restart ever stranded; settling those "loudly" would post a
// fresh "Missed call" into old conversations and push notifications about
// calls from weeks ago (and give an orphaned call a duration of days).
const SILENT_RING_AFTER_MS = 5 * 60_000;
const SILENT_ORPHAN_AFTER_MS = 6 * 60 * 60_000;
const RESUME_TTL_SECONDS = 120;
function resumedKey(callId: string) {
  return `dmcall:resumed:${callId}`;
}
function orphanKey(callId: string) {
  return `dmcall:orphan:${callId}`;
}

// callId -> set of userIds who've confirmed their OWN local media is ready,
// held in Redis (not a local Map) — the caller's and callee's sockets can
// land on DIFFERENT backend instances behind Railway's load balancer, and a
// plain in-process Map would only ever see whichever side happened to hit
// THIS process, leaving bothReady permanently false on every instance. This
// was a confirmed live bug: both sides emitted call:media-ready with a
// matching callId, but webrtc:user-joined never fired. Redis is already the
// shared cross-instance store this backend uses (see server.ts's Socket.IO
// redis-adapter wiring for the same class of problem on the emit side).
//
// webrtc:user-joined is only ever emitted once BOTH sides are in this set —
// each side's useWebRTC only registers its offer/answer/ICE listeners once
// ITS OWN getUserMedia() resolves (mirrors the community voice-channel gate:
// enabled = joined && !!localStream), so emitting the join signal any
// earlier — e.g. immediately at accept time — risks it arriving before one
// side is listening yet (getUserMedia can take anywhere from a few ms to
// several seconds on a first-ever permission prompt), and Socket.IO does not
// replay missed events. Waiting for both removes the race entirely instead
// of relying on emission-order luck.
const MEDIA_READY_TTL_SECONDS = 120;
function mediaReadyKey(callId: string) {
  return `dmcall:media-ready:${callId}`;
}
function mediaTriggeredKey(callId: string) {
  return `dmcall:media-triggered:${callId}`;
}

function clearCallTimer(callId: string) {
  const timer = callTimers.get(callId);
  if (timer) {
    clearTimeout(timer);
    callTimers.delete(callId);
  }
}

/** Does `userId` have at least one connected socket right now? Every socket
 * joins a room named by its own userId on connect (see server.ts's
 * connection handler) — checking that room's size avoids needing access to
 * the separate in-memory onlineUsers presence map from this module. */
function hasConnectedSocket(io: Server, userId: string): boolean {
  return (io.sockets.adapter.rooms.get(userId)?.size ?? 0) > 0;
}

// Which users have a socket in `roomId` right now, across EVERY backend
// instance — fetchSockets() goes through the Redis adapter, whereas
// io.sockets.adapter.rooms only knows this instance's sockets. Falls back to
// the local view if the cluster query fails, so a Redis hiccup degrades to
// the old single-instance behavior instead of throwing.
export async function userIdsInRoom(io: Server, roomId: string): Promise<Set<string>> {
  try {
    const sockets = await io.in(roomId).fetchSockets();
    return new Set(sockets.map((s) => String(s.data?.userId ?? "")).filter(Boolean));
  } catch {
    const ids = new Set<string>();
    for (const sid of io.sockets.adapter.rooms.get(roomId) ?? []) {
      const uid = io.sockets.sockets.get(sid)?.data?.userId;
      if (uid) ids.add(String(uid));
    }
    return ids;
  }
}

/**
 * Records whether `key`'s room is empty and, once it has been empty for at
 * least `graceMs`, returns WHEN it was first seen empty (else null). The
 * first empty observation only starts the clock; any non-empty observation
 * resets it. Shared through Redis so every instance's reaper agrees on when
 * the clock started. Never reports "dead" if Redis is unavailable — a false
 * "alive" costs one more sweep, a false "dead" hangs up on people.
 */
export async function emptySince(key: string, isEmpty: boolean, graceMs: number): Promise<number | null> {
  try {
    if (!isEmpty) {
      await redis.del(key);
      return null;
    }
    const now = Date.now();
    const started = await redis.set(key, String(now), "EX", 3600, "NX");
    if (started === "OK") return null;
    const since = Number(await redis.get(key));
    return Number.isFinite(since) && now - since >= graceMs ? since : null;
  } catch {
    return null;
  }
}

async function createCallLogMessage(
  io: Server,
  call: Pick<IDMCall, "conversationId" | "caller" | "callee" | "type">,
  outcome: "completed" | "missed" | "rejected" | "cancelled",
  durationSeconds?: number,
): Promise<void> {
  try {
    const label = call.type === "video" ? "Video call" : "Voice call";
    const content = outcome === "completed" ? label : `Missed ${label.toLowerCase()}`;

    const newMessage = await Message.create({
      content,
      sender: call.caller,
      conversationId: call.conversationId,
      callInfo: { type: call.type, outcome, durationSeconds, caller: call.caller },
    });

    // Mirrors createDm's own update exactly (dmController.ts) — sending a
    // message (a call-log entry is one) un-hides / un-deletes the
    // conversation for both participants and clears their per-user
    // deletedAt cutoff. Without this, a call placed on a conversation either
    // side had previously hidden/removed would create the log entry but
    // leave the conversation missing from that side's list — unlike what
    // happens for a normal text message.
    const callerIdStr = call.caller.toString();
    const calleeIdStr = call.callee.toString();
    await Conversation.findByIdAndUpdate(call.conversationId, {
      $push: { messages: newMessage._id },
      $pull: {
        hiddenFor: { $in: [callerIdStr, calleeIdStr] },
        deletedFor: { $in: [callerIdStr, calleeIdStr] },
      },
      $unset: {
        [`deletedAt.${callerIdStr}`]: "",
        [`deletedAt.${calleeIdStr}`]: "",
      },
    });

    const populatedMessage = await Message.findById(newMessage._id).populate({
      path: "sender",
      select: "name profilePic about",
    });

    const conversationIdStr = call.conversationId.toString();
    io.to(conversationIdStr).emit("dm:new-message", populatedMessage);
    emitConversationActivity(io, [call.caller, call.callee], {
      conversationId: conversationIdStr,
      type: "new",
      senderId: call.caller.toString(),
      messageId: newMessage._id.toString(),
      lastMessage: populatedMessage,
    });
  } catch (err) {
    console.error("createCallLogMessage error:", err);
  }
}

// Push notifications previously only fired for a call the callee never
// answered (notifyMissedCall below) — a ringing call only ever reached a
// backgrounded/closed app via the plain "call:incoming" socket event, which
// does nothing once the tab isn't running JS. This fires immediately
// alongside call:incoming so a push reaches the OS notification tray the
// same moment the in-app ring starts, not just after it's already missed.
async function notifyIncomingCall(
  io: Server,
  callId: string,
  conversationId: string,
  callerId: string,
  calleeId: string,
  callerName: string,
  type: "voice" | "video",
): Promise<void> {
  try {
    const notification = await createNotification({
      recipient: calleeId,
      sender: callerId,
      type: "incoming_call",
      title: `Incoming ${type} call`,
      message: `${callerName} is calling you`,
      metadata: { conversationId, callId, callType: type },
    });
    sendNotificationViaSocket(io, calleeId, notification);
  } catch (err) {
    console.error("notifyIncomingCall error:", err);
  }
}

async function notifyMissedCall(
  io: Server,
  callId: string,
  conversationId: string,
  callerId: string,
  calleeId: string,
  type: "voice" | "video",
): Promise<void> {
  try {
    const caller = await User.findById(callerId).select("name").lean();
    const callerName = caller?.name ?? "Someone";
    const notification = await createNotification({
      recipient: calleeId,
      sender: callerId,
      type: "missed_call",
      title: "Missed call",
      message: `Missed ${type} call from ${callerName}`,
      metadata: { conversationId, callId, callType: type },
    });
    sendNotificationViaSocket(io, calleeId, notification);
  } catch (err) {
    console.error("notifyMissedCall error:", err);
  }
}

export async function inviteCall(
  io: Server,
  socket: Socket,
  callerId: string,
  data: { conversationId?: string; calleeId?: string; type?: string },
): Promise<void> {
  const conversationId = data?.conversationId;
  const calleeId = data?.calleeId;
  const type = data?.type;

  if (
    !conversationId ||
    !calleeId ||
    (type !== "voice" && type !== "video") ||
    !mongoose.Types.ObjectId.isValid(conversationId) ||
    !mongoose.Types.ObjectId.isValid(calleeId) ||
    calleeId === callerId
  ) {
    socket.emit("call:error", { reason: "invalid_request" });
    return;
  }

  try {
    const conversation = await Conversation.findById(conversationId)
      .select("participants")
      .lean();
    const participantIds = (conversation?.participants || []).map((p: any) =>
      p.toString(),
    );
    if (
      !conversation ||
      !participantIds.includes(callerId) ||
      !participantIds.includes(calleeId)
    ) {
      socket.emit("call:error", { reason: "invalid_request" });
      return;
    }

    const [caller, callee] = await Promise.all([
      User.findById(callerId).select("name profilePic friends blockedUsers").lean(),
      User.findById(calleeId).select("blockedUsers").lean(),
    ]);
    if (!caller || !callee) {
      socket.emit("call:error", { reason: "invalid_request" });
      return;
    }
    const isFriend = (caller.friends || []).some(
      (f: any) => f.toString() === calleeId,
    );
    const isBlocked =
      (callee.blockedUsers || []).some((u: any) => u.toString() === callerId) ||
      (caller.blockedUsers || []).some((u: any) => u.toString() === calleeId);
    if (!isFriend || isBlocked) {
      socket.emit("call:error", { reason: "not_allowed" });
      return;
    }

    // Forced to the primary — the connection's default readPreference is
    // "primaryPreferred" (config/db.ts), which lets this land on a secondary
    // that hasn't yet replicated a just-written status: "ended" from the
    // other party's hangup moments earlier. That stale read was surfacing as
    // "you're on another call" immediately after a call had genuinely ended.
    const blocking = await DMCall.find({
      status: { $in: ["ringing", "accepted"] },
      $or: [
        { caller: callerId },
        { callee: callerId },
        { caller: calleeId },
        { callee: calleeId },
      ],
    }).read("primary");
    // A row left behind by a backend restart, a crashed instance or a
    // missed disconnect would otherwise report "busy" forever. Settle any
    // provably dead one right here instead of making the user wait for the
    // next reaper sweep — only genuinely live calls still count as busy.
    let busy = false;
    for (const existing of blocking) {
      if (!(await reapIfStale(io, existing))) busy = true;
    }
    if (busy) {
      socket.emit("call:error", { reason: "busy" });
      return;
    }

    const call = await DMCall.create({
      conversationId,
      caller: callerId,
      callee: calleeId,
      type,
      status: "ringing",
      callerSocketId: socket.id,
      startedAt: new Date(),
    });
    const callId = call._id.toString();

    // A callee with no connected socket used to be marked missed on the
    // spot — but on Android a backgrounded app is frozen within seconds and
    // its socket dropped, and a closed app has none, so nobody could be
    // called unless they were staring at the app. If they have a device we
    // can push to, keep the call ringing: the high-priority incoming-call
    // push below reaches it, opening the app runs call:sync, which picks up
    // this ring (syncCall), and the normal ring timeout still ends it.
    // Cluster-wide check: with the Redis adapter the callee may be connected
    // to another instance (hasConnectedSocket only sees this one).
    const calleeOnline = await hasConnectedSocketAnywhere(io, calleeId);
    const reachableByPush =
      !calleeOnline && !!(await PushSubscription.exists({ user: calleeId }).catch(() => null));
    if (!calleeOnline && !reachableByPush) {
      await DMCall.updateOne({ _id: call._id }, { status: "missed", endedAt: new Date() });
      socket.emit("call:missed", { callId, reason: "offline" });
      await createCallLogMessage(io, call, "missed");
      await notifyMissedCall(io, callId, conversationId, callerId, calleeId, type);
      return;
    }

    io.to(calleeId).emit("call:incoming", {
      callId,
      conversationId,
      type,
      caller: { id: callerId, name: caller.name, profilePic: caller.profilePic },
    });
    socket.emit("call:ringing", { callId });
    void notifyIncomingCall(io, callId, conversationId, callerId, calleeId, caller.name, type);

    const timer = setTimeout(() => {
      callTimers.delete(callId);
      finalizeMissedRing(io, callId).catch((err) => console.error("call ring-timeout error:", err));
    }, CALL_RING_TIMEOUT_MS);
    callTimers.set(callId, timer);
  } catch (err) {
    console.error("inviteCall error:", err);
    socket.emit("call:error", { reason: "server_error" });
  }
}

// The ring timeout's outcome, shared by the in-memory timer above and by the
// reaper (for a ring whose timer died with the instance that set it). The
// "ringing" filter makes it idempotent: whichever runs second finds nothing.
async function finalizeMissedRing(io: Server, callId: string, { silent = false } = {}): Promise<boolean> {
  clearCallTimer(callId);
  const call = await DMCall.findOneAndUpdate(
    { _id: callId, status: "ringing" },
    { status: "missed", endedAt: new Date() },
    { new: true },
  );
  // Already accepted/rejected/cancelled by the time this ran.
  if (!call) return false;
  if (silent) return true;
  const callerId = call.caller.toString();
  const calleeId = call.callee.toString();
  io.to(callerId).emit("call:missed", { callId, reason: "no_answer" });
  io.to(calleeId).emit("call:timeout", { callId });
  await createCallLogMessage(io, call, "missed");
  await notifyMissedCall(io, callId, call.conversationId.toString(), callerId, calleeId, call.type);
  return true;
}

/**
 * Settles `call` if it is provably dead and reports whether it did:
 *  - ringing past its own timeout (the timer died with its instance);
 *  - accepted, but with nobody in its room for ORPHANED_CALL_GRACE_MS —
 *    a call no client is carrying any more (backend restart, crash).
 * A call with even one party still in the room is left alone: the
 * per-party disconnect grace and the clients' own connection-loss timeout
 * own that case.
 */
async function reapIfStale(io: Server, call: IDMCall): Promise<boolean> {
  const callId = call._id.toString();
  if (call.status === "ringing") {
    const age = Date.now() - new Date(call.startedAt).getTime();
    if (age < CALL_RING_TIMEOUT_MS + STALE_RING_SLACK_MS) return false;
    await finalizeMissedRing(io, callId, { silent: age > SILENT_RING_AFTER_MS });
    return true;
  }
  if (call.status !== "accepted") return true;
  const present = await userIdsInRoom(io, callId);
  const parties = [call.caller.toString(), call.callee.toString()];
  const empty = !parties.some((p) => present.has(p));
  const since = await emptySince(orphanKey(callId), empty, ORPHANED_CALL_GRACE_MS);
  if (since === null) return false;
  const connectedAt = new Date(call.connectedAt ?? call.startedAt).getTime();
  const silent = Date.now() - connectedAt > SILENT_ORPHAN_AFTER_MS;
  console.log(`[dmCall] reaping orphaned accepted call ${callId} (nobody in its room${silent ? ", silently" : ""})`);
  // Dated from when the room was first seen empty, so the call-log
  // duration reflects when the call actually died, not when it was noticed.
  await endAcceptedCallNow(io, callId, { endedAt: new Date(since), silent });
  return true;
}

export async function acceptCall(
  io: Server,
  socket: Socket,
  userId: string,
  data: { callId?: string },
  ack?: CallAck,
): Promise<void> {
  const callId = data?.callId;
  if (!callId || !mongoose.Types.ObjectId.isValid(callId)) {
    ack?.({ ok: false, reason: "invalid_request" });
    return;
  }

  try {
    const call = await DMCall.findOneAndUpdate(
      { _id: callId, callee: userId, status: "ringing" },
      { status: "accepted", connectedAt: new Date(), calleeSocketId: socket.id },
      { new: true },
    );
    if (!call) {
      // Carries the callId so a client can tell this apart from an error
      // about some other call; the ack below is what current clients use.
      socket.emit("call:error", { reason: "not_found", callId });
      ack?.({ ok: false, reason: "not_found" });
      return;
    }
    clearCallTimer(callId);

    // Only the ONE socket that placed the call joins — not every tab/device
    // the caller has open (see DMCall.callerSocketId's own comment) — and
    // likewise only this specific callee socket, not all of the callee's.
    //
    // io.in(socketId).socketsJoin() rather than io.sockets.sockets.get(id):
    // the latter only sees sockets connected to THIS instance. With the Redis
    // adapter, a caller connected to another replica was silently never
    // joined to the room, so it never received call:accepted and sat on
    // "Calling…" while the callee sat alone in an "active" call.
    io.in(call.callerSocketId).socketsJoin(callId);
    socket.join(callId);
    console.log(
      `[dmCall] acceptCall callId=${callId} callerSocketId=${call.callerSocketId} calleeSocketId=${socket.id}`,
    );

    // Any OTHER tabs/devices the callee has open were also rung — tell them
    // this call was answered elsewhere so their incoming-call UI closes.
    io.to(call.callee.toString()).except(socket.id).emit("call:answered-elsewhere", { callId });

    // Addressed to the two sockets directly instead of to the room, so it
    // cannot race the cross-instance socketsJoin above. A caller whose
    // socket happens to be mid-reconnect misses this, and picks the accepted
    // state up from call:sync the moment it is back.
    io.to(call.callerSocketId).to(socket.id).emit("call:accepted", { callId });
    ack?.({ ok: true });
  } catch (err) {
    console.error("acceptCall error:", err);
    ack?.({ ok: false, reason: "server_error" });
  }
}

export async function mediaReady(
  io: Server,
  userId: string,
  data: { callId?: string },
): Promise<void> {
  const callId = data?.callId;
  if (!callId || !mongoose.Types.ObjectId.isValid(callId)) return;
  console.log(`[dmCall] mediaReady called: callId=${callId} userId=${userId}`);

  try {
    // Guards against re-emitting webrtc:user-joined (which makes the other
    // side tear down and rebuild a perfectly good connection) if this is
    // ever called again after the pair is already complete (e.g. a
    // client-side reconnect re-running its ready effect).
    const alreadyTriggered = await redis.exists(mediaTriggeredKey(callId));
    if (alreadyTriggered) {
      // ...unless this user RESUMED the call (page reload / app relaunch,
      // see syncCall). That client rebuilt its media from scratch and holds
      // no peer connection at all, so the join signal has to run again,
      // naming the resumer: the other side then replaces its dead
      // connection and offers a fresh one.
      const resumed = await redis.srem(resumedKey(callId), userId);
      if (!resumed) return;
      const call = await DMCall.findOne({ _id: callId, status: "accepted" })
        .select("caller callee")
        .read("primary")
        .lean();
      if (!call) return;
      if (call.caller.toString() !== userId && call.callee.toString() !== userId) return;
      console.log(`[dmCall] mediaReady: ${userId} resumed call ${callId} — re-announcing`);
      io.to(callId).emit("webrtc:user-joined", { userId });
      return;
    }

    // Forced to the primary for the same reason as inviteCall's busy check
    // above: media-ready fires within ~1s of acceptCall's status write, well
    // within reach of replication lag to a secondary under the connection's
    // default "primaryPreferred" — a stale read here silently drops this
    // event (call is null, function just returns) instead of erroring, so
    // this was invisible without directly comparing client and server logs.
    const call = await DMCall.findOne({ _id: callId, status: "accepted" })
      .select("caller callee")
      .read("primary")
      .lean();
    if (!call) {
      console.log(`[dmCall] mediaReady: no accepted call found for callId=${callId}`);
      return;
    }
    if (call.caller.toString() !== userId && call.callee.toString() !== userId) return;

    const readyKey = mediaReadyKey(callId);
    // One Redis round trip, with no gap between creating the set and setting its TTL.
    const results = await redis.multi()
      .sadd(readyKey, userId)
      .expire(readyKey, MEDIA_READY_TTL_SECONDS)
      .smembers(readyKey)
      .exec();
    if (!results || results.some(([error]) => error)) return;
    const readyMembers = results[2]?.[1];
    if (!Array.isArray(readyMembers)) return;

    const bothReady =
      readyMembers.includes(call.caller.toString()) && readyMembers.includes(call.callee.toString());
    console.log(
      `[dmCall] mediaReady callId=${callId} userId=${userId} readySet=${readyMembers.join(",")} bothReady=${bothReady}`,
    );
    if (!bothReady) return;

    // Atomic cross-instance claim — if two instances both observe bothReady
    // in the same race window, only the one that wins this NX set actually
    // emits, so webrtc:user-joined still fires exactly once.
    const claimed = await redis.set(mediaTriggeredKey(callId), "1", "EX", MEDIA_READY_TTL_SECONDS, "NX");
    if (claimed !== "OK") return;

    // Naming the callee mirrors community voice channels' own semantics: the
    // OTHER party (caller) reacts to webrtc:user-joined by creating the
    // RTCPeerConnection and sending the offer; the callee's own client sees
    // remoteId === its own userId and no-ops (same self-check every other
    // webrtc:user-joined recipient already has).
    const roomSize = io.sockets.adapter.rooms.get(callId)?.size ?? 0;
    console.log(`[dmCall] emitting webrtc:user-joined for callId=${callId}, room size=${roomSize}`);
    io.to(callId).emit("webrtc:user-joined", { userId: call.callee.toString() });
  } catch (err) {
    console.error("mediaReady error:", err);
  }
}

export async function rejectCall(
  io: Server,
  userId: string,
  data: { callId?: string },
  ack?: CallAck,
): Promise<void> {
  const callId = data?.callId;
  if (!callId || !mongoose.Types.ObjectId.isValid(callId)) {
    ack?.({ ok: false });
    return;
  }

  try {
    const call = await DMCall.findOneAndUpdate(
      { _id: callId, callee: userId, status: "ringing" },
      { status: "rejected", endedAt: new Date() },
      { new: true },
    );
    // Already settled (a retry, or it timed out) — still a success from the
    // client's point of view: the call is no longer ringing either way.
    ack?.({ ok: true });
    if (!call) return;
    clearCallTimer(callId);
    io.to(call.caller.toString()).emit("call:rejected", { callId });
    await createCallLogMessage(io, call, "rejected");
  } catch (err) {
    console.error("rejectCall error:", err);
    ack?.({ ok: false });
  }
}

export async function cancelCall(
  io: Server,
  userId: string,
  data: { callId?: string },
  ack?: CallAck,
): Promise<void> {
  const callId = data?.callId;
  if (!callId || !mongoose.Types.ObjectId.isValid(callId)) {
    ack?.({ ok: false });
    return;
  }

  try {
    const call = await DMCall.findOneAndUpdate(
      { _id: callId, caller: userId, status: "ringing" },
      { status: "cancelled", endedAt: new Date() },
      { new: true },
    );
    ack?.({ ok: true });
    if (!call) return;
    clearCallTimer(callId);
    io.to(call.callee.toString()).emit("call:cancelled", { callId });
    await createCallLogMessage(io, call, "cancelled");
  } catch (err) {
    console.error("cancelCall error:", err);
    ack?.({ ok: false });
  }
}

// call:end used to be fire-and-forget on both clients: the hanging-up user's
// UI showed "Call ended" at once, and if the emit never reached the server
// (a half-dead socket that still reads as connected) the other person sat on
// a live call screen indefinitely. Clients now retry until this acks.
export async function endCall(
  io: Server,
  userId: string,
  data: { callId?: string },
  ack?: CallAck,
): Promise<void> {
  const callId = data?.callId;
  if (!callId || !mongoose.Types.ObjectId.isValid(callId)) {
    ack?.({ ok: false });
    return;
  }

  try {
    const call = await DMCall.findOneAndUpdate(
      {
        _id: callId,
        status: "accepted",
        $or: [{ caller: userId }, { callee: userId }],
      },
      { status: "ended", endedAt: new Date() },
      { new: true },
    );
    // Not found = already ended (by this very request's earlier attempt, the
    // peer, or the reaper). Ack it so the client stops retrying.
    ack?.({ ok: true });
    if (!call) return;
    await finishEndedCall(io, call);
  } catch (err) {
    console.error("endCall error:", err);
    ack?.({ ok: false });
  }
}

// Everything that happens once a call has been flipped to "ended" — shared by
// a normal hangup, the disconnect grace expiring, and the reaper.
async function finishEndedCall(io: Server, call: IDMCall): Promise<void> {
  const callId = call._id.toString();
  clearCallTimer(callId);
  // Also to both users' personal rooms, not just the call room: a socket
  // that reconnected and has not rejoined the call room yet (or a client too
  // old to know how) would otherwise never learn the call is over, and keep
  // a dead call screen up. Clients ignore an ended event for a callId other
  // than their own, so other tabs/devices are unaffected.
  io.to(callId).to(call.caller.toString()).to(call.callee.toString()).emit("call:ended", { callId });
  io.in(callId).socketsLeave(callId);
  await redis.del(mediaReadyKey(callId), mediaTriggeredKey(callId), resumedKey(callId), orphanKey(callId));

  const endedAt = call.endedAt ? new Date(call.endedAt) : new Date();
  const durationSeconds = call.connectedAt
    ? Math.max(0, Math.round((endedAt.getTime() - new Date(call.connectedAt).getTime()) / 1000))
    : 0;
  await createCallLogMessage(io, call, "completed", durationSeconds);
}

/**
 * call:sync — the resync handshake every current client sends whenever its
 * socket connects (first connect, every reconnect, app launch from a push).
 * Socket.IO never replays events a socket missed while it was away, and a
 * NEW socket id is in none of the old one's rooms, so without this:
 *  - a callee whose socket was down when call:incoming fired (the app was
 *    backgrounded, or opened by tapping the incoming-call push) never saw
 *    the ring at all and could not answer;
 *  - a mid-call reconnect left that side outside the call room, where the
 *    relay drops all of its signaling (so no ICE restart could ever reach
 *    the peer) and call:ended never reached it;
 *  - an accept / hangup that landed while a side was disconnected was never
 *    reflected on that side.
 *
 * With `callId` (the client believes it is in that call): rejoins the room
 * and repoints the stored socket id when the call is live, and reports the
 * call's status either way so the client can settle.
 * Without one (the client is idle): reports a call still ringing for this
 * user, or RESUMES an accepted call this user is no longer carrying on any
 * socket — a page reload or app relaunch mid-call — instead of letting the
 * disconnect grace hang up on the peer.
 */
export async function syncCall(
  io: Server,
  socket: Socket,
  userId: string,
  data: { callId?: string },
  ack?: CallAck,
): Promise<void> {
  if (typeof ack !== "function") return;
  try {
    const callId = data?.callId;
    if (callId && mongoose.Types.ObjectId.isValid(callId)) {
      const call = await DMCall.findById(callId).read("primary");
      const isCaller = call?.caller.toString() === userId;
      if (!call || (!isCaller && call.callee.toString() !== userId)) {
        ack({ status: "gone" });
        return;
      }
      if (call.status === "accepted") {
        await rejoinAcceptedCall(socket, userId, call);
        ack({ status: "accepted" });
        return;
      }
      if (call.status === "ringing" && isCaller) {
        // The caller's socket changed while ringing — point the call at the
        // new one, or acceptCall would join (and notify) a dead socket.
        await DMCall.updateOne({ _id: callId, status: "ringing" }, { callerSocketId: socket.id });
      }
      ack({ status: call.status });
      return;
    }

    const ringing = await DMCall.findOne({
      callee: userId,
      status: "ringing",
      startedAt: { $gt: new Date(Date.now() - CALL_RING_TIMEOUT_MS) },
    })
      .sort({ startedAt: -1 })
      .read("primary");
    if (ringing) {
      const caller = await User.findById(ringing.caller).select("name profilePic").lean();
      ack({
        incoming: {
          callId: ringing._id.toString(),
          conversationId: ringing.conversationId.toString(),
          type: ringing.type,
          caller: {
            id: ringing.caller.toString(),
            name: caller?.name ?? "Someone",
            profilePic: caller?.profilePic,
          },
        },
      });
      return;
    }

    const accepted = await DMCall.findOne({
      status: "accepted",
      $or: [{ caller: userId }, { callee: userId }],
    }).read("primary");
    if (accepted) {
      const acceptedId = accepted._id.toString();
      // Still carried by another of this user's tabs/devices — that one owns
      // the call; this fresh client must not grab it.
      if (!(await userIdsInRoom(io, acceptedId)).has(userId)) {
        const isCaller = accepted.caller.toString() === userId;
        const peerId = (isCaller ? accepted.callee : accepted.caller).toString();
        const peer = await User.findById(peerId).select("name profilePic").lean();
        await rejoinAcceptedCall(socket, userId, accepted);
        // Consumed by mediaReady above once this client's media is up.
        await redis.sadd(resumedKey(acceptedId), userId);
        await redis.expire(resumedKey(acceptedId), RESUME_TTL_SECONDS);
        ack({
          resumed: {
            callId: acceptedId,
            conversationId: accepted.conversationId.toString(),
            type: accepted.type,
            peer: { id: peerId, name: peer?.name ?? "Someone", profilePic: peer?.profilePic },
            connectedAt: accepted.connectedAt ? new Date(accepted.connectedAt).getTime() : Date.now(),
          },
        });
        return;
      }
    }
    ack({});
  } catch (err) {
    console.error("syncCall error:", err);
    ack({ error: true });
  }
}

async function rejoinAcceptedCall(socket: Socket, userId: string, call: IDMCall): Promise<void> {
  const callId = call._id.toString();
  socket.join(callId);
  const field = call.caller.toString() === userId ? "callerSocketId" : "calleeSocketId";
  await DMCall.updateOne({ _id: call._id, status: "accepted" }, { [field]: socket.id });
  // This instance's pending teardown for the dropped socket, if it is here;
  // one on another instance re-checks room membership before acting anyway.
  const graceKey = `${callId}:${userId}`;
  const timer = disconnectGraceTimers.get(graceKey);
  if (timer) {
    clearTimeout(timer);
    disconnectGraceTimers.delete(graceKey);
  }
  await redis.del(orphanKey(callId));
}

// A dropped socket is NOT proof the user left the call. Android backgrounds
// the app — and can suspend its networking — for a system consent dialog, a
// notification-shade pull, an incoming phone call, or Doze, any of which can
// kill the websocket for a few seconds while the user is still very much on
// the call. Ending an ACCEPTED call the instant its socket died therefore tore
// down live calls, most reproducibly when a peer started a SCREEN SHARE:
// Android's MediaProjection consent dialog is a separate system activity that
// always backgrounds the sharer, the client's own AppState handler then POSTs
// /presence/offline, and that endpoint force-disconnects the socket — landing
// us straight here and emitting call:ended to the peer. The client side of
// that is fixed too (socketManager.setCallActive suppresses the beacon
// mid-call), but this grace window is the defence-in-depth that also covers
// real network blips. A client that reconnects inside it rejoins the call
// room via call:sync, which is exactly what the expiry check looks for.
const ACCEPTED_CALL_DISCONNECT_GRACE_MS = 15_000;
// Same idea for the CALLER of a still-ringing call: a blip while "Calling…"
// is on screen must not cancel the ring out from under the callee.
const RINGING_CALLER_DISCONNECT_GRACE_MS = 10_000;
const disconnectGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();

// io.sockets.adapter.rooms is LOCAL to this instance, but server.ts installs
// the Redis adapter, so a reconnecting client may land on a DIFFERENT replica.
// fetchSockets() is cluster-wide and is therefore the only check that can
// actually observe that reconnect — the synchronous hasConnectedSocket() would
// report "still gone" and kill a call the user had already rejoined.
async function hasConnectedSocketAnywhere(io: Server, userId: string): Promise<boolean> {
  try {
    return (await io.in(userId).fetchSockets()).length > 0;
  } catch {
    return hasConnectedSocket(io, userId);
  }
}

async function endAcceptedCallNow(
  io: Server,
  callId: string,
  { endedAt = new Date(), silent = false }: { endedAt?: Date; silent?: boolean } = {},
): Promise<void> {
  // Re-read under the "accepted" filter: the call may have ended normally
  // (hangup/reject) during the grace window, in which case there is nothing
  // to do and definitely no second call-log entry to write.
  const call = await DMCall.findOneAndUpdate(
    { _id: callId, status: "accepted" },
    { status: "ended", endedAt },
    { new: true },
  );
  if (!call) return;
  if (silent) {
    clearCallTimer(callId);
    io.in(callId).socketsLeave(callId);
    await redis.del(mediaReadyKey(callId), mediaTriggeredKey(callId), resumedKey(callId), orphanKey(callId));
    return;
  }
  await finishEndedCall(io, call);
}

function scheduleAcceptedCallTeardown(io: Server, callId: string, userId: string): void {
  const key = `${callId}:${userId}`;
  if (disconnectGraceTimers.has(key)) return;
  console.log(
    `[dmCall] socket for ${userId} dropped during accepted call ${callId} — ` +
      `holding ${ACCEPTED_CALL_DISCONNECT_GRACE_MS}ms for a reconnect before ending`,
  );
  const timer = setTimeout(() => {
    disconnectGraceTimers.delete(key);
    void (async () => {
      if ((await userIdsInRoom(io, callId)).has(userId)) {
        console.log(`[dmCall] ${userId} rejoined call ${callId} within grace — leaving it alone`);
        return;
      }
      // Back online but NOT in the call room: a client that predates
      // call:sync and so cannot rejoin. Its peer connection usually survived
      // the blip, and call:ended now also reaches it through its personal
      // room, so keep the call — ending it here would hang up a working
      // call. If the media really is gone, the peer's own connection-loss
      // timeout ends it.
      if (await hasConnectedSocketAnywhere(io, userId)) {
        console.log(`[dmCall] ${userId} reconnected (not rejoined) within grace — leaving call ${callId} alone`);
        return;
      }
      console.log(`[dmCall] ${userId} still gone after grace — ending call ${callId}`);
      await endAcceptedCallNow(io, callId);
    })().catch((err) => console.error("accepted-call disconnect teardown error:", err));
  }, ACCEPTED_CALL_DISCONNECT_GRACE_MS);
  disconnectGraceTimers.set(key, timer);
}

function scheduleRingingCallerTeardown(io: Server, callId: string, socketId: string): void {
  const key = `${callId}:ring:${socketId}`;
  if (disconnectGraceTimers.has(key)) return;
  const timer = setTimeout(() => {
    disconnectGraceTimers.delete(key);
    void (async () => {
      // Still ringing AND still pointing at the socket that dropped — a
      // reconnect inside the grace repointed callerSocketId via call:sync.
      const call = await DMCall.findOneAndUpdate(
        { _id: callId, status: "ringing", callerSocketId: socketId },
        { status: "missed", endedAt: new Date() },
        { new: true },
      );
      if (!call) return;
      clearCallTimer(callId);
      io.to(call.callee.toString()).emit("call:cancelled", { callId, reason: "offline" });
      await createCallLogMessage(io, call, "missed");
    })().catch((err) => console.error("ringing-call disconnect teardown error:", err));
  }, RINGING_CALLER_DISCONNECT_GRACE_MS);
  disconnectGraceTimers.set(key, timer);
}

// Called from server.ts's disconnect handler with the socket that dropped.
// Decided per SOCKET, not per user: what matters is whether the socket that
// was carrying (or placing) the call is the one that went away. The old
// per-user check got both directions wrong — a user with a second tab open
// never had a dead call cleaned up at all, and a callee whose phone dropped
// its socket mid-ring had the call marked missed instantly, so tapping the
// incoming-call push a few seconds later found nothing to answer.
export async function endDMCallsOnDisconnect(io: Server, userId: string, socketId?: string): Promise<void> {
  try {
    const calls = await DMCall.find({
      status: { $in: ["ringing", "accepted"] },
      $or: [{ caller: userId }, { callee: userId }],
    });

    for (const call of calls) {
      const callId = call._id.toString();
      const isCaller = call.caller.toString() === userId;

      if (call.status === "accepted") {
        const carrying = isCaller ? call.callerSocketId : call.calleeSocketId;
        if (socketId && carrying) {
          // Another of this user's tabs/devices closed — not the call's.
          if (carrying !== socketId) continue;
        } else if (hasConnectedSocket(io, userId)) {
          // A row accepted before calleeSocketId existed: fall back to the
          // old "only once the user's last socket is gone" rule.
          continue;
        }
        scheduleAcceptedCallTeardown(io, callId, userId);
        continue;
      }

      // Ringing. Only the CALLER's placing socket dropping matters. The
      // callee is deliberately left ringing: the call still rings on their
      // other devices, and the incoming-call push already sent can bring a
      // backgrounded or closed app back inside the ring window, where
      // call:sync re-shows the ring. The ring timeout settles it otherwise.
      if (!isCaller) continue;
      if (socketId && call.callerSocketId !== socketId) continue;
      scheduleRingingCallerTeardown(io, callId, call.callerSocketId);
    }
  } catch (err) {
    console.error("endDMCallsOnDisconnect error:", err);
  }
}

// ── Stale-call reaper ──────────────────────────────────────────────────────
// Every ring timer and disconnect grace timer above lives in ONE process's
// memory. A deploy, crash or restart drops them, and the rows they would have
// settled stay "ringing"/"accepted" forever — and every one of those makes
// inviteCall answer "busy" for both people, permanently. This sweep settles
// them from the database's side. Every step is a status-filtered
// findOneAndUpdate, so running it on every instance at once is harmless.
const REAPER_INTERVAL_MS = 30_000;
let reaperTimer: ReturnType<typeof setInterval> | null = null;

export async function reapStaleDMCalls(io: Server): Promise<void> {
  const staleRings = await DMCall.find({
    status: "ringing",
    startedAt: { $lt: new Date(Date.now() - CALL_RING_TIMEOUT_MS - STALE_RING_SLACK_MS) },
  })
    .select("_id startedAt")
    .limit(200)
    .lean();
  for (const { _id, startedAt } of staleRings) {
    const silent = Date.now() - new Date(startedAt).getTime() > SILENT_RING_AFTER_MS;
    await finalizeMissedRing(io, _id.toString(), { silent }).catch((err) =>
      console.error("reaper: finalizeMissedRing error:", err),
    );
  }

  const accepted = await DMCall.find({ status: "accepted" }).limit(500);
  for (const call of accepted) {
    await reapIfStale(io, call).catch((err) => console.error("reaper: reapIfStale error:", err));
  }
}

export function startDMCallReaper(io: Server): void {
  if (reaperTimer) return;
  reaperTimer = setInterval(() => {
    reapStaleDMCalls(io).catch((err) => console.error("DM call reaper error:", err));
  }, REAPER_INTERVAL_MS);
  reaperTimer.unref?.();
}
