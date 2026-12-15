import mongoose from "mongoose";
import { randomUUID } from "node:crypto";

/**
 * A throwaway MongoDB database for integration tests.
 *
 * Point TEST_MONGO_URI at a LOCAL mongod (default mongodb://127.0.0.1:27017).
 * Each run uses its own database name and drops exactly that database at
 * the end, so it can't touch any other data. A non-local URI is refused
 * outright, so a stray production URI can never be used. When no local
 * mongod answers, `connected` is false and the suites skip themselves.
 */
const LOCAL_HOSTS = /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|\?|$)/;

export interface LiveTestDb {
  connected: boolean;
  dbName: string;
  drop: () => Promise<void>;
}

export async function connectLiveTestDb(label: string): Promise<LiveTestDb> {
  const uri = process.env.TEST_MONGO_URI?.trim() || "mongodb://127.0.0.1:27017";
  const dbName = `thesocial-test-${label}-${randomUUID().slice(0, 8)}`;
  if (!LOCAL_HOSTS.test(uri)) {
    throw new Error(`TEST_MONGO_URI must point at a local mongod, got a non-local URI`);
  }
  try {
    await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 1500 });
  } catch {
    return { connected: false, dbName, drop: async () => undefined };
  }
  return {
    connected: true,
    dbName,
    drop: async () => {
      // Only ever the per-run database created above.
      if (mongoose.connection.db?.databaseName === dbName) await mongoose.connection.db.dropDatabase();
      await mongoose.disconnect();
    },
  };
}
