import "dotenv/config";
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import express from "express";
import multer from "multer";
import { mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSecureStore } from "./secure-store.mjs";
import { TelegramService } from "./telegram-service.mjs";
import { APP_SESSION_LIFETIME_MS, createAppSessionToken, getAppSessionExpiry } from "./app-session.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDirectory = path.resolve(process.env.DATA_DIR || path.join(root, ".data"));
const uploadDirectory = path.join(dataDirectory, "uploads");
const loginAttempts = new Map();
const configuredPassword = process.env.APP_PASSWORD;
const hasSecureAppPassword = Boolean(
  configuredPassword &&
  configuredPassword.length >= 16 &&
  configuredPassword !== "change-this-to-a-long-random-password",
);
const app = express();

await mkdir(uploadDirectory, { recursive: true });
const store = await createSecureStore(dataDirectory);
const telegram = new TelegramService(store, await store.read());

app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));
app.use((request, response, next) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "same-origin");
  next();
});

function getSessionToken(request) {
  const cookie = request.headers.cookie?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith("luma_session="));
  return cookie?.slice("luma_session=".length);
}

function passwordMatches(input, expected) {
  const supplied = createHash("sha256").update(String(input)).digest();
  const configured = createHash("sha256").update(expected).digest();
  return timingSafeEqual(supplied, configured);
}

function requireSameOrigin(request, response, next) {
  const origin = request.get("origin");
  if (!origin) return next();
  const forwardedHost = request.get("x-forwarded-host");
  const expectedHost = forwardedHost || request.get("host");
  try {
    if (new URL(origin).host !== expectedHost) {
      return response.status(403).json({ error: "Permintaan lintas situs ditolak." });
    }
  } catch {
    return response.status(403).json({ error: "Origin permintaan tidak valid." });
  }
  next();
}

function requireAppSession(request, response, next) {
  const token = getSessionToken(request);
  const expiresAt = token && configuredPassword
    ? getAppSessionExpiry(token, configuredPassword)
    : undefined;
  if (!expiresAt) {
    return response.status(401).json({ error: "Sesi aplikasi berakhir. Masuk kembali." });
  }
  next();
}

app.get("/api/auth/status", (request, response) => {
  const token = getSessionToken(request);
  const expiresAt = token && configuredPassword
    ? getAppSessionExpiry(token, configuredPassword)
    : undefined;
  response.json({
    passwordConfigured: hasSecureAppPassword,
    authenticated: Boolean(expiresAt && expiresAt > Date.now()),
  });
});

app.post("/api/auth/login", requireSameOrigin, (request, response) => {
  if (!hasSecureAppPassword || !configuredPassword) {
    return response.status(503).json({ error: "Atur APP_PASSWORD sepanjang minimal 16 karakter pada file .env." });
  }
  const address = request.ip || request.socket.remoteAddress || "unknown";
  const attempts = loginAttempts.get(address) || { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
  if (attempts.resetAt <= Date.now()) {
    attempts.count = 0;
    attempts.resetAt = Date.now() + 15 * 60 * 1000;
  }
  if (attempts.count >= 10) {
    return response.status(429).json({ error: "Terlalu banyak percobaan masuk. Coba lagi dalam 15 menit." });
  }
  if (!passwordMatches(request.body?.password, configuredPassword)) {
    attempts.count += 1;
    loginAttempts.set(address, attempts);
    return response.status(401).json({ error: "Kata sandi aplikasi tidak cocok." });
  }
  loginAttempts.delete(address);
  const { token } = createAppSessionToken(configuredPassword);
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  response.setHeader(
    "Set-Cookie",
    `luma_session=${token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${APP_SESSION_LIFETIME_MS / 1000}${secure}`,
  );
  response.json({ authenticated: true });
});

app.post("/api/auth/logout", requireSameOrigin, (request, response) => {
  response.setHeader("Set-Cookie", "luma_session=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0");
  response.json({ authenticated: false });
});

const conversionLogEvents = new Set(["started", "file_complete", "file_failed", "completed"]);
const conversionLogNumbers = [
  "index", "total", "inputBytes", "outputBytes", "width", "height",
  "durationMs", "converted", "failed",
];

app.post("/api/conversion/log", requireSameOrigin, (request, response) => {
  const entries = request.body?.entries;
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 25) {
    return response.status(400).json({ error: "Batch log konversi harus berisi 1 sampai 25 entri." });
  }
  const sanitized = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !conversionLogEvents.has(entry.event)) {
      return response.status(400).json({ error: "Entri log konversi tidak valid." });
    }
    const line = { event: entry.event, at: new Date().toISOString() };
    if (typeof entry.fileName === "string") {
      line.fileName = path.basename(entry.fileName).replace(/[\u0000-\u001f]/g, "").slice(0, 255);
    }
    if (typeof entry.outputFolder === "string") {
      line.outputFolder = entry.outputFolder.replace(/[\u0000-\u001f]/g, "").slice(0, 100);
    }
    if (typeof entry.error === "string") {
      line.error = entry.error.replace(/[\u0000-\u001f]/g, "").slice(0, 500);
    }
    for (const key of conversionLogNumbers) {
      if (entry[key] === undefined) continue;
      if (!Number.isFinite(entry[key]) || entry[key] < 0) {
        return response.status(400).json({ error: "Nilai angka pada log konversi tidak valid." });
      }
      line[key] = entry[key];
    }
    sanitized.push(line);
  }
  for (const entry of sanitized) console.info("[conversion]", JSON.stringify(entry));
  response.status(204).end();
});

const authenticated = [requireSameOrigin, requireAppSession];
app.get("/api/telegram/status", ...authenticated, async (request, response, next) => {
  try {
    response.json(await telegram.status());
  } catch (error) {
    next(error);
  }
});

app.post("/api/telegram/send-code", ...authenticated, async (request, response, next) => {
  try {
    response.json(await telegram.sendCode(request.body?.phoneNumber));
  } catch (error) {
    next(error);
  }
});

app.post("/api/telegram/verify-code", ...authenticated, async (request, response, next) => {
  try {
    response.json(await telegram.verifyCode(request.body?.code));
  } catch (error) {
    next(error);
  }
});

app.post("/api/telegram/verify-password", ...authenticated, async (request, response, next) => {
  try {
    response.json(await telegram.verifyPassword(request.body?.password));
  } catch (error) {
    next(error);
  }
});

app.post("/api/telegram/channel", ...authenticated, async (request, response, next) => {
  try {
    response.json(await telegram.setupChannel(request.body?.reference));
  } catch (error) {
    next(error);
  }
});

app.post("/api/telegram/uploads/scan", ...authenticated, async (request, response, next) => {
  try {
    response.json(await telegram.scanDuplicateFilenames(request.body?.names, {
      allowNumberedCopies: request.body?.allowNumberedCopies === true,
    }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/telegram/gallery/dates", ...authenticated, async (request, response, next) => {
  try {
    response.json(await telegram.getTelegramGalleryArchive());
  } catch (error) {
    next(error);
  }
});

app.get("/api/telegram/gallery", ...authenticated, async (request, response, next) => {
  try {
    response.json(await telegram.listTelegramGallery({
      search: request.query.search,
      date: request.query.date,
      offsetId: request.query.offsetId,
      limit: request.query.limit,
    }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/telegram/gallery/:id/image", ...authenticated, async (request, response, next) => {
  try {
    const file = await telegram.getTelegramGalleryImageData(request.params.id);
    response.setHeader("Cache-Control", "private, max-age=3600");
    response.setHeader("Vary", "Cookie");
    response.type(file.mimeType).send(file.data);
  } catch (error) {
    next(error);
  }
});

app.get("/api/telegram/files", ...authenticated, async (request, response, next) => {
  try {
    response.json(await telegram.listDriveFiles({
      search: request.query.search,
      offsetId: request.query.offsetId,
      limit: request.query.limit,
    }));
  } catch (error) {
    next(error);
  }
});

app.get("/api/telegram/files/dashboard", ...authenticated, async (request, response, next) => {
  try {
    response.json(await telegram.getStorageDashboard());
  } catch (error) {
    next(error);
  }
});

app.get("/api/telegram/files/:id/thumbnail", ...authenticated, async (request, response, next) => {
  try {
    const file = await telegram.getDriveFileData(request.params.id, true);
    response.setHeader("Cache-Control", "private, max-age=3600");
    response.setHeader("Vary", "Cookie");
    response.type(file.mimeType).send(file.data);
  } catch (error) {
    next(error);
  }
});

app.get("/api/telegram/files/:id/download", ...authenticated, async (request, response, next) => {
  let file;
  try {
    file = await telegram.prepareDriveFileDownload(request.params.id, uploadDirectory);
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    response.type(file.mimeType);
    const stream = createReadStream(file.path);
    const cleanup = () => void unlink(file.path).catch((error) => {
      if (error.code !== "ENOENT") console.error("Temporary Telegram download cleanup failed.", error);
    });
    stream.once("close", cleanup);
    response.once("close", () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.once("error", (error) => {
      next(error);
    });
    stream.pipe(response);
  } catch (error) {
    if (file?.path) {
      await unlink(file.path).catch((cleanupError) => {
        if (cleanupError.code !== "ENOENT") console.error("Temporary Telegram download cleanup failed.", cleanupError);
      });
    }
    next(error);
  }
});

app.post("/api/telegram/files/download-zip", ...authenticated, async (request, response, next) => {
  try {
    const archive = await telegram.downloadDriveFiles(request.body?.ids);
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Content-Disposition", "attachment; filename=\"telegram-drive.zip\"");
    response.type("application/zip").send(archive);
  } catch (error) {
    next(error);
  }
});

const upload = multer({
  dest: uploadDirectory,
  limits: { fileSize: 2 * 1024 * 1024 * 1024, files: 400 },
  fileFilter: (request, file, callback) => {
    if (!/\.jpe?g$/i.test(file.originalname)) {
      const error = new Error("Telegram Drive hanya menerima file JPG/JPEG.");
      error.statusCode = 400;
      callback(error);
      return;
    }
    callback(null, true);
  },
});

const receiveUploads = (request, response, next) => {
  upload.fields([
    { name: "files", maxCount: 200 },
    { name: "thumbnails", maxCount: 200 },
  ])(request, response, (error) => {
    if (!error) return next();
    const files = Object.values(request.files || {}).flat();
    void Promise.all(files.map(async (file) => {
      try {
        await unlink(file.path);
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") console.error("Temporary upload cleanup failed.", cleanupError);
      }
    })).finally(() => next(error));
  });
};

app.post("/api/telegram/uploads", ...authenticated, receiveUploads, async (request, response, next) => {
  const uploaded = request.files || {};
  const files = uploaded.files || [];
  const thumbnails = uploaded.thumbnails || [];
  try {
    if (!files.length) throw new Error("Pilih setidaknya satu file JPG/JPEG.");
    response.status(202).json(await telegram.createUploadJob(files, thumbnails, {
      allowNumberedCopies: request.body?.allowNumberedCopies === "true",
    }));
  } catch (error) {
    await Promise.all([...files, ...thumbnails].map(async (file) => {
      try {
        await unlink(file.path);
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") console.error("Temporary upload cleanup failed.", cleanupError);
      }
    }));
    next(error);
  }
});

app.get("/api/telegram/uploads/:id", ...authenticated, (request, response) => {
  const job = telegram.getJob(request.params.id);
  response.status(job ? 200 : 404).json(job || { error: "Riwayat upload tidak ditemukan." });
});

app.post("/api/telegram/uploads/:id/cancel", ...authenticated, (request, response) => {
  const job = telegram.cancelJob(request.params.id);
  response.status(job ? 200 : 404).json(job || { error: "Riwayat upload tidak ditemukan." });
});

app.post("/api/telegram/uploads/:id/retry", ...authenticated, async (request, response, next) => {
  try {
    const job = await telegram.retryJob(request.params.id);
    response.status(job ? 200 : 404).json(job || { error: "Riwayat upload tidak ditemukan." });
  } catch (error) {
    next(error);
  }
});

app.post("/api/telegram/disconnect", ...authenticated, async (request, response, next) => {
  try {
    response.json(await telegram.disconnect());
  } catch (error) {
    next(error);
  }
});

const staticDirectory = path.join(root, "site");
app.use("/api", (request, response) => {
  response.status(404).json({
    error: "Endpoint API tidak ditemukan. Restart server Luma agar versi terbaru aktif.",
  });
});
app.use(express.static(staticDirectory));
app.get(/.*/, (request, response, next) => {
  if (request.path.startsWith("/api/")) return next();
  response.sendFile(path.join(staticDirectory, "index.html"), (error) => {
    if (error) next(error);
  });
});

app.use((error, request, response, next) => {
  if (response.headersSent) return next(error);
  const status = Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
    ? error.statusCode
    : error instanceof multer.MulterError ? 400 : 500;
  console.error("Request failed:", error);
  response.status(status).json({
    error: error instanceof Error ? error.message : "Permintaan tidak dapat diproses.",
  });
});

const port = Number(process.env.API_PORT || process.env.PORT || 8787);
const host = process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
const server = app.listen(port, host, () => {
  console.log(`Luma server listening on http://${host}:${port}`);
});

async function shutdown() {
  server.close(async () => {
    await telegram.close();
    process.exit(0);
  });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
