// BACKEND_WORKERS may come from .env, which server.ts also loads (no-op twice).
import "dotenv/config";
import cluster from "node:cluster";
import { requestedWorkers } from "./lib/clusterMode.ts";
import { runPrimary } from "./lib/clusterPrimary.ts";

/**
 * Production entry (built to dist/server.js). BACKEND_WORKERS unset or 1:
 * loads server.ts, which starts the single-process server exactly as before.
 * BACKEND_WORKERS > 1 (or "auto"): this process becomes a small primary
 * that only forks that many workers (lib/clusterPrimary.ts); each worker
 * re-runs this file, takes the else branch and starts server.ts.
 *
 * The primary never imports server.ts, so it opens no database or Redis
 * connection of its own.
 */
const workers = requestedWorkers();
if (workers > 1 && cluster.isPrimary) {
  runPrimary(workers);
} else {
  import("./server.ts").catch((err) => {
    console.error("Failed to load server:", err);
    process.exit(1);
  });
}
