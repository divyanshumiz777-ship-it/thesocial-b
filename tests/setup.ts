import mongoose from "mongoose";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-secret-key-for-testing-only";
process.env.MONGO_URI = "mongodb://localhost:27017/discord-clone-test";
const testRedisPort = Number(process.env.TEST_REDIS_PORT || 6379);
if (!Number.isInteger(testRedisPort) || testRedisPort < 1 || testRedisPort > 65535) {
  throw new Error("Invalid local TEST_REDIS_PORT");
}
process.env.REDIS_URL = "redis://127.0.0.1:" + testRedisPort;

mongoose.set("strictQuery", true);
