import { Hono } from "hono";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import {
  getPushConfig,
  subscribePush,
  unsubscribePush,
  registerDeviceToken,
  unregisterDeviceToken,
  sendTestPush,
} from "../controllers/pushController.ts";

const pushRoutes = new Hono();

// Public — lets the frontend decide whether to even offer a "turn on
// notifications" toggle before the user is necessarily signed in.
pushRoutes.get("/config", getPushConfig);
pushRoutes.post("/subscribe", authMiddleware, subscribePush);
pushRoutes.post("/unsubscribe", authMiddleware, unsubscribePush);
pushRoutes.post("/register-device", authMiddleware, registerDeviceToken);
pushRoutes.post("/unregister-device", authMiddleware, unregisterDeviceToken);
pushRoutes.post("/test", authMiddleware, sendTestPush);

export default pushRoutes;
