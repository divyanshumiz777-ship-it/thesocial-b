import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import {
  getAllUsers,
  getUser,
  editUser,
  changePassword,
  getAccountInfo,
  deleteUser,
  joinServer,
  leaveServer,
  userServers,
  getUserConversations,
  listFriends,
  addFriend,
  removeFriend,
  getUserSettings,
  updateUserSettings,
  updateServerNotificationSettings,
  updateLastSeen,
  updateProfile,
  getUserCommunities,
  checkUsername,
  changeUsername,
  getUserByUsername,
  linkPhone,
  unlinkPhone,
  checkUsernamePublic,
} from "../controllers/userController.ts";
import {
  updateCustomStatus,
  clearCustomStatus,
} from "../controllers/featureController.ts";
import { authMiddleware } from "../middleware/authMiddleware.ts";
import { changePasswordSchema } from "../lib/validators.ts";

export const userRouter = new Hono();

userRouter.get("/user-servers", authMiddleware, userServers);
userRouter.get("/conversations", authMiddleware, getUserConversations);
userRouter.get("/friends", authMiddleware, listFriends);
userRouter.post("/friends/add", authMiddleware, addFriend);
userRouter.post("/friends/remove", authMiddleware, removeFriend);
userRouter.post("/update-last-seen", authMiddleware, updateLastSeen);
userRouter.get("/all-user-detail", authMiddleware, getAllUsers);
userRouter.get("/user-detail/:id", getUser);
userRouter.get("/user-detail/:id/communities", authMiddleware, getUserCommunities);
userRouter.put("/user-detail/:id", authMiddleware, editUser);
userRouter.put("/profile/:id", authMiddleware, updateProfile);
userRouter.get("/username/check", authMiddleware, checkUsername);
userRouter.get("/username/available", checkUsernamePublic);
userRouter.put("/username", authMiddleware, changeUsername);
userRouter.get("/by-username/:username", getUserByUsername);
userRouter.post("/phone", authMiddleware, linkPhone);
userRouter.delete("/phone", authMiddleware, unlinkPhone);
userRouter.get("/account-info", authMiddleware, getAccountInfo);
userRouter.put(
  "/change-password",
  authMiddleware,
  zValidator("json", changePasswordSchema),
  changePassword,
);
userRouter.delete("/user-detail/:id", authMiddleware, deleteUser);
userRouter.post("/join-server/:id", authMiddleware, joinServer);
userRouter.post("/leave-server/:id", authMiddleware, leaveServer);
userRouter.get("/settings", authMiddleware, getUserSettings);
userRouter.put("/settings", authMiddleware, updateUserSettings);
userRouter.put(
  "/settings/server/:serverId/notifications",
  authMiddleware,
  updateServerNotificationSettings
);

userRouter.put("/custom-status", authMiddleware, updateCustomStatus);
userRouter.delete("/custom-status", authMiddleware, clearCustomStatus);
