import {
  v2 as cloudinary,
  UploadApiResponse,
  UploadApiErrorResponse,
  UploadApiOptions,
} from "cloudinary";
import { Readable } from "stream";

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

type CloudinaryUploadOptions = Pick<
  UploadApiOptions,
  "resource_type" | "folder" | "public_id"
>;

const uploadOnCloudinary = (
  buffer: Buffer,
  options: CloudinaryUploadOptions
): Promise<UploadApiResponse> => {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      options,
      (
        error: UploadApiErrorResponse | undefined,
        result: UploadApiResponse | undefined
      ) => {
        if (error) reject(error);
        if (result) resolve(result);
        else
          reject(
            new Error("Cloudinary upload failed without an error or result.")
          );
      }
    );
    Readable.from(buffer).pipe(uploadStream);
  });
};

// Matches a Cloudinary video delivery URL and captures the pieces needed to
// insert a transformation: everything through "/upload/", an optional
// "v<version>/" segment, the public id path, and the original extension.
const CLOUDINARY_VIDEO_URL_PATTERN =
  /^(https?:\/\/res\.cloudinary\.com\/[^/]+\/video\/upload\/)(v\d+\/)?(.+)\.[a-z0-9]+$/i;

// Derives a first-frame thumbnail URL from an already-uploaded Cloudinary
// video URL — no re-upload, no ffmpeg, no eager transform configured at
// upload time. Cloudinary generates (and caches) the frame image lazily the
// first time this derived URL is actually requested. `so_0` = start-offset
// 0 seconds, i.e. the first frame.
//
// Returns undefined (rather than throwing) for any URL that doesn't match
// the expected Cloudinary video shape — callers should treat that as "no
// thumbnail available" and fall back to their existing no-thumbnail UI,
// not fail the whole operation over a thumbnail.
export function deriveVideoThumbnailUrl(videoUrl: string): string | undefined {
  const match = videoUrl.match(CLOUDINARY_VIDEO_URL_PATTERN);
  if (!match) return undefined;
  const [, base, versionSegment = "", publicIdPath] = match;
  return `${base}so_0/${versionSegment}${publicIdPath}.jpg`;
}

// Lower-quality reel renditions, exactly as the app requests them (mobile
// src/lib/reelQuality.ts REEL_TRANSFORMS, always as .mp4) — keep in sync, or
// the app asks for a version nobody pre-built and the first viewer waits for
// Cloudinary to transcode it.
export const REEL_RENDITION_TRANSFORMS = [
  "c_limit,h_1280,q_auto:good,w_1280", // Medium (720p)
  "c_limit,h_854,q_auto:eco,w_854", // Low (480p)
] as const;

/**
 * Asks Cloudinary to build a new reel's Medium and Low renditions in the
 * background (eager_async), so viewers on slower connections get a ready
 * smaller file instead of waiting on a first-request transcode. Fire and
 * forget: if it fails, Cloudinary still builds a rendition on first request.
 */
export function pregenerateReelRenditions(videoUrl: string): void {
  const match = videoUrl.match(CLOUDINARY_VIDEO_URL_PATTERN);
  if (!match || !process.env.CLOUDINARY_API_SECRET) return;
  const publicId = match[3];
  cloudinary.uploader
    .explicit(publicId, {
      type: "upload",
      resource_type: "video",
      eager: REEL_RENDITION_TRANSFORMS.map((t) => ({ raw_transformation: t, format: "mp4" })),
      eager_async: true,
    })
    .catch((err: unknown) => {
      console.warn("[cloudinary] reel rendition pre-build failed:", (err as { message?: string })?.message ?? err);
    });
}

/**
 * True only for an https delivery URL on res.cloudinary.com, inside THIS
 * app's cloud and of one of the given resource types — i.e. something our
 * own upload endpoint produced.
 *
 * createReel used to accept any string as videoUrl/thumbnailUrl: every
 * viewer's device then fetched whatever server a creator pointed it at (an
 * IP-logging tracker, say), and the chat-service downloaded it to generate
 * captions. When CLOUDINARY_CLOUD_NAME is unset (local dev without uploads)
 * the cloud segment can't be checked, so any res.cloudinary.com cloud passes.
 */
export function isOwnCloudinaryUrl(
  value: unknown,
  resourceTypes: Array<"image" | "video" | "raw"> = ["video"],
): boolean {
  if (typeof value !== "string" || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.hostname !== "res.cloudinary.com") return false;
  if (url.username || url.password || url.port) return false;
  const [, cloud, resourceType, deliveryType] = url.pathname.split("/");
  const expectedCloud = process.env.CLOUDINARY_CLOUD_NAME?.trim();
  if (!cloud || (expectedCloud && cloud !== expectedCloud)) return false;
  return (
    (resourceTypes as string[]).includes(resourceType ?? "") && deliveryType === "upload"
  );
}

/**
 * Message attachments arrive as client-supplied {url, type} objects (files
 * are pre-uploaded, then referenced). They were stored as-is, so a sender
 * could post a "document" card titled Invoice.pdf whose url is a phishing
 * page or another app's custom scheme — mobile opens document cards with
 * Linking.openURL. Files (documents, audio, video) must now be our own
 * Cloudinary uploads; images/GIFs/stickers (which also come from GIF
 * providers) must at least be https.
 */
export function isAcceptableClientAttachment(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const a = value as { url?: unknown; type?: unknown };
  if (typeof a.url !== "string") return false;
  const type = typeof a.type === "string" ? a.type : "";
  if (type === "image" || type === "gif" || type === "sticker") {
    try {
      return new URL(a.url).protocol === "https:" && a.url.length <= 2048;
    } catch {
      return false;
    }
  }
  return isOwnCloudinaryUrl(a.url, ["image", "video", "raw"]);
}

export { uploadOnCloudinary };
