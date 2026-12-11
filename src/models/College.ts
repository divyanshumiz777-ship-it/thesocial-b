import mongoose, { Schema, Types } from "mongoose";

/**
 * A college on the platform (CLAUDE.md §6.1, §7). Students become
 * tier "college" by verifying an email on one of `domains` whose local part
 * matches `studentEmailRegex` (roll-number pattern) — faculty and staff
 * addresses on the same domain don't match it and are rejected.
 */
export interface ICollege {
  _id: Types.ObjectId;
  name: string;
  slug: string;
  domains: string[];
  /** Matched against the WHOLE lower-cased email, e.g. ^\d{10}@mmmut\.ac\.in$ */
  studentEmailRegex: string;
  defaultServerId?: Types.ObjectId;
  active: boolean;
}

const CollegeSchema = new Schema<ICollege>(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, trim: true, lowercase: true },
    domains: { type: [String], required: true },
    studentEmailRegex: { type: String, required: true },
    defaultServerId: { type: Schema.Types.ObjectId, ref: "DiscordServer" },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);

CollegeSchema.index({ slug: 1 }, { unique: true });
CollegeSchema.index({ domains: 1 });

const College = mongoose.model<ICollege>("College", CollegeSchema);
export default College;
