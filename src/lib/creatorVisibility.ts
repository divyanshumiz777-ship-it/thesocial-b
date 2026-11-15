/**
 * Who may see a creator's content (reels) — the ONE rule, in two shapes:
 *
 *   - canViewCreatorContent(): the pure decision, shared with
 *     followController.canViewRelationships (a single profile / reel grid).
 *   - filterReelsVisibleTo(): the batched form for feeds and explore lists,
 *     which used to apply no rule at all — a creator who blocked you, or whose
 *     profile is "Only me", still showed up in your personalized feed,
 *     trending, tag pages and search.
 *
 * Rule (unchanged from canViewRelationships):
 *   own content → always
 *   blocked in either direction → never
 *   deactivated account → never (its reels are already isDeleted, this is the
 *     belt-and-braces check for a reel that slipped through)
 *   public → yes; friends → friends only; followers → accepted followers or
 *   friends; private → no.
 *
 * Deleted accounts are NOT excluded: their posted content deliberately stays
 * up, attributed to "Deleted user" (account-deletion policy).
 */

import { Types } from "mongoose";
import User from "../models/User.ts";
import Follow from "../models/Follow.ts";
import { getProfileVisibility, type ProfileVisibility } from "./profilePrivacy.ts";

export interface CreatorVisibilityInput {
  viewerId: string | null | undefined;
  creatorId: string;
  visibility: ProfileVisibility;
  /** Either side has blocked the other. */
  blocked: boolean;
  isFriend: boolean;
  isFollower: boolean;
  accountStatus?: string | null;
}

export function canViewCreatorContent(input: CreatorVisibilityInput): boolean {
  if (input.viewerId && input.viewerId === input.creatorId) return true;
  if (input.blocked) return false;
  if (input.accountStatus === "deactivated") return false;
  switch (input.visibility) {
    case "public":
      return true;
    case "friends":
      return input.isFriend;
    case "followers":
      return input.isFollower || input.isFriend;
    default:
      return false; // private
  }
}

/** creator_id may be a populated user doc, an ObjectId, or a string. */
function creatorIdOf(reel: any): string | null {
  const raw = reel?.creator_id;
  if (!raw) return null;
  if (typeof raw === "string") return raw;
  if (raw instanceof Types.ObjectId) return raw.toString();
  if (raw._id) return raw._id.toString();
  return typeof raw.toString === "function" ? raw.toString() : null;
}

const idsInclude = (list: unknown, id: string): boolean =>
  Array.isArray(list) && list.some((x) => x?.toString?.() === id);

/**
 * Drops reels the viewer may not see, preserving order. Four batched reads at
 * most, whatever the list size. Fails CLOSED: if the lookups throw, only the
 * viewer's own reels are returned — a feed showing too little is recoverable,
 * one showing a blocker's content is not.
 */
export async function filterReelsVisibleTo<T>(
  viewerId: string | null | undefined,
  reels: T[],
): Promise<T[]> {
  if (reels.length === 0) return reels;

  const creatorIds = [
    ...new Set(reels.map(creatorIdOf).filter((id): id is string => !!id)),
  ];
  const otherIds = creatorIds.filter((id) => id !== viewerId && Types.ObjectId.isValid(id));
  if (otherIds.length === 0) {
    return reels.filter((r) => creatorIdOf(r) === viewerId);
  }

  try {
    const [creators, viewer] = await Promise.all([
      User.find({ _id: { $in: otherIds } })
        .select("settings.privacy.profileVisibility blockedUsers accountStatus")
        .lean(),
      viewerId && Types.ObjectId.isValid(viewerId)
        ? User.findById(viewerId).select("blockedUsers friends").lean()
        : Promise.resolve(null),
    ]);

    const restrictedIds = creators
      .filter((u: any) => {
        const v = getProfileVisibility(u);
        return v === "followers";
      })
      .map((u: any) => u._id);
    const followedIds = new Set<string>(
      viewerId && restrictedIds.length
        ? (
            await Follow.find({
              follower: viewerId,
              followee: { $in: restrictedIds },
              status: "accepted",
            })
              .select("followee")
              .lean()
          ).map((f: any) => f.followee.toString())
        : [],
    );

    const allowed = new Set<string>();
    for (const u of creators as any[]) {
      const id = u._id.toString();
      const blocked =
        !!viewerId &&
        (idsInclude(u.blockedUsers, viewerId) || idsInclude((viewer as any)?.blockedUsers, id));
      if (
        canViewCreatorContent({
          viewerId,
          creatorId: id,
          visibility: getProfileVisibility(u),
          blocked,
          isFriend: idsInclude((viewer as any)?.friends, id),
          isFollower: followedIds.has(id),
          accountStatus: u.accountStatus,
        })
      ) {
        allowed.add(id);
      }
    }

    return reels.filter((r) => {
      const id = creatorIdOf(r);
      return !!id && (id === viewerId || allowed.has(id));
    });
  } catch (error) {
    console.error("filterReelsVisibleTo failed — returning only the viewer's own reels:", error);
    return reels.filter((r) => creatorIdOf(r) === viewerId);
  }
}
