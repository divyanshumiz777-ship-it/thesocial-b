import "dotenv/config";
import SupportTicket from "./models/SupportTicket.ts";
import UserReport from "./models/UserReport.ts";
import { deliverPendingOnConnect } from "./lib/dmDelivery.ts";
import { isSessionAccountActive } from "./lib/accountStatus.ts";
import mongoose from "mongoose";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { Server as SocketIOServer } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import Redis from "ioredis";
import jwt from "jsonwebtoken";
const { verify } = jwt;
import { connectDB } from "./config/db.ts";
import { setIoInstance } from "./config/socket.ts";
import { getAllowedOrigins } from "./lib/corsOrigins.ts";
import app from "./app.ts";
import User from "./models/User.ts";
import Message from "./models/Message.ts";
import VoiceSession from "./models/VoiceSession.ts";
import { canReadChannel, canJoinDmRoom } from "./lib/roomAccess.ts";
import VoiceSessionTranscript from "./models/VoiceSessionTranscript.ts";
import Channel from "./models/Channel.ts";
import DiscordServer from "./models/DiscordServer.ts";
import ServerMember from "./models/ServerMember.ts";
import {
  createNotification,
  sendNotificationViaSocket,
} from "./controllers/notificationController.ts";
import {
  forwardSummarizeVoiceSession,
  forwardTranscribeAudio,
  isChatServiceEnabled,
  warmChatService,
} from "./lib/chatServiceClient.ts";
import {
  inviteCall as inviteDMCall,
  acceptCall as acceptDMCall,
  rejectCall as rejectDMCall,
  cancelCall as cancelDMCall,
  endCall as endDMCall,
  mediaReady as mediaReadyDMCall,
  syncCall as syncDMCall,
  endDMCallsOnDisconnect,
  startDMCallReaper,
  userIdsInRoom,
  type CallAck,
} from "./lib/dmCallService.ts";
import {
  startOrJoinGroupCall,
  leaveGroupCall as leaveGroupCallService,
  leaveGroupCallOnDisconnect,
  groupCallMediaReady,
  rejoinGroupCall,
  startGroupCallReaper,
} from "./lib/groupCallService.ts";
import { isAdminEmail } from "./lib/admin.ts";
import { startCrushRevealScheduler } from "./lib/crush/crushReveal.ts";
import { registerOpenChatHandlers } from "./lib/openChat/openChatSocket.ts";
import {
  getRequestMetricsWindow,
  checkMongoHealth,
  checkRedisHealth,
  getConnectedSocketCount,
} from "./lib/systemHealth.ts";

/**
 * server.ts — production-grade server bootstrap.
 *
 * Fixes vs original:
 *
 * 1. FRIEND-EVENT MISMATCH: The frontend useFriendSocket listens to
 *    snake_case events emitted by the backend REST controllers
 *    (friend_request_received, friend_request_accepted, friend_request_rejected,
 *    friend_removed). The socket server was relaying client-emitted events
 *    under DIFFERENT names (friend:request-received, friend:added, etc.) that
 *    NO backend controller emits. Both paths now co-exist: REST controllers
 *    still emit directly to user rooms; client-side relay events are forwarded
 *    under the same names the REST layer uses so the frontend only needs to
 *    listen to one set.
 *
 * 2. PRESENCE COUNTER RACE: onlineUsers counted per-socket but emitted
 *    presence:update online=false when count reached 0. With multiple tabs,
 *    closing one tab incorrectly set the user offline. Count is now per-userId
 *    and presence:update offline is only emitted when ALL sockets for that
 *    user disconnect.
 *
 * 3. TYPING INDICATOR PAYLOAD: socket server re-emitted typing:start back to
 *    ALL clients in the room including the sender. Now excludes the sender via
 *    socket.to() instead of ioInstance.to().
 *
 * 4. SOCKET RATE LIMIT SCOPE: socketRateLimit object was scoped per-connection
 *    inside the connection handler — correct, but the checkSocketRate key used
 *    userId which could be undefined early in the connection lifecycle. Now
 *    falls back to socket.id so it's always set.
 *
 * 5. MISSING ROOM CLEANUP: joinedRooms.add(userId) in join-server wasn't
 *    calling emitRoomCounts for the userId room. Minor — now consistent.
 *
 * 6. CACHE-MIDDLEWARE SKIP: cacheMiddleware applies to all GETs but
 *    get-messages has no auth → all users share anonymous cache key → message
 *    privacy issue. Fixed in app.ts by skipping the cache for that route.
 *
 * 7. ERROR HANDLING: unhandled promise rejections from socket handlers can
 *    crash the process. Each socket handler is wrapped in try/catch.
 *
 * 8. PRESENCE GRACE PERIOD (P0 realtime fix): markOffline used to broadcast
 *    presence:update{online:false} synchronously and unconditionally on
 *    every disconnect, with zero debounce — any transient disconnect
 *    (network blip, or a client-side reconnect racing its own new
 *    connection ahead of the old one's disconnect event) produced a real,
 *    wire-visible false "offline" broadcast to every client. Offline is now
 *    only broadcast after a grace period with no reconnect, and is cancelled
 *    if any new socket for that user connects first. lastSeen is persisted
 *    to Mongo only once the grace period actually elapses.
 *
 * 9. REDIS ADAPTER ERROR HANDLING: pubClient/subClient had no 'error'
 *    listener, unlike lib/redis.ts's own client — an EventEmitter that
 *    emits 'error' with zero listeners throws synchronously. Guarded now.
 */

async function startServer() {
  try {
    // FAIL FAST: both REST auth (authMiddleware.ts) and the Socket.IO
    // handshake guard below verify against this same secret. Without this
    // check, a missing JWT_SECRET in a given environment doesn't fail
    // loudly at startup — it just makes every request and every socket
    // handshake mysteriously return "Unauthorized" forever, which is a much
    // harder production symptom to trace back to its actual cause.
    if (!process.env.JWT_SECRET) {
      console.error(
        "FATAL: JWT_SECRET is not set. Refusing to start — REST auth and " +
          "Socket.IO auth both depend on this secret being present.",
      );
      process.exit(1);
    }

    await connectDB();
    console.log("✅ Database connected");

    const PORT = Number(process.env.PORT) || 8000;

    const httpServerInstance = serve({
      fetch: app.fetch,
      port: PORT,
    }) as ServerType;

    // Shared with the REST layer's CORS config (app.ts) — see
    // lib/corsOrigins.ts. Previously this layer had its own copy that (a)
    // fell back to "*" instead of a concrete origin when FRONTEND_URL was
    // unset — an invalid combination with credentials:true — and (b) passed
    // a multi-origin FRONTEND_URL through unsplit as a single literal
    // string, silently breaking WebSocket CORS the moment a second origin
    // was configured even though REST kept working fine.
    const allowedOrigins = getAllowedOrigins();

    const io = new SocketIOServer(httpServerInstance as any, {
      cors: {
        origin: allowedOrigins,
        methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
        credentials: true,
      },
      // Prefer WebSocket immediately instead of Engine.IO's default
      // "polling first, then upgrade" sequence. Long-polling's handshake is
      // stateful and pinned to whichever backend instance served the first
      // request — behind a load balancer with no sticky sessions, a
      // polling-mode client can get its subsequent poll routed to a
      // DIFFERENT instance and fail in a way that looks exactly like
      // "connects, then immediately disconnects, reconnect loop." Going
      // straight to WebSocket sidesteps that whole failure class. Polling
      // remains listed as a fallback for the rare client/proxy that
      // genuinely can't do WebSocket.
      transports: ["websocket", "polling"],
      // Tune for production
      pingTimeout: 30_000,
      pingInterval: 25_000,
      connectTimeout: 20_000,
    });

    // ── Socket.IO Redis adapter (horizontal scaling) ──────────────────────────
    if (process.env.REDIS_URL) {
      const pubClient = new Redis(process.env.REDIS_URL);
      const subClient = pubClient.duplicate();
      pubClient.on("error", (err) =>
        console.error("Redis adapter pubClient error:", err),
      );
      subClient.on("error", (err) =>
        console.error("Redis adapter subClient error:", err),
      );
      io.adapter(createAdapter(pubClient, subClient));
      console.log(
        "✅ Socket.IO Redis adapter attached — cross-instance broadcast is active.",
      );
    } else {
      // Loud on purpose: with this unset, the app still starts and looks
      // healthy on a single instance, but the moment this backend runs as
      // more than one instance, events emitted on instance A silently never
      // reach sockets connected to instance B — no error, no crash, just
      // missing realtime delivery for whichever users land on the "other"
      // instance. That failure mode is otherwise nearly impossible to spot
      // from logs alone.
      console.warn(
        "⚠️  REDIS_URL is not set — the Socket.IO Redis adapter is NOT " +
          "attached. Safe for a single backend instance; if this service " +
          "ever runs as 2+ instances, cross-instance realtime broadcast " +
          "will silently fail for users split across instances.",
      );
    }

    setIoInstance(io);

    // Settle DM/group calls whose in-memory ring/grace timers died with a
    // previous process (deploy, crash) — otherwise they read as "busy" /
    // "call in progress" forever. See each service's reaper comment.
    startDMCallReaper(io);
    startGroupCallReaper(io);
    // Crush Match reveal sweep (lib/crush/crushReveal.ts) — idempotent.
    startCrushRevealScheduler(() => io);

    // ── Socket.IO authentication middleware ───────────────────────────────────
    // Rejections are now logged server-side (they previously were not) —
    // this is the only place that can tell you WHY a given handshake was
    // refused (no token vs. expired vs. bad signature), which matters
    // because a JWT_SECRET mismatch between the frontend (which mints the
    // token) and this backend would otherwise look identical to a client
    // simply not sending one.

    io.use((socket, next) => {
      const token = socket.handshake.auth?.token as string | undefined;
      if (!token) {
        console.warn(`Socket ${socket.id} rejected: no auth token in handshake.`);
        return next(new Error("Unauthorized"));
      }
      verify(token, process.env.JWT_SECRET as string, (err: any, decoded: any) => {
        // Single-purpose tokens (2FA challenge, native handoff) share the
        // secret but are not sessions — see authMiddleware.ts.
        if (!err && decoded && (decoded.purpose !== undefined || typeof decoded.id !== "string")) {
          console.warn(`Socket ${socket.id} rejected: non-session token`);
          return next(new Error("Unauthorized"));
        }
        if (err || !decoded) {
          console.warn(
            `Socket ${socket.id} rejected: ${err?.name || "invalid token"}` +
              (err?.message ? ` — ${err.message}` : ""),
          );
          return next(new Error("Unauthorized"));
        }
        // Same account-status gate as authMiddleware: a deactivated or
        // deleted account's leftover sessions must not open sockets.
        isSessionAccountActive(decoded.id).then((active) => {
          if (!active) {
            console.warn(`Socket ${socket.id} rejected: account not active`);
            return next(new Error("Unauthorized"));
          }
          socket.data.userId = decoded.id;
          socket.data.email = decoded.email;
          next();
        });
      });
    });

    // ── Shared state ─────────────────────────────────────────────────────────

    type PresenceStatus = "online" | "idle" | "dnd";

    interface PresenceEntry {
      /** number of connected sockets for this user (multi-tab/device support) */
      count: number;
      status: PresenceStatus;
      /** pending "broadcast offline" timer, cancelled on reconnect within the grace period */
      offlineTimer: ReturnType<typeof setTimeout> | null;
    }

    /** userId → presence entry. Never marks offline immediately — see markOffline. */
    const onlineUsers = new Map<string, PresenceEntry>();

    /** sessionId → set of userIds who have explicitly told the server they
     * consent to transcription for that voice session. In-memory, matching
     * onlineUsers/joinedRooms — a live call's consent state doesn't need to
     * survive a server restart any more than its room membership does.
     * Server-enforced (not just the client-side gate on whether speech
     * recognition runs at all) because a modified client could otherwise
     * emit voice:caption regardless of what its own UI shows. */
    const voiceConsent = new Map<string, Set<string>>();

    /** sessionId → the voice channel it belongs to, recorded when a
     * participant consents (see voice:consent). Lets the caption handlers
     * reject a session id paired with some other channel's room. */
    const voiceSessionChannels = new Map<string, string>();
    const MAX_AUDIO_CHUNK_BASE64 = 1_500_000; // ~1.1MB of audio, far above a 4s chunk
    const MIN_AUDIO_CHUNK_INTERVAL_MS = 1_000;

    /** How long to wait after a user's last socket disconnects before
     * broadcasting them offline. Covers transient network drops, page
     * refreshes, and (now largely eliminated, but kept as defense in depth)
     * a client-side reconnect whose new "connect" hasn't landed yet when the
     * old socket's "disconnect" is processed.
     *
     * Was 45s (see realtime-architecture-p0 memory) — sized to survive a now
     * root-cause-fixed bug that reconnected the socket on every session
     * check. An explicit sign-out (user:logout) and a tab/browser close
     * (the pagehide → /api/v1/presence/offline → forced disconnect path,
     * reported as reason "server namespace disconnect") both already skip
     * this window entirely via markOffline's `immediate` flag — this value
     * now only matters for a genuine unannounced drop (refresh, brief
     * network blip, or a hard crash pagehide never got to fire for), so it
     * no longer needs to be nearly a minute long.
     */
    const OFFLINE_GRACE_MS = 8_000;

    /** `${roomId}-${userId}` → timeout handle for auto-stop-typing */
    const typingTimeouts = new Map<string, ReturnType<typeof setTimeout>>();

    // ── Helpers ───────────────────────────────────────────────────────────────

    const emitRoomCounts = (roomId: string) => {
      const count = io.sockets.adapter.rooms.get(roomId)?.size ?? 0;
      io.to(roomId).emit("server:member-count", { serverId: roomId, count });
      io.to(roomId).emit("channel:member-count", { channelId: roomId, count });
    };

    // Multi-tab guard for the disconnect sweep below: ONE socket dropping does
    // not mean the USER left the call — they may have the same voice channel
    // open in another tab or on another device. Same local-adapter caveat as
    // endVoiceSessionIfEmpty's room-size check.
    const userHasSocketInRoom = (userId: string, roomId: string): boolean => {
      const room = io.sockets.adapter.rooms.get(roomId);
      if (!room) return false;
      for (const sid of room) {
        if (io.sockets.sockets.get(sid)?.data?.userId === userId) return true;
      }
      return false;
    };

    // A voice participant whose socket dropped gets this long to come back
    // (webrtc:join with resume) before everyone else is told they left.
    // Broadcasting webrtc:user-left immediately made every peer tear down
    // its connection to them on any network blip — Socket.IO notices the old
    // socket is gone BEFORE the client reconnects — so a two-second hiccup
    // cut that user out of the call for everyone, permanently, while their
    // own screen still showed them connected.
    const VOICE_LEAVE_GRACE_MS = 10_000;
    /** `${userId}:${channelId}` → pending webrtc:user-left broadcast */
    const voiceLeaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const cancelVoiceLeave = (userId: string, channelId: string) => {
      const key = `${userId}:${channelId}`;
      const timer = voiceLeaveTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        voiceLeaveTimers.delete(key);
      }
    };
    const scheduleVoiceLeave = (userId: string, channelId: string) => {
      const key = `${userId}:${channelId}`;
      if (voiceLeaveTimers.has(key)) return;
      voiceLeaveTimers.set(
        key,
        setTimeout(() => {
          voiceLeaveTimers.delete(key);
          void (async () => {
            // Cluster-wide: the reconnect may have landed on another instance.
            if ((await userIdsInRoom(io, channelId)).has(userId)) return;
            io.to(channelId).emit("webrtc:user-left", { userId });
            await endVoiceSessionIfEmpty(channelId);
          })().catch((err) => console.error("voice leave grace error:", err));
        }, VOICE_LEAVE_GRACE_MS),
      );
    };

    // ── Voice session lifecycle ─────────────────────────────────────────────
    // Any server member (owner, admin, mod, or plain member) may join a
    // voice channel's call — this is a participation check, not a structural
    // change, so it deliberately matches voiceSessionController.ts's lax
    // "any role" read-access rule rather than createChannel/updateChannel's
    // admin/mod-only gate.
    const canJoinVoiceChannel = async (
      channelId: string,
      userId: string,
    ): Promise<{ allowed: boolean; transcriptionEnabled: boolean }> => {
      const denied = { allowed: false, transcriptionEnabled: false };
      try {
        // The channel lookup must run first — its result (the server id) is
        // what the other two checks need. Those two, though, don't depend on
        // EACH OTHER, only on channel.server already being known, so they run
        // concurrently rather than as two sequential awaits. This does mean
        // the owner-short-circuit below now always pays for the membership
        // query too — but concurrently with the server lookup, so it costs
        // no added wall-clock time, just a bit of harmless extra DB load; an
        // explicitly accepted tradeoff for not special-casing the query away.
        // The membership query's own promise is caught independently (never
        // left to reject the shared Promise.all) — before this pass, the
        // owner short-circuited BEFORE ServerMember.exists ever ran, so a
        // transient failure there could never affect the owner; parallelizing
        // the two must not silently take that immunity away by letting a
        // ServerMember error fail the whole lookup and deny the owner too.
        const channel = await Channel.findById(channelId)
          .select("server transcriptionEnabled")
          .lean();
        if (!channel) return denied;
        const [server, isMember] = await Promise.all([
          DiscordServer.findById(channel.server).select("owner").lean(),
          // A ban keeps the ServerMember row (banned.isBanned) — a plain
          // exists() let banned members keep joining voice.
          ServerMember.exists({
            server: channel.server,
            user: userId,
            "banned.isBanned": { $ne: true },
          }).catch(() => null),
        ]);
        if (!server) return denied;
        const transcriptionEnabled = !!channel.transcriptionEnabled;
        const allowed = server.owner.toString() === userId || !!isMember;
        return { allowed, transcriptionEnabled };
      } catch (err) {
        console.error("canJoinVoiceChannel error:", err);
        return denied;
      }
    };

    // Cheap in-memory room-size check first (this runs on every disconnect
    // for every room the socket was in, most of which aren't voice channels
    // at all) — only falls through to a DB query on the rare "room just
    // became empty" transition, and even then a non-voice roomId simply
    // finds nothing.
    const startOrJoinVoiceSession = async (
      channelId: string,
      userId: string,
    ): Promise<string | null> => {
      try {
        const roomSize = io.sockets.adapter.rooms.get(channelId)?.size ?? 0;
        if (roomSize <= 1) {
          const existing = await VoiceSession.findOne({
            channel: channelId,
            status: "active",
          });
          if (existing) {
            await VoiceSession.updateOne(
              { _id: existing._id },
              { $addToSet: { participants: userId } },
            );
            return existing._id.toString();
          }
          const channel = await Channel.findById(channelId).lean();
          if (!channel) return null;
          const created = await VoiceSession.create({
            channel: channelId,
            server: channel.server,
            participants: [userId],
            startedAt: new Date(),
            status: "active",
          });
          io.to(channelId).emit("voice:session-started", {
            channelId,
            sessionId: created._id.toString(),
            participantIds: [userId],
          });
          return created._id.toString();
        } else {
          const updated = await VoiceSession.findOneAndUpdate(
            { channel: channelId, status: "active" },
            { $addToSet: { participants: userId } },
            { new: true },
          );
          return updated?._id.toString() ?? null;
        }
      } catch (err) {
        console.error("startOrJoinVoiceSession error:", err);
        return null;
      }
    };

    const endVoiceSessionIfEmpty = async (channelId: string) => {
      // Not every joined room is a Channel — "global" (useProfileUpdates.ts's
      // profile-update broadcast room) and others aren't ObjectIds at all.
      // The comment at this function's call site assumed Mongoose would
      // just match nothing for a non-voice room, but a non-ObjectId-shaped
      // string fails to CAST before the query ever runs, throwing instead
      // of no-opping — this guard restores the intended "no-op for
      // anything that isn't a real channel" behavior.
      if (!mongoose.Types.ObjectId.isValid(channelId)) return;
      try {
        const roomSize = io.sockets.adapter.rooms.get(channelId)?.size ?? 0;
        if (roomSize > 0) return;
        const session = await VoiceSession.findOneAndUpdate(
          { channel: channelId, status: "active" },
          { status: "ended", endedAt: new Date() },
          { new: true },
        );
        if (session) {
          voiceConsent.delete(session._id.toString());
          voiceSessionChannels.delete(session._id.toString());
          io.to(channelId).emit("voice:session-ended", {
            channelId,
            sessionId: session._id.toString(),
          });
          // Fire-and-forget: summarization can take several seconds (LLM
          // call + RAG embed/upsert) and must not delay whoever triggered
          // this (a leave/disconnect handler). Failures are handled and
          // logged entirely inside summarizeVoiceSession itself.
          void summarizeVoiceSession(session._id.toString());
        }
      } catch (err) {
        console.error("endVoiceSessionIfEmpty error:", err);
      }
    };

    // ── Voice session summarization (Phase C) ───────────────────────────────
    // Triggered once a session ends (above). Skips entirely — leaving the
    // session at status "ended" — when there's no transcript at all
    // (transcription was never enabled for the channel, no participant's
    // browser supported/consented to it, or nobody spoke): summarizing
    // nothing would either error or produce a hallucinated-sounding response
    // from an empty prompt, neither of which is useful.
    const summarizeVoiceSession = async (sessionId: string) => {
      if (!isChatServiceEnabled()) return;

      try {
        const transcript = await VoiceSessionTranscript.findOne({
          session: sessionId,
        }).lean();
        if (!transcript || transcript.segments.length === 0) return;

        const session = await VoiceSession.findById(sessionId).lean();
        if (!session) return;

        const [channel, server] = await Promise.all([
          Channel.findById(session.channel).lean(),
          DiscordServer.findById(session.server).lean(),
        ]);
        if (!channel || !server) return;

        await VoiceSession.updateOne(
          { _id: sessionId },
          { status: "processing" },
        );

        const speakerIds = Array.from(
          new Set(transcript.segments.map((s) => s.speaker.toString())),
        );
        const users = await User.find({ _id: { $in: speakerIds } })
          .select("name")
          .lean();
        const nameById = new Map(
          users.map((u) => [u._id.toString(), u.name || "Someone"]),
        );

        const isPublic = server.visibility === "public";
        const allowedUserIds = isPublic
          ? []
          : server.members.map((m) => m.user.toString());

        const result = await forwardSummarizeVoiceSession({
          session_id: sessionId,
          channel_id: channel._id.toString(),
          server_id: server._id.toString(),
          channel_name: channel.name,
          server_name: server.name,
          visibility: isPublic ? "public" : "private",
          allowed_user_ids: allowedUserIds,
          participants: [...nameById.values()],
          segments: transcript.segments.map((s) => ({
            sender: nameById.get(s.speaker.toString()) ?? "Someone",
            text: s.text,
          })),
        });

        if (!result) {
          await VoiceSession.updateOne(
            { _id: sessionId },
            { status: "failed" },
          );
          return;
        }

        await VoiceSession.updateOne(
          { _id: sessionId },
          {
            status: "summarized",
            summary: result.summary,
            keyPoints: result.keyPoints,
            actionItems: result.actionItems,
          },
        );

        io.to(session.channel.toString()).emit("voice:summary-ready", {
          channelId: session.channel.toString(),
          sessionId,
          summaryPreview: result.summary.slice(0, 140),
        });

        const recipientIds = session.participants.map((p) => p.toString());
        await Promise.all(
          recipientIds.map(async (recipientId) => {
            const notification = await createNotification({
              recipient: recipientId,
              type: "voice_session_summary",
              title: `Voice session summary ready — #${channel.name}`,
              message: result.summary.slice(0, 140),
              metadata: {
                serverId: server._id.toString(),
                serverName: server.name,
                channelId: channel._id.toString(),
                channelName: channel.name,
                sessionId,
              },
            });
            if (notification) {
              sendNotificationViaSocket(io, recipientId, notification);
            }
          }),
        );
      } catch (err) {
        console.error("summarizeVoiceSession error:", err);
        try {
          await VoiceSession.updateOne(
            { _id: sessionId },
            { status: "failed" },
          );
        } catch {
          /* non-fatal */
        }
      }
    };

    const markOnline = (userId: string) => {
      const entry = onlineUsers.get(userId);
      if (entry) {
        // Another tab/device for the same user, or a reconnect that beat
        // the grace-period timer — cancel any pending offline broadcast.
        if (entry.offlineTimer) {
          clearTimeout(entry.offlineTimer);
          entry.offlineTimer = null;
        }
        entry.count += 1;
        return;
      }
      onlineUsers.set(userId, { count: 1, status: "online", offlineTimer: null });
      io.emit("presence:update", {
        userId,
        online: true,
        status: "online",
        ts: Date.now(),
      });
    };

    const finalizeOffline = async (userId: string) => {
      onlineUsers.delete(userId);
      const lastSeen = new Date();
      // No lastSeen here: this goes to EVERY connected client, so it can't
      // honour the user's "who can see my last seen" choice. Clients ask
      // POST /presence/last-seen, which does (lib/lastSeenPrivacy.ts).
      io.emit("presence:update", {
        userId,
        online: false,
        ts: lastSeen.getTime(),
      });
      try {
        // lastDisconnectedAt is distinct from lastSeen: lastSeen is also
        // bumped by a 15-minute heartbeat while a user stays actively
        // online (AuthProvider.tsx's updateLastSeen), so it can't answer
        // "how long has this user genuinely been away" — it's only ever
        // "recent" for an active session. This field only ever changes
        // here, at a real last-socket-disconnect, making it the clean
        // away-duration signal the Catch Me Up digest's eligibility check
        // needs.
        // updateOne: the result was never read, and findByIdAndUpdate
        // shipped back (and hydrated) the user's entire document.
        await User.updateOne(
          { _id: userId },
          { $set: { lastSeen, lastDisconnectedAt: lastSeen } },
        );
      } catch (err) {
        console.error("Failed to persist lastSeen on offline:", err);
      }
    };

    // `immediate` skips the grace period entirely — used for an explicit
    // client-signaled logout, where there's no ambiguity to wait out (unlike
    // a bare socket disconnect, which could just as easily be a refresh or a
    // brief network drop). Without this, a user logging out and straight
    // into a different account would still show green ("online") to
    // everyone else for the full OFFLINE_GRACE_MS.
    const markOffline = (userId: string, opts: { immediate?: boolean } = {}) => {
      const entry = onlineUsers.get(userId);
      if (!entry) return;
      entry.count = Math.max(0, entry.count - 1);
      if (entry.count > 0) return;

      if (entry.offlineTimer) clearTimeout(entry.offlineTimer);

      if (opts.immediate) {
        entry.offlineTimer = null;
        void finalizeOffline(userId);
        return;
      }

      // Last known socket for this user just disconnected. Don't broadcast
      // offline yet — give them OFFLINE_GRACE_MS to reconnect (refresh,
      // brief network drop) before treating this as a genuine transition.
      entry.offlineTimer = setTimeout(() => finalizeOffline(userId), OFFLINE_GRACE_MS);
    };

    // ── Admin dashboard live metrics ─────────────────────────────────────────
    // Pushed on an interval rather than computed per-request — the admin
    // dashboard's REST snapshot (getAdminStats) already covers the slow-
    // moving aggregate totals (all-time users/servers/messages/etc.) on a
    // 60s SWR poll; this covers the genuinely LIVE numbers a poll can't
    // represent well (who's online right now, live calls in progress) on a
    // much tighter cadence. Gated on the "admin-live" room actually having a
    // member so an idle/closed dashboard costs zero DB queries.
    const ADMIN_LIVE_STATS_INTERVAL_MS = 5_000;
    let queueSample: { pendingReports: number; activeTickets: number; suggestions: number; sampledAt: number } | undefined;
    let sampling = false;
    setInterval(async () => {
      const room = io.sockets.adapter.rooms.get("admin-live");
      if (!room || room.size === 0 || sampling) return;
      sampling = true;
      try {
        if (!queueSample || Date.now() - queueSample.sampledAt >= 30_000) {
          const active = { status: { $in: ["open", "in_progress"] } };
          const [pendingReports, activeTickets, suggestions] = await Promise.all([
            UserReport.countDocuments({ status: "pending" }).maxTimeMS(2000),
            SupportTicket.countDocuments(active).maxTimeMS(2000),
            SupportTicket.countDocuments({ ...active, category: "feature_request" }).maxTimeMS(2000),
          ]).catch(() => []);
          queueSample = pendingReports === undefined ? undefined :
            { pendingReports, activeTickets, suggestions, sampledAt: Date.now() };
        }
        const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);

        const [
          activeVoiceSessions,
          messagesLast5Min,
          newUsersToday,
          requestMetrics,
          mongoHealth,
          redisHealth,
          connectedSockets,
        ] = await Promise.all([
          VoiceSession.countDocuments({ status: "active" }),
          Message.countDocuments({ createdAt: { $gte: fiveMinAgo } }),
          User.countDocuments({ createdAt: { $gte: startOfToday } }),
          getRequestMetricsWindow(1),
          checkMongoHealth(),
          checkRedisHealth(),
          getConnectedSocketCount(io),
        ]);

        io.to("admin-live").emit("admin:live-stats", {
          ...queueSample,
          onlineUsers: onlineUsers.size,
          activeVoiceSessions,
          messagesLast5Min,
          newUsersToday,
          connectedSockets,
          requestsLastMinute: requestMetrics.total,
          errorsLastMinute: requestMetrics.errorCount,
          avgLatencyMsLastMinute: requestMetrics.avgLatencyMs,
          mongoHealthy: mongoHealth.healthy,
          redisHealthy: redisHealth.healthy,
          ts: Date.now(),
        });
      } catch (err) {
        console.error("admin live-stats interval error:", err);
      } finally {
        sampling = false;
      }
    }, ADMIN_LIVE_STATS_INTERVAL_MS);

    // ── Connection handler ────────────────────────────────────────────────────

    io.on("connection", (socket) => {
      // Socket.IO runs listeners inside process.nextTick, so a handler that
      // throws synchronously (e.g. destructuring a missing payload — one
      // `socket.emit("voice:consent-revoke")` did exactly that) became an
      // uncaughtException, and the handler below exits the process: any
      // signed-in user could take the whole backend down with one emit.
      // Every listener registered on this socket is wrapped so a sync throw
      // or async rejection is logged and contained. Safe because nothing in
      // this file removes socket listeners (no off/removeListener).
      const rawOn = socket.on.bind(socket);
      socket.on = ((event: string, listener: (...args: unknown[]) => unknown) =>
        rawOn(event, (...args: unknown[]) => {
          try {
            const result = listener(...args);
            if (result && typeof (result as Promise<unknown>).catch === "function") {
              (result as Promise<unknown>).catch((err) =>
                console.error(`[socket] "${event}" handler failed:`, err),
              );
            }
          } catch (err) {
            console.error(`[socket] "${event}" handler threw:`, err);
          }
        })) as typeof socket.on;

      let connectedUserId: string = socket.data.userId as string;
      const joinedRooms = new Set<string>();
      // Rooms this socket actually entered as a VOICE participant via
      // webrtc:join — a strict subset of joinedRooms, which also holds server,
      // conversation, reel and plain text-channel rooms. The disconnect sweep
      // needs the narrow set so that a second tab merely VIEWING the channel
      // can never evict a live participant from the call.
      const voiceRooms = new Set<string>();
      /** voice:audio-chunk throttle (per socket). */
      let lastAudioChunkAt = 0;

      console.log(
        `Socket ${socket.id} connected (user ${connectedUserId}, ` +
          `transport=${socket.conn.transport.name})`,
      );
      // Diagnostic only — confirms whether a connection ever leaves
      // long-polling for a real WebSocket, without changing behavior.
      socket.conn.on("upgrade", (transport) => {
        console.log(`Socket ${socket.id} transport upgraded to ${transport.name}`);
      });

      // Join the user's personal room immediately — identity is JWT-verified
      socket.join(connectedUserId);
      joinedRooms.add(connectedUserId);
      markOnline(connectedUserId);
      // The app is connected, so everything sent to this user while they were
      // away has reached the device: senders' ticks go to grey double ticks
      // (throttled per user — see lib/dmDelivery.ts).
      void deliverPendingOnConnect(io, connectedUserId);

      // Per-socket rate limiter
      const rateMap: Record<string, { last: number; count: number }> = {};
      const WINDOW_MS = 10_000;
      const MAX_EVENTS = 20; // raised from 10 — typing events fire frequently

      function checkRate(event: string): boolean {
        const key = `${connectedUserId}:${event}`;
        const now = Date.now();
        const entry = rateMap[key] ?? { last: now, count: 0 };
        if (now - entry.last > WINDOW_MS) {
          entry.count = 0;
          entry.last = now;
        }
        entry.count++;
        rateMap[key] = entry;
        return entry.count <= MAX_EVENTS;
      }

      // Send current online snapshot to the newly connected client
      try {
        socket.emit("presence:snapshot", {
          onlineUserIds: Array.from(onlineUsers.keys()),
          statuses: Object.fromEntries(
            Array.from(onlineUsers.entries()).map(([uid, entry]) => [
              uid,
              entry.status,
            ]),
          ),
          ts: Date.now(),
        });
      } catch {
        /* non-fatal */
      }

      // ── App-level heartbeat ─────────────────────────────────────────────────
      //
      // Socket.IO's own ping/pong (pingInterval/pingTimeout above) already
      // detects dead transports. This exists as an explicit, app-level
      // liveness signal for future analytics/monitoring hooks and as a
      // second line of defense in environments where an intermediary proxy
      // interferes with WS-level control frames but passes data frames.
      socket.on("client:heartbeat", (_payload: unknown, ack?: (data: { ok: true }) => void) => {
        /* liveness signal only; no state to update today */
        // Optional ack — existing callers that don't pass a callback are
        // unaffected (ack is simply undefined for them). Added for mobile's
        // foreground reconnect check (socketManager.ts's handleAppStateChange),
        // which needs a fast, definitive "is this connection actually alive"
        // answer rather than trusting the client-side `connected` flag, which
        // can read stale/true for a connection Android silently killed while
        // backgrounded, well before socket.io's own ping-timeout notices.
        if (typeof ack === "function") ack({ ok: true });
      });

      // ── Self-reported presence status (online/idle/dnd) ─────────────────────
      //
      // Client-driven activity/visibility detection (SocketProvider) reports
      // "online"/"idle"; a manual "Do Not Disturb" toggle (not yet wired to
      // any UI) can report "dnd" through the same channel. This never
      // affects the online/offline connection-count bookkeeping above —
      // only the status shown alongside "online".
      socket.on(
        "presence:self-status",
        (data: { status: PresenceStatus }) => {
          try {
            const entry = onlineUsers.get(connectedUserId);
            if (!entry) return;
            if (!["online", "idle", "dnd"].includes(data?.status)) return;
            if (entry.status === data.status) return;
            // Each change is an io.emit to EVERY connected client — a client
            // toggling idle/online in a loop was an unthrottled broadcast.
            if (!checkRate("presence:self-status")) return;
            entry.status = data.status;
            io.emit("presence:update", {
              userId: connectedUserId,
              online: true,
              status: entry.status,
              ts: Date.now(),
            });
          } catch {
            /* non-fatal */
          }
        },
      );

      // ── Room joins ──────────────────────────────────────────────────────────

      socket.on("join-server", async (roomId: string) => {
        try {
          if (!roomId) return;
          // A private/invite-only server's real-time events (moderation
          // actions, membership changes, settings updates) must not reach a
          // socket that just requests the room by id — any connected client
          // used to be able to join any server's room and passively receive
          // those events. Public servers stay open to anyone (their info is
          // already visible via search/browse).
          //
          // The membership read runs alongside the server read (it was a
          // second serial round trip for every private-server open and
          // every reconnect re-join). It's only consulted when the server is
          // neither public nor owned — and a failure there denies, exactly as
          // it did when it ran on its own, without blocking a public join.
          const [server, membership] = await Promise.all([
            DiscordServer.findById(roomId).select("owner visibility").lean(),
            ServerMember.exists({ server: roomId, user: connectedUserId }).catch(
              () => null,
            ),
          ]);
          if (!server) return;
          const isAllowed =
            server.visibility === "public" ||
            server.owner?.toString() === connectedUserId ||
            !!membership;
          if (!isAllowed) {
            console.warn(
              `join-server denied: user ${connectedUserId} is not a member of server ${roomId}`,
            );
            return;
          }
          socket.join(roomId);
          joinedRooms.add(roomId);
          io.to(roomId).emit("user-connected", connectedUserId, Date.now());
          emitRoomCounts(roomId);
        } catch (err) {
          console.error("join-server error:", err);
        }
      });

      // Both joins used to accept any id from any signed-in socket, which
      // delivered a private channel's messages and live voice captions — or
      // someone else's DM edits and attachments — to whoever asked. See
      // lib/roomAccess.ts for the rules.
      socket.on("join-channel", async (channelId: string) => {
        try {
          if (!channelId) return;
          // useProfileUpdates' shared broadcast room — not a channel.
          if (channelId !== "global" && !(await canReadChannel(channelId, connectedUserId))) {
            console.warn(`join-channel denied: user ${connectedUserId} channel ${channelId}`);
            return;
          }
          socket.join(channelId);
          joinedRooms.add(channelId);
          emitRoomCounts(channelId);
        } catch (err) {
          console.error("join-channel error:", err);
        }
      });

      socket.on("join-dm", async (conversationId: string) => {
        try {
          if (!conversationId) return;
          if (!(await canJoinDmRoom(conversationId, connectedUserId))) {
            console.warn(`join-dm denied: user ${connectedUserId} room ${conversationId}`);
            return;
          }
          socket.join(conversationId);
          joinedRooms.add(conversationId);
        } catch (err) {
          console.error("join-dm error:", err);
        }
      });

      // ── Reel rooms — viewers join so like/comment counts broadcast in real-time
      socket.on("join-reel", (reelId: string) => {
        try {
          if (!reelId) return;
          socket.join(`reel:${reelId}`);
          joinedRooms.add(`reel:${reelId}`);
        } catch (err) {
          console.error("join-reel error:", err);
        }
      });

      socket.on("leave-reel", (reelId: string) => {
        try {
          if (!reelId) return;
          socket.leave(`reel:${reelId}`);
          joinedRooms.delete(`reel:${reelId}`);
        } catch {
          /* non-fatal */
        }
      });

      // ── Creator rooms — followers join so profile updates/new reels
      // broadcast live without a per-follower emit loop on the server side.
      socket.on("join-creator", (creatorId: string) => {
        try {
          if (!creatorId) return;
          socket.join(`creator:${creatorId}`);
          joinedRooms.add(`creator:${creatorId}`);
        } catch (err) {
          console.error("join-creator error:", err);
        }
      });

      socket.on("leave-creator", (creatorId: string) => {
        try {
          if (!creatorId) return;
          socket.leave(`creator:${creatorId}`);
          joinedRooms.delete(`creator:${creatorId}`);
        } catch {
          /* non-fatal */
        }
      });

      // ── Following-list rooms — mirrors creator:${id} but for the opposite
      // direction: someone watching userId's FOLLOWING list (not their
      // followers) joins here so it updates live when userId follows/unfollows.
      socket.on("join-following-list", (userId: string) => {
        try {
          if (!userId) return;
          socket.join(`following-list:${userId}`);
          joinedRooms.add(`following-list:${userId}`);
        } catch (err) {
          console.error("join-following-list error:", err);
        }
      });

      socket.on("leave-following-list", (userId: string) => {
        try {
          if (!userId) return;
          socket.leave(`following-list:${userId}`);
          joinedRooms.delete(`following-list:${userId}`);
        } catch {
          /* non-fatal */
        }
      });

      // ── Typing indicators ───────────────────────────────────────────────────

      // Typing relays: only into a room this socket actually joined (the
      // joins enforce membership), and always as the verified user — the
      // client-supplied userId used to let anyone show "X is typing" inside
      // any channel or DM by id.
      socket.on("typing", (channelId: string, _claimedUserId?: string) => {
        try {
          if (!checkRate("typing")) return;
          if (!channelId || !socket.rooms.has(channelId)) return;
          const userId = connectedUserId;
          const key = `${channelId}-${userId}`;
          clearTimeout(typingTimeouts.get(key));
          typingTimeouts.set(
            key,
            setTimeout(() => {
              socket.to(channelId).emit("stop-typing", userId);
              typingTimeouts.delete(key);
            }, 3000),
          );
          socket.to(channelId).emit("typing", userId); // FIX: to() not io.to()
        } catch {
          /* non-fatal */
        }
      });

      // The name shown in "<name> is typing" comes from the account, not the
      // client: mobile used to send the account's EMAIL as its name, and any
      // client could claim any name. Looked up once per connection.
      let typingDisplayName: Promise<string> | null = null;
      const getTypingDisplayName = () =>
        (typingDisplayName ??= User.findById(connectedUserId)
          .select("name")
          .lean()
          .then((u: { name?: string } | null) => u?.name?.trim() || "Someone")
          .catch(() => "Someone"));

      socket.on(
        "typing:start",
        async (data: { roomId: string; userId: string; userName?: string }) => {
          try {
            if (!checkRate("typing:start")) return;
            const { roomId } = data ?? ({} as typeof data);
            if (!roomId || !socket.rooms.has(roomId)) return;
            const userId = connectedUserId;
            const userName = await getTypingDisplayName();
            const key = `${roomId}-${userId}`;
            clearTimeout(typingTimeouts.get(key));
            typingTimeouts.set(
              key,
              setTimeout(() => {
                socket.to(roomId).emit("typing:stop", userId); // FIX: to() not io.to()
                typingTimeouts.delete(key);
              }, 3000),
            );
            // FIX: socket.to() excludes sender, preventing echo
            // roomId lets clients ignore typing from a room they're still
            // joined to but not looking at — rooms are kept after a chat is
            // closed, so "Bob is typing" in group G showed up in the header
            // of a DM with Alice.
            socket.to(roomId).emit("typing:start", {
              userId,
              userName,
              roomId,
              timestamp: Date.now(),
            });
          } catch {
            /* non-fatal */
          }
        },
      );

      socket.on("typing:stop", (data: { roomId: string; userId: string }) => {
        try {
          const { roomId } = data ?? ({} as typeof data);
          if (!roomId || !socket.rooms.has(roomId)) return;
          const userId = connectedUserId;
          const key = `${roomId}-${userId}`;
          clearTimeout(typingTimeouts.get(key));
          typingTimeouts.delete(key);
          socket.to(roomId).emit("typing:stop", userId); // FIX: to() not io.to()
        } catch {
          /* non-fatal */
        }
      });

      // ── Friend / status events ──────────────────────────────────────────────
      //
      // Deliberately NO client-emitted relays here. There used to be four
      // (friend:request-sent, friend:request-accepted, friend:removed,
      // user:status-changed) that re-broadcast whatever the client sent:
      // any socket could forge a friend request "from" anyone into any user's
      // room, or set ANY user's displayed status/custom-status text on every
      // connected client via io.emit. The REST controllers already emit the
      // canonical events with server-verified identities
      // (friendController: friend_request_received / _accepted / friend_removed;
      // featureController: user:status-updated), so the relays only ever
      // duplicated those. Old web clients still emit them; they're ignored.

      // NOTE: profile-change broadcasting is server-authoritative (see
      // lib/profileBroadcast.ts, called from updateProfile/editUser) — there
      // is deliberately no client-emitted "user:profile-updated" relay here.
      // A client-trusted relay would let any socket broadcast an arbitrary
      // userId/profilePic pair as a "profile-changed" event for someone else.

      // ── WebRTC signalling ───────────────────────────────────────────────────

      socket.on(
        "webrtc:join",
        // `userId` is deliberately NOT read from the client payload here —
        // every other handler in this file uses connectedUserId (the
        // JWT-verified identity from the handshake); trusting a
        // client-supplied userId would let a modified client impersonate
        // anyone in session participant tracking, notifications, and the
        // RAG-indexed transcript's speaker attribution.
        //
        // `resume` is set by a client re-sending this after its socket
        // reconnected mid-call (see useWebRTC's reconnect handling). It is
        // relayed so peers whose connection to this user is still healthy
        // keep it instead of rebuilding it from scratch.
        async ({ channelId, resume }: { channelId: string; resume?: boolean }) => {
          try {
            const { allowed, transcriptionEnabled } = await canJoinVoiceChannel(
              channelId,
              connectedUserId,
            );
            if (!allowed) {
              socket.emit("webrtc:join-denied", { channelId });
              return;
            }
            socket.join(channelId);
            joinedRooms.add(channelId);
            voiceRooms.add(channelId);
            cancelVoiceLeave(connectedUserId, channelId);
            io.to(channelId).emit("webrtc:user-joined", {
              userId: connectedUserId,
              resume: !!resume,
            });
            const sessionId = await startOrJoinVoiceSession(channelId, connectedUserId);
            // Told only to the joining socket (not broadcast) — this is how
            // a client learns which session its own captions belong to,
            // whether it just started the session or joined an existing one.
            if (sessionId) {
              socket.emit("voice:session-active", { channelId, sessionId });
            }
            // Fire-and-forget: absorb a Render free-tier cold start on the
            // chat-service NOW, in the background, while the user still has
            // to click through the consent banner before any real audio
            // chunk is sent — see warmChatService's own comment for why this
            // is what actually fixes "captions keep failing" in production
            // (forwardTranscribeAudio's per-chunk budget is deliberately too
            // tight to survive a cold start on its own).
            if (transcriptionEnabled && isChatServiceEnabled()) {
              void warmChatService();
            }
          } catch {
            /* non-fatal */
          }
        },
      );

      socket.on(
        "webrtc:leave",
        async ({ channelId }: { channelId: string }) => {
          try {
            socket.leave(channelId);
            joinedRooms.delete(channelId);
            voiceRooms.delete(channelId);
            cancelVoiceLeave(connectedUserId, channelId);
            io.to(channelId).emit("webrtc:user-left", { userId: connectedUserId });
            await endVoiceSessionIfEmpty(channelId);
          } catch {
            /* non-fatal */
          }
        },
      );

      // Pure SDP/ICE relay — but each still needs two checks the previous
      // version skipped: (1) the sender must actually be a member of the
      // target room (otherwise a socket that never passed webrtc:join's
      // permission gate could inject signaling into any room just by
      // knowing its channelId), and (2) `from` is server-stamped rather
      // than trusted from the payload, for the same impersonation reason
      // as webrtc:join above.
      // Signaling may only target a voice channel this socket joined through
      // webrtc:join, or a DM/group call room (joined inside the call
      // services, so never recorded in joinedRooms). Room membership alone
      // wasn't enough: every client sits in "global", its server rooms and
      // text-channel/DM rooms, so a client could pump `{...data}` payloads
      // (up to 1MB each) into a room shared with every connected user.
      const isSignalingRoom = (roomId: unknown): roomId is string =>
        typeof roomId === "string" &&
        socket.rooms.has(roomId) &&
        (voiceRooms.has(roomId) ||
          (!joinedRooms.has(roomId) &&
            roomId !== connectedUserId &&
            roomId !== socket.id &&
            roomId !== "global" &&
            roomId !== "admin-live" &&
            !roomId.includes(":")));

      socket.on("webrtc:offer", (data: any) => {
        try {
          if (!isSignalingRoom(data?.channelId)) return;
          io.to(data.channelId).emit("webrtc:offer", { ...data, from: connectedUserId });
        } catch {
          /* */
        }
      });
      socket.on("webrtc:answer", (data: any) => {
        try {
          if (!isSignalingRoom(data?.channelId)) return;
          io.to(data.channelId).emit("webrtc:answer", { ...data, from: connectedUserId });
        } catch {
          /* */
        }
      });
      socket.on("webrtc:ice-candidate", (data: any) => {
        try {
          if (!isSignalingRoom(data?.channelId)) return;
          io.to(data.channelId).emit("webrtc:ice-candidate", { ...data, from: connectedUserId });
        } catch {
          /* */
        }
      });

      // Purely informational (no SDP/track data here — that's replaced
      // directly peer-to-peer via RTCRtpSender.replaceTrack, see
      // useWebRTC.ts) — this just tells everyone else in the room whose
      // video tile is now a screen share, for the "X is sharing" UI.
      socket.on("webrtc:screen-share-started", (data: any) => {
        try {
          if (!isSignalingRoom(data?.channelId)) return;
          io.to(data.channelId).emit("webrtc:screen-share-started", {
            channelId: data.channelId,
            userId: connectedUserId,
          });
        } catch {
          /* */
        }
      });
      socket.on("webrtc:screen-share-stopped", (data: any) => {
        try {
          if (!isSignalingRoom(data?.channelId)) return;
          io.to(data.channelId).emit("webrtc:screen-share-stopped", {
            channelId: data.channelId,
            userId: connectedUserId,
          });
        } catch {
          /* */
        }
      });

      // ── Voice live captions / transcript capture ────────────────────────────
      // Client-side speech recognition (see VoiceVideoChannel.tsx) emits
      // interim results (isFinal: false, for the live caption overlay only —
      // not persisted) and final results (isFinal: true — relayed AND
      // appended to this session's transcript). There is no server-side
      // audio access at all in this peer-to-peer WebRTC setup, so
      // transcription only exists where the browser's own recognition API
      // is available; this handler just relays/persists text, never audio.
      // Explicit, server-tracked opt-in — sent once by the client when the
      // user clicks "Enable captions for me" (see VoiceVideoChannel.tsx).
      // voice:caption below refuses to relay or persist anything for a
      // speaker who hasn't sent this for the given session, so consent is
      // enforced here rather than trusted from client-side UI state alone.
      //
      // Consent is only recorded for a session this socket is actually IN:
      // the session must be active and belong to a voice channel this socket
      // joined through webrtc:join (which runs the membership check). Without
      // that binding, any signed-in user could "consent" to an arbitrary
      // session id and then push captions into any channel's room and append
      // lines to someone else's meeting transcript (which the AI summarizes).
      socket.on("voice:consent", async ({ sessionId }: { sessionId: string }) => {
        try {
          if (!sessionId || !mongoose.Types.ObjectId.isValid(sessionId)) return;
          const session = await VoiceSession.findById(sessionId)
            .select("channel status")
            .lean();
          if (!session || session.status !== "active") return;
          const channelId = session.channel.toString();
          if (!voiceRooms.has(channelId)) return;
          voiceSessionChannels.set(sessionId, channelId);
          if (!voiceConsent.has(sessionId)) voiceConsent.set(sessionId, new Set());
          voiceConsent.get(sessionId)!.add(connectedUserId);
        } catch (err) {
          console.error("voice:consent error:", err);
        }
      });

      // Withdraw consent mid-call ("Stop captioning my voice"). Takes effect
      // immediately: both caption paths below re-check consent per message.
      socket.on("voice:consent-revoke", (data?: { sessionId?: string } | null) => {
        const sessionId = data?.sessionId;
        if (typeof sessionId !== "string" || !sessionId) return;
        voiceConsent.get(sessionId)?.delete(connectedUserId);
      });

      /** True only when this user consented for this session, the session
       * belongs to `channelId`, and THIS socket is in that voice channel. */
      const mayCaption = (sessionId: string, channelId: string): boolean =>
        !!sessionId &&
        !!channelId &&
        !!voiceConsent.get(sessionId)?.has(connectedUserId) &&
        voiceSessionChannels.get(sessionId) === channelId &&
        voiceRooms.has(channelId);

      socket.on(
        "voice:caption",
        // `speakerId` is server-stamped from connectedUserId, not read from
        // the payload — this is the identity that ends up permanently
        // attributed to a FINAL transcript segment, and is what the consent
        // check below is keyed on, so it must be trustworthy, not
        // client-supplied.
        async (data: { channelId: string; sessionId: string; text: string; isFinal: boolean }) => {
          try {
            const { channelId, sessionId, isFinal } = data;
            const text = typeof data.text === "string" ? data.text.slice(0, 1000) : "";
            if (!text.trim()) return;
            // No consent on file for this speaker/session (or the session
            // isn't this socket's call) → drop entirely, both the live relay
            // and persistence. A non-consenting participant's own words never
            // leave their device via this path, regardless of what a
            // (possibly modified) client sends.
            if (!mayCaption(sessionId, channelId)) return;

            const payload = { channelId, sessionId, speakerId: connectedUserId, text, isFinal };
            socket.to(channelId).emit("voice:caption", payload);
            if (!isFinal) return;

            await VoiceSessionTranscript.updateOne(
              { session: sessionId },
              {
                $push: {
                  segments: { speaker: connectedUserId, text, timestamp: new Date() },
                },
              },
              { upsert: true },
            );
          } catch (err) {
            console.error("voice:caption persist error:", err);
          }
        },
      );

      // Server-side transcription (Groq Whisper via the chat-service) — the
      // ACTUAL captioning path now; voice:caption above is kept only as a
      // relay/persist primitive this handler reuses, not because any client
      // still does its own browser-side speech recognition. This replaced
      // that browser-side approach entirely: the Web Speech API only exists
      // in Chromium browsers, requires (and silently fails without) live
      // network access to Google's speech backend — confirmed in production
      // to fail in e.g. Brave with that access blocked by default — whereas
      // this path only depends on this server reaching the chat-service.
      socket.on(
        "voice:audio-chunk",
        async (
          data: { channelId: string; sessionId: string; audio: string; mimeType: string },
          // Socket.IO acknowledgement — lets the client tell "chunk
          // transcribed to nothing because nobody was talking" (ok, no
          // problem) apart from "the chat-service call itself failed"
          // (client can surface that after a few in a row), which a plain
          // fire-and-forget emit can't distinguish.
          ack?: (res: { ok: boolean }) => void,
        ) => {
          let ok = false;
          try {
            const { channelId, sessionId, audio, mimeType } = data;
            if (!channelId || !sessionId || typeof audio !== "string" || !audio) return;
            // Same consent gate as voice:caption — a non-consenting
            // participant's audio never leaves the drop-here point below,
            // regardless of what a modified client might send.
            if (!mayCaption(sessionId, channelId)) {
              ok = true; // not an error condition, just not opted in
              return;
            }
            // Clients send one ~4s chunk at a time. Anything far larger or far
            // more frequent is a modified client running up the shared
            // transcription quota for everyone — drop it.
            if (audio.length > MAX_AUDIO_CHUNK_BASE64) return;
            const now = Date.now();
            if (now - lastAudioChunkAt < MIN_AUDIO_CHUNK_INTERVAL_MS) {
              ok = true;
              return;
            }
            lastAudioChunkAt = now;
            if (!isChatServiceEnabled()) return;

            const result = await forwardTranscribeAudio(connectedUserId, {
              audio_base64: audio,
              mime_type: mimeType || "audio/webm",
            });
            if (result === null) return; // the chat-service call itself failed
            ok = true;
            const text = result.text?.trim();
            if (!text) return;

            // Whisper transcribes a whole chunk at once — there is no
            // "interim" concept the way browser speech recognition has, so
            // every result here is final: relay AND persist, same as
            // voice:caption's isFinal branch. Unlike voice:caption above
            // (socket.to, not io.to — deliberately excludes the sender,
            // because that client-side approach already knew its own text
            // instantly from the browser's own recognition), the SPEAKER
            // here doesn't know the text until this comes back from
            // Whisper, so this one goes to io.to — everyone in the room,
            // including the speaker themselves.
            const payload = { channelId, sessionId, speakerId: connectedUserId, text, isFinal: true };
            io.to(channelId).emit("voice:caption", payload);
            await VoiceSessionTranscript.updateOne(
              { session: sessionId },
              {
                $push: {
                  segments: { speaker: connectedUserId, text, timestamp: new Date() },
                },
              },
              { upsert: true },
            );
          } catch (err) {
            console.error("voice:audio-chunk transcribe error:", err);
          } finally {
            ack?.({ ok });
          }
        },
      );

      // ── 1:1 DM voice/video calling ───────────────────────────────────────────
      // Ring/accept/reject/cancel/end lifecycle lives in lib/dmCallService.ts —
      // these handlers are thin wrappers supplying the server-verified
      // connectedUserId (never trusted from the payload, same reasoning as
      // every webrtc:* handler above). Once call:accept fires, the service
      // module puts exactly the two right sockets in a room named by the
      // callId; from there the EXISTING webrtc:offer/answer/ice-candidate
      // handlers above carry the actual peer connection, unchanged.
      // The trailing `ack` is an optional Socket.IO acknowledgement — current
      // clients pass one to retry until the server has really processed the
      // event; older clients don't, and behave exactly as before.
      const asAck = (ack: unknown) => (typeof ack === "function" ? (ack as CallAck) : undefined);
      socket.on("call:invite", (data) => {
        void inviteDMCall(io, socket, connectedUserId, data);
      });
      socket.on("call:accept", (data, ack) => {
        void acceptDMCall(io, socket, connectedUserId, data, asAck(ack));
      });
      socket.on("call:reject", (data, ack) => {
        void rejectDMCall(io, connectedUserId, data, asAck(ack));
      });
      socket.on("call:cancel", (data, ack) => {
        void cancelDMCall(io, connectedUserId, data, asAck(ack));
      });
      socket.on("call:end", (data, ack) => {
        void endDMCall(io, connectedUserId, data, asAck(ack));
      });
      // Each side reports readiness once ITS OWN getUserMedia() resolves —
      // see dmCallService.ts's mediaReady for why webrtc:user-joined waits
      // for both rather than firing immediately at accept time.
      // Acked so the client can retry it (emitUntilAcked): a single lost
      // emit left the call "connected" with a running timer and no media,
      // since the server only connects the pair once BOTH have reported.
      // mediaReady never throws and ignores repeats, so retries are safe.
      socket.on("call:media-ready", (data, ack) => {
        void mediaReadyDMCall(io, connectedUserId, data).then(() => {
          if (typeof ack === "function") ack({ ok: true });
        });
      });
      // Sent by every current client whenever its socket connects — the
      // resync that lets a reconnect (or an app opened from the incoming-call
      // push) pick a call back up. See dmCallService.ts's syncCall.
      socket.on("call:sync", (data, ack) => {
        void syncDMCall(io, socket, connectedUserId, data ?? {}, asAck(ack));
      });

      // ── Group DM voice/video calling ─────────────────────────────────────────
      // No accept/reject state machine like 1:1 calls — starting or joining
      // is the same action (see groupCallService.ts's header comment); the
      // returned groupCallId is tracked in joinedRooms exactly like
      // webrtc:join above, so an abrupt disconnect (tab close, crash) still
      // gets swept by the disconnect handler below instead of leaving a
      // ghost participant in the call forever.
      socket.on("group-call:start", (data) => {
        void startOrJoinGroupCall(io, socket, connectedUserId, data).then((groupCallId) => {
          if (groupCallId) joinedRooms.add(groupCallId);
        });
      });
      socket.on("group-call:leave", (data: { groupCallId?: string }, ack) => {
        if (data?.groupCallId) joinedRooms.delete(data.groupCallId);
        void leaveGroupCallService(io, socket, connectedUserId, data, asAck(ack));
      });
      // A still-in-the-call client's socket reconnected — see
      // groupCallService.ts's rejoinGroupCall. Tracked in joinedRooms just
      // like group-call:start, so the NEXT drop is swept too.
      socket.on("group-call:rejoin", (data: { groupCallId?: string }, ack) => {
        void rejoinGroupCall(io, socket, connectedUserId, data, asAck(ack)).then((groupCallId) => {
          if (groupCallId) joinedRooms.add(groupCallId);
        });
      });
      // Emitted by a joiner once ITS OWN local media is ready — see
      // groupCallService.ts's groupCallMediaReady and this file's header
      // comment on group calls for why the webrtc:user-joined broadcast
      // moved here instead of firing immediately on group-call:start/join.
      socket.on("group-call:media-ready", (data: { groupCallId?: string }) => {
        groupCallMediaReady(io, socket, connectedUserId, data);
      });

      // ── Admin dashboard live metrics ─────────────────────────────────────────
      // A dedicated room rather than a per-request query — liveStatsInterval
      // below only computes/emits anything while this room is non-empty, so
      // an idle admin dashboard (or none open at all) costs nothing. Checked
      // server-side against the JWT's own email (never the client-supplied
      // payload) — same trust boundary as requireAdmin's REST equivalent.
      socket.on("admin:subscribe-live-stats", () => {
        if (!isAdminEmail(socket.data.email as string | undefined)) return;
        socket.join("admin-live");
      });
      socket.on("admin:unsubscribe-live-stats", () => {
        socket.leave("admin-live");
      });

      // Explicit "I'm intentionally leaving" signal, emitted by the client
      // right before next-auth's signOut() tears the session down — lets
      // presence skip the grace period it can't otherwise distinguish an
      // intentional logout from a refresh/blip. The subsequent transport
      // "disconnect" event still fires as usual once the socket actually
      // closes; markOffline is a no-op by then since this already removed
      // the user's entry (or decremented it, for a multi-tab session).
      socket.on("user:logout", () => {
        if (connectedUserId) markOffline(connectedUserId, { immediate: true });
      });

      // Open Chat (lib/openChat/openChatSocket.ts): open:* and rtc:* events,
      // each verified against the server-side session; adds its own
      // disconnect cleanup.
      registerOpenChatHandlers(io, socket, connectedUserId);

      // ── Disconnect ──────────────────────────────────────────────────────────

      socket.on("disconnect", (reason) => {
        try {
          console.log(
            `Socket ${socket.id} (user ${connectedUserId}) disconnected: ${reason}`,
          );
          if (connectedUserId) {
            // "server namespace disconnect" is what Socket.IO reports when
            // OUR OWN server code called socket.disconnect() — specifically
            // presenceController.markSelfOffline, forced via
            // io.in(userId).disconnectSockets(). That only happens because
            // the client already told us (via a pagehide/sendBeacon-style
            // REST call, the one path that survives an abrupt tab/browser
            // close) that it's leaving, so — same reasoning as the explicit
            // user:logout signal above — skip the grace period instead of
            // treating it as an ambiguous drop.
            markOffline(connectedUserId, {
              immediate: reason === "server namespace disconnect",
            });

            // Best-effort: resolves any DM call left "ringing"/"accepted" by
            // this disconnect (crash, force-quit, network drop) instead of
            // leaving it stuck forever and permanently blocking future calls
            // with a false "busy" — no-ops if the user has another connected
            // socket or no in-progress call at all.
            void endDMCallsOnDisconnect(io, connectedUserId, socket.id);

            // Clear any pending typing timeouts for this user
            for (const [key, handle] of typingTimeouts.entries()) {
              if (key.endsWith(`-${connectedUserId}`)) {
                clearTimeout(handle);
                typingTimeouts.delete(key);
              }
            }
          }

          // Update room counts for every room this socket was in
          for (const roomId of joinedRooms) {
            if (roomId !== connectedUserId) {
              emitRoomCounts(roomId);
              // An abrupt drop (tab close, force-quit, signal loss) never
              // sends webrtc:leave, and webrtc:user-left is the ONLY signal
              // that removes a peer client-side (useWebRTC's handleUserLeft,
              // on both web and mobile). Without it every remaining
              // participant keeps a frozen "Reconnecting…" tile forever, plus
              // an ICE restart against a socket that is never coming back.
              // Group calls already got this sweep (leaveGroupCallOnDisconnect
              // below); community voice channels were missed.
              //
              // ...but not immediately: see VOICE_LEAVE_GRACE_MS. The
              // broadcast happens once the grace expires with no socket of
              // this user back in the room.
              if (
                voiceRooms.has(roomId) &&
                !userHasSocketInRoom(connectedUserId, roomId)
              ) {
                // The grace callback also ends the session if the room is
                // empty by then — ending it now would throw away a live
                // session (and its caption consent) over a blip.
                scheduleVoiceLeave(connectedUserId, roomId);
              } else {
                // Best-effort: ends the voice session if this was the last
                // participant in a Voice channel and they disconnected (tab
                // close, crash, network drop) without an explicit
                // webrtc:leave. No-ops for every non-voice room — it's just
                // a findOneAndUpdate that matches nothing.
                void endVoiceSessionIfEmpty(roomId);
              }
              // Same best-effort contract, for a group call this socket was
              // in — no-ops for every roomId that isn't a currently-active
              // GroupCall's id.
              void leaveGroupCallOnDisconnect(io, connectedUserId, roomId);
            }
          }
        } catch (err) {
          console.error("disconnect error:", err);
        }
      });
    });

    // ── Process error handlers ────────────────────────────────────────────────

    process.on("unhandledRejection", (reason) => {
      console.error("Unhandled promise rejection:", reason);
    });

    process.on("uncaughtException", (err) => {
      console.error("Uncaught exception:", err);
      // Give the server a moment to finish in-flight requests before exiting
      setTimeout(() => process.exit(1), 1000);
    });

    // Graceful shutdown
    const shutdown = async () => {
      console.log("\n⏳ Shutting down gracefully…");
      await io.close();
      process.exit(0);
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);

    console.log(`🚀 Hono/Socket.IO running on http://localhost:${PORT}`);
  } catch (error) {
    console.error("Failed to start application:", error);
    process.exit(1);
  }
}

startServer();
