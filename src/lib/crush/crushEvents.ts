import mongoose from "mongoose";
import CrushEvent, { type ICrushEvent } from "../../models/CrushEvent.ts";
import {
  addDays,
  crushMode,
  crushTimeZone,
  dailyRound,
  localDayKey,
  parseDailyWindow,
  type DailyRound,
} from "./crushSchedule.ts";

export type CrushPhase = "upcoming" | "open" | "locked" | "revealed";

/** Phase of an event at `now` (event mode, CLAUDE.md §6.3). */
export function eventPhase(
  ev: Pick<ICrushEvent, "opensAt" | "locksAt" | "revealAt" | "status">,
  now = new Date(),
): CrushPhase {
  if (ev.status === "revealed") return "revealed";
  const t = now.getTime();
  if (t < new Date(ev.opensAt).getTime()) return "upcoming";
  if (t < new Date(ev.locksAt).getTime()) return "open";
  return "locked";
}

/** Shown for 30 days after its reveal so people can see the result. */
const SHOW_AFTER_REVEAL_MS = 30 * 24 * 60 * 60 * 1000;

export const DAILY_EVENT_NAME = "Daily crush";

type LeanEvent = ICrushEvent & { createdAt?: Date; updatedAt?: Date };

/**
 * Get (or create) the automatic round for one day. A round that hasn't
 * been revealed yet follows the current CRUSH_DAILY_WINDOW, so changing the
 * window (e.g. from the all-day testing value back to 19:00-20:00) applies
 * to today's round after a restart, not just from tomorrow.
 */
async function ensureDailyEvent(cid: mongoose.Types.ObjectId, round: DailyRound): Promise<LeanEvent> {
  const filter = { collegeId: cid, dayKey: round.dayKey };
  let ev: LeanEvent | null;
  try {
    ev = await CrushEvent.findOneAndUpdate(
      filter,
      {
        $setOnInsert: {
          name: DAILY_EVENT_NAME,
          opensAt: round.opensAt,
          locksAt: round.locksAt,
          revealAt: round.revealAt,
          status: "scheduled",
        },
      },
      { upsert: true, new: true },
    ).lean<LeanEvent>();
  } catch (err) {
    // A concurrent request created it first (unique collegeId+dayKey).
    if ((err as { code?: number })?.code !== 11000) throw err;
    ev = await CrushEvent.findOne(filter).lean<LeanEvent>();
  }
  if (!ev) throw new Error("daily crush round could not be created");
  const stale =
    ev.status === "scheduled" &&
    (+ev.opensAt !== +round.opensAt || +ev.locksAt !== +round.locksAt || +ev.revealAt !== +round.revealAt);
  if (stale) {
    const synced = await CrushEvent.findOneAndUpdate(
      { _id: ev._id, status: "scheduled" },
      { $set: { opensAt: round.opensAt, locksAt: round.locksAt, revealAt: round.revealAt } },
      { new: true },
    ).lean<LeanEvent>();
    if (synced) ev = synced;
  }
  return ev;
}

/**
 * Daily mode: today's round until its matches are out, then tomorrow's
 * (so after 8 pm students see "Picks open in …" for the next evening).
 */
async function dailyEventFor(cid: mongoose.Types.ObjectId, now: Date): Promise<LeanEvent> {
  const tz = crushTimeZone();
  const win = parseDailyWindow();
  const todayKey = localDayKey(now, tz);
  const today = await ensureDailyEvent(cid, dailyRound(todayKey, tz, win));
  if (today.status !== "revealed") return today;
  return ensureDailyEvent(cid, dailyRound(addDays(todayKey, 1), tz, win));
}

/** The event a college's students see now: the open/upcoming one, else the latest. */
export async function currentEventFor(collegeId: mongoose.Types.ObjectId | string, now = new Date()) {
  const cid = new mongoose.Types.ObjectId(String(collegeId));
  if (crushMode() === "daily") return dailyEventFor(cid, now);
  const live = await CrushEvent.findOne({ collegeId: cid, status: { $ne: "revealed" }, dayKey: { $exists: false } })
    .sort({ opensAt: 1 })
    .lean();
  if (live) return live;
  return CrushEvent.findOne({
    collegeId: cid,
    status: "revealed",
    dayKey: { $exists: false },
    revealAt: { $gte: new Date(now.getTime() - SHOW_AFTER_REVEAL_MS) },
  })
    .sort({ revealAt: -1 })
    .lean();
}

export function validateEventWindow(opensAt: Date, locksAt: Date, revealAt: Date): string | null {
  if ([opensAt, locksAt, revealAt].some((d) => Number.isNaN(d.getTime()))) return "Invalid date";
  if (!(opensAt < locksAt)) return "opensAt must be before locksAt";
  if (revealAt < locksAt) return "revealAt must not be before locksAt";
  return null;
}
