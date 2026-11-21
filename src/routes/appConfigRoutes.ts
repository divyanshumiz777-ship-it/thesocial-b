import { Hono } from "hono";

/**
 * Public switches the app and website read at runtime, so a feature can be
 * turned on from the server without shipping a new app build.
 *
 * phoneSignIn — "Continue with phone number" and adding a phone number in
 *   Settings. Off until PHONE_SIGNIN_ENABLED=true: Firebase only sends real
 *   SMS codes on its paid Blaze plan, so on the free plan the button would
 *   just fail for real numbers. (The /auth/phone endpoint itself stays
 *   available, e.g. for test builds using Firebase's fictional numbers.)
 */
const appConfigRoutes = new Hono();

appConfigRoutes.get("/", (c) =>
  c.json({
    phoneSignIn: process.env.PHONE_SIGNIN_ENABLED === "true",
  }),
);

export default appConfigRoutes;
