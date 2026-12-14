export interface TelegramUploadAsset {
  file: File;
  thumbnail: File;
}

export function normalizeTelegramDuplicateName(name: string, allowNumberedCopies = false): string {
  const normalized = name.toLocaleLowerCase();
  return allowNumberedCopies ? normalized : normalized.replace(/\s*\(\d+\)(?=\.[^.]+$)/, "");
}

export function removeDuplicateNamedCopies<T extends Pick<File, "name">>(
  files: T[],
  allowNumberedCopies = false,
): T[] {
  const winners = new Map<string, T>();
  const isNumberedCopy = (name: string) => /\s*\(\d+\)(?=\.[^.]+$)/.test(name);

  for (const file of files) {
    const key = normalizeTelegramDuplicateName(file.name, allowNumberedCopies);
    const current = winners.get(key);
    if (!current || (!allowNumberedCopies && isNumberedCopy(current.name) && !isNumberedCopy(file.name))) {
      winners.set(key, file);
    }
  }

  return files.filter((file) =>
    winners.get(normalizeTelegramDuplicateName(file.name, allowNumberedCopies)) === file,
  );
}

function canvasBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error("Browser gagal menyiapkan foto untuk Telegram."));
        return;
      }
      resolve(blob);
    }, "image/jpeg", quality);
  });
}

export async function prepareTelegramUpload(file: File): Promise<TelegramUploadAsset> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (error) {
    throw new Error(`Foto ${file.name} tidak dapat diproses untuk upload: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("Browser tidak menyediakan canvas untuk kompresi foto.");

    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    context.drawImage(bitmap, 0, 0);
    const compressed = await canvasBlob(canvas, 0.8);
    const output = new File([compressed], file.name, {
      type: "image/jpeg",
      lastModified: file.lastModified,
    });

    const scale = Math.min(1, 320 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const thumbnailBlob = await canvasBlob(canvas, 0.65);
    const thumbnail = new File([thumbnailBlob], "telegram-preview.jpg", {
      type: "image/jpeg",
      lastModified: file.lastModified,
    });

    return { file: output, thumbnail };
  } finally {
    bitmap.close();
  }
}
