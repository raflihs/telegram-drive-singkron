import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { readFile, stat, unlink } from "node:fs/promises";
import { Api, errors, TelegramClient } from "teleproto";
import { CustomFile } from "teleproto/client/uploads";
import { StringSession } from "teleproto/sessions";
import JSZip from "jszip";

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const THUMBNAIL_CACHE_TTL_MS = 60 * 60 * 1000;
const THUMBNAIL_CACHE_MAX_ITEMS = 200;
const THUMBNAIL_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const FILENAME_SCAN_CACHE_TTL_MS = 5 * 60 * 1000;

function requestError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function isSessionPasswordNeeded(error) {
  return error instanceof errors.SessionPasswordNeededError ||
    error?.errorMessage === "SESSION_PASSWORD_NEEDED" ||
    error?.message?.includes("SESSION_PASSWORD_NEEDED");
}

function fileNameFromMessage(message) {
  const document = message.document;
  if (!document) return "";
  const attribute = document.attributes?.find((item) => item.className === "DocumentAttributeFilename");
  return attribute?.fileName ?? "";
}

function safeFileNameFromMessage(message) {
  return path.posix.basename(fileNameFromMessage(message).replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f]/g, "")
    .trim()
    .slice(0, 255);
}

function filenameDuplicateKey(fileName, allowNumberedCopies = false) {
  const normalized = path.basename(fileName).toLocaleLowerCase();
  return allowNumberedCopies
    ? normalized
    : normalized.replace(/\s*\(\d+\)(?=\.[^.]+$)/, "");
}

function dateFromFileName(fileName) {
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

function messageDateKey(message) {
  const timestamp = Number(message.date);
  if (!Number.isFinite(timestamp)) return null;
  return new Date(timestamp * 1000).toISOString().slice(0, 10);
}

function telegramSizeBytes(size) {
  return Number(
    size.size?.toString?.() ??
    size.size ??
    size.bytes?.length ??
    size.sizes?.[size.sizes.length - 1] ??
    0,
  );
}

function telegramImageInfo(message) {
  const document = message.document;
  const fileName = safeFileNameFromMessage(message);
  const isImageDocument = Boolean(document && (
    /\.(?:jpe?g|png|webp|avif|heic|heif)$/i.test(fileName) ||
    document.mimeType?.startsWith("image/")
  ));
  if (!message.photo && !isImageDocument) return null;

  const dateKey = dateFromFileName(fileName) ?? messageDateKey(message);
  const name = fileName || `Photo_${(dateKey ?? "unknown").replace(/-/g, "_")}_${message.id}.jpg`;
  const sizes = message.photo?.sizes ?? document?.thumbs ?? [];
  const size = Number(document?.size?.toString?.() ?? document?.size ?? 0) ||
    sizes.reduce((largest, current) => Math.max(largest, telegramSizeBytes(current)), 0);
  return {
    name,
    dateKey,
    sizes,
    size,
    mimeType: document?.mimeType || "image/jpeg",
  };
}

function makeTelegramThumbnailFile(file) {
  return {
    name: `${path.basename(file.name, path.extname(file.name))}-preview.jpg`,
    size: file.thumbnailSize,
    async arrayBuffer() {
      const data = await readFile(file.thumbnailPath);
      return Uint8Array.from(data).buffer;
    },
  };
}

function serializeJob(job) {
  return {
    id: job.id,
    status: job.status,
    files: job.files.map(({ name, size, status, progress, error }) => ({
      name, size, status, progress, error,
    })),
    createdAt: job.createdAt,
    retryCount: job.retryCount,
  };
}

export class TelegramService {
  constructor(store, state = {}) {
    this.store = store;
    this.state = state;
    this.client = null;
    this.credentials = null;
    this.pendingAuth = null;
    this.jobs = new Map();
    this.uploadRunner = Promise.resolve();
    this.dashboardCache = null;
    this.telegramGalleryArchiveCache = null;
    this.filenameScanCache = null;
    this.thumbnailCache = new Map();
    this.thumbnailCacheBytes = 0;
    this.thumbnailRequests = new Map();
  }

  get credentialsConfigured() {
    const apiId = Number(process.env.TELEGRAM_API_ID);
    return Number.isSafeInteger(apiId) && apiId > 0 && Boolean(process.env.TELEGRAM_API_HASH?.trim());
  }

  async status() {
    if (this.credentialsConfigured && this.state.session) {
      await this.ensureClient();
      if (this.client && await this.client.checkAuthorization()) {
        const user = await this.client.getMe();
        return {
          configured: true,
          connected: true,
          account: [user.firstName, user.lastName].filter(Boolean).join(" ") || user.username || String(user.id),
          channel: this.state.channelTitle ?? "",
          thumbnailCacheKey: this.getThumbnailCacheKey(),
        };
      }
    }
    return {
      configured: this.credentialsConfigured,
      connected: false,
      account: "",
      channel: "",
      thumbnailCacheKey: "",
    };
  }

  getThumbnailCacheKey() {
    if (!this.state.channelId) return "";
    return createHash("sha256")
      .update(`${this.state.ownerId ?? ""}:${this.state.channelId}`)
      .digest("hex")
      .slice(0, 16);
  }

  getCachedThumbnail(key) {
    const cached = this.thumbnailCache.get(key);
    if (!cached) return null;
    if (cached.expiresAt <= Date.now()) {
      this.thumbnailCache.delete(key);
      this.thumbnailCacheBytes -= cached.value.data.length;
      return null;
    }
    this.thumbnailCache.delete(key);
    this.thumbnailCache.set(key, cached);
    return cached.value;
  }

  async getOrLoadThumbnail(key, load) {
    const cached = this.getCachedThumbnail(key);
    if (cached) return cached;
    const pending = this.thumbnailRequests.get(key);
    if (pending) return pending;

    const request = Promise.resolve()
      .then(load)
      .then((result) => {
        const { data, mimeType } = result;
        if (Buffer.isBuffer(data) && data.length <= THUMBNAIL_CACHE_MAX_BYTES) {
          const previous = this.thumbnailCache.get(key);
          if (previous) this.thumbnailCacheBytes -= previous.value.data.length;
          this.thumbnailCache.delete(key);
          while (
            this.thumbnailCache.size >= THUMBNAIL_CACHE_MAX_ITEMS ||
            this.thumbnailCacheBytes + data.length > THUMBNAIL_CACHE_MAX_BYTES
          ) {
            const oldestKey = this.thumbnailCache.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = this.thumbnailCache.get(oldestKey);
            this.thumbnailCache.delete(oldestKey);
            this.thumbnailCacheBytes -= oldest.value.data.length;
          }
          this.thumbnailCache.set(key, {
            value: result,
            expiresAt: Date.now() + THUMBNAIL_CACHE_TTL_MS,
          });
          this.thumbnailCacheBytes += data.length;
        }
        return result;
      })
      .finally(() => {
        if (this.thumbnailRequests.get(key) === request) this.thumbnailRequests.delete(key);
      });
    this.thumbnailRequests.set(key, request);
    return request;
  }

  clearThumbnailCache() {
    this.thumbnailCache.clear();
    this.thumbnailCacheBytes = 0;
    this.thumbnailRequests.clear();
  }

  async ensureClient() {
    if (!this.credentialsConfigured) {
      throw new Error("TELEGRAM_API_ID dan TELEGRAM_API_HASH belum diatur pada file .env.");
    }
    this.credentials = {
      apiId: Number(process.env.TELEGRAM_API_ID),
      apiHash: process.env.TELEGRAM_API_HASH,
    };
    if (!Number.isInteger(this.credentials.apiId) || this.credentials.apiId <= 0) {
      throw new Error("TELEGRAM_API_ID harus berupa angka positif.");
    }
    if (!this.client) {
      this.client = new TelegramClient(
        new StringSession(this.state.session ?? ""),
        this.credentials.apiId,
        this.credentials.apiHash,
        { connectionRetries: 5, requestRetries: 3, floodSleepThreshold: 0 },
      );
    }
    if (!this.client.connected) await this.client.connect();
    return this.client;
  }

  async requireAuthorized() {
    const client = await this.ensureClient();
    if (!await client.checkAuthorization()) {
      throw new Error("Akun Telegram belum terhubung. Masukkan nomor telepon untuk memulai.");
    }
    return client;
  }

  async sendCode(phoneNumber) {
    const normalizedPhone = String(phoneNumber ?? "").trim();
    if (!/^\+[1-9]\d{6,14}$/.test(normalizedPhone)) {
      throw new Error("Masukkan nomor telepon internasional, contohnya +628123456789.");
    }
    const client = await this.ensureClient();
    const sent = await client.sendCode(this.credentials, normalizedPhone);
    this.pendingAuth = { phoneNumber: normalizedPhone, phoneCodeHash: sent.phoneCodeHash };
    return { delivery: sent.isCodeViaApp ? "Telegram" : "SMS" };
  }

  async finishLogin() {
    const user = await this.client.getMe();
    if (!user) throw new Error("Telegram tidak mengembalikan informasi akun.");
    this.state.session = this.client.session.save();
    this.state.ownerId = String(user.id);
    await this.store.write(this.state);
    this.pendingAuth = null;
    return this.status();
  }

  async verifyCode(code) {
    if (!this.pendingAuth || !this.client) {
      throw new Error("Kode login sudah kedaluwarsa. Minta kode baru.");
    }
    try {
      await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this.pendingAuth.phoneNumber,
        phoneCodeHash: this.pendingAuth.phoneCodeHash,
        phoneCode: String(code ?? "").trim(),
      }));
      return { result: "connected", status: await this.finishLogin() };
    } catch (error) {
      if (isSessionPasswordNeeded(error)) return { result: "password_required" };
      throw error;
    }
  }

  async verifyPassword(password) {
    if (!this.client || !this.pendingAuth) {
      throw new Error("Sesi verifikasi berakhir. Minta kode Telegram baru.");
    }
    await this.client.signInWithPassword(this.credentials, {
      password: async () => String(password ?? ""),
      onError: (error) => { throw error; },
    });
    return this.finishLogin();
  }

  async setupChannel(channelReference = "") {
    const client = await this.requireAuthorized();
    const requested = String(channelReference ?? "").trim();
    if (requested) {
      const channel = await this.resolveChannelReference(requested, client);
      await this.saveChannel(channel, client);
      return { title: channel.title };
    }

    if (this.state.channelId && this.state.channelAccessHash) {
      const user = await client.getMe();
      if (String(user.id) !== this.state.ownerId) {
        throw new Error("Channel tersimpan untuk akun Telegram lain.");
      }
      const peer = this.getChannelPeer();
      await client.getEntity(peer);
      return { title: this.state.channelTitle, thumbnailCacheKey: this.getThumbnailCacheKey() };
    }

    for await (const dialog of client.iterDialogs({ limit: undefined })) {
      const entity = dialog.entity;
      if (entity?.className === "Channel" && entity.title === "Telegram Drive" && !entity.megagroup) {
        await this.saveChannel(entity, client);
        return { title: entity.title, thumbnailCacheKey: this.getThumbnailCacheKey() };
      }
    }

    const created = await client.invoke(new Api.channels.CreateChannel({
      title: "Telegram Drive",
      about: "Private file storage for Luma photo converter.",
      broadcast: true,
      megagroup: false,
    }));
    const channel = created.chats.find((chat) => chat.className === "Channel");
    if (!channel?.accessHash) throw new Error("Telegram tidak mengembalikan channel yang dapat diakses.");
    await this.saveChannel(channel, client);
    return { title: channel.title, thumbnailCacheKey: this.getThumbnailCacheKey() };
  }

  async resolveChannelReference(reference, client) {
    if (reference.length > 200) {
      throw requestError("Nama atau tautan channel terlalu panjang.");
    }
    const usernameMatch = reference.match(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/@?([A-Za-z][A-Za-z0-9_]{4,31})\/?$/i);
    const plainUsernameMatch = reference.match(/^@?([A-Za-z][A-Za-z0-9_]{4,31})$/);
    const username = usernameMatch?.[1] ?? plainUsernameMatch?.[1];
    if (username) {
      const entity = await client.getEntity(username);
      if (entity?.className !== "Channel" || !entity.accessHash) {
        throw requestError("Tautan tersebut bukan channel Telegram yang dapat diakses.");
      }
      return entity;
    }

    const privateLinkMatch = reference.match(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/c\/(\d+)(?:\/\d+)?\/?$/i);
    const numericMatch = reference.match(/^-?\d+$/);
    let channelId = privateLinkMatch?.[1];
    if (!channelId && numericMatch) {
      channelId = reference.startsWith("-100")
        ? reference.slice(4)
        : reference.replace(/^-/, "");
    }
    const expectedTitle = reference.toLocaleLowerCase();
    for await (const dialog of client.iterDialogs({ limit: undefined })) {
      const entity = dialog.entity;
      if (entity?.className !== "Channel" || !entity.accessHash) continue;
      if (
        (channelId && String(entity.id) === channelId) ||
        (!channelId && entity.title?.toLocaleLowerCase() === expectedTitle)
      ) {
        return entity;
      }
    }
    throw requestError(
      "Channel tidak ditemukan. Pastikan channel sudah ada di daftar chat akun Telegram, lalu masukkan username, tautan t.me/c, ID, atau nama tepatnya.",
      404,
    );
  }

  async saveChannel(channel, client) {
    const user = await client.getMe();
    this.state.channelId = String(channel.id);
    this.state.channelAccessHash = String(channel.accessHash);
    this.state.channelTitle = channel.title;
    this.state.ownerId = String(user.id);
    this.state.session = client.session.save();
    this.dashboardCache = null;
    this.telegramGalleryArchiveCache = null;
    this.filenameScanCache = null;
    this.clearThumbnailCache();
    await this.store.write(this.state);
  }

  getChannelPeer() {
    if (!this.state.channelId || !this.state.channelAccessHash) {
      throw new Error("Channel privat Telegram Drive belum dibuat.");
    }
    return new Api.InputPeerChannel({
      channelId: BigInt(this.state.channelId),
      accessHash: BigInt(this.state.channelAccessHash),
    });
  }

  async listDriveFiles({ search = "", offsetId = "", limit = 30 } = {}) {
    const client = await this.requireAuthorized();
    const channel = this.getChannelPeer();
    const normalizedSearch = String(search).trim().toLocaleLowerCase().slice(0, 100);
    const pageSize = Math.max(1, Math.min(60, Number(limit) || 30));
    const cursor = offsetId ? Number(offsetId) : undefined;
    if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor <= 0)) {
      throw requestError("Cursor pagination Telegram tidak valid.");
    }

    const files = [];
    let nextOffsetId;
    let hasMore = false;
    for await (const message of client.iterMessages(channel, {
      limit: undefined,
      offsetId: cursor,
    })) {
      const fileName = safeFileNameFromMessage(message);
      if (!fileName) continue;
      nextOffsetId = message.id;
      if (normalizedSearch && !fileName.toLocaleLowerCase().includes(normalizedSearch)) continue;
      const document = message.document;
      const size = Number(document.size?.toString?.() ?? document.size ?? 0);
      const isPhoto = /\.(?:jpe?g|png|webp|avif|heic|heif)$/i.test(fileName) ||
        document.mimeType?.startsWith("image/");
      files.push({
        id: message.id,
        name: fileName,
        size,
        date: new Date(Number(message.date) * 1000).toISOString(),
        mimeType: document.mimeType || "application/octet-stream",
        hasThumbnail: Boolean(document.thumbs?.length) || (isPhoto && size <= 2 * 1024 * 1024),
      });
      if (files.length > pageSize) {
        files.pop();
        hasMore = true;
        break;
      }
    }
    return {
      files,
      hasMore,
      nextOffsetId: hasMore ? files[files.length - 1]?.id ?? nextOffsetId : null,
    };
  }

  async getTelegramGalleryArchive() {
    if (this.telegramGalleryArchiveCache && this.telegramGalleryArchiveCache.expiresAt > Date.now()) {
      return this.telegramGalleryArchiveCache.value;
    }
    const client = await this.requireAuthorized();
    const archive = {};
    for await (const message of client.iterMessages(this.getChannelPeer(), { limit: undefined })) {
      const image = telegramImageInfo(message);
      if (!image?.dateKey) continue;
      const [year, month, day] = image.dateKey.split("-");
      archive[year] ??= {};
      archive[year][month] ??= {};
      archive[year][month][day] = (archive[year][month][day] ?? 0) + 1;
    }
    const value = { archive };
    this.telegramGalleryArchiveCache = { value, expiresAt: Date.now() + 60_000 };
    return value;
  }

  async listTelegramGallery({ search = "", date = "", offsetId = "", limit = 36 } = {}) {
    const client = await this.requireAuthorized();
    const normalizedSearch = String(search).trim().toLocaleLowerCase().slice(0, 100);
    const normalizedDate = String(date).trim();
    if (normalizedDate && !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(normalizedDate)) {
      throw requestError("Filter tanggal galeri Telegram tidak valid.");
    }
    const pageSize = Math.max(1, Math.min(60, Number(limit) || 36));
    const cursor = offsetId ? Number(offsetId) : undefined;
    if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor <= 0)) {
      throw requestError("Cursor pagination Telegram tidak valid.");
    }
    const files = [];
    let hasMore = false;
    for await (const message of client.iterMessages(this.getChannelPeer(), {
      limit: undefined,
      offsetId: cursor,
    })) {
      const image = telegramImageInfo(message);
      if (!image || (normalizedSearch && !image.name.toLocaleLowerCase().includes(normalizedSearch))) continue;
      if (normalizedDate && !image.dateKey?.startsWith(normalizedDate)) continue;
      if (files.length === pageSize) {
        hasMore = true;
        break;
      }
      files.push({
        id: message.id,
        name: image.name,
        size: image.size,
        date: image.dateKey ?? messageDateKey(message) ?? "",
        mimeType: image.mimeType,
        hasImage: true,
      });
    }
    return {
      files,
      hasMore,
      nextOffsetId: hasMore ? files[files.length - 1]?.id ?? null : null,
    };
  }

  async getTelegramGalleryImageData(messageId) {
    const numericId = Number(messageId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      throw requestError("ID foto Telegram tidak valid.");
    }
    const cacheKey = `gallery-image:${this.state.channelId}:${numericId}`;
    return this.getOrLoadThumbnail(cacheKey, async () => {
      const client = await this.requireAuthorized();
      const messages = await client.getMessages(this.getChannelPeer(), { ids: numericId });
      const message = messages[0];
      const image = message && telegramImageInfo(message);
      if (!message || !image) {
        const error = new Error("Foto tidak ditemukan di Telegram Drive.");
        error.statusCode = 404;
        throw error;
      }
      const data = await client.downloadMedia(message);
      if (!Buffer.isBuffer(data) || !data.length) {
        throw requestError("Telegram tidak mengembalikan data foto.", 502);
      }
      return { data, mimeType: image.mimeType };
    });
  }

  async getDriveDocument(messageId) {
    const numericId = Number(messageId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      throw requestError("ID file Telegram tidak valid.");
    }
    const client = await this.requireAuthorized();
    const messages = await client.getMessages(this.getChannelPeer(), { ids: numericId });
    const message = messages[0];
    if (!message?.document) {
      const error = new Error("Dokumen tidak ditemukan di Telegram Drive.");
      error.statusCode = 404;
      throw error;
    }
    return { client, message, document: message.document };
  }

  async getDriveFileData(messageId, thumbnail = false) {
    if (thumbnail) {
      const numericId = Number(messageId);
      if (!Number.isSafeInteger(numericId) || numericId <= 0) {
        throw requestError("ID file Telegram tidak valid.");
      }
      const cacheKey = `drive:${this.state.channelId}:${numericId}`;
      return this.getOrLoadThumbnail(cacheKey, () => this.loadDriveFileData(numericId, true));
    }
    return this.loadDriveFileData(messageId, false);
  }

  async loadDriveFileData(messageId, thumbnail = false) {
    const { client, message, document } = await this.getDriveDocument(messageId);
    const sizes = document.thumbs ?? [];
    let thumb;
    if (thumbnail) {
      thumb = sizes.reduce((largest, current) =>
        Number(current.size ?? 0) > Number(largest?.size ?? 0) ? current : largest,
      undefined);
      if (!thumb && Number(document.size?.toString?.() ?? document.size ?? 0) > 2 * 1024 * 1024) {
        const error = new Error("Thumbnail file ini tidak tersedia.");
        error.statusCode = 404;
        throw error;
      }
    }
    const data = await client.downloadMedia(message, thumbnail && thumb ? { thumb } : {});
    if (!Buffer.isBuffer(data)) throw new Error("Telegram tidak mengembalikan data file yang dapat diunduh.");
    return {
      data,
      name: safeFileNameFromMessage(message) || "photo.jpg",
      mimeType: thumbnail ? (thumb ? "image/jpeg" : document.mimeType || "image/jpeg") : document.mimeType || "application/octet-stream",
      size: Number(document.size?.toString?.() ?? document.size ?? 0),
    };
  }

  async prepareDriveFileDownload(messageId, directory) {
    const { client, message, document } = await this.getDriveDocument(messageId);
    const outputPath = path.join(directory, `${randomUUID()}.download`);
    try {
      await client.downloadMedia(message, outputPath);
      await stat(outputPath);
      return {
        path: outputPath,
        name: safeFileNameFromMessage(message) || "photo.jpg",
        mimeType: document.mimeType || "application/octet-stream",
      };
    } catch (error) {
      await unlink(outputPath).catch((cleanupError) => {
        if (cleanupError.code !== "ENOENT") console.error("Temporary Telegram download could not be removed.", cleanupError);
      });
      throw error;
    }
  }

  async downloadDriveFiles(messageIds) {
    if (!Array.isArray(messageIds) || !messageIds.length || messageIds.length > 25) {
      throw requestError("Pilih antara 1 sampai 25 file untuk unduhan ZIP.");
    }
    const uniqueIds = [...new Set(messageIds.map(String))];
    const documents = [];
    let totalSize = 0;
    for (const id of uniqueIds) {
      const { client, message, document } = await this.getDriveDocument(id);
      const name = safeFileNameFromMessage(message) || "photo.jpg";
      const size = Number(document.size?.toString?.() ?? document.size ?? 0);
      totalSize += size;
      if (totalSize > 100 * 1024 * 1024) {
        throw requestError("Unduhan ZIP dibatasi hingga 100 MB. Pilih lebih sedikit file.", 413);
      }
      documents.push({ client, message, name });
    }

    const archive = new JSZip();
    const usedNames = new Set();
    for (const file of documents) {
      const extension = path.extname(file.name);
      const baseName = path.basename(file.name, extension);
      let candidate = file.name;
      for (let suffix = 1; usedNames.has(candidate.toLocaleLowerCase()); suffix += 1) {
        candidate = `${baseName} (${suffix})${extension}`;
      }
      usedNames.add(candidate.toLocaleLowerCase());
      const data = await file.client.downloadMedia(file.message, {});
      if (!Buffer.isBuffer(data)) throw requestError(`File ${file.name} tidak dapat diunduh dari Telegram.`, 502);
      archive.file(candidate, data);
    }
    return archive.generateAsync({ type: "nodebuffer", compression: "STORE" });
  }

  async getStorageDashboard() {
    if (this.dashboardCache && this.dashboardCache.expiresAt > Date.now()) {
      return this.dashboardCache.value;
    }
    const client = await this.requireAuthorized();
    const channel = this.getChannelPeer();
    let messageCount = 0;
    let fileCount = 0;
    let totalBytes = 0;
    let photoCount = 0;
    let photoBytes = 0;
    let otherFileCount = 0;
    for await (const message of client.iterMessages(channel, { limit: undefined })) {
      messageCount += 1;
      if (message.photo) {
        const sizes = message.photo.sizes ?? [];
        const size = sizes.reduce((largest, current) => {
          const currentSize = Number(
            current.size?.toString?.() ??
            current.size ??
            current.bytes?.length ??
            current.sizes?.[current.sizes.length - 1] ??
            0,
          );
          return Math.max(largest, currentSize);
        }, 0);
        photoCount += 1;
        photoBytes += size;
        totalBytes += size;
      }
      if (!message.document) continue;
      fileCount += 1;
      const size = Number(message.document.size?.toString?.() ?? message.document.size ?? 0);
      totalBytes += size;
      const fileName = safeFileNameFromMessage(message);
      if (/\.(?:jpe?g|png|webp|avif|heic|heif)$/i.test(fileName) ||
        message.document.mimeType?.startsWith("image/")) {
        photoCount += 1;
        photoBytes += size;
      } else {
        otherFileCount += 1;
      }
    }
    const value = {
      messageCount,
      fileCount,
      totalBytes,
      photoCount,
      photoBytes,
      otherFileCount,
    };
    this.dashboardCache = { value, expiresAt: Date.now() + 60_000 };
    return value;
  }

  async createUploadJob(files, thumbnails = [], { allowNumberedCopies = false } = {}) {
    await this.requireAuthorized();
    if (!this.state.channelId) throw new Error("Buat channel Telegram Drive sebelum mengunggah.");
    if (thumbnails.length && thumbnails.length !== files.length) {
      await Promise.all([...files, ...thumbnails].map((file) => unlink(file.path).catch((error) => {
        if (error.code !== "ENOENT") console.error("Temporary Telegram upload could not be removed.", error);
      })));
      throw requestError("Jumlah thumbnail tidak cocok dengan jumlah foto.");
    }
    const job = {
      id: randomUUID(),
      status: "queued",
      createdAt: new Date().toISOString(),
      retryCount: 0,
      cancelRequested: false,
      allowNumberedCopies,
      files: files.map((file, index) => ({
        path: file.path,
        name: path.basename(file.originalname).replace(/[\u0000-\u001f]/g, "").trim(),
        size: file.size,
        thumbnailPath: thumbnails[index]?.path,
        thumbnailSize: thumbnails[index]?.size,
        status: "queued",
        progress: 0,
        error: "",
      })),
    };
    if (job.files.some((file) => !file.name || !/\.jpe?g$/i.test(file.name))) {
      await Promise.all(job.files.flatMap((file) => [file.path, file.thumbnailPath].filter(Boolean).map((filePath) =>
        unlink(filePath).catch((error) => {
          if (error.code !== "ENOENT") console.error("Temporary Telegram upload could not be removed.", error);
        }),
      )));
      throw new Error("Telegram Drive hanya menerima file JPG/JPEG dengan nama yang valid.");
    }
    this.jobs.set(job.id, job);
    this.enqueueJob(job);
    return serializeJob(job);
  }

  enqueueJob(job) {
    const queued = this.uploadRunner.then(() => this.runUploadJob(job));
    this.uploadRunner = queued.catch((error) => {
      console.error("Telegram upload queue failed unexpectedly.", error);
      job.status = "failed";
      for (const file of job.files) {
        if (file.status === "queued" || file.status === "uploading") {
          file.status = "failed";
          file.error = error instanceof Error ? error.message : String(error);
        }
      }
    });
  }

  getJob(id) {
    const job = this.jobs.get(id);
    return job ? serializeJob(job) : null;
  }

  cancelJob(id) {
    const job = this.jobs.get(id);
    if (!job) return null;
    job.cancelRequested = true;
    return serializeJob(job);
  }

  async retryJob(id) {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (!["failed", "cancelled", "complete"].includes(job.status)) {
      throw new Error("Tunggu upload yang sedang berjalan selesai sebelum mencoba ulang.");
    }
    const retryable = job.files.filter((file) => file.status === "failed");
    if (!retryable.length) throw new Error("Tidak ada file gagal yang dapat dicoba ulang.");
    job.cancelRequested = false;
    job.status = "queued";
    job.retryCount += 1;
    for (const file of retryable) {
      file.status = "queued";
      file.progress = 0;
      file.error = "";
    }
    this.enqueueJob(job);
    return serializeJob(job);
  }

  async waitForFloodWait(job, seconds) {
    let remaining = seconds;
    job.status = `waiting:${remaining}`;
    while (remaining > 0 && !job.cancelRequested) {
      await delay(1000);
      remaining -= 1;
      job.status = `waiting:${remaining}`;
    }
    return !job.cancelRequested;
  }

  async getExistingFilenames(job, client, channel) {
    for (let attempt = 0; ; attempt += 1) {
      const names = new Set();
      try {
        for await (const message of client.iterMessages(channel, { limit: undefined })) {
          if (job.cancelRequested) break;
          const name = safeFileNameFromMessage(message);
          if (name) names.add(path.basename(name).toLocaleLowerCase());
        }
        return names;
      } catch (error) {
        if (!Number.isInteger(error?.seconds) || attempt >= 2 || !await this.waitForFloodWait(job, error.seconds)) {
          throw error;
        }
        job.status = "running";
      }
    }
  }

  async scanDuplicateFilenames(names, { allowNumberedCopies = false } = {}) {
    if (!Array.isArray(names) || names.length === 0 || names.length > 100 ||
      names.some((name) => typeof name !== "string" || name.length > 255 || !/\.jpe?g$/i.test(name))) {
      throw requestError("Pindai maksimal 100 nama file JPG/JPEG dalam satu batch.");
    }
    const client = await this.requireAuthorized();
    const channel = this.getChannelPeer();
    const cacheKey = `${this.state.ownerId ?? ""}:${this.state.channelId}`;
    let existing = this.filenameScanCache?.key === cacheKey &&
      this.filenameScanCache.expiresAt > Date.now()
      ? this.filenameScanCache.names
      : null;
    if (!existing) {
      const job = { cancelRequested: false, status: "running" };
      existing = await this.getExistingFilenames(job, client, channel);
      this.filenameScanCache = {
        key: cacheKey,
        names: existing,
        expiresAt: Date.now() + FILENAME_SCAN_CACHE_TTL_MS,
      };
    }
    const existingKeys = new Set(
      Array.from(existing, (name) => filenameDuplicateKey(name, allowNumberedCopies)),
    );
    return {
      duplicates: names.filter((name) => existingKeys.has(filenameDuplicateKey(name, allowNumberedCopies))),
    };
  }

  async runUploadJob(job) {
    job.status = "running";
    try {
      const client = await this.requireAuthorized();
      const channel = this.getChannelPeer();
      const channelFilenames = await this.getExistingFilenames(job, client, channel);
      const existing = new Set(
        Array.from(channelFilenames, (name) => filenameDuplicateKey(name, job.allowNumberedCopies)),
      );

      for (const file of job.files) {
        if (file.status !== "queued") continue;
        if (job.cancelRequested) {
          file.status = "cancelled";
          continue;
        }
        const duplicateKey = filenameDuplicateKey(file.name, job.allowNumberedCopies);
        if (existing.has(duplicateKey)) {
          file.status = "skipped";
          file.error = "Nama file sudah ada di Telegram Drive.";
          continue;
        }

        file.status = "uploading";
        let attempts = 0;
        while (true) {
          const progressCallback = (progress) => {
            file.progress = Math.max(0, Math.min(100, Math.round(progress * 100)));
          };
          Object.defineProperty(progressCallback, "isCanceled", {
            get: () => job.cancelRequested,
          });
          try {
            await client.sendFile(channel, {
              file: new CustomFile(file.name, file.size, file.path),
              fileSize: file.size,
              attributes: [new Api.DocumentAttributeFilename({ fileName: file.name })],
              forceDocument: true,
              workers: 1,
              ...(file.thumbnailPath && { thumb: makeTelegramThumbnailFile(file) }),
              progressCallback,
            });
            file.status = "complete";
            file.progress = 100;
            existing.add(filenameDuplicateKey(file.name, job.allowNumberedCopies));
            this.filenameScanCache = null;
            this.dashboardCache = null;
            this.telegramGalleryArchiveCache = null;
            break;
          } catch (error) {
            if (job.cancelRequested) {
              file.status = "cancelled";
              break;
            }
            if (Number.isInteger(error?.seconds) && attempts < 3) {
              attempts += 1;
              if (await this.waitForFloodWait(job, error.seconds)) {
                job.status = "running";
                continue;
              }
              file.status = "cancelled";
              break;
            }
            file.status = "failed";
            file.error = error instanceof Error ? error.message : String(error);
            break;
          }
        }
        if (job.cancelRequested) break;
      }
    } catch (error) {
      const pending = job.files.filter((file) => file.status === "queued");
      for (const file of pending) {
        file.status = "failed";
        file.error = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (job.cancelRequested) {
        for (const file of job.files) {
          if (file.status === "queued" || file.status === "uploading") file.status = "cancelled";
        }
      }
      if (job.files.some((file) => file.status === "failed")) job.status = "failed";
      else if (job.files.some((file) => file.status === "cancelled")) job.status = "cancelled";
      else job.status = "complete";
      for (const file of job.files) {
        if (file.status !== "failed") {
          await Promise.all([file.path, file.thumbnailPath].filter(Boolean).map((filePath) =>
            unlink(filePath).catch((error) => {
              if (error.code !== "ENOENT") console.error("Temporary Telegram upload could not be removed.", error);
            }),
          ));
        }
      }
    }
  }

  async disconnect() {
    const activeJob = Array.from(this.jobs.values()).some((job) =>
      ["queued", "running"].includes(job.status) || job.status.startsWith("waiting:"),
    );
    if (activeJob) throw new Error("Batalkan atau tunggu upload selesai sebelum memutuskan akun.");
    if (this.client?.connected && await this.client.checkAuthorization()) {
      await this.client.logOut();
    }
    this.client = null;
    this.pendingAuth = null;
    this.state = {};
    this.clearThumbnailCache();
    await this.store.clear();
    return { disconnected: true };
  }

  async close() {
    for (const job of this.jobs.values()) {
      if (["queued", "running"].includes(job.status) || job.status.startsWith("waiting:")) {
        job.cancelRequested = true;
      }
    }
    await this.uploadRunner;
    if (this.client?.connected) {
      this.state.session = this.client.session.save();
      await this.store.write(this.state);
      await this.client.disconnect();
    }
    for (const job of this.jobs.values()) {
      for (const file of job.files) {
        await unlink(file.path).catch((error) => {
          if (error.code !== "ENOENT") console.error("Temporary Telegram upload could not be removed.", error);
        });
      }
    }
  }
}
