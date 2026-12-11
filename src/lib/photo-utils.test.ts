import { describe, expect, it } from "vitest";
import { hashFileSha256 } from "./image-hash";
import { dateFromFileName, filterPairedOriginals, findSimilarGroups, hammingDistance, isSupportedImageFile } from "./photo-utils";

function file(name: string): File {
  return new File(["photo"], name, { type: "image/heic" });
}

describe("filterPairedOriginals", () => {
  it("keeps the edited file and skips its matching original regardless of extension case", () => {
    const result = filterPairedOriginals([
      file("2026_IMG_01_EDIT.heic"),
      file("2026_IMG_01_ORIG.HEIC"),
      file("2026_IMG_02_ORIG.heic"),
    ]);

    expect(result.files.map(({ name }) => name)).toEqual([
      "2026_IMG_01_EDIT.heic",
      "2026_IMG_02_ORIG.heic",
    ]);
    expect(result.skippedOriginals).toBe(1);
  });

  it("does not pair files with the same name from different folders", () => {
    const edit = file("IMG_01_EDIT.heic");
    const original = file("IMG_01_ORIG.heic");
    Object.defineProperty(edit, "webkitRelativePath", { value: "Trip/IMG_01_EDIT.heic" });
    Object.defineProperty(original, "webkitRelativePath", { value: "Work/IMG_01_ORIG.heic" });

    expect(filterPairedOriginals([edit, original]).skippedOriginals).toBe(0);
  });
});

describe("supported image detection", () => {
  it("recognizes supported extensions even when the browser omits the MIME type", () => {
    expect(isSupportedImageFile({ name: "photo.jpeg", type: "" })).toBe(true);
    expect(isSupportedImageFile({ name: "photo.heic", type: "" })).toBe(true);
    expect(isSupportedImageFile({ name: "notes.txt", type: "" })).toBe(false);
  });
});

describe("dates in filenames", () => {
  it("extracts a valid date from camera-style names and rejects invalid dates", () => {
    expect(dateFromFileName("2026_06_14_07_46_53_IMG_0429.HEIC")).toBe("2026-06-14");
    expect(dateFromFileName("IMG_2024-02-29_EDIT.jpg")).toBe("2024-02-29");
    expect(dateFromFileName("2026_02_30_IMG_0429.jpg")).toBeNull();
    expect(dateFromFileName("IMG_0429.jpg")).toBeNull();
  });
});

describe("SHA-256 fallback", () => {
  it("hashes files without SubtleCrypto", async () => {
    expect(await hashFileSha256(new Blob(["hello"]), null)).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });
});

describe("similar image groups", () => {
  it("calculates hash distance and groups exact and visually close images", () => {
    expect(hammingDistance("0000000000000000", "0000000000000003")).toBe(2);
    const groups = findSimilarGroups([
      { id: "one", sha256: "same", perceptualHash: "0000000000000000" },
      { id: "copy", sha256: "same", perceptualHash: "ffffffffffffffff" },
      { id: "near", sha256: "different", perceptualHash: "0000000000000007" },
      { id: "other", sha256: "other", perceptualHash: "ffffffff00000000" },
    ]);

    expect(groups).toEqual([
      { ids: ["one", "copy", "near"], kind: "similar" },
    ]);
  });

  it("uses the configured perceptual-hash distance boundary", () => {
    const makeHash = (flippedSegments: number) => {
      const bits = Array.from({ length: 64 }, (_, index) =>
        index < flippedSegments ? "1" : "0",
      ).join("");
      return BigInt(`0b${bits}`).toString(16).padStart(16, "0");
    };
    const zero = "0000000000000000";
    const photo = (id: string, perceptualHash: string) => ({
      id,
      sha256: id,
      perceptualHash,
    });

    expect(findSimilarGroups([photo("base", zero), photo("eight", makeHash(8))])).toHaveLength(1);
    expect(findSimilarGroups([photo("base", zero), photo("nine", makeHash(9))])).toHaveLength(0);
  });
});
