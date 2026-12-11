import mongoose, { Schema, Types } from "mongoose";

/**
 * One Crush Match round for a college (CLAUDE.md §6.3): either an
 * admin-created event (CRUSH_MODE=event) or an automatic daily round
 * (CRUSH_MODE=daily, lib/crush/crushSchedule.ts — has `dayKey`).
 * Picks are accepted between opensAt and locksAt; at revealAt the reveal
 * job (lib/crush/crushReveal.ts) computes every mutual pair at once.
 */
export type CrushEventStatus = "scheduled" | "revealing" | "revealed";

export interface ICrushEvent {
  _id: Types.ObjectId;
  collegeId: Types.ObjectId;
  name: string;
  opensAt: Date;
  locksAt: Date;
  revealAt: Date;
  status: CrushEventStatus;
  revealedAt?: Date;
  matchCount?: number;
  /** Set only on automatic daily rounds (CRUSH_MODE=daily): local "YYYY-MM-DD". */
  dayKey?: string;
}

const CrushEventSchema = new Schema<ICrushEvent>(
  {
    collegeId: { type: Schema.Types.ObjectId, ref: "College", required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    opensAt: { type: Date, required: true },
    locksAt: { type: Date, required: true },
    revealAt: { type: Date, required: true },
    status: { type: String, enum: ["scheduled", "revealing", "revealed"], default: "scheduled" },
    revealedAt: { type: Date },
    matchCount: { type: Number },
    dayKey: { type: String },
  },
  { timestamps: true },
);

CrushEventSchema.index({ collegeId: 1, opensAt: -1 });
CrushEventSchema.index({ status: 1, revealAt: 1 });
// One automatic round per college per day, even if two requests race to create it.
CrushEventSchema.index(
  { collegeId: 1, dayKey: 1 },
  { unique: true, partialFilterExpression: { dayKey: { $type: "string" } } },
);

const CrushEvent = mongoose.model<ICrushEvent>("CrushEvent", CrushEventSchema);
export default CrushEvent;
