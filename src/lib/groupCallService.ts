import type { Server, Socket } from "socket.io";
import mongoose from "mongoose";
import Group from "../models/Group.ts";
import Message from "../models/Message.ts";
import User from "../models/User.ts";
import GroupCall, { IGroupCall } from "../models/GroupCall.ts";
import {
  createNotification,
  sendNotificationViaSocket,
} from "../controllers/notificationController.ts";
import { emptySince, userIdsInRoom, type CallAck } from "./dmCallService.ts";
import redis from "./redis.ts";

// A dropped socket gets this long to come back (group-call:rejoin) before the
// user is removed from the call. It used to be removed instantly, so any
// network blip broadcast webrtc:user-left and every other participant tore
// down their connection to that user — while that user's own screen still
// showed an active call, now silently connected to nobody.
const GROUP_CALL_DISCONNECT_GRACE_MS = 15_000;
// How long a joined participant may be absent from the call room before the
// reaper removes them as a ghost (their disconnect cleanup died with a
// restarted instance, or never ran).
const GHOST_PARTICIPANT_GRACE_MS = 30_000;
// "Start call" against an existing call that nobody is actually in ends that
// call and starts a fresh one — but never one this young, whose creator may
// still be mid-join.
const MIN_AGE_BEFORE_DEAD_CHECK_MS = 15_000;
// A dead call older than this is ended SILENTLY (no call-log message): the
// reaper's first run after deploy finds every call past restarts stranded,
// and must not post "Voice call · 3 days" into those groups now.
const SILENT_END_AFTER_MS = 6 * 60 * 60_000;
const isLongDead = (call: Pick<IGroupCall, "startedAt">) =>
  Date.now() - new Date(call.startedAt).getTime() > SILENT_END_AFTER_MS;
const disconnectGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
function absentKey(groupCallId: string, userId: string) {
  return `groupcall:absent:${groupCallId}:${userId}`;
}

/**
 * Group DM voice/video calling. Unlike DMCall (a strict ring/accept/reject
 * state machine for exactly two people), a group call has no single callee
 * to accept or decline — starting one immediately puts the initiator in an
 * "active" call that anyone else in the group can join at any time, same
 * spirit as a community voice channel's "Join Channel", but discrete: it
 * rings everyone else in the group (socket + push) the moment it starts, and
 * posts a call-log message in the group's chat once the last participant
 * leaves. Not joining is an implicit decline — there's no formal reject.
 *
 * The actual WebRTC mesh reuses the EXISTING webrtc:offer/webrtc:answer/
 * webrtc:ice-candidate relay handlers in server.ts unchanged (they only
 * check room membership, not what kind of room it is), and (once the
 * joiner's own media is ready — see groupCallMediaReady below) the same
 * join-broadcast shape the community voice-channel webrtc:join handler uses
 * (`io.to(roomId).emit("webrtc:user-joined", {userId})`) — that shape is
 * already proven correct for N-way meshes (a new joiner bootstraps its
 * connections by RECEIVING offers the existing members create in response
 * to seeing this event, not the other way around).
 *
 * Unlike the community voice channel (where the client only ever calls
 * webrtc:join once it's already about to acquire media), joining/starting a
 * group call here happens BEFORE the client's getUserMedia()/useWebRTC
 * listener registration — starting media only once the user has explicit
 * intent is what fixes the group-call media-acquisition latency issue (see
 * useGroupCall.ts's wantsMedia). That reordering means the join step
 * (socket.join + participant tracking) and the webrtc:user-joined broadcast
 * can no longer safely happen together: broadcasting immediately on join
 * risks an existing member's resulting webrtc:offer arriving before this
 * socket is listening for it (Socket.IO does not replay missed events),
 * silently dropping that peer connection until a manual rejoin. So the two
 * are split — join here, broadcast only once the joiner confirms readiness.
 */

function notifyGroupMembers(io: Server, userIds: unknown[], event: string, payload: unknown): void {
  const seen = new Set<string>();
  for (const raw of userIds) {
    const id =
      typeof raw === "string"
        ? raw
        : raw && typeof raw === "object" && "toString" in raw
          ? String(raw)
          : null;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    io.to(id).emit(event, payload);
  }
}

async function createGroupCallLogMessage(
  io: Server,
  call: Pick<IGroupCall, "groupId" | "initiator" | "type">,
  outcome: "completed" | "missed",
  durationSeconds?: number,
): Promise<void> {
  try {
    const label = call.type === "video" ? "Video call" : "Voice call";
    const content = outcome === "completed" ? label : `Missed ${label.toLowerCase()}`;

    const newMessage = await Message.create({
      content,
      sender: call.initiator,
      groupId: call.groupId,
      callInfo: { type: call.type, outcome, durationSeconds, caller: call.initiator },
    });
    const populatedMessage = await Message.findById(newMessage._id).populate({
      path: "sender",
      select: "name profilePic about",
    });

    io.to(call.groupId.toString()).emit("groupMessage", {
      groupId: call.groupId.toString(),
      message: populatedMessage,
    });
  } catch (err) {
    console.error("createGroupCallLogMessage error:", err);
  }
}

async function notifyIncomingGroupCall(
  io: Server,
  groupCallId: string,
  groupId: string,
  groupName: string,
  initiatorId: string,
  initiatorName: string,
  recipientId: string,
  type: "voice" | "video",
): Promise<void> {
  try {
    const notification = await createNotification({
      recipient: recipientId,
      sender: initiatorId,
      type: "incoming_group_call",
      title: `Incoming ${type} call`,
      message: `${initiatorName} started a ${type} call in "${groupName}"`,
      metadata: { groupId, groupCallId, callType: type },
    });
    sendNotificationViaSocket(io, recipientId, notification);
  } catch (err) {
    console.error("notifyIncomingGroupCall error:", err);
  }
}

// Only validated start/join and rejoin paths grant this socket group-call access.
// The adapter drops room membership across replicas on call end.
const groupRooms = new WeakMap<Socket, Set<string>>();

async function joinGroupRoom(socket: Socket, id: string) {
  await socket.join(id);
  const rooms = groupRooms.get(socket) ?? new Set<string>();
  for (const previous of rooms) if (!socket.rooms.has(previous)) rooms.delete(previous);
  rooms.add(id);
  groupRooms.set(socket, rooms);
}

export function isGroupCallMember(socket: Socket, id: unknown): id is string {
  return typeof id === "string" && groupRooms.get(socket)?.has(id) === true && socket.rooms.has(id);
}

export function canSignalRoom(
  socket: Socket, userId: string, joinedRooms: ReadonlySet<string>,
  voiceRooms: ReadonlySet<string>, id: unknown,
): id is string {
  if (typeof id !== "string" || !socket.rooms.has(id)) return false;
  if (voiceRooms.has(id) || isGroupCallMember(socket, id)) return true;
  // DM acceptance can join the caller from another replica. DM call IDs
  // are Mongo IDs and are never tracked as ordinary application rooms.
  return !joinedRooms.has(id) && id !== userId && id !== socket.id && /^[a-f0-9]{24}$/.test(id);
}

async function joinExistingCall(
  io: Server,
  socket: Socket,
  userId: string,
  existing: IGroupCall & { save: () => Promise<unknown> },
): Promise<string> {
  const groupCallId = existing._id.toString();
  const alreadyIn = existing.joinedParticipants.some((p) => p.toString() === userId);
  if (!alreadyIn) {
    existing.joinedParticipants.push(new mongoose.Types.ObjectId(userId));
    await existing.save();
  }
  await joinGroupRoom(socket, groupCallId);
  // Deliberately NOT broadcasting webrtc:user-joined here — see this file's
  // header comment and groupCallMediaReady below. This joiner's own
  // getUserMedia()/useWebRTC listener registration hasn't necessarily
  // happened yet at this point (it's still ahead, gated behind this ack),
  // so an existing member's resulting webrtc:offer sent in immediate
  // response to a join-time broadcast could arrive before this socket is
  // listening for it — Socket.IO does not replay missed events, so that
  // silently dropped the new peer connection until a manual rejoin. The
  // broadcast now happens only once the joiner itself confirms its local
  // media is ready (group-call:media-ready).
  socket.emit("group-call:joined", {
    groupCallId,
    groupId: existing.groupId.toString(),
    type: existing.type,
    isNewCall: false,
    participantIds: existing.joinedParticipants.map((p) => p.toString()),
  });
  return groupCallId;
}

// Returns the groupCallId the socket just joined (server.ts's caller uses
// this to track it in its own per-connection joinedRooms set, the same way
// it already does for webrtc:join — see this file's leaveGroupCallOnDisconnect
// for why that tracking matters), or null if the join/start failed.
export async function startOrJoinGroupCall(
  io: Server,
  socket: Socket,
  userId: string,
  data: { groupId?: string; type?: string },
): Promise<string | null> {
  const groupId = data?.groupId;
  const type = data?.type;

  if (
    !groupId ||
    (type !== "voice" && type !== "video") ||
    !mongoose.Types.ObjectId.isValid(groupId)
  ) {
    socket.emit("group-call:error", { reason: "invalid_request" });
    return null;
  }

  try {
    const group = await Group.findById(groupId).select("participants isDisabled name").lean();
    if (!group) {
      socket.emit("group-call:error", { reason: "invalid_request" });
      return null;
    }
    const participantIds = (group.participants || []).map((p: any) => p.toString());
    if (!participantIds.includes(userId)) {
      socket.emit("group-call:error", { reason: "not_allowed" });
      return null;
    }
    if (group.isDisabled) {
      socket.emit("group-call:error", { reason: "not_allowed" });
      return null;
    }

    const existing = await GroupCall.findOne({ groupId, status: "active" });
    if (existing) {
      // An "active" call with none of its participants actually in the room
      // is a leftover (a restart dropped every disconnect timer that would
      // have emptied it). Joining it used to be the outcome — silently, with
      // NOBODY rung, because joining an existing call never rings — so the
      // user sat alone in a dead call wondering why no one picked up. End it
      // and start a real one instead.
      // Within the startup grace period, presence cannot change the decision.
      const age = Date.now() - new Date(existing.startedAt).getTime();
      if (!(age > MIN_AGE_BEFORE_DEAD_CHECK_MS)) {
        return await joinExistingCall(io, socket, userId, existing);
      }
      const present = await userIdsInRoom(io, existing._id.toString());
      if (existing.joinedParticipants.some((p) => present.has(p.toString()))) {
        return await joinExistingCall(io, socket, userId, existing);
      }
      console.log(`[groupCall] ending dead call ${existing._id} (nobody in its room) before starting a new one`);
      await endGroupCallNow(io, existing._id.toString(), { silent: isLongDead(existing) });
    }

    let call;
    try {
      call = await GroupCall.create({
        groupId,
        initiator: userId,
        type,
        status: "active",
        joinedParticipants: [userId],
        startedAt: new Date(),
      });
    } catch (err: any) {
      // Two people tapping "start" within the same request window can both
      // pass the findOne-above check before either has created a document —
      // the partialFilterExpression unique index on GroupCall (groupId,
      // status:"active") turns the LOSER's create() into a duplicate-key
      // error (code 11000) instead of silently allowing two simultaneous
      // active calls for one group. Recover by joining the winner's call
      // instead of surfacing an error for what the user experiences as a
      // completely normal "start a call" click.
      if (err?.code === 11000) {
        const winner = await GroupCall.findOne({ groupId, status: "active" });
        if (winner) return await joinExistingCall(io, socket, userId, winner);
      }
      throw err;
    }

    const groupCallId = call._id.toString();
    await joinGroupRoom(socket, groupCallId);
    socket.emit("group-call:joined", {
      groupCallId,
      groupId,
      type,
      isNewCall: true,
      participantIds: [userId],
    });

    const initiator = await User.findById(userId).select("name profilePic").lean();
    const others = participantIds.filter((id) => id !== userId);
    notifyGroupMembers(io, others, "group-call:incoming", {
      groupCallId,
      groupId,
      groupName: group.name,
      type,
      initiator: { id: userId, name: initiator?.name, profilePic: initiator?.profilePic },
    });
    for (const otherId of others) {
      void notifyIncomingGroupCall(
        io,
        groupCallId,
        groupId,
        group.name,
        userId,
        initiator?.name || "Someone",
        otherId,
        type,
      );
    }
    return groupCallId;
  } catch (err) {
    console.error("startOrJoinGroupCall error:", err);
    socket.emit("group-call:error", { reason: "server_error" });
    return null;
  }
}

// Shared by the explicit "leave" socket handler and the disconnect-cleanup
// sweep in server.ts — both just need "this user is no longer in this call,
// end it if that was the last one," differing only in how they got the
// (groupCallId, userId) pair. Silently no-ops if groupCallId isn't a real,
// currently-active GroupCall — the same "no-op for anything that doesn't
// match" contract server.ts's endVoiceSessionIfEmpty already relies on for
// its own best-effort disconnect sweep.
async function removeParticipant(
  io: Server,
  groupCallId: string,
  userId: string,
  { silent = false }: { silent?: boolean } = {},
): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(groupCallId)) return;
  try {
    const call = await GroupCall.findOneAndUpdate(
      { _id: groupCallId, status: "active", joinedParticipants: userId },
      { $pull: { joinedParticipants: userId } },
      { new: true },
    );
    if (!call) return;

    io.to(groupCallId).emit("webrtc:user-left", { userId });
    await redis.del(absentKey(groupCallId, userId)).catch(() => {});

    if (call.joinedParticipants.length === 0) {
      // Filtered on "still active" so a concurrent removal of the other
      // last participant can't write a second call-log entry.
      const ended = await GroupCall.findOneAndUpdate(
        { _id: groupCallId, status: "active", joinedParticipants: { $size: 0 } },
        { status: "ended", endedAt: new Date() },
        { new: true },
      );
      if (ended) await finishEndedGroupCall(io, ended, { silent });
    }
  } catch (err) {
    console.error("removeParticipant (group call) error:", err);
  }
}

// Force-ends a call regardless of who is still listed in it — used for a
// call that is provably dead (nobody in its room). Idempotent.
async function endGroupCallNow(io: Server, groupCallId: string, { silent = false } = {}): Promise<void> {
  const ended = await GroupCall.findOneAndUpdate(
    { _id: groupCallId, status: "active" },
    { status: "ended", endedAt: new Date(), joinedParticipants: [] },
    { new: true },
  );
  if (ended) await finishEndedGroupCall(io, ended, { silent });
}

async function finishEndedGroupCall(io: Server, call: IGroupCall, { silent = false } = {}): Promise<void> {
  const groupCallId = call._id.toString();
  io.in(groupCallId).socketsLeave(groupCallId);
  const endedAt = call.endedAt ? new Date(call.endedAt) : new Date();
  const durationSeconds = Math.max(
    0,
    Math.round((endedAt.getTime() - new Date(call.startedAt).getTime()) / 1000),
  );
  // "completed" regardless of duration — a lone initiator who leaves
  // immediately still gets a log entry rather than "missed" (nobody was
  // ever formally rung-and-declined the way a DM call can be; per-person
  // "you missed this" is already covered by the incoming push above).
  if (!silent) await createGroupCallLogMessage(io, call, "completed", durationSeconds);

  // Broadcast to BOTH the group room (updates anyone with that chat open
  // — their "call in progress" banner) AND every participant's personal
  // room (updates anyone still showing the ring UI who never opened this
  // group's chat at all, since that's the only place a socket actually
  // joins the group room — see GroupChatView.tsx's useSocket call. Ringing
  // (group-call:incoming) already reaches personal rooms; "ended" not
  // reaching that same audience left a rung-but-not-joined participant's
  // incoming-call banner stuck forever, and worse, tapping "Join" on it
  // afterward would start a brand-new call instead of recognizing the old
  // one was already over.
  const endedPayload = { groupCallId, groupId: call.groupId.toString() };
  io.to(call.groupId.toString()).emit("group-call:ended", endedPayload);
  const group = await Group.findById(call.groupId).select("participants").lean();
  if (group) {
    notifyGroupMembers(
      io,
      group.participants.map((p: any) => p.toString()),
      "group-call:ended",
      endedPayload,
    );
  }
}

// Emitted by the JOINER (useGroupCall.ts) once its OWN local media
// (getUserMedia) is actually ready, replacing the webrtc:user-joined
// broadcast that used to fire immediately on socket.join above — see this
// file's header comment for why that immediate broadcast was a correctness
// bug. Unlike DM calls' mediaReady (dmCallService.ts), this does NOT need a
// Redis both-ready rendezvous: DM must synchronize two DIFFERENT users'
// sockets, possibly on different backend instances, whereas here it's a
// single user's own already-connected socket confirming its own readiness —
// a plain synchronous in-memory room-membership check, mirroring the same
// idiom server.ts's webrtc:offer/answer/ice-candidate relays already use
// (`socket.rooms.has(...)`) rather than trusting the payload.
export function groupCallMediaReady(
  io: Server,
  socket: Socket,
  userId: string,
  data: { groupCallId?: string },
): void {
  const groupCallId = data?.groupCallId;
  if (!isGroupCallMember(socket, groupCallId)) return;
  io.to(groupCallId).emit("webrtc:user-joined", { userId });
}

// Acked so clients can retry until it lands — a "leave" that showed
// "Left {group}" locally but never reached the server left a ghost
// participant that kept the call alive, and the NEXT group-call:start then
// silently rejoined that stale call instead of ringing anyone.
export async function leaveGroupCall(
  io: Server,
  socket: Socket,
  userId: string,
  data: { groupCallId?: string },
  ack?: CallAck,
): Promise<void> {
  const groupCallId = data?.groupCallId;
  if (!groupCallId) {
    ack?.({ ok: false });
    return;
  }
  if (!isGroupCallMember(socket, groupCallId)) {
    // An acknowledged leave can be retried after the room is already gone.
    ack?.({ ok: !socket.rooms.has(groupCallId) });
    return;
  }
  groupRooms.get(socket)?.delete(groupCallId);
  await socket.leave(groupCallId);
  cancelDisconnectGrace(groupCallId, userId);
  await removeParticipant(io, groupCallId, userId);
  ack?.({ ok: true });
}

function cancelDisconnectGrace(groupCallId: string, userId: string): void {
  const key = `${groupCallId}:${userId}`;
  const timer = disconnectGraceTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    disconnectGraceTimers.delete(key);
  }
}

// Called from server.ts's disconnect handler for every room the socket was
// in — a no-op for any roomId that isn't a currently-active GroupCall this
// user is in, exactly like endVoiceSessionIfEmpty's own contract for the
// equivalent voice-channel sweep. Removal waits out a grace window and only
// happens if no socket of this user is back in the call room by then.
export async function leaveGroupCallOnDisconnect(
  io: Server,
  userId: string,
  roomId: string,
): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(roomId)) return;
  try {
    const inCall = await GroupCall.exists({ _id: roomId, status: "active", joinedParticipants: userId });
    if (!inCall) return;
    const key = `${roomId}:${userId}`;
    if (disconnectGraceTimers.has(key)) return;
    const timer = setTimeout(() => {
      disconnectGraceTimers.delete(key);
      void (async () => {
        if ((await userIdsInRoom(io, roomId)).has(userId)) return;
        await removeParticipant(io, roomId, userId);
      })().catch((err) => console.error("group-call disconnect teardown error:", err));
    }, GROUP_CALL_DISCONNECT_GRACE_MS);
    disconnectGraceTimers.set(key, timer);
  } catch (err) {
    console.error("leaveGroupCallOnDisconnect error:", err);
  }
}

/**
 * group-call:rejoin — sent by a client that is still in an active group call
 * when its socket reconnects. The new socket is in none of the old one's
 * rooms, so until this runs the relay drops all of its signaling and nobody
 * can renegotiate with it. Puts the socket back in the call room, restores
 * the participant if the grace window already removed them, and re-announces
 * them: `resume: true` (they were never removed) lets every peer keep a
 * connection that is still healthy; `resume: false` (they were, and every
 * peer already closed its connection to them) makes every peer offer afresh.
 * Returns the groupCallId on success so server.ts can track the room for the
 * disconnect sweep.
 */
export async function rejoinGroupCall(
  io: Server,
  socket: Socket,
  userId: string,
  data: { groupCallId?: string },
  ack?: CallAck,
): Promise<string | null> {
  const groupCallId = data?.groupCallId;
  if (!groupCallId || !mongoose.Types.ObjectId.isValid(groupCallId)) {
    ack?.({ ok: false, ended: true });
    return null;
  }
  try {
    const call = await GroupCall.findOne({ _id: groupCallId, status: "active" }).read("primary");
    const group = call ? await Group.findById(call.groupId).select("participants isDisabled").lean() : null;
    const isMember = !!group?.participants?.some((p: any) => p.toString() === userId);
    if (!call || !group || group.isDisabled || !isMember) {
      ack?.({ ok: false, ended: true });
      return null;
    }
    const wasRemoved = !call.joinedParticipants.some((p) => p.toString() === userId);
    if (wasRemoved) {
      const res = await GroupCall.updateOne(
        { _id: groupCallId, status: "active" },
        { $addToSet: { joinedParticipants: new mongoose.Types.ObjectId(userId) } },
      );
      if (res.matchedCount === 0) {
        ack?.({ ok: false, ended: true });
        return null;
      }
    }
    await joinGroupRoom(socket, groupCallId);
    cancelDisconnectGrace(groupCallId, userId);
    await redis.del(absentKey(groupCallId, userId)).catch(() => {});
    if (!isGroupCallMember(socket, groupCallId)) {
      ack?.({ ok: false });
      return null;
    }
    io.to(groupCallId).emit("webrtc:user-joined", { userId, resume: !wasRemoved });
    ack?.({ ok: true });
    return groupCallId;
  } catch (err) {
    console.error("rejoinGroupCall error:", err);
    ack?.({ ok: false });
    return null;
  }
}

// ── Ghost-participant reaper ───────────────────────────────────────────────
// Disconnect grace timers live in one process's memory; a restart drops them
// and leaves participants listed in a call they are no longer in. Those
// ghosts keep the call "active" forever (it only ends once the list is
// empty), so the group's call banner never clears and every later
// group-call:start lands in a call nobody is in. Same contract as the DM
// reaper: status-filtered and idempotent, safe on every instance at once.
const GROUP_REAPER_INTERVAL_MS = 30_000;
let groupReaperTimer: ReturnType<typeof setInterval> | null = null;

export async function reapGhostGroupCallParticipants(io: Server): Promise<void> {
  const calls = await GroupCall.find({ status: "active" })
    .select("_id joinedParticipants startedAt")
    .limit(500)
    .lean();
  for (const call of calls) {
    const groupCallId = call._id.toString();
    const silent = isLongDead(call);
    if (call.joinedParticipants.length === 0) {
      await endGroupCallNow(io, groupCallId, { silent });
      continue;
    }
    const present = await userIdsInRoom(io, groupCallId);
    for (const p of call.joinedParticipants) {
      const participantId = p.toString();
      const absent = !present.has(participantId);
      if ((await emptySince(absentKey(groupCallId, participantId), absent, GHOST_PARTICIPANT_GRACE_MS)) !== null) {
        console.log(`[groupCall] removing ghost participant ${participantId} from call ${groupCallId}`);
        await removeParticipant(io, groupCallId, participantId, { silent });
      }
    }
  }
}

export function startGroupCallReaper(io: Server): void {
  if (groupReaperTimer) return;
  groupReaperTimer = setInterval(() => {
    reapGhostGroupCallParticipants(io).catch((err) => console.error("group call reaper error:", err));
  }, GROUP_REAPER_INTERVAL_MS);
  groupReaperTimer.unref?.();
}

export async function getActiveGroupCall(groupId: string): Promise<{
  groupCallId: string;
  type: "voice" | "video";
  participantIds: string[];
} | null> {
  if (!mongoose.Types.ObjectId.isValid(groupId)) return null;
  const call = await GroupCall.findOne({ groupId, status: "active" }).lean();
  if (!call) return null;
  return {
    groupCallId: call._id.toString(),
    type: call.type,
    participantIds: call.joinedParticipants.map((p) => p.toString()),
  };
}
