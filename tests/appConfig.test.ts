import { describe, it, expect, afterEach } from "vitest";
import appConfigRoutes from "../src/routes/appConfigRoutes.ts";

// The app and website hide "Continue with phone number" unless this says so,
// so it must default to OFF (Firebase only sends real SMS on the paid plan).
describe("GET /api/v1/app-config", () => {
  const original = process.env.PHONE_SIGNIN_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.PHONE_SIGNIN_ENABLED;
    else process.env.PHONE_SIGNIN_ENABLED = original;
  });

  it("phone sign-in is off when the variable is unset", async () => {
    delete process.env.PHONE_SIGNIN_ENABLED;
    const res = await appConfigRoutes.request("/");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ phoneSignIn: false });
  });

  it("only the exact value 'true' turns it on", async () => {
    for (const value of ["1", "yes", "TRUE ", "false"]) {
      process.env.PHONE_SIGNIN_ENABLED = value;
      expect((await (await appConfigRoutes.request("/")).json()).phoneSignIn).toBe(false);
    }
    process.env.PHONE_SIGNIN_ENABLED = "true";
    expect((await (await appConfigRoutes.request("/")).json()).phoneSignIn).toBe(true);
  });
});
