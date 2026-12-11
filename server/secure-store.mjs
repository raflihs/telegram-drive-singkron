import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export async function createSecureStore(directory) {
  await mkdir(directory, { recursive: true });
  const statePath = path.join(directory, "telegram-state.enc");
  const configuredKey = process.env.TELEGRAM_SESSION_KEY;
  let key;

  if (configuredKey) {
    key = Buffer.from(configuredKey, "base64");
    if (key.length !== 32) {
      throw new Error("TELEGRAM_SESSION_KEY harus berupa base64 dari tepat 32 byte.");
    }
  } else {
    const keyPath = path.join(directory, "telegram-session.key");
    try {
      key = await readFile(keyPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      key = randomBytes(32);
      const handle = await open(keyPath, "wx", 0o600);
      try {
        await handle.writeFile(key);
      } finally {
        await handle.close();
      }
    }
    if (key.length !== 32) {
      throw new Error("Kunci sesi Telegram lokal rusak; atur TELEGRAM_SESSION_KEY baru.");
    }
  }

  return {
    async read() {
      let encrypted;
      try {
        encrypted = await readFile(statePath);
      } catch (error) {
        if (error.code === "ENOENT") return {};
        throw error;
      }
      if (encrypted.length < 29) throw new Error("Penyimpanan sesi Telegram rusak.");
      const iv = encrypted.subarray(0, 12);
      const tag = encrypted.subarray(12, 28);
      const ciphertext = encrypted.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return JSON.parse(plaintext.toString("utf8"));
    },
    async write(state) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([
        cipher.update(JSON.stringify(state), "utf8"),
        cipher.final(),
      ]);
      const encrypted = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
      const temporaryPath = `${statePath}.${randomBytes(6).toString("hex")}.tmp`;
      await writeFile(temporaryPath, encrypted, { mode: 0o600 });
      await rename(temporaryPath, statePath);
    },
    async clear() {
      await unlink(statePath).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
  };
}
