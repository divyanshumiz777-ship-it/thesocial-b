import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import type { Server as SocketIOServer } from "socket.io";

/**
 * Sticky Socket.IO sessions across cluster workers, without a dependency.
 *
 * WebSocket clients (the normal case: both apps list "websocket" first) hold
 * one TCP connection, so whichever worker accepted it owns the session and
 * nothing else is needed. A long-polling session, though, is a series of
 * separate HTTP requests that the cluster may hand to any worker. So:
 *
 *  - each worker prefixes the Engine.IO session id it issues with its index
 *    ("w3.<random>");
 *  - a polling request or WebSocket upgrade carrying another worker's sid is
 *    forwarded to that worker over a local pipe (workerPipePath), which feeds
 *    straight into the owner's own HTTP server;
 *  - everything else (REST, new handshakes) is served where it landed.
 *
 * @socket.io/sticky was considered: it routes in the primary by reading each
 * connection's first chunk as a string, which corrupts binary request bodies
 * (multipart uploads) and pins keep-alive connections to one worker.
 */

const SID_PATTERN = /[?&]sid=w(\d+)\./;
const FORWARDED_HEADER = "x-thesocial-sticky";
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection"]);

/** The worker index embedded in a request's sid, or null if none. */
export function sidOwner(url: string | undefined): number | null {
  const match = url ? SID_PATTERN.exec(url) : null;
  return match ? Number(match[1]) : null;
}

export function newSessionId(index: number): string {
  // Same length and alphabet as Engine.IO's own 20-character ids.
  return `w${index}.${randomBytes(15).toString("base64url")}`;
}

export interface StickyOptions {
  index: number;
  pipePath: (index: number) => string;
  /** Socket.IO path, default "/socket.io/". */
  path?: string;
}

/**
 * Installs sticky routing on a worker. Must run after `new Server(httpServer)`
 * (it wraps the listeners Engine.IO attached). Returns a close function.
 */
export function installStickyRouting(
  httpServer: http.Server,
  io: SocketIOServer,
  { index, pipePath, path = "/socket.io/" }: StickyOptions,
): Promise<() => Promise<void>> {
  io.engine.generateId = () => newSessionId(index);

  const foreignOwner = (req: IncomingMessage): number | null => {
    if (!req.url?.startsWith(path) || req.headers[FORWARDED_HEADER]) return null;
    const owner = sidOwner(req.url);
    return owner === null || owner === index ? null : owner;
  };

  const requestListeners = httpServer.listeners("request").slice() as Array<
    (req: IncomingMessage, res: ServerResponse) => void
  >;
  httpServer.removeAllListeners("request");
  httpServer.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const owner = foreignOwner(req);
    if (owner === null) {
      for (const listener of requestListeners) listener.call(httpServer, req, res);
      return;
    }
    forwardRequest(req, res, pipePath(owner));
  });

  const upgradeListeners = httpServer.listeners("upgrade").slice() as Array<
    (req: IncomingMessage, socket: Duplex, head: Buffer) => void
  >;
  httpServer.removeAllListeners("upgrade");
  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const owner = foreignOwner(req);
    if (owner === null) {
      for (const listener of upgradeListeners) listener.call(httpServer, req, socket, head);
      return;
    }
    forwardUpgrade(req, socket, head, pipePath(owner));
  });

  // Forwarded traffic arrives here and is handled as if it came in directly.
  const ownPipe = pipePath(index);
  if (process.platform !== "win32") {
    try {
      fs.unlinkSync(ownPipe);
    } catch {
      /* not there */
    }
  }
  const internal = net.createServer((socket) => httpServer.emit("connection", socket));
  return new Promise((resolve, reject) => {
    internal.once("error", reject);
    // exclusive: a worker's pipe is its own, not shared through the primary.
    internal.listen({ path: ownPipe, exclusive: true }, () => {
      internal.off("error", reject);
      internal.on("error", (err) => console.error("[cluster] sticky pipe error:", err));
      resolve(() => new Promise<void>((done) => internal.close(() => done())));
    });
  });
}

function sessionUnknown(res: ServerResponse) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  // What Engine.IO answers for a sid it doesn't know; the client reconnects.
  res.writeHead(400, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ code: 1, message: "Session ID unknown" }));
}

function forwardRequest(req: IncomingMessage, res: ServerResponse, socketPath: string) {
  const headers: http.OutgoingHttpHeaders = { [FORWARDED_HEADER]: "1" };
  for (const [name, value] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(name) && value !== undefined) headers[name] = value;
  }
  const upstream = http.request(
    { socketPath, method: req.method, path: req.url, headers, agent: false },
    (reply) => {
      const out: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(reply.headers)) {
        if (!HOP_BY_HOP.has(name) && value !== undefined) out[name] = value;
      }
      res.writeHead(reply.statusCode ?? 502, out);
      reply.pipe(res);
      reply.on("error", () => res.destroy());
    },
  );
  upstream.on("error", () => sessionUnknown(res));
  res.on("close", () => {
    if (!res.writableFinished) upstream.destroy();
  });
  req.pipe(upstream);
}

function forwardUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, socketPath: string) {
  const upstream = net.connect(socketPath);
  const close = () => {
    upstream.destroy();
    socket.destroy();
  };
  upstream.on("error", close);
  socket.on("error", close);
  upstream.on("close", () => socket.destroy());
  socket.on("close", () => upstream.destroy());
  upstream.on("connect", () => {
    let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    raw += `${FORWARDED_HEADER}: 1\r\n\r\n`;
    upstream.write(raw);
    if (head?.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
}
