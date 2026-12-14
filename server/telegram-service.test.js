import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { TelegramService } from "./telegram-service.mjs";

const temporaryDirectories = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

describe("Telegram upload jobs", () => {
  it("skips existing names and uploads new JPG files as documents in order", async () => {
    vi.stubEnv("TELEGRAM_API_ID", "12345");
    vi.stubEnv("TELEGRAM_API_HASH", "test-api-hash");
    const directory = await mkdtemp(path.join(os.tmpdir(), "luma-upload-"));
    temporaryDirectories.push(directory);
    const duplicatePath = path.join(directory, "duplicate.jpg");
    const duplicateCopyPath = path.join(directory, "duplicate-copy.jpg");
    const newPath = path.join(directory, "new.jpg");
    const newCopyPath = path.join(directory, "new-copy.jpg");
    const duplicateThumbPath = path.join(directory, "duplicate-preview.jpg");
    const duplicateCopyThumbPath = path.join(directory, "duplicate-copy-preview.jpg");
    const newThumbPath = path.join(directory, "new-preview.jpg");
    const newCopyThumbPath = path.join(directory, "new-copy-preview.jpg");
    await Promise.all([
      writeFile(duplicatePath, "duplicate"),
      writeFile(duplicateCopyPath, "duplicate-copy"),
      writeFile(newPath, "new-image"),
      writeFile(newCopyPath, "new-image-copy"),
      writeFile(duplicateThumbPath, "duplicate-preview"),
      writeFile(duplicateCopyThumbPath, "duplicate-copy-preview"),
      writeFile(newThumbPath, "new-preview"),
      writeFile(newCopyThumbPath, "new-copy-preview"),
    ]);

    const uploaded = [];
    let uploadedThumbData;
    const client = {
      connected: true,
      async checkAuthorization() { return true; },
      async *iterMessages() {
        yield {
          document: {
            attributes: [{ className: "DocumentAttributeFilename", fileName: "DUPLICATE.JPG" }],
          },
        };
      },
      async sendFile(channel, options) {
        uploaded.push({ channel, options });
        uploadedThumbData = await options.thumb.arrayBuffer();
        options.progressCallback(0.5);
        options.progressCallback(1);
      },
    };
    const service = new TelegramService({ write: vi.fn() }, {
      channelId: "123",
      channelAccessHash: "456",
    });
    service.client = client;

    const created = await service.createUploadJob([
      { path: duplicatePath, originalname: "duplicate.jpg", size: 9 },
      { path: duplicateCopyPath, originalname: "duplicate (1).jpg", size: 14 },
      { path: newPath, originalname: "new.jpg", size: 9 },
      { path: newCopyPath, originalname: "new (1).jpg", size: 14 },
    ], [
      { path: duplicateThumbPath, size: 3 },
      { path: duplicateCopyThumbPath, size: 3 },
      { path: newThumbPath, size: 3 },
      { path: newCopyThumbPath, size: 3 },
    ]);
    await service.uploadRunner;
    const result = service.getJob(created.id);

    expect(result.files.map((file) => file.status)).toEqual(["skipped", "skipped", "complete", "skipped"]);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0].options.forceDocument).toBe(true);
    expect(uploaded[0].options.file.name).toBe("new.jpg");
    expect(uploaded[0].options.thumb.name).toBe("new-preview.jpg");
    expect(Buffer.from(uploadedThumbData).toString()).toBe("new-preview");
    expect(uploaded[0].options.progressCallback.isCanceled).toBe(false);
  });

  it("increments the retry counter when failed files are retried", async () => {
    vi.stubEnv("TELEGRAM_API_ID", "12345");
    vi.stubEnv("TELEGRAM_API_HASH", "test-api-hash");
    const directory = await mkdtemp(path.join(os.tmpdir(), "luma-retry-"));
    temporaryDirectories.push(directory);
    const filePath = path.join(directory, "retry.jpg");
    await writeFile(filePath, "retry-image");
    let attempts = 0;
    const client = {
      connected: true,
      async checkAuthorization() { return true; },
      async *iterMessages() {},
      async sendFile() {
        attempts += 1;
        if (attempts === 1) throw new Error("Temporary upload failure.");
      },
    };
    const service = new TelegramService({ write: vi.fn() }, {
      channelId: "123",
      channelAccessHash: "456",
    });
    service.client = client;

    const created = await service.createUploadJob([
      { path: filePath, originalname: "retry.jpg", size: 11 },
    ]);
    await service.uploadRunner;
    expect(service.getJob(created.id).retryCount).toBe(0);

    await service.retryJob(created.id);
    await service.uploadRunner;

    expect(service.getJob(created.id)).toMatchObject({
      retryCount: 1,
      status: "complete",
    });
  });

  it("allows numbered filename variants on mobile while still skipping exact existing names", async () => {
    vi.stubEnv("TELEGRAM_API_ID", "12345");
    vi.stubEnv("TELEGRAM_API_HASH", "test-api-hash");
    const directory = await mkdtemp(path.join(os.tmpdir(), "luma-mobile-upload-"));
    temporaryDirectories.push(directory);
    const numberedPath = path.join(directory, "photo-numbered.jpg");
    await writeFile(numberedPath, "numbered-photo");
    const uploadedNames = [];
    const client = {
      connected: true,
      async checkAuthorization() { return true; },
      async *iterMessages() {
        yield {
          document: {
            attributes: [{ className: "DocumentAttributeFilename", fileName: "photo.jpg" }],
          },
        };
      },
      async sendFile(channel, options) {
        uploadedNames.push(options.file.name);
      },
    };
    const service = new TelegramService({ write: vi.fn() }, {
      channelId: "123",
      channelAccessHash: "456",
    });
    service.client = client;

    const strictScan = await service.scanDuplicateFilenames(["photo (1).jpg"]);
    const mobileScan = await service.scanDuplicateFilenames(
      ["photo (1).jpg", "photo.jpg"],
      { allowNumberedCopies: true },
    );
    const created = await service.createUploadJob([
      { path: numberedPath, originalname: "photo (1).jpg", size: 14 },
    ], [], { allowNumberedCopies: true });
    await service.uploadRunner;

    expect(strictScan.duplicates).toEqual(["photo (1).jpg"]);
    expect(mobileScan.duplicates).toEqual(["photo.jpg"]);
    expect(service.getJob(created.id).files[0].status).toBe("complete");
    expect(uploadedNames).toEqual(["photo (1).jpg"]);
  });
});

describe("Telegram Drive library", () => {
  it("scans upload candidates in batches of 100 using one channel listing", async () => {
    vi.stubEnv("TELEGRAM_API_ID", "12345");
    vi.stubEnv("TELEGRAM_API_HASH", "test-api-hash");
    let channelScans = 0;
    const service = new TelegramService({ write: vi.fn() }, {
      channelId: "123",
      channelAccessHash: "456",
    });
    service.client = {
      connected: true,
      async checkAuthorization() { return true; },
      async *iterMessages() {
        channelScans += 1;
        yield {
          document: {
            attributes: [{ className: "DocumentAttributeFilename", fileName: "photo-0.jpg" }],
          },
        };
        yield {
          document: {
            attributes: [{ className: "DocumentAttributeFilename", fileName: "photo-100.jpg" }],
          },
        };
      },
    };

    const firstBatch = await service.scanDuplicateFilenames([
      ...Array.from({ length: 99 }, (_, index) => `photo-${index}.jpg`),
      "photo-0 (1).jpg",
    ]);
    const secondBatch = await service.scanDuplicateFilenames(
      Array.from({ length: 5 }, (_, index) => `photo-${index + 100}.jpg`),
    );

    expect(firstBatch.duplicates).toEqual(["photo-0.jpg", "photo-0 (1).jpg"]);
    expect(secondBatch.duplicates).toEqual(["photo-100.jpg"]);
    expect(channelScans).toBe(1);
    await expect(service.scanDuplicateFilenames(
      Array.from({ length: 101 }, (_, index) => `photo-${index}.jpg`),
    )).rejects.toThrow("maksimal 100");
  });

  it("uses a manually named existing channel without creating a new one", async () => {
    vi.stubEnv("TELEGRAM_API_ID", "12345");
    vi.stubEnv("TELEGRAM_API_HASH", "test-api-hash");
    const channel = {
      className: "Channel",
      id: 98765,
      accessHash: 43210,
      title: "My Existing Photo Channel",
    };
    const store = { write: vi.fn() };
    const client = {
      connected: true,
      session: { save: () => "saved-session" },
      async checkAuthorization() { return true; },
      async getMe() { return { id: 123 }; },
      async *iterDialogs() { yield { entity: channel }; },
    };
    const service = new TelegramService(store);
    service.client = client;

    const result = await service.setupChannel("My Existing Photo Channel");

    expect(result).toEqual({ title: "My Existing Photo Channel" });
    expect(service.state).toMatchObject({
      channelId: "98765",
      channelAccessHash: "43210",
      channelTitle: "My Existing Photo Channel",
      ownerId: "123",
    });
    expect(store.write).toHaveBeenCalledOnce();
  });

  it("searches across cursor pages, summarizes storage, and prepares safe file downloads", async () => {
    vi.stubEnv("TELEGRAM_API_ID", "12345");
    vi.stubEnv("TELEGRAM_API_HASH", "test-api-hash");
    const directory = await mkdtemp(path.join(os.tmpdir(), "luma-library-"));
    temporaryDirectories.push(directory);
    const messages = [
      {
        id: 13,
        date: 1_800_000_000,
        document: {
          size: 20,
          mimeType: "image/jpeg",
          thumbs: [{ size: 5 }],
          attributes: [{ className: "DocumentAttributeFilename", fileName: "2026_06_14_07_46_53_IMG_0429.jpg" }],
        },
      },
      {
        id: 12,
        date: 1_800_000_000,
        document: {
          size: 12,
          mimeType: "image/jpeg",
          thumbs: [{ size: 100 }],
          attributes: [{ className: "DocumentAttributeFilename", fileName: "../Beach.jpg" }],
        },
      },
      {
        id: 11,
        date: 1_800_000_001,
        document: {
          size: 15,
          mimeType: "image/jpeg",
          attributes: [{ className: "DocumentAttributeFilename", fileName: "Trip.jpg" }],
        },
      },
      {
        id: 10,
        date: 1_800_000_002,
        document: {
          size: 18,
          mimeType: "image/jpeg",
          attributes: [{ className: "DocumentAttributeFilename", fileName: "Beach-edit.jpg" }],
        },
      },
      {
        id: 9,
        date: 1_800_000_003,
        photo: { sizes: [{ size: 40, w: 400, h: 400 }, { size: 20, w: 800, h: 800 }] },
      },
      {
        id: 8,
        date: 1_800_000_004,
        document: {
          size: 33,
          mimeType: "application/zip",
          attributes: [{ className: "DocumentAttributeFilename", fileName: "backup.zip" }],
        },
      },
      { id: 7, date: 1_800_000_005, message: "channel text" },
    ];
    const downloadsByMessage = new Map();
    const thumbnailsByMessage = new Map();
    const client = {
      connected: true,
      async checkAuthorization() { return true; },
      async getMessages(channel, { ids }) {
        return messages.filter((message) => message.id === ids);
      },
      async *iterMessages(channel, { offsetId } = {}) {
        for (const message of messages.filter((item) => !offsetId || item.id < offsetId)) yield message;
      },
      async downloadMedia(message, output) {
        downloadsByMessage.set(message.id, (downloadsByMessage.get(message.id) ?? 0) + 1);
        if (output?.thumb) thumbnailsByMessage.set(message.id, output.thumb.size);
        const content = Buffer.from(`full-resolution-photo-${message.id}`);
        if (typeof output === "string") {
          await writeFile(output, content);
          return output;
        }
        return content;
      },
    };
    const service = new TelegramService({ write: vi.fn() }, {
      channelId: "123",
      channelAccessHash: "456",
    });
    service.client = client;

    const firstPage = await service.listDriveFiles({ search: "beach", limit: 1 });
    const secondPage = await service.listDriveFiles({
      search: "beach",
      limit: 1,
      offsetId: String(firstPage.nextOffsetId),
    });
    const scan = await service.scanDuplicateFilenames(["BEACH.JPG", "new.jpg"]);
    const galleryArchive = await service.getTelegramGalleryArchive();
    const galleryPage = await service.listTelegramGallery({ date: "2026-06-14" });
    const telegramPhotoDate = new Date(1_800_000_003 * 1000).toISOString().slice(0, 10);
    const telegramPhotoPage = await service.listTelegramGallery({ date: telegramPhotoDate });
    const galleryImage = await service.getTelegramGalleryImageData(9);
    await service.getTelegramGalleryImageData(9);
    const galleryDocumentImage = await service.getTelegramGalleryImageData(13);
    const dashboard = await service.getStorageDashboard();
    const downloaded = await service.prepareDriveFileDownload(12, directory);
    const oldPhotoPreview = await service.getDriveFileData(11, true);
    await service.getDriveFileData(11, true);
    const archive = await service.downloadDriveFiles([12, 10]);
    const zip = await JSZip.loadAsync(archive);

    expect(firstPage.files.map((file) => file.name)).toEqual(["Beach.jpg"]);
    expect(firstPage.hasMore).toBe(true);
    expect(secondPage.files.map((file) => file.name)).toEqual(["Beach-edit.jpg"]);
    expect(secondPage.hasMore).toBe(false);
    expect(scan.duplicates).toEqual(["BEACH.JPG"]);
    expect(galleryArchive.archive["2026"]["06"]["14"]).toBe(1);
    expect(galleryPage.files.map((file) => file.name)).toEqual(["2026_06_14_07_46_53_IMG_0429.jpg"]);
    expect(galleryPage.files[0].hasImage).toBe(true);
    expect(telegramPhotoPage.files.map((file) => file.name)).toContain(`Photo_${telegramPhotoDate.replace(/-/g, "_")}_9.jpg`);
    expect(galleryImage.data.toString()).toBe("full-resolution-photo-9");
    expect(galleryDocumentImage.data.toString()).toBe("full-resolution-photo-13");
    expect(downloadsByMessage.get(9)).toBe(1);
    expect(downloadsByMessage.get(13)).toBe(1);
    expect(thumbnailsByMessage.has(9)).toBe(false);
    expect(thumbnailsByMessage.has(13)).toBe(false);
    expect(downloadsByMessage.get(11)).toBe(1);
    expect(dashboard).toEqual({
      messageCount: 7,
      fileCount: 5,
      totalBytes: 138,
      photoCount: 5,
      photoBytes: 105,
      otherFileCount: 1,
    });
    expect(downloaded.name).toBe("Beach.jpg");
    expect(await readFile(downloaded.path, "utf8")).toBe("full-resolution-photo-12");
    expect(oldPhotoPreview.mimeType).toBe("image/jpeg");
    expect(oldPhotoPreview.data.toString()).toBe("full-resolution-photo-11");
    expect(Object.keys(zip.files).sort()).toEqual(["Beach-edit.jpg", "Beach.jpg"]);
  });
});
