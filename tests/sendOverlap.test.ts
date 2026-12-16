import { it, expect, vi, afterEach } from "vitest";
import { Types } from "mongoose";
import User from "../src/models/User.ts";
import Message from "../src/models/Message.ts";
import Conversation from "../src/models/Conversation.ts";
import Group from "../src/models/Group.ts";
import { createDm } from "../src/controllers/dmController.ts";
import { sendMessage } from "../src/controllers/groupDmController.ts";

const sender = String(new Types.ObjectId());
const receiverId = String(new Types.ObjectId());
const groupId = String(new Types.ObjectId());
const emit = vi.fn();
const io = { to: () => ({ emit }), in: () => ({ fetchSockets: async () => [] }) };
vi.mock("../src/config/socket.ts", () => ({ getIoInstance: () => io }));
vi.mock("hono/jwt", () => ({ verify: async () => ({ id: sender }) }));
vi.mock("../src/lib/accountStatus.ts", () => ({ isSessionAccountActive: async () => true }));
vi.mock("../src/lib/serverPrivacy.ts", () => ({ isMemberDmBlocked: async () => false }));
vi.mock("../src/lib/fcmPush.ts", () => ({ requestSilentDelivery: async () => {} }));
vi.mock("../src/lib/cacheInvalidation.ts", () => ({ default: {} }));
vi.mock("../src/controllers/notificationController.ts", () => ({}));

afterEach(() => {
  vi.restoreAllMocks();
  emit.mockClear();
});

it.each(["dm", "group"])("%s persists during profile lookup and waits for public fields before emitting", async (kind) => {
  let release!: () => void;
  const profile = new User({ _id: sender, name: "Public" });
  const pending = new Promise(resolve => { release = () => resolve(profile); });
  const select = vi.fn(() => pending);
  vi.spyOn(User, "findById").mockImplementation(() => ({
    select, friends: { includes: () => true }, settings: { notifications: { level: "none" } },
  }) as any);
  vi.spyOn(User, "find").mockReturnValue({ select: async () => [] } as any);
  vi.spyOn(Group, "findById").mockResolvedValue({ participants: [sender] } as any);
  vi.spyOn(Conversation, "findOne").mockResolvedValue({ _id: groupId } as any);
  const update = vi.spyOn(Conversation, "updateOne").mockResolvedValue({} as any);
  vi.spyOn(Message, "create").mockResolvedValue(new Message({ sender }) as any);
  const save = vi.spyOn(Message.prototype, "save").mockResolvedValue(undefined as any);
  const ctx = {
    get: (key: string) => key === "io" ? io : { id: sender },
    req: {
      header: (key: string) => key === "Authorization" ? "Bearer test" : "application/json",
      param: () => ({ groupId }),
      json: async () => ({ receiverId, content: "test" }),
    },
    json: (_: unknown, status: number) => status,
  };
  const result = (kind === "dm" ? createDm : sendMessage)(ctx as any);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(kind === "dm" ? update : save).toHaveBeenCalledOnce();
  expect(emit).not.toHaveBeenCalled();
  release();
  expect(await result).toBe(201);
  expect(select).toHaveBeenCalledWith(kind === "dm" ? "name profilePic about" : "name profilePic");
  const [event, payload] = emit.mock.calls[0];
  expect(event).toBe(kind === "dm" ? "dm:new-message" : "groupMessage");
  expect((payload.message ?? payload).sender.name).toBe("Public");
});

it("records local and remote group delivery but skips offline members and the sender", async () => {
  const { markGroupDeliveredToOnline } = await import("../src/lib/dmDelivery.ts");
  const remote = String(new Types.ObjectId());
  const offline = String(new Types.ObjectId());
  const lookup = vi.fn((id: string) => ({ fetchSockets: async () => id === remote ? [{}] : [] }));
  const rooms = new Map([[receiverId, new Set(["socket"])]]);
  const update = vi.spyOn(Message, "updateOne").mockResolvedValue({} as any);
  const messageId = new Types.ObjectId();
  await markGroupDeliveredToOnline({
    ...io, in: lookup, sockets: { adapter: { rooms } },
  } as any, { groupId, messageId, senderId: sender, memberIds: [sender, receiverId, remote, offline] });
  expect(lookup.mock.calls).toEqual([[remote], [offline]]);
  expect(update).toHaveBeenCalledWith({ _id: messageId }, {
    $addToSet: { deliveredTo: { $each: [new Types.ObjectId(receiverId), new Types.ObjectId(remote)] } },
  });
  expect(emit.mock.calls).toEqual([receiverId, remote].map(userId => [
    "message:delivered", { groupId, messageId, userId },
  ]));
});
