import mongoose, { Schema, Document, Types } from "mongoose";
import { usernameBaseFromName, usernameCandidates, fallbackUsername } from "../lib/usernameRules.ts";

interface IUser extends Document {
  name: string;
  email: string;
  // Unique public @handle (lib/usernameRules.ts). Assigned automatically at
  // sign-up (save hook below) and changeable in profile settings.
  username?: string;
  // When the user changed their handle themselves — the change cooldown
  // (userController.ts::changeUsername) counts these. Auto-assignment
  // doesn't add an entry, so the first change is always allowed.
  usernameChangedAt?: Date[];
  // E.164 ("+919876543210"), verified by SMS through Firebase — signs in to
  // this account from the phone sign-in screen. Unique across accounts.
  phoneNumber?: string;
  phoneVerifiedAt?: Date;
  // Chat lock: chats listed here are left out of the chat lists (and their
  // push previews) until the secret code is typed into the Chats search bar.
  // codeHash is argon2 and never selected by default.
  chatLock?: {
    codeHash?: string;
    codeSetAt?: Date;
    conversations?: Types.ObjectId[];
    groups?: Types.ObjectId[];
  };
  // ── College platform (CLAUDE.md §5) ──────────────────────────────────
  // Date of birth, set once by the user (it can't be changed afterwards, so
  // the 18+ gate can't be retried). ageVerified18 is derived from it.
  dob?: Date;
  ageVerified18?: boolean;
  // "open" = signed in; "college" = verified a student college email.
  tier?: "open" | "college";
  collegeId?: Types.ObjectId;
  // HMAC of the verified college email (unique: one account per college
  // email, so a banned account's email can't be reused) and an AES-GCM copy
  // used only for crush matching. Neither is selected by default.
  collegeEmailHash?: string;
  collegeEmailEnc?: string;
  collegeVerifiedAt?: Date;
  crushOptIn?: boolean;
  // Open Chat identity: strangers see only this nickname and the tags.
  nickname?: string;
  interests?: string[];
  website?: string;
  location?: string;
  bannerUrl?: string;
  verified?: boolean;
  lastSeen: Date;
  // The away-duration signal for the Catch Me Up digest's eligibility
  // check — distinct from BOTH lastSeen (also bumped by a 15-minute
  // heartbeat while actively online, so it can't tell "just now" from
  // "yesterday") and catchMeUpSeenAt below (tracks digest consumption, not
  // session boundaries). Only ever set in server.ts's markOffline, at a
  // real last-socket-disconnect.
  lastDisconnectedAt?: Date;
  // Separate watermark for the Catch Me Up digest — NOT the same as
  // lastSeen, which gets bumped every 15 minutes by a presence heartbeat
  // (see frontend/components/AuthProvider.tsx) even while the user is
  // actively online, which would make "since you left" always mean "since
  // ~15 minutes ago." This only ever advances when a digest is actually
  // fetched (see digestController.ts).
  catchMeUpSeenAt?: Date;
  // Replaces the old per-creator Stripe Connect "chargesEnabled" account
  // check — under the collect-only Razorpay model (see razorpayClient.ts)
  // there's no per-creator payout account to verify, just an explicit
  // opt-in toggle a creator flips in their settings to show a tip button.
  tipsEnabled?: boolean;
  servers?: Types.ObjectId[];
  roles?: Types.ObjectId[];
  password?: string;
  profilePic?: string;
  about?: string;
  dms?: Types.ObjectId[];
  friends?: Types.ObjectId[];
  blockedUsers?: Types.ObjectId[];
  // Global, per-user "mute" — a brand new, separate, top-level array field,
  // NOT the same as settings.mutedConversations below (that one is
  // per-conversation and stays untouched by this). Muting someone only
  // suppresses notifications FROM them (see notificationController.ts's
  // createNotification) — it never affects message delivery, conversation
  // visibility, or friendship, unlike blockedUsers above.
  mutedUsers?: Types.ObjectId[];
  provider: string;
  providerAccountId?: string;
  // Account lifecycle — see lib/accountStatus.ts. Absent on documents
  // created before this field existed, which reads as "active".
  accountStatus?: "active" | "deactivated" | "deleted";
  deactivatedAt?: Date | null;
  deletedAt?: Date | null;
  // When the user accepted the Terms of Service + Privacy Policy (sign-up).
  termsAcceptedAt?: Date;
  resetPasswordToken?: string;
  resetPasswordExpires?: Date;
  resetPasswordAttempts?: number;
  // TOTP-based 2FA. twoFactorSecret is written as soon as setup starts (see
  // twoFactorController.ts::setup) but twoFactorEnabled only flips to true
  // once the user proves they actually saved it (verifySetup) — an
  // abandoned setup just leaves an unused secret sitting here, harmless
  // since nothing checks it until enabled is true. Both select:false, same
  // as password, so a normal .findById never leaks them.
  twoFactorEnabled?: boolean;
  twoFactorSecret?: string;
  // Argon2 hashes, never plaintext at rest — the plaintext codes are shown
  // to the user exactly once (right after verifySetup, or after a
  // regenerate call) and can't be retrieved again after that.
  twoFactorBackupCodes?: string[];
  createdAt?: Date;
  updatedAt?: Date;
  customStatus?: {
    text?: string;
    emoji?: string;
    expiresAt?: Date;
  };
  settings?: {
    privacy?: {
      profileVisibility?: "public" | "private" | "friends";
      allowDMRequests?: boolean;
      /** Who may see lastSeen — see lib/lastSeenPrivacy.ts. */
      lastSeenVisibility?: "everyone" | "friends" | "nobody";
    };
    notifications?: {
      email?: boolean;
      push?: boolean;
      level?: "all" | "mentions" | "none";
    };
    theme?: string;
    language?: string;
    connectedAccounts?: Array<{ provider: string; accountId: string }>;
    mutedServers?: Types.ObjectId[];
    /** Default audience for new status updates (models/Status.ts). */
    statusPrivacy?: { mode?: "friends" | "except" | "only"; users?: Types.ObjectId[] };
    /** People whose status updates are tucked under "Muted updates". */
    mutedStatusUsers?: Types.ObjectId[];
    mutedConversations?: Types.ObjectId[];
    /** conversationId (string) -> theme name (e.g. "discord") or "custom:#RRGGBB".
     * Absence of a key means "no override, use the app theme" — this is a
     * per-VIEWER preference (lives on this user's own doc), never visible to
     * or shared with the other participant. */
    conversationThemes?: Map<string, string>;
    /** serverId (string) -> per-community notification override. Absence of
     * a key means "no override, use settings.notifications (the global
     * default)" — mirrors the conversationThemes pattern above. Opening a
     * server's "Notification Settings" used to silently write the GLOBAL
     * field, so changing it for one community changed it for every
     * community/DM at once; this is what makes it actually server-scoped. */
    serverNotificationOverrides?: Map<
      string,
      { level?: "all" | "mentions" | "none"; email?: boolean; push?: boolean }
    >;
  };
}

const UserSchema = new Schema<IUser>({
  name: { type: String, trim: true, required: true },
  email: {
    type: String,
    required: [true, "Email is required"],
    unique: true,
    lowercase: true,
    trim: true,
    // Deliberately loose — the request validators already run a full email
    // check. The old pattern rejected plus-addressing (name+tag@gmail.com),
    // apostrophes and any TLD longer than 3 letters (.info, .design, most
    // Google Workspace domains), so those sign-ups passed validation and
    // then failed at save() with a 500.
    match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Please provide a valid email address"],
    index: true,
  },
  username: {
    type: String,
    trim: true,
    lowercase: true,
    maxlength: 30,
  },
  usernameChangedAt: { type: [Date], default: undefined },
  phoneNumber: { type: String, trim: true, unique: true, sparse: true },
  phoneVerifiedAt: { type: Date },
  chatLock: {
    codeHash: { type: String, select: false },
    codeSetAt: { type: Date },
    conversations: { type: [{ type: Schema.Types.ObjectId, ref: "Conversation" }], default: undefined },
    groups: { type: [{ type: Schema.Types.ObjectId, ref: "Group" }], default: undefined },
  },
  website: { type: String, trim: true, default: "", maxlength: 200 },
  location: { type: String, trim: true, default: "", maxlength: 100 },
  bannerUrl: { type: String, default: "" },
  verified: { type: Boolean, default: false },
  password: {
    type: String,
    required: [
      function (this: any) {
        return this.provider === "credentials";
      },
      "Password is required for local accounts",
    ],
    minlength: [6, "Password must be at least 6 characters long"],
    select: false,
  },
  twoFactorEnabled: { type: Boolean, default: false },
  twoFactorSecret: { type: String, select: false },
  twoFactorBackupCodes: { type: [String], select: false, default: undefined },
  profilePic: {
    type: String,
    default: "",
  },
  about: {
    type: String,
    default: "",
    maxlength: 190,
  },
  dms: [{ type: Schema.Types.ObjectId, ref: "DirectMessage" }],
  friends: [{ type: Schema.Types.ObjectId, ref: "User" }],
  blockedUsers: [{ type: Schema.Types.ObjectId, ref: "User" }],
  mutedUsers: [{ type: Schema.Types.ObjectId, ref: "User" }],
  lastSeen: { type: Date, default: Date.now },
  lastDisconnectedAt: { type: Date },
  catchMeUpSeenAt: { type: Date },
  dob: { type: Date },
  ageVerified18: { type: Boolean, default: false },
  tier: { type: String, enum: ["open", "college"], default: "open" },
  collegeId: { type: Schema.Types.ObjectId, ref: "College" },
  collegeEmailHash: { type: String, select: false },
  collegeEmailEnc: { type: String, select: false },
  collegeVerifiedAt: { type: Date },
  crushOptIn: { type: Boolean, default: false },
  nickname: { type: String, trim: true, maxlength: 24 },
  interests: { type: [String], default: undefined },
  tipsEnabled: { type: Boolean, default: false },
  provider: { type: String, default: "credentials" },
  providerAccountId: { type: String },
  accountStatus: {
    type: String,
    enum: ["active", "deactivated", "deleted"],
    default: "active",
    index: true,
  },
  deactivatedAt: { type: Date, default: null },
  deletedAt: { type: Date, default: null },
  termsAcceptedAt: { type: Date },
  servers: [{ type: Schema.Types.ObjectId, ref: "DiscordServer" }],
  roles: [{ type: Schema.Types.ObjectId, ref: "Role" }],
  // Password reset (controllers/passwordResetController.ts): an argon2 hash
  // of the emailed 6-digit code, its expiry, and wrong-guess count. Hidden
  // from default reads like password — a stored code hash must never ride
  // along on a profile response.
  resetPasswordToken: { type: String, select: false },
  resetPasswordExpires: { type: Date, select: false },
  resetPasswordAttempts: { type: Number, select: false },
  customStatus: {
    text: { type: String, maxlength: 128 },
    emoji: { type: String, maxlength: 50 },
    expiresAt: { type: Date },
  },
  settings: {
    privacy: {
      profileVisibility: {
        type: String,
        enum: ["public", "private", "friends"],
        default: "public",
      },
      allowDMRequests: { type: Boolean, default: true },
      lastSeenVisibility: {
        type: String,
        enum: ["everyone", "friends", "nobody"],
        default: "everyone",
      },
    },
    notifications: {
      email: { type: Boolean, default: true },
      push: { type: Boolean, default: true },
      level: {
        type: String,
        enum: ["all", "mentions", "none"],
        default: "all",
      },
    },
    theme: { type: String, default: "light" },
    language: { type: String, default: "en" },
    accessibility: {
      fontScale: {
        type: String,
        enum: ["sm", "md", "lg", "xl"],
        default: "md",
      },
      highContrast: { type: Boolean, default: false },
      motionPreference: {
        type: String,
        enum: ["system", "reduce", "no-preference"],
        default: "system",
      },
    },
    connectedAccounts: [
      {
        provider: { type: String, required: true },
        accountId: { type: String, required: true },
      },
    ],
    mutedServers: [{ type: Schema.Types.ObjectId, ref: "DiscordServer" }],
    statusPrivacy: {
      mode: { type: String, enum: ["friends", "except", "only"], default: "friends" },
      users: [{ type: Schema.Types.ObjectId, ref: "User" }],
    },
    mutedStatusUsers: [{ type: Schema.Types.ObjectId, ref: "User" }],
    mutedConversations: [{ type: Schema.Types.ObjectId, ref: "Conversation" }],
    conversationThemes: { type: Map, of: String, default: undefined },
    serverNotificationOverrides: {
      type: Map,
      of: new Schema(
        {
          level: { type: String, enum: ["all", "mentions", "none"] },
          email: { type: Boolean },
          push: { type: Boolean },
        },
        { _id: false }
      ),
      default: undefined,
    },
  },
}, { timestamps: true });
UserSchema.index({ email: 1 }, { unique: true });
UserSchema.index({ username: 1 }, { unique: true, sparse: true });
UserSchema.index(
  { name: "text", username: "text", email: "text", about: "text" },
  { weights: { name: 10, username: 8, email: 4, about: 1 } }
);
UserSchema.index({ collegeEmailHash: 1 }, { unique: true, sparse: true });
UserSchema.index({ collegeId: 1, crushOptIn: 1 });
UserSchema.index({ lastSeen: 1 });
UserSchema.index({ provider: 1, providerAccountId: 1 });
// "Who has blocked the viewer": User.find({ blockedUsers: viewerId }) runs on
// getServerById and getMessagesByChannelId — the two busiest reads — and
// without this multikey index it scanned the entire users collection.
UserSchema.index({ blockedUsers: 1 });

// Every new account gets a handle. Only for brand-new documents: an existing
// one loaded with a projection that leaves `username` out would otherwise
// look handle-less and get a new one written over its real handle. Older
// handle-less accounts get one at sign-in (lib/username.ts::ensureUsername)
// or from migration 014. Never blocks the save — worst case the account
// starts without a handle and receives one at its next sign-in.
UserSchema.pre("save", async function () {
  if (!this.isNew || this.username || this.accountStatus === "deleted") return;
  try {
    const model = this.constructor as mongoose.Model<IUser>;
    const base = usernameBaseFromName(this.name);
    for (let round = 0; round < 2; round++) {
      const candidates = usernameCandidates(base, 8);
      const taken = new Set(
        (await model.find({ username: { $in: candidates } }).distinct("username")) as string[],
      );
      const free = candidates.find((c) => !taken.has(c));
      if (free) {
        this.username = free;
        return;
      }
    }
    this.username = fallbackUsername(this._id);
  } catch (err) {
    console.error("[User] could not pick a username at sign-up:", err);
  }
});

const User = mongoose.model<IUser>("User", UserSchema);

export default User;
