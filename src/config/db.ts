import mongoose from "mongoose";

// Max concurrent MongoDB operations per backend process. 50 was the
// bottleneck in the local load test: at ~1,000 users requests queued for a
// connection (get-messages p95 ~6 s, /healthz "mongo ping timeout"). Override
// with MONGO_MAX_POOL_SIZE; keep (pool x backend processes) under the
// database's connection limit (Atlas M0/M2/M5: 500).
export const DEFAULT_MONGO_MAX_POOL_SIZE = 150;
// With BACKEND_WORKERS > 1 each worker process has its own pool, so the
// default is split between them (same total); MONGO_MAX_POOL_SIZE is per
// process when set.
export function mongoMaxPoolSize(
  raw: string | undefined = process.env.MONGO_MAX_POOL_SIZE,
  workers: number = process.env.BACKEND_WORKER_INDEX !== undefined ? Number(process.env.BACKEND_WORKERS) || 1 : 1,
): number {
  const n = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) {
    return workers > 1 ? Math.max(10, Math.ceil(DEFAULT_MONGO_MAX_POOL_SIZE / workers)) : DEFAULT_MONGO_MAX_POOL_SIZE;
  }
  return Math.min(500, Math.max(10, n));
}
export const MONGO_POOL_CONFIG = { maxPoolSize: mongoMaxPoolSize(), minPoolSize: 5 };

// Connection-pool observability for the admin system-health "dependencies"
// view. CMAP events are client-side counters, always available regardless
// of the DB user's privileges — unlike db.serverStatus(), which needs a
// monitoring role many hosted/shared clusters (including Atlas free/shared
// tiers) don't grant.
const poolStats = { created: 0, closed: 0, checkedOut: 0, checkedIn: 0, poolCleared: 0 };
export function getMongoPoolStats() {
  return { ...poolStats, active: Math.max(0, poolStats.checkedOut - poolStats.checkedIn) };
}

export const connectDB = async (): Promise<void> => {
  try {
    const url = process.env.MONGO_URI;
    if (!url) {
      throw new Error("MONGO_URI is not defined in the environment");
    }

    const conn = await mongoose.connect(url, {
      ...MONGO_POOL_CONFIG,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
      connectTimeoutMS: 10000,
      readPreference: "primaryPreferred",
    });
    console.log(`✅ MongoDB connected => ${conn.connection.host}`);

    const client = conn.connection.getClient();
    client.on("connectionCreated", () => poolStats.created++);
    client.on("connectionClosed", () => poolStats.closed++);
    client.on("connectionCheckedOut", () => poolStats.checkedOut++);
    client.on("connectionCheckedIn", () => poolStats.checkedIn++);
    client.on("connectionPoolCleared", () => poolStats.poolCleared++);
  } catch (error) {
    console.error("❌ MongoDB Connection Error =>", error);
    process.exit(1);
  }
};
