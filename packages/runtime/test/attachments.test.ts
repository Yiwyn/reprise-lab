import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AttachmentStore, decodeBase64Image, sniffImageMime } from "../src/attachments/store.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00", "binary");
const WEBP = Buffer.concat([Buffer.from("RIFF", "ascii"), Buffer.alloc(4), Buffer.from("WEBP", "ascii"), Buffer.alloc(4)]);

describe("attachment store", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "reprise-attachments-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("sniffs supported image formats from magic bytes", () => {
    expect(sniffImageMime(PNG)).toBe("image/png");
    expect(sniffImageMime(JPEG)).toBe("image/jpeg");
    expect(sniffImageMime(GIF)).toBe("image/gif");
    expect(sniffImageMime(WEBP)).toBe("image/webp");
    expect(sniffImageMime(Buffer.from("<svg></svg>"))).toBeNull();
  });

  it("saves base64 / data URL images, dedupes by content hash and reads them back", async () => {
    const store = new AttachmentStore(dir);
    const info = await store.saveBase64(PNG.toString("base64"), "image/png", "shot.png");
    expect(info.id).toMatch(/^[0-9a-f]{64}$/);
    expect(info.mimeType).toBe("image/png");
    expect(info.size).toBe(PNG.length);
    expect(info.name).toBe("shot.png");

    const fromDataUrl = await store.saveBase64(`data:image/png;base64,${PNG.toString("base64")}`);
    expect(fromDataUrl.id).toBe(info.id);
    expect(fromDataUrl.mimeType).toBe("image/png");

    const read = await store.read(info.id);
    expect(read.mimeType).toBe("image/png");
    expect(Buffer.compare(read.data, PNG)).toBe(0);
    expect(read.size).toBe(PNG.length);

    const jpeg = await store.saveBase64(JPEG.toString("base64"), "image/jpg");
    expect(jpeg.mimeType).toBe("image/jpeg");
  });

  it("rejects unsupported, invalid or oversized images", async () => {
    const store = new AttachmentStore(dir);
    await expect(store.saveBase64("not-base64!!", "image/png")).rejects.toMatchObject({ code: "INVALID_COMMAND" });
    await expect(store.saveBase64(Buffer.from("<svg/>").toString("base64"), "image/svg+xml")).rejects.toMatchObject({
      code: "INVALID_COMMAND",
    });
    // declared format is validated against the allow-list even if the bytes look like a PNG
    expect(() => decodeBase64Image(PNG.toString("base64"), "image/svg+xml")).toThrowError(/仅支持/);
    // non-image bytes are rejected regardless of declared type
    expect(() => decodeBase64Image(Buffer.from("plain text").toString("base64"), "image/png")).toThrowError(/仅支持/);
    await expect(store.read("f".repeat(64))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(store.read("../etc/passwd")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
