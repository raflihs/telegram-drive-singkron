import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSecureStore } from "./secure-store.mjs";

const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

describe("encrypted Telegram session store", () => {
  it("persists session data without writing it in plaintext", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "luma-session-"));
    temporaryDirectories.push(directory);
    const store = await createSecureStore(directory);
    const state = {
      session: "telegram-session-secret",
      channelTitle: "Telegram Drive",
      channelId: "12345",
    };

    await store.write(state);

    const encrypted = await readFile(path.join(directory, "telegram-state.enc"));
    expect(encrypted.includes(Buffer.from(state.session))).toBe(false);
    await expect(store.read()).resolves.toEqual(state);
  });
});
