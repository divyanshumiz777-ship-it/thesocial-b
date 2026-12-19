import cluster, { type Worker } from "node:cluster";
import { randomBytes } from "node:crypto";

/**
 * The primary process of BACKEND_WORKERS > 1. It only forks workers and
 * restarts crashed ones; it does not load the app, connect to Mongo/Redis or
 * touch any request. Workers share the listening port through Node's cluster
 * module, so REST and WebSocket connections are spread across them.
 *
 * Long-polling Socket.IO sessions must keep hitting the worker that owns
 * them; that is handled inside the workers (lib/clusterSticky.ts), not here,
 * so the primary never parses or relays request bytes.
 */
export function runPrimary(workers: number): void {
  // Round-robin hands each accepted connection to the next worker. Windows
  // otherwise defaults to letting the OS pick, which piles most connections
  // onto one process. BACKEND_CLUSTER_SCHED=none restores the OS choice.
  cluster.schedulingPolicy =
    process.env.BACKEND_CLUSTER_SCHED === "none" ? cluster.SCHED_NONE : cluster.SCHED_RR;

  const clusterId = randomBytes(6).toString("hex");
  const byIndex = new Map<number, Worker>();
  const restarts = new Map<number, number[]>();
  let stopping = false;

  const fork = (index: number) => {
    const worker = cluster.fork({
      BACKEND_WORKER_INDEX: String(index),
      BACKEND_CLUSTER_ID: clusterId,
      BACKEND_WORKERS: String(workers),
    });
    byIndex.set(index, worker);
    worker.on("exit", (code, signal) => {
      if (byIndex.get(index) === worker) byIndex.delete(index);
      if (stopping) {
        if (byIndex.size === 0) process.exit(0);
        return;
      }
      // A worker that keeps dying right after start (bad config, port in
      // use) would otherwise respawn forever; give up after 5 in a minute.
      const now = Date.now();
      const recent = (restarts.get(index) ?? []).filter((t) => now - t < 60_000);
      recent.push(now);
      restarts.set(index, recent);
      if (recent.length > 5) {
        console.error(`[cluster] worker ${index} keeps exiting (code ${code}, signal ${signal}); stopping.`);
        shutdown(1);
        return;
      }
      console.error(`[cluster] worker ${index} exited (code ${code}, signal ${signal}); restarting.`);
      setTimeout(() => {
        if (!stopping) fork(index);
      }, 1000);
    });
  };

  const shutdown = (code = 0) => {
    if (stopping) return;
    stopping = true;
    if (byIndex.size === 0) process.exit(code);
    // An IPC message, not a signal: on Windows a signal to a child is a hard
    // kill, which would skip the worker's graceful io.close().
    for (const worker of byIndex.values()) {
      try {
        worker.send({ type: "thesocial:shutdown" });
      } catch {
        worker.process.kill();
      }
    }
    setTimeout(() => {
      for (const worker of byIndex.values()) worker.process.kill();
      process.exit(code);
    }, 10_000).unref();
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));

  console.log(`[cluster] primary ${process.pid} starting ${workers} workers`);
  for (let i = 0; i < workers; i++) fork(i);
}
