import { describe, it, expect, afterEach } from "vitest";
import { deriveVideoThumbnailUrl, isOwnCloudinaryUrl } from "../src/lib/cloudinary.ts";

describe("deriveVideoThumbnailUrl", () => {
  it("inserts so_0 right after /upload/, before the version segment, and swaps the extension to .jpg", () => {
    const videoUrl =
      "https://res.cloudinary.com/dt15dfgkw/video/upload/v1784958307/discord_clone/videos/xyz123.mp4";
    expect(deriveVideoThumbnailUrl(videoUrl)).toBe(
      "https://res.cloudinary.com/dt15dfgkw/video/upload/so_0/v1784958307/discord_clone/videos/xyz123.jpg",
    );
  });

  it("handles a video URL with no version segment", () => {
    const videoUrl = "https://res.cloudinary.com/dt15dfgkw/video/upload/discord_clone/videos/xyz123.webm";
    expect(deriveVideoThumbnailUrl(videoUrl)).toBe(
      "https://res.cloudinary.com/dt15dfgkw/video/upload/so_0/discord_clone/videos/xyz123.jpg",
    );
  });

  it("returns undefined for a non-Cloudinary URL", () => {
    expect(deriveVideoThumbnailUrl("https://example.com/video.mp4")).toBeUndefined();
  });

  it("returns undefined for a Cloudinary image (not video) delivery URL", () => {
    const imageUrl = "https://res.cloudinary.com/dt15dfgkw/image/upload/v123/discord_clone/images/pic.png";
    expect(deriveVideoThumbnailUrl(imageUrl)).toBeUndefined();
  });

  it("returns undefined for a malformed/extension-less URL", () => {
    expect(
      deriveVideoThumbnailUrl("https://res.cloudinary.com/dt15dfgkw/video/upload/v123/discord_clone/videos/xyz"),
    ).toBeUndefined();
  });
});

describe("isOwnCloudinaryUrl — createReel media validation", () => {
  const original = process.env.CLOUDINARY_CLOUD_NAME;
  afterEach(() => {
    if (original === undefined) delete process.env.CLOUDINARY_CLOUD_NAME;
    else process.env.CLOUDINARY_CLOUD_NAME = original;
  });

  const OWN = "https://res.cloudinary.com/dt15dfgkw/video/upload/v1700000000/discord_clone/videos/abc.mp4";

  it("accepts a video our upload endpoint produced", () => {
    process.env.CLOUDINARY_CLOUD_NAME = "dt15dfgkw";
    expect(isOwnCloudinaryUrl(OWN)).toBe(true);
    // derived first-frame thumbnail (video resource) is a valid thumbnail
    expect(isOwnCloudinaryUrl(deriveVideoThumbnailUrl(OWN), ["image", "video"])).toBe(true);
  });

  it("rejects other hosts, schemes, clouds and resource types", () => {
    process.env.CLOUDINARY_CLOUD_NAME = "dt15dfgkw";
    for (const bad of [
      "https://evil.example/x.mp4",
      "http://res.cloudinary.com/dt15dfgkw/video/upload/a.mp4",
      "https://res.cloudinary.com/someoneelse/video/upload/a.mp4",
      "https://res.cloudinary.com.evil.example/dt15dfgkw/video/upload/a.mp4",
      "https://user:pw@res.cloudinary.com/dt15dfgkw/video/upload/a.mp4",
      "https://res.cloudinary.com:8443/dt15dfgkw/video/upload/a.mp4",
      "https://res.cloudinary.com/dt15dfgkw/image/upload/a.jpg",
      "https://res.cloudinary.com/dt15dfgkw/video/fetch/https://evil.example/a.mp4",
      "javascript:alert(1)",
      "not a url",
      42,
      null,
    ]) {
      expect(isOwnCloudinaryUrl(bad)).toBe(false);
    }
  });

  it("without CLOUDINARY_CLOUD_NAME any res.cloudinary.com cloud passes (local dev)", () => {
    delete process.env.CLOUDINARY_CLOUD_NAME;
    expect(isOwnCloudinaryUrl("https://res.cloudinary.com/anycloud/video/upload/a.mp4")).toBe(true);
    expect(isOwnCloudinaryUrl("https://evil.example/anycloud/video/upload/a.mp4")).toBe(false);
  });
});
