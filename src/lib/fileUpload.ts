/* eslint-disable unicorn/prefer-string-replace-all */
type FileType = "image" | "video" | "document" | "audio";

export const FILE_LIMITS = {
  image: 10 * 1024 * 1024,
  video: 100 * 1024 * 1024,
  audio: 25 * 1024 * 1024,
  document: 25 * 1024 * 1024,
};

export const ALLOWED_MIME_TYPES = {
  image: [
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/svg+xml",
  ],
  video: ["video/mp4", "video/webm", "video/quicktime"],
  // audio/webm is what MediaRecorder produces for voice messages in
  // Chrome/Firefox (reported as "audio/webm;codecs=opus" — see
  // normalizeMimeType below, which strips the codec parameter before this
  // list is checked).
  // audio/aac and audio/x-m4a: what Android's file picker reports for
  // voice-recorder and music files sent as documents from the app.
  audio: ["audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "audio/webm", "audio/aac", "audio/x-m4a"],
  // Stored as Cloudinary "raw" files and only ever offered for download.
  document: [
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.presentation",
    "application/rtf",
    "text/plain",
    "text/csv",
    "application/zip",
    "application/x-zip-compressed",
  ],
};

// Browsers report a recorder's MIME type with a codec parameter attached
// (e.g. "audio/webm;codecs=opus"), which never exact-matches the bare
// entries in ALLOWED_MIME_TYPES — strip it before comparing.
function normalizeMimeType(mimeType: string): string {
  return mimeType.split(";")[0].trim().toLowerCase();
}

export function getFileType(
  mimeType: string
): "image" | "video" | "document" | "audio" | "unknown" {
  const normalized = normalizeMimeType(mimeType);
  if (ALLOWED_MIME_TYPES.image.includes(normalized)) return "image";
  if (ALLOWED_MIME_TYPES.video.includes(normalized)) return "video";
  if (ALLOWED_MIME_TYPES.audio.includes(normalized)) return "audio";
  if (ALLOWED_MIME_TYPES.document.includes(normalized)) return "document";
  return "unknown";
}

export function formatFileSize(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return Math.round((bytes / Math.pow(k, i)) * 100) / 100 + " " + sizes[i];
}

export function getFileSizeInMB(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

export function validateFileSize(
  file: File | { size: number },
  fileType: string
): { valid: boolean; error?: string } {
  const limit = FILE_LIMITS[fileType as keyof typeof FILE_LIMITS];

  if (!limit) {
    return { valid: false, error: "Unknown file type" };
  }

  if (file.size > limit) {
    return {
      valid: false,
      error: `File too large. Max size for ${fileType} is ${formatFileSize(
        limit
      )}`,
    };
  }

  return { valid: true };
}

export function validateMimeType(mimeType: string): {
  valid: boolean;
  type?: FileType;
  error?: string;
} {
  const fileType = getFileType(mimeType);

  if (fileType === "unknown") {
    return {
      valid: false,
      error: "File type not supported",
    };
  }

  return {
    valid: true,
    type: fileType,
  };
}

export function validateFile(file: File): {
  valid: boolean;
  type?: FileType;
  error?: string;
} {
  const mimeValidation = validateMimeType(file.type);
  if (!mimeValidation.valid) {
    return mimeValidation;
  }

  const fileType = mimeValidation.type!;

  const sizeValidation = validateFileSize(file, fileType);
  if (!sizeValidation.valid) {
    return sizeValidation;
  }

  return { valid: true, type: fileType };
}

/**
 * The display name stored with an attachment (it's only ever shown as text —
 * the file itself lives at its Cloudinary URL).
 *
 * React Native's FormData percent-encodes every multipart file name
 * ("Quarterly%20Report.pdf"), so that's decoded first. Readable names are kept
 * (spaces, accents, any script) — the old [a-zA-Z0-9._-] allow-list turned
 * "Quarterly Report.pdf" into "Quarterly_20Report.pdf". Path parts, control
 * characters and characters that are unsafe in file names are still removed.
 */
export function sanitizeFilename(filename: string): string {
  let name = String(filename ?? "");
  if (/%[0-9a-f]{2}/i.test(name)) {
    try {
      name = decodeURIComponent(name);
    } catch {
      /* not valid percent-encoding: keep as-is */
    }
  }
  const baseName = name.split(/[/\\]/).pop() || "file";
  const cleaned = baseName
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150);
  return cleaned || "file";
}

// Cloudinary's `resource_type: "auto"` detects PDFs/docs as `image` (it
// treats PDF pages as renderable images), returning a `/image/upload/...pdf`
// delivery URL. That URL 404s/fails to parse for callers expecting an actual
// binary document fetch (e.g. a browser's PDF viewer), because Cloudinary's
// image pipeline — not a plain file passthrough — is now serving it. Videos
// and audio need the dedicated `video` resource type; everything else
// (actual images, gifs, stickers) is safe to store as `image`.
export function getCloudinaryResourceType(
  fileType: string
): "image" | "video" | "raw" {
  if (fileType === "video" || fileType === "audio") return "video";
  if (fileType === "document") return "raw";
  return "image";
}

export function getCloudinaryFolder(fileType: string): string {
  switch (fileType) {
    case "image":
      return "discord_clone/images";
    case "video":
      return "discord_clone/videos";
    case "audio":
      return "discord_clone/audio";
    case "document":
      return "discord_clone/documents";
    default:
      return "discord_clone/files";
  }
}

export function generateUploadId(): string {
  return Math.random().toString(36).substring(2) + Date.now().toString(36);
}

export function getFileExtension(filename: string): string {
  const lastDotIndex = filename.lastIndexOf(".");
  return lastDotIndex > 0
    ? filename.substring(lastDotIndex + 1).toLowerCase()
    : "";
}

export function isImage(mimeType: string): boolean {
  return mimeType.startsWith("image/");
}

export function isVideo(mimeType: string): boolean {
  return mimeType.startsWith("video/");
}

export function isAudio(mimeType: string): boolean {
  return mimeType.startsWith("audio/");
}
