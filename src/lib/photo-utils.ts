export interface PhotoFileSelection {
  files: File[];
  skippedOriginals: number;
}

function variantName(file: Pick<File, "name" | "webkitRelativePath">): { base: string; variant: "edit" | "orig" } | null {
  const path = file.webkitRelativePath || file.name;
  const separator = path.lastIndexOf("/");
  const directory = separator >= 0 ? path.slice(0, separator + 1).toLocaleLowerCase() : "";
  const fileName = path.slice(separator + 1);
  const dot = fileName.lastIndexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const match = /^(.*?)[_\s-](edit|orig)$/i.exec(stem);
  if (!match) return null;
  return {
    base: `${directory}${match[1].toLocaleLowerCase()}`,
    variant: match[2].toLocaleLowerCase() as "edit" | "orig",
  };
}

export function filterPairedOriginals(files: File[]): PhotoFileSelection {
  const editNames = new Set(
    files
      .map(variantName)
      .filter((name): name is NonNullable<typeof name> => name?.variant === "edit")
      .map(({ base }) => base),
  );
  const result = files.filter((file) => {
    const variant = variantName(file);
    return variant?.variant !== "orig" || !editNames.has(variant.base);
  });
  return { files: result, skippedOriginals: files.length - result.length };
}

export function isHeicFile(file: Pick<File, "name" | "type">): boolean {
  return /(?:\.heic|\.heif)$/i.test(file.name) || /image\/hei[cf]/i.test(file.type);
}

export function isSupportedImageFile(file: Pick<File, "name" | "type">): boolean {
  return isHeicFile(file) ||
    /\.(?:jpe?g|png|webp|avif)$/i.test(file.name) ||
    /^image\/(?:jpeg|png|webp|avif)$/i.test(file.type);
}

export function dateFromFileName(fileName: string): string | null {
  const match = /(?:^|[^0-9])(\d{4})[_-](\d{1,2})[_-](\d{1,2})(?=[_-]|$)/.exec(fileName);
  if (!match) return null;
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) return null;
  return `${yearText}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function hammingDistance(left: string, right: string): number {
  if (left.length !== right.length) return Number.POSITIVE_INFINITY;
  let value = BigInt(`0x${left}`) ^ BigInt(`0x${right}`);
  let distance = 0;
  while (value > 0n) {
    distance += Number(value & 1n);
    value >>= 1n;
  }
  return distance;
}

export interface SimilarPhoto {
  id: string;
  sha256: string;
  perceptualHash: string;
}

export interface SimilarGroup {
  ids: string[];
  kind: "identical" | "similar";
}

export function findSimilarGroups(photos: SimilarPhoto[], maxDistance = 8): SimilarGroup[] {
  const parents = photos.map((_, index) => index);
  const find = (index: number): number => {
    if (parents[index] !== index) parents[index] = find(parents[index]);
    return parents[index];
  };
  const union = (left: number, right: number) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parents[rightRoot] = leftRoot;
  };

  const exactHashes = new Map<string, number>();
  const perceptualHashes = new Map<string, number>();
  photos.forEach((photo, index) => {
    const previousExact = exactHashes.get(photo.sha256);
    if (previousExact !== undefined) union(previousExact, index);
    else exactHashes.set(photo.sha256, index);

    const previousPerceptual = perceptualHashes.get(photo.perceptualHash);
    if (previousPerceptual !== undefined) union(previousPerceptual, index);
    else perceptualHashes.set(photo.perceptualHash, index);
  });

  const buckets = new Map<string, number[]>();
  const segments = (hash: string) => {
    const bits = BigInt(`0x${hash}`).toString(2).padStart(64, "0");
    const pieces: string[] = [];
    let cursor = 0;
    for (let index = 0; index < 8; index += 1) {
      pieces.push(bits.slice(cursor, cursor + 7));
      cursor += 7;
    }
    pieces.push(bits.slice(cursor));
    return pieces;
  };

  for (const index of perceptualHashes.values()) {
    const photo = photos[index];
    for (const [segmentIndex, segment] of segments(photo.perceptualHash).entries()) {
      const key = `${segmentIndex}:${segment}`;
      const bucket = buckets.get(key) ?? [];
      bucket.push(index);
      buckets.set(key, bucket);
    }
  }

  const checkedPairs = new Set<string>();
  for (const indices of buckets.values()) {
    for (let left = 0; left < indices.length; left += 1) {
      for (let right = left + 1; right < indices.length; right += 1) {
        const first = indices[left];
        const second = indices[right];
        const pairKey = `${first}:${second}`;
        if (checkedPairs.has(pairKey)) continue;
        checkedPairs.add(pairKey);
        const a = photos[first];
        const b = photos[second];
        const exact = a.sha256 === b.sha256;
        if (exact || hammingDistance(a.perceptualHash, b.perceptualHash) <= maxDistance) {
          union(first, second);
        }
      }
    }
  }

  const grouped = new Map<number, number[]>();
  parents.forEach((_, index) => {
    const root = find(index);
    const group = grouped.get(root) ?? [];
    group.push(index);
    grouped.set(root, group);
  });

  return Array.from(grouped.values())
    .filter((group) => group.length > 1)
    .map((group) => ({
      ids: group.map((index) => photos[index].id),
      kind: group.every((index) => photos[index].sha256 === photos[group[0]].sha256)
        ? "identical"
        : "similar",
    }));
}

export function perceptualHashFromPixels(pixels: Uint8ClampedArray): string {
  if (pixels.length !== 32 * 32 * 4) {
    throw new Error("Perceptual hash membutuhkan gambar grayscale 32 × 32.");
  }
  const gray = new Float64Array(32 * 32);
  for (let index = 0; index < gray.length; index += 1) {
    const offset = index * 4;
    gray[index] = pixels[offset] * 0.299 + pixels[offset + 1] * 0.587 + pixels[offset + 2] * 0.114;
  }

  const coefficients: number[] = [];
  for (let vertical = 0; vertical < 8; vertical += 1) {
    for (let horizontal = 0; horizontal < 8; horizontal += 1) {
      let total = 0;
      for (let y = 0; y < 32; y += 1) {
        for (let x = 0; x < 32; x += 1) {
          total +=
            gray[y * 32 + x] *
            Math.cos(((2 * x + 1) * horizontal * Math.PI) / 64) *
            Math.cos(((2 * y + 1) * vertical * Math.PI) / 64);
        }
      }
      coefficients.push(total);
    }
  }
  const medianValues = coefficients.slice(1).sort((a, b) => a - b);
  const median = medianValues[Math.floor(medianValues.length / 2)];
  return coefficients.reduce(
    (hash, coefficient) => `${hash}${coefficient > median ? "1" : "0"}`,
    "",
  ).padEnd(64, "0").slice(0, 64).replace(/.{4}/g, (chunk) => parseInt(chunk, 2).toString(16));
}
