import type { Types } from "mongoose";
import ServerMember from "../models/ServerMember.ts";

type Counts = { total: number; active: number };
type Entry = { result: Promise<Counts>; expires: number };
// Display counts only. Never use these for access decisions or capacity limits.
const recent = new Map<string, Entry>();
const key = (id: Types.ObjectId | string) => String(id).toLowerCase();

export function invalidateMemberCount(id: string) {
  recent.delete(key(id));
}

export async function memberCounts(ids: Types.ObjectId[]): Promise<Map<string, Counts>> {
  const now = Date.now();
  const pending = new Map<string, Promise<Counts>>();
  const missing: Types.ObjectId[] = [];
  for (const id of ids) {
    const entry = recent.get(key(id));
    if (entry && entry.expires > now) pending.set(key(id), entry.result);
    else missing.push(id);
  }
  if (missing.length) {
    // One grouped query for all misses on the page. The server/ban index
    // covers both counts, including legacy rows without a ban flag.
    const batch = ServerMember.aggregate<Counts & { _id: Types.ObjectId }>([
      { $match: { server: { $in: missing } } },
      { $group: {
        _id: "$server", total: { $sum: 1 },
        active: { $sum: { $cond: [{ $eq: ["$banned.isBanned", true] }, 0, 1] } },
      } },
    ]).then(rows => new Map(rows.map(row => [key(row._id), row])));
    for (const id of missing) {
      const k = key(id);
      const result = batch.then(rows => {
        const row = rows.get(k);
        return { total: row?.total ?? 0, active: row?.active ?? 0 };
      });
      const entry = { result, expires: Infinity };
      recent.set(k, entry);
      if (recent.size > 1024) recent.delete(recent.keys().next().value!);
      pending.set(k, result);
      // A write during the query must not repopulate an invalidated entry.
      const discard = () => { if (recent.get(k) === entry) recent.delete(k); };
      result.then(counts => {
        if (counts.total < 1000) discard();
        else entry.expires = Date.now() + 2000;
      }, discard);
    }
  }
  return new Map(await Promise.all(Array.from(pending, async ([id, result]) => [id, await result] as const)));
}
