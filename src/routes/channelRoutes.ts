import { Hono } from "hono";
import { authMiddleware } from "../middleware/authMiddleware.ts";

import {
  createChannel,
  getChannels,
  updateChannel,
  updateChannelTranscription,
  deleteChannel,
  searchChannels,
} from "../controllers/channelController.ts";

export const channelRouter = new Hono();

// Both reads used to be unauthenticated and unfiltered — anyone could list
// every channel of every server, private ones included.
channelRouter.get("/search", authMiddleware, searchChannels);
channelRouter.post("/create-channel/:serverId", authMiddleware, createChannel);
channelRouter.get("/:serverId", authMiddleware, getChannels);
channelRouter.put("/:channelId", authMiddleware, updateChannel);
channelRouter.patch(
  "/:channelId/transcription",
  authMiddleware,
  updateChannelTranscription
);
channelRouter.delete("/:channelId", authMiddleware, deleteChannel);
