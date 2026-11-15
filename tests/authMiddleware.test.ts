import { describe, it, expect, vi, beforeEach } from "vitest";

const { isSessionAccountActive } = vi.hoisted(() => ({ isSessionAccountActive: vi.fn() }));
vi.mock("../src/lib/accountStatus.ts", () => ({ isSessionAccountActive }));

import { Hono } from "hono";
import jwt from "jsonwebtoken";
import { authMiddleware } from "../src/middleware/authMiddleware.ts";

const ID = "507f1f77bcf86cd799439011";
const secret = () => process.env.JWT_SECRET as string;

function buildApp() {
  const app = new Hono();
  app.get("/ok", authMiddleware, (c) => c.json({ user: c.get("user" as never) }));
  app.get("/boom", authMiddleware, () => {
    throw new Error("handler bug");
  });
  app.onError((err, c) => c.json({ error: err.message }, 500));
  return app;
}

beforeEach(() => {
  isSessionAccountActive.mockReset();
  isSessionAccountActive.mockResolvedValue(true);
});

describe("authMiddleware", () => {
  it("accepts a normal session token", async () => {
    const token = jwt.sign({ id: ID, email: "a@example.com" }, secret());
    const res = await buildApp().request("/ok", { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
  });

  it("rejects single-purpose tokens (2FA challenge, native handoff) as sessions", async () => {
    for (const purpose of ["2fa-challenge", "native-handoff"]) {
      const token = jwt.sign({ id: ID, email: "a@example.com", purpose }, secret());
      const res = await buildApp().request("/ok", { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(401);
    }
  });

  it("rejects a deactivated or deleted account's session with ACCOUNT_INACTIVE", async () => {
    isSessionAccountActive.mockResolvedValue(false);
    const token = jwt.sign({ id: ID, email: "a@example.com" }, secret());
    const res = await buildApp().request("/ok", { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("ACCOUNT_INACTIVE");
  });

  it("does NOT turn a route handler's crash into a 401 (that signs mobile users out)", async () => {
    const token = jwt.sign({ id: ID, email: "a@example.com" }, secret());
    const res = await buildApp().request("/boom", { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(500);
  });

  it("still 401s a bad signature", async () => {
    const token = jwt.sign({ id: ID, email: "a@example.com" }, "some-other-secret");
    const res = await buildApp().request("/ok", { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
  });
});
