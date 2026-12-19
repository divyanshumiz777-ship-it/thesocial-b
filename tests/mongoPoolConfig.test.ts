import { describe, it, expect } from "vitest";
import { DEFAULT_MONGO_MAX_POOL_SIZE, mongoMaxPoolSize } from "../src/config/db.ts";

describe("mongoMaxPoolSize", () => {
  it("defaults to 150 when unset or not a number", () => {
    expect(DEFAULT_MONGO_MAX_POOL_SIZE).toBe(150);
    expect(mongoMaxPoolSize(undefined)).toBe(150);
    expect(mongoMaxPoolSize("")).toBe(150);
    expect(mongoMaxPoolSize("lots")).toBe(150);
  });

  it("uses MONGO_MAX_POOL_SIZE, clamped to 10..500", () => {
    expect(mongoMaxPoolSize("200")).toBe(200);
    expect(mongoMaxPoolSize("3")).toBe(10);
    expect(mongoMaxPoolSize("5000")).toBe(500);
  });

  it("splits the default between cluster workers, but not an explicit size", () => {
    expect(mongoMaxPoolSize(undefined, 4)).toBe(38);
    expect(mongoMaxPoolSize("", 64)).toBe(10);
    expect(mongoMaxPoolSize("100", 4)).toBe(100);
    expect(mongoMaxPoolSize(undefined, 1)).toBe(150);
  });
});
