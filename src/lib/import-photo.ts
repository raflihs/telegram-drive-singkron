import exifr from "exifr";
import { hashFileSha256 } from "./image-hash";
import { dateFromFileName, isHeicFile, perceptualHashFromPixels } from "./photo-utils";
import type { PhotoMedia, PhotoRecord } from "./photo-library";

export interface ImportedPhoto {
  record: PhotoRecord;
  media: PhotoMedia;
}

type ExifData = Record<string, unknown>;

function toFiniteNumber(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatLocalDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function dateFromExif(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return formatLocalDate(value);
  if (typeof value !== "string") return null;
  const match = /^(\d{4})[:/-](\d{2})[:/-](\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?/.exec(value);
  if (!match) return null;
  const [, year, month, day, hour = "00", minute = "00", second = "00"] = match;
  return `${year}-${month}-${day}T${hour}:${minute}:${second}`;
}

function toBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Preview foto tidak dapat dibuat."))),
      "image/jpeg",
      0.9,
    );
  });
}

async function makePreview(source: Blob): Promise<{ preview: Blob; width: number; height: number; hash: string }> {
  const bitmap = await createImageBitmap(source);
  const width = bitmap.width;
  const height = bitmap.height;
  const scale = Math.min(1, 1800 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    bitmap.close();
    throw new Error("Browser tidak dapat membaca pixel foto.");
  }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

  const hashCanvas = document.createElement("canvas");
  hashCanvas.width = 32;
  hashCanvas.height = 32;
  const hashContext = hashCanvas.getContext("2d", { willReadFrequently: true });
  if (!hashContext) {
    bitmap.close();
    throw new Error("Browser tidak dapat menganalisis kemiripan foto.");
  }
  hashContext.drawImage(bitmap, 0, 0, 32, 32);
  const hash = perceptualHashFromPixels(hashContext.getImageData(0, 0, 32, 32).data);
  bitmap.close();
  return { preview: await toBlob(canvas), width, height, hash };
}

async function parseExif(file: File): Promise<ExifData> {
  try {
    return (await exifr.parse(file, { gps: true })) ?? {};
  } catch (error) {
    console.warn(`Metadata EXIF tidak dapat dibaca untuk ${file.name}.`, error);
    return {};
  }
}

function createPhotoId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    bytes.forEach((_, index) => { bytes[index] = Math.floor(Math.random() * 256); });
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function importPhoto(file: File): Promise<ImportedPhoto> {
  const exif = await parseExif(file);
  const heic = isHeicFile(file);
  let previewSource: Blob = file;
  if (heic) {
    const { heicTo } = await import("heic-to");
    previewSource = await heicTo({ blob: file, type: "image/jpeg", quality: 0.94 });
  }
  const { preview, width, height, hash } = await makePreview(previewSource);
  const sha256 = await hashFileSha256(file);
  const filenameDate = dateFromFileName(file.name);
  const dateTaken =
    dateFromExif(exif.DateTimeOriginal ?? exif.CreateDate ?? exif.ModifyDate) ??
    (filenameDate ? `${filenameDate}T00:00:00` : null) ??
    formatLocalDate(new Date(file.lastModified));
  const make = typeof exif.Make === "string" ? exif.Make.trim() : "";
  const model = typeof exif.Model === "string" ? exif.Model.trim() : "";
  const camera = model.toLocaleLowerCase().startsWith(make.toLocaleLowerCase())
    ? model
    : [make, model].filter(Boolean).join(" ");
  const id = createPhotoId();

  return {
    record: {
      id,
      fileName: file.name,
      mimeType: file.type || (heic ? "image/heic" : "image/jpeg"),
      fileSize: file.size,
      dateTaken,
      camera,
      width,
      height,
      iso: toFiniteNumber(exif.ISO),
      focalLength: toFiniteNumber(exif.FocalLength),
      latitude: toFiniteNumber(exif.latitude),
      longitude: toFiniteNumber(exif.longitude),
      sha256,
      perceptualHash: hash,
      isHeic: heic,
      isFavorite: false,
      tags: [],
    },
    media: { id, source: file, preview },
  };
}
