import { Hono } from "hono";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import {
  getChatLock,
  setChatLockCode,
  removeChatLock,
  resetChatLock,
  openLockedChats,
  setChatLocked,
} from "../controllers/chatLockController.ts";

// Mounted at /api/v1/chat-lock (see controllers/chatLockController.ts).
const chatLockRoutes = new Hono();

chatLockRoutes.use(authMiddleware);
chatLockRoutes.get("/", getChatLock);
chatLockRoutes.put("/code", setChatLockCode);
chatLockRoutes.delete("/code", removeChatLock);
chatLockRoutes.post("/reset", resetChatLock);
chatLockRoutes.post("/open", openLockedChats);
chatLockRoutes.put("/chats/:id", setChatLocked);

export default chatLockRoutes;
