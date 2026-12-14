import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeTelegramDuplicateName, prepareTelegramUpload, removeDuplicateNamedCopies } from "./telegram-upload";

afterEach(() => vi.unstubAllGlobals());

describe("Telegram upload preparation", () => {
  it("keeps the original filename and drops numbered copies before upload", () => {
    const copy = new File(["duplicate"], "IMG_1732 (1).jpg");
    const original = new File(["original"], "IMG_1732.jpg");
    const other = new File(["other"], "IMG_1734.jpg");

    expect(normalizeTelegramDuplicateName(copy.name)).toBe("img_1732.jpg");
    expect(removeDuplicateNamedCopies([copy, other, original])).toEqual([other, original]);
  });

  it("allows (1) filenames as separate uploads when requested", () => {
    const copy = new File(["copy"], "IMG_1732 (1).jpg");
    const original = new File(["original"], "IMG_1732.jpg");
    const exactCopy = new File(["exact copy"], "IMG_1732.jpg");

    expect(normalizeTelegramDuplicateName(copy.name, true)).toBe("img_1732 (1).jpg");
    expect(removeDuplicateNamedCopies([copy, original, exactCopy], true)).toEqual([copy, original]);
  });

  it("re-encodes photos at 80% JPEG quality and creates a 320px preview", async () => {
    const qualities: number[] = [];
    const dimensions: Array<[number, number]> = [];
    const bitmap = {
      width: 1600,
      height: 1200,
      close: vi.fn(),
    } as unknown as ImageBitmap;
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: () => dimensions.push([canvas.width, canvas.height]),
      }),
      toBlob: (callback: BlobCallback, mimeType?: string, quality?: number) => {
        qualities.push(quality ?? 0);
        callback(new Blob(["jpeg"], { type: mimeType }));
      },
    } as unknown as HTMLCanvasElement;

    vi.stubGlobal("createImageBitmap", vi.fn(async () => bitmap));
    vi.stubGlobal("document", { createElement: () => canvas } as unknown as Document);
    const original = new File(["original"], "photo.jpeg", { type: "image/jpeg" });

    const result = await prepareTelegramUpload(original);

    expect(qualities).toEqual([0.8, 0.65]);
    expect(dimensions).toEqual([[1600, 1200], [320, 240]]);
    expect(result.file.name).toBe("photo.jpeg");
    expect(result.file.type).toBe("image/jpeg");
    expect(result.thumbnail.name).toBe("telegram-preview.jpg");
    expect(bitmap.close).toHaveBeenCalledOnce();
  });
});
