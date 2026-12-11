import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareTelegramUpload } from "./telegram-upload";

afterEach(() => vi.unstubAllGlobals());

describe("Telegram upload preparation", () => {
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
