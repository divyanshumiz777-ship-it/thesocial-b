import cluster from "node:cluster";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Multi-process mode (BACKEND_WORKERS > 1): one primary process forks N
 * workers that share the HTTP port (src/main.ts, lib/clusterPrimary.ts).
 * Unset or 1 keeps the single-process server exactly as before; nothing in
 * this file changes behaviour unless a worker was forked by the primary.
 */

/** Requested worker count. "auto" or 0 = one per CPU core. */
export function requestedWorkers(raw: string | undefined = process.env.BACKEND_WORKERS): number {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return 1;
  const cores = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  if (value === "auto" || value === "0") return Math.max(1, cores);
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, 64);
}

/** True inside a worker forked by lib/clusterPrimary.ts. */
export const isClusterWorker = cluster.isWorker && process.env.BACKEND_WORKER_INDEX !== undefined;

/** 0..N-1, stable across a crashed worker's restart. 0 when not clustered. */
export const workerIndex = isClusterWorker ? Number(process.env.BACKEND_WORKER_INDEX) || 0 : 0;

/** Shared by every worker of one primary; names the internal pipes. */
export const clusterId = process.env.BACKEND_CLUSTER_ID || "";

/**
 * Timers that must run once per deployment (call reapers, crush reveal sweep)
 * run in worker 0 only. They are idempotent, so a second host running its
 * own worker 0 is still harmless — this only avoids N copies on one machine.
 */
export const runsBackgroundJobs = !isClusterWorker || workerIndex === 0;

/** Unique for this process's lifetime (a restarted worker gets a new one). */
export const processId = `${os.hostname()}:${process.pid}:${randomBytes(4).toString("hex")}`;

/** Worker `index`'s internal socket, used to forward Socket.IO polling requests. */
export function workerPipePath(index: number, id: string = clusterId): string {
  const name = `thesocial-${id}-${index}`;
  return process.platform === "win32" ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
}
