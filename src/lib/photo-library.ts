import initSqlJs from "sql.js";

export interface PhotoRecord {
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  dateTaken: string;
  camera: string;
  width: number;
  height: number;
  iso: number | null;
  focalLength: number | null;
  latitude: number | null;
  longitude: number | null;
  sha256: string;
  perceptualHash: string;
  isHeic: boolean;
  isFavorite: boolean;
  tags: string[];
}

export interface PhotoMedia {
  id: string;
  source: Blob;
  preview: Blob;
}

export interface PhotoTag {
  name: string;
  color: string;
}

const DATABASE_NAME = "luma-photo-library";
const DATABASE_VERSION = 1;
const SQLITE_STORE = "sqlite";
const MEDIA_STORE = "media";
const DEFAULT_TAGS: PhotoTag[] = [
  { name: "Keluarga", color: "#e9a47e" },
  { name: "Liburan", color: "#77b7a5" },
  { name: "Pekerjaan", color: "#8199d2" },
  { name: "Dokumentasi", color: "#c59ac8" },
];

type SqlDatabase = InstanceType<(Awaited<ReturnType<typeof initSqlJs>>)["Database"]>;

let database: SqlDatabase | null = null;
let indexedDatabase: IDBDatabase | null = null;
let initialization: Promise<void> | null = null;

function openIndexedDatabase(): Promise<IDBDatabase> {
  if (indexedDatabase) return Promise.resolve(indexedDatabase);
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const store = request.result;
      if (!store.objectStoreNames.contains(SQLITE_STORE)) store.createObjectStore(SQLITE_STORE);
      if (!store.objectStoreNames.contains(MEDIA_STORE)) {
        store.createObjectStore(MEDIA_STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => {
      indexedDatabase = request.result;
      indexedDatabase.onversionchange = () => {
        indexedDatabase?.close();
        indexedDatabase = null;
      };
      resolve(indexedDatabase);
    };
    request.onerror = () => reject(request.error ?? new Error("Penyimpanan lokal tidak dapat dibuka."));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Penyimpanan lokal gagal."));
  });
}

async function writeIndexed<T>(
  storeName: string,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const store = (await openIndexedDatabase()).transaction(storeName, "readwrite").objectStore(storeName);
  return requestResult(operation(store));
}

async function saveSqliteFile(): Promise<void> {
  if (!database) throw new Error("Database foto belum siap.");
  await writeIndexed(SQLITE_STORE, (store) => store.put(database!.export(), "main"));
}

function queryRows(sql: string): Array<Record<string, string | number | null>> {
  if (!database) throw new Error("Database foto belum siap.");
  const results = database.exec(sql);
  if (!results.length) return [];
  return results[0].values.map((row) =>
    Object.fromEntries(results[0].columns.map((column, index) => [column, row[index] as string | number | null])),
  );
}

async function initialize(): Promise<void> {
  const store = (await openIndexedDatabase()).transaction(SQLITE_STORE, "readonly").objectStore(SQLITE_STORE);
  const saved = await requestResult(store.get("main"));
  const SQL = await initSqlJs({
    locateFile: (file) => `${import.meta.env.BASE_URL}${file}`,
  });
  const persistedBytes = saved instanceof Uint8Array ? saved : undefined;
  database = new SQL.Database(persistedBytes);
  database.run(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      date_taken TEXT NOT NULL,
      camera TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      iso REAL,
      focal_length REAL,
      latitude REAL,
      longitude REAL,
      sha256 TEXT NOT NULL,
      perceptual_hash TEXT NOT NULL,
      is_heic INTEGER NOT NULL DEFAULT 0,
      is_favorite INTEGER NOT NULL DEFAULT 0,
      imported_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS photos_date_idx ON photos(date_taken);
    CREATE INDEX IF NOT EXISTS photos_sha_idx ON photos(sha256);
    CREATE TABLE IF NOT EXISTS tags (
      name TEXT PRIMARY KEY COLLATE NOCASE,
      color TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS photo_tags (
      photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
      tag_name TEXT NOT NULL REFERENCES tags(name) ON DELETE CASCADE,
      PRIMARY KEY (photo_id, tag_name)
    );
  `);
  const insertTag = database.prepare("INSERT OR IGNORE INTO tags (name, color) VALUES (?, ?)");
  for (const tag of DEFAULT_TAGS) insertTag.run([tag.name, tag.color]);
  insertTag.free();
  await saveSqliteFile();
}

export function initializePhotoLibrary(): Promise<void> {
  if (!initialization) initialization = initialize();
  return initialization;
}

export async function savePhotoMedia(media: PhotoMedia): Promise<void> {
  await writeIndexed(MEDIA_STORE, (store) => store.put(media));
}

export async function removePhotoFromLibrary(id: string): Promise<void> {
  if (!database) throw new Error("Database foto belum siap.");
  await writeIndexed(MEDIA_STORE, (store) => store.delete(id));
  database.run("DELETE FROM photos WHERE id = ?", [id]);
  await saveSqliteFile();
}

export async function getPhotoMedia(id: string): Promise<PhotoMedia | undefined> {
  const store = (await openIndexedDatabase()).transaction(MEDIA_STORE, "readonly").objectStore(MEDIA_STORE);
  return requestResult(store.get(id)) as Promise<PhotoMedia | undefined>;
}

export async function insertPhotos(photos: PhotoRecord[]): Promise<void> {
  if (!database) throw new Error("Database foto belum siap.");
  database.run("BEGIN TRANSACTION");
  const statement = database.prepare(`
    INSERT INTO photos (
      id, file_name, mime_type, file_size, date_taken, camera, width, height,
      iso, focal_length, latitude, longitude, sha256, perceptual_hash, is_heic,
      is_favorite, imported_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `);
  try {
    for (const photo of photos) {
      statement.run([
        photo.id,
        photo.fileName,
        photo.mimeType,
        photo.fileSize,
        photo.dateTaken,
        photo.camera,
        photo.width,
        photo.height,
        photo.iso,
        photo.focalLength,
        photo.latitude,
        photo.longitude,
        photo.sha256,
        photo.perceptualHash,
        Number(photo.isHeic),
        new Date().toISOString(),
      ]);
    }
    statement.free();
    database.run("COMMIT");
  } catch (error) {
    statement.free();
    database.run("ROLLBACK");
    throw error;
  }
  await saveSqliteFile();
}

export async function getPhotos(): Promise<PhotoRecord[]> {
  if (!database) throw new Error("Database foto belum siap.");
  const photoRows = queryRows(`
    SELECT id, file_name, mime_type, file_size, date_taken, camera, width, height,
      iso, focal_length, latitude, longitude, sha256, perceptual_hash, is_heic, is_favorite
    FROM photos
    ORDER BY date_taken DESC, file_name COLLATE NOCASE
  `);
  const tagRows = queryRows("SELECT photo_id, tag_name FROM photo_tags ORDER BY tag_name COLLATE NOCASE");
  const tagsByPhoto = new Map<string, string[]>();
  for (const row of tagRows) {
    const id = String(row.photo_id);
    const tags = tagsByPhoto.get(id) ?? [];
    tags.push(String(row.tag_name));
    tagsByPhoto.set(id, tags);
  }
  return photoRows.map((row) => ({
    id: String(row.id),
    fileName: String(row.file_name),
    mimeType: String(row.mime_type),
    fileSize: Number(row.file_size),
    dateTaken: String(row.date_taken),
    camera: String(row.camera ?? ""),
    width: Number(row.width),
    height: Number(row.height),
    iso: row.iso === null ? null : Number(row.iso),
    focalLength: row.focal_length === null ? null : Number(row.focal_length),
    latitude: row.latitude === null ? null : Number(row.latitude),
    longitude: row.longitude === null ? null : Number(row.longitude),
    sha256: String(row.sha256),
    perceptualHash: String(row.perceptual_hash),
    isHeic: Number(row.is_heic) === 1,
    isFavorite: Number(row.is_favorite) === 1,
    tags: tagsByPhoto.get(String(row.id)) ?? [],
  }));
}

export async function setPhotoFavorite(id: string, favorite: boolean): Promise<void> {
  if (!database) throw new Error("Database foto belum siap.");
  database.run("UPDATE photos SET is_favorite = ? WHERE id = ?", [Number(favorite), id]);
  await saveSqliteFile();
}

export async function listPhotoTags(): Promise<PhotoTag[]> {
  return queryRows("SELECT name, color FROM tags ORDER BY name COLLATE NOCASE").map((row) => ({
    name: String(row.name),
    color: String(row.color),
  }));
}

export async function createPhotoTag(tag: PhotoTag): Promise<boolean> {
  if (!database) throw new Error("Database foto belum siap.");
  const existing = (await listPhotoTags()).some(
    (item) => item.name.toLocaleLowerCase() === tag.name.toLocaleLowerCase(),
  );
  if (existing) return false;
  database.run("INSERT INTO tags (name, color) VALUES (?, ?)", [tag.name, tag.color]);
  await saveSqliteFile();
  return true;
}

export async function setPhotoTag(id: string, tag: PhotoTag, enabled: boolean): Promise<void> {
  if (!database) throw new Error("Database foto belum siap.");
  database.run("INSERT OR IGNORE INTO tags (name, color) VALUES (?, ?)", [tag.name, tag.color]);
  if (enabled) {
    database.run("INSERT OR IGNORE INTO photo_tags (photo_id, tag_name) VALUES (?, ?)", [id, tag.name]);
  } else {
    database.run("DELETE FROM photo_tags WHERE photo_id = ? AND tag_name = ?", [id, tag.name]);
  }
  await saveSqliteFile();
}
