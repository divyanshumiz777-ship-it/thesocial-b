import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { Server } from "socket.io";
import WebSocket from "ws";
import { installStickyRouting, newSessionId, sidOwner } from "../src/lib/clusterSticky.ts";
import { workerPipePath } from "../src/lib/clusterMode.ts";

// Two "workers" in one process, each with its own HTTP server, Socket.IO
// server and internal pipe — exactly what each cluster worker sets up. A
// polling session opened on worker 0 is then used through worker 1.
const clusterId = `t${randomBytes(4).toString("hex")}`;
const workers: { http: http.Server; io: Server; port: number; closePipe: () => Promise<void>; restHits: number }[] = [];

beforeAll(async () => {
  for (const index of [0, 1]) {
    const entry = { restHits: 0 } as (typeof workers)[number];
    const server = http.createServer((_req, res) => {
      entry.restHits++;
      res.end(`rest from ${index}`);
    });
    const io = new Server(server, { transports: ["polling", "websocket"] });
    io.on("connection", (socket) => {
      socket.on("whoami", (ack: (n: number) => void) => ack(index));
    });
    entry.closePipe = await installStickyRouting(server, io, {
      index,
      pipePath: (i) => workerPipePath(i, clusterId),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    Object.assign(entry, { http: server, io, port: (server.address() as AddressInfo).port });
    workers.push(entry);
  }
});

afterAll(async () => {
  for (const w of workers) {
    await w.closePipe();
    await new Promise<void>((resolve) => w.io.close(() => resolve()));
  }
});

function request(port: number, method: string, path: string, body?: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path, agent: false, headers: body ? { "Content-Type": "text/plain;charset=UTF-8" } : {} },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

const base = "/socket.io/?EIO=4&transport=polling";

describe("sticky Socket.IO sessions across workers", () => {
  it("embeds the worker index in session ids", () => {
    const sid = newSessionId(3);
    expect(sid).toMatch(/^w3\.[\w-]{20}$/);
    expect(sidOwner(`/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`)).toBe(3);
    expect(sidOwner("/socket.io/?EIO=4&transport=polling")).toBeNull();
    expect(sidOwner("/api/x?sid=abc")).toBeNull();
  });

  it("serves a polling session through the worker that does not own it", async () => {
    const [w0, w1] = workers;
    const handshake = await request(w0.port, "GET", base);
    expect(handshake.status).toBe(200);
    const { sid } = JSON.parse(handshake.body.slice(1));
    expect(sid.startsWith("w0.")).toBe(true);
    const path = `${base}&sid=${encodeURIComponent(sid)}`;

    // Socket.IO connect, then an event with an ack — all through worker 1.
    expect((await request(w1.port, "POST", path, "40")).body).toBe("ok");
    expect((await request(w1.port, "GET", path)).body).toMatch(/^40\{"sid":/);
    expect((await request(w1.port, "POST", path, '421["whoami"]')).body).toBe("ok");
    // Answered by worker 0, the session's owner.
    expect((await request(w1.port, "GET", path)).body).toBe("431[0]");
  });

  it("forwards a WebSocket upgrade of another worker's session", async () => {
    const [w0, w1] = workers;
    const handshake = await request(w0.port, "GET", base);
    const { sid } = JSON.parse(handshake.body.slice(1));
    const ws = new WebSocket(
      `ws://127.0.0.1:${w1.port}/socket.io/?EIO=4&transport=websocket&sid=${encodeURIComponent(sid)}`,
    );
    const reply = await new Promise<string>((resolve, reject) => {
      ws.on("open", () => ws.send("2probe"));
      ws.on("message", (data) => resolve(String(data)));
      ws.on("error", reject);
    });
    expect(reply).toBe("3probe");
    ws.close();
  });

  it("serves everything else where it landed", async () => {
    const [w0, w1] = workers;
    const before = w1.restHits;
    expect((await request(w1.port, "GET", "/api/v1/ping?sid=w0.abc")).body).toBe("rest from 1");
    expect(w1.restHits).toBe(before + 1);
    // A brand-new handshake is not forwarded either.
    const handshake = await request(w1.port, "GET", base);
    expect(JSON.parse(handshake.body.slice(1)).sid.startsWith("w1.")).toBe(true);
    expect(w0.restHits).toBe(0);
  });

  it("answers 'session unknown' when the owning worker is gone", async () => {
    const [, w1] = workers;
    const res = await request(w1.port, "GET", `${base}&sid=w7.${"a".repeat(20)}`);
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ code: 1 });
  });
});
