import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const explicit = vi.fn().mockResolvedValue({});
vi.mock("cloudinary", () => ({
  v2: { config: vi.fn(), uploader: { explicit: (...args: unknown[]) => explicit(...args), upload_stream: vi.fn() } },
}));

import { pregenerateReelRenditions, REEL_RENDITION_TRANSFORMS } from "../src/lib/cloudinary.ts";

beforeEach(() => {
  explicit.mockClear();
  process.env.CLOUDINARY_API_SECRET = "test-secret";
});

describe("reel rendition pre-build", () => {
  it("asks Cloudinary for both renditions, in the background, as mp4", () => {
    pregenerateReelRenditions("https://res.cloudinary.com/demo/video/upload/v1700000000/reels/abc123.mov");
    expect(explicit).toHaveBeenCalledTimes(1);
    const [publicId, opts] = explicit.mock.calls[0];
    expect(publicId).toBe("reels/abc123");
    expect(opts).toMatchObject({ type: "upload", resource_type: "video", eager_async: true });
    expect(opts.eager).toEqual(REEL_RENDITION_TRANSFORMS.map((t) => ({ raw_transformation: t, format: "mp4" })));
  });

  it("ignores anything that isn't a Cloudinary video URL", () => {
    pregenerateReelRenditions("https://example.com/video.mp4");
    expect(explicit).not.toHaveBeenCalled();
  });

  it("uses exactly the transformations the app requests", () => {
    // The app builds rendition URLs from REEL_TRANSFORMS; if these drift
    // apart, pre-built renditions are never used.
    const mobileSrc = fs.readFileSync(
      path.resolve(__dirname, "../../mobile/src/lib/reelQuality.ts"),
      "utf8",
    );
    const medium = mobileSrc.match(/medium:\s*"([^"]+)"/)?.[1];
    const low = mobileSrc.match(/low:\s*"([^"]+)"/)?.[1];
    expect([medium, low]).toEqual([...REEL_RENDITION_TRANSFORMS]);
  });
});
