// Opt-in only. No configurable remote targets, real tokens, media or push.
import { it, expect, vi } from "vitest";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { setTimeout as sleep } from "node:timers/promises";
import { Server } from "socket.io";
import { createRequire } from "node:module";
import { Hono } from "hono";
import { sign } from "hono/jwt";
import { serve } from "@hono/node-server";
import { connectLiveTestDb } from "./helpers/liveTestDb.ts";
import { PLATFORM_EVENTS as E } from "../src/constants/platformEvents.ts";

// The test exercises real signaling handlers, but never buys TURN credentials
// or opens a media stream.
vi.mock("../src/controllers/webrtcController.ts", () => ({ fetchIceServers: async () => [] }));

it.runIf(process.env.LOCAL_TRAFFIC === "1")("local website and app traffic", async () => {
  const { io } = createRequire(new URL("../../frontend/package.json", import.meta.url))("socket.io-client");
  const countUsers = Number(process.env.LOCAL_USERS ?? 1000);
  if (!Number.isInteger(countUsers) || countUsers < 1000 || countUsers > 6000 || countUsers % 2) throw Error("Invalid local population");
  process.env.FEATURE_OPEN_VIDEO = "true";
  process.env.REDIS_URL = "redis://127.0.0.1:29866";
  process.env.TEST_MONGO_URI = "mongodb://127.0.0.1:29865";
  const { default: redis } = await import("../src/lib/redis.ts");
  expect(await redis.dbsize()).toBe(0);
  const { default: User } = await import("../src/models/User.ts");
  const { registerOpenChatHandlers } = await import("../src/lib/openChat/openChatSocket.ts");
  const { notificationRouter } = await import("../src/routes/notificationRoutes.ts");
  const db = await connectLiveTestDb("traffic");
  expect(db.connected).toBe(true);
  const app = new Hono().route("/api/v1/notification", notificationRouter);
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 29867 });
  const sockets = new Server(server);
  const clients: any[] = [];
  const origin = "http://127.0.0.1:29867";
  const stats: Record<string, number[]> = {};
  const failures: Record<string, number> = {};
  const failed = (key: string) => { failures[key] = (failures[key] || 0) + 1; };
  function record(key: string, start: number) {
    (stats[key] ??= []).push(performance.now() - start);
  }
  async function batch(count: number, width: number, task: (i: number) => Promise<void>) {
    for (let i = 0; i < count; i += width) {
      await Promise.all(Array.from({length: Math.min(count-i,width)}, (_, j) => task(i+j)));
    }
  }
  try {
    const users = await User.insertMany(Array.from({ length: countUsers }, (_, i) => ({
      name: "Synthetic", email: "sim" + i + "@example.test", nickname: "sim" + i,
      provider: "google", dob: new Date("1999-01-01"), ageVerified18: true,
    })));
    const tokens = await Promise.all(users.map(u => sign({id:String(u._id),email:u.email,
      exp:Math.floor(Date.now()/1000)+600},process.env.JWT_SECRET!)));
    const identities = new Map(tokens.map((token,i) => [token, String(users[i]._id)]));
    sockets.use((socket,next) => next(identities.has(socket.handshake.auth.token) ? undefined : new Error("unknown")));
    sockets.on("connection", socket => registerOpenChatHandlers(sockets,socket,identities.get(socket.handshake.auth.token)!));
    const session: string[] = [];
    const sent = new Map<string, number>();
    const started: number[] = [];
    const calls = new Map<string,number>();
    const callers = new Map<string,number>();
    await batch(countUsers, 25, async i => {
      const start = performance.now();
      const client = clients[i] = io(origin, {forceNew:true, transports:["websocket"],
        auth:{token:tokens[i]}, reconnection:false, timeout:5000});
      client.on(E.OPEN_MATCHED, (data:any) => {
        if (session[i]) return failed("duplicateMatch");
        session[i] = data.sessionId;
        if (data.role === "caller") callers.set(data.sessionId,i);
        record("match", started[i]);
      });
      client.on(E.RTC_OFFER, ({sessionId}:any) => {
        if (session[i] !== sessionId || callers.get(sessionId) === i) return failed("invalidOffer");
        client.emit(E.RTC_ANSWER,{sessionId,sdp:"synthetic-answer"});
      });
      client.on(E.RTC_ANSWER, ({sessionId}:any) => {
        const t = calls.get(sessionId);
        if (t === undefined || callers.get(sessionId) !== i) return failed("invalidAnswer");
        record("signalingRoundTrip",t);
        calls.delete(sessionId);
      });
      client.on(E.OPEN_MESSAGE, (data:any) => {
        const t = sent.get(data.text);
        if (t === undefined || session[i] !== data.sessionId) return failed("invalidDelivery");
        sent.delete(data.text);
        record("relay", t);
      });
      await new Promise<void>(resolve => {
        client.once("connect", () => { record("connect",start); resolve(); });
        client.once("connect_error", () => { failed("connect"); resolve(); });
      });
    });
    const peak = sockets.engine.clientsCount;
    const burst = process.env.LOCAL_BURST === "1";
    const stages = burst ? [[0,1000,250],[0,countUsers,countUsers]] : [[0,200,10],[200,300,40],[500,500,100]];
    await new Promise<void>((resolve,reject) => {
      const worker = new Worker(new URL("./helpers/localTrafficWorker.mjs", import.meta.url), {
        workerData: {tokens, stages, edge: process.env.LOCAL_EDGE === "1"}, execArgv: [],
      });
      worker.once("message", result => {
        Object.assign(stats, result.stats);
        Object.assign(failures, result.failures);
        resolve();
      });
      worker.once("error", reject);
      worker.once("exit", code => reject(new Error("HTTP worker exited without results: " + code)));
    });
    const joinWidth = process.env.LOCAL_JOIN_STORM === "1" ? countUsers : burst ? 100 : 20;
    await batch(countUsers, joinWidth, async i => {
      started[i] = performance.now();
      if (!clients[i].connected) return;
      try {
        const ack = await clients[i].timeout(8000).emitWithAck(E.OPEN_JOIN,
          {mode:"video",tags:[burst ? "music" : "sim"+Math.floor(i/2)]});
        if (!ack?.ok) failed("join");
      } catch { failed("joinTimeout"); }
    });
    await sleep(3500);
    const early = session.filter(Boolean).length;
    for (let tick=0; tick<65 && session.filter(Boolean).length<countUsers; tick++) await sleep(100);
    const matched = session.filter(Boolean).length;
    for (const [sessionId,i] of callers) {
      calls.set(sessionId,performance.now());
      clients[i].emit(E.RTC_OFFER,{sessionId,sdp:"synthetic-offer"});
    }
    for (let tick=0; tick<100 && calls.size; tick++) await sleep(50);
    await batch(countUsers, burst ? countUsers : 50, async i => {
      if (!session[i]) return;
      const text = "synthetic" + i;
      sent.set(text,performance.now());
      clients[i].emit(E.OPEN_MESSAGE, {sessionId:session[i],text});
      await sleep(4);
    });
    await sleep(2000);
    const results = Object.fromEntries(Object.entries(stats).map(([key,values]) => {
      values.sort((a,b)=>a-b);
      const p = (q:number) => +values[Math.ceil(values.length*q)-1].toFixed(1);
      return [key,{n:values.length,p50:p(.5),p95:p(.95),p99:p(.99),max:p(1)}];
    }));
    const pairs = new Set(session.filter(Boolean)).size;
    console.log("TRAFFIC_RESULT "+JSON.stringify({countUsers,peak,early,matched,pairs,joinWidth,missing:sent.size,unanswered:calls.size,failures,results}));
    expect(pairs).toBe(countUsers/2);
    expect(stats.signalingRoundTrip?.length).toBe(countUsers/2);
    expect(stats.relay?.length).toBe(countUsers);
    for (const [, count, width] of stages) {
      expect(stats["html"+width]?.length).toBe(count);
      expect(stats["unread"+width]?.length).toBe(count);
    }
    expect({peak,matched,missing:sent.size,failures}).toEqual({peak:countUsers,matched:countUsers,missing:0,failures:{}});
  } finally {
    clients.forEach(c=>c.disconnect());
    await new Promise<void>(resolve => sockets.close(()=>resolve()));
    await sleep(1000);
    redis.disconnect();
    await db.drop();
  }
}, 180000);
