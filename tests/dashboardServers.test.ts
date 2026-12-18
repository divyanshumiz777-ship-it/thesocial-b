import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { userServers } from "../src/controllers/userController.ts";
import DiscordServer from "../src/models/DiscordServer.ts";
import ServerMember from "../src/models/ServerMember.ts";

vi.mock("../src/config/socket.ts", () => ({ getIoInstance: () => undefined }));
afterEach(() => { vi.restoreAllMocks(); });

it.each([
  // page, returned rows, expected total, count queries
  [1, 0, 0, 0],
  [1, 1, 1, 0],
  [1, 2, 3, 1],
  [2, 1, 3, 1],
  [3, 0, 3, 1],
])("dashboard page %i with %i rows", async (page, size, total, calls) => {
  const id = "0123456789abcdef01234567";
  const app = new Hono<{ Variables: { user: { id: string } } }>();
  app.get("/", (c) => {
    c.set("user", { id });
    return userServers(c);
  });
  const rows = Array.from({ length: size }, (_, i) => ({ _id: String(i) }));
  const find = vi.spyOn(DiscordServer, "find").mockReturnValue({
    select() { return this; }, populate() { return this; },
    sort() { return this; }, skip() { return this; }, limit() { return this; },
    lean: async () => rows,
  } as any);
  const count = vi.spyOn(DiscordServer, "countDocuments").mockReturnValue(Promise.resolve(3) as any);
  const joined = vi.spyOn(ServerMember, "distinct").mockResolvedValue(["server-a"]);
  const counts = vi.spyOn(ServerMember, "aggregate").mockReturnValue(Promise.resolve([]) as any);
  const mine = vi.spyOn(ServerMember, "find").mockReturnValue({
    populate() { return this; }, lean: async () => [],
  } as any);
  const response = await app.request("/?limit=2&page=" + page);
  expect(await response.json()).toMatchObject({
    totalServers: total, currentPage: page, totalPages: Math.ceil(total / 2),
  });
  expect(joined).toHaveBeenCalledWith("server", { user: id });
  expect(find).toHaveBeenCalledWith({
    $or: [{ owner: id }, { _id: { $in: ["server-a"] } }],
  });
  expect(count).toHaveBeenCalledTimes(calls);
  if (calls) expect(count).toHaveBeenCalledWith(find.mock.calls[0][0]);
  expect(counts).toHaveBeenCalledTimes(size ? 1 : 0);
  expect(mine).toHaveBeenCalledTimes(size ? 1 : 0);
});
