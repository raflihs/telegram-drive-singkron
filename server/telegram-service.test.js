import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
    const newPath = path.join(directory, "new.jpg");
    await Promise.all([
      writeFile(duplicatePath, "duplicate"),
      writeFile(newPath, "new-image"),
    ]);

    const uploaded = [];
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
      { path: newPath, originalname: "new.jpg", size: 9 },
    ]);
    await service.uploadRunner;
    const result = service.getJob(created.id);

    expect(result.files.map((file) => file.status)).toEqual(["skipped", "complete"]);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0].options.forceDocument).toBe(true);
    expect(uploaded[0].options.file.name).toBe("new.jpg");
    expect(uploaded[0].options.progressCallback.isCanceled).toBe(false);
  });
});
