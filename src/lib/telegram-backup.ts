const DATABASE_NAME = "luma-telegram-backup";
const STORE_NAME = "folders";
const HANDLE_KEY = "source";

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Penyimpanan folder backup tidak dapat dibuka."));
  });
}

export async function saveBackupFolder(handle: FileSystemDirectoryHandle): Promise<void> {
  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    transaction.objectStore(STORE_NAME).put(handle, HANDLE_KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Folder backup tidak dapat disimpan."));
  });
  database.close();
}

export async function getBackupFolder(): Promise<FileSystemDirectoryHandle | null> {
  const database = await openDatabase();
  const handle = await new Promise<FileSystemDirectoryHandle | undefined>((resolve, reject) => {
    const request = database.transaction(STORE_NAME, "readonly")
      .objectStore(STORE_NAME).get(HANDLE_KEY);
    request.onsuccess = () => resolve(request.result as FileSystemDirectoryHandle | undefined);
    request.onerror = () => reject(request.error ?? new Error("Folder backup tidak dapat dibaca."));
  });
  database.close();
  return handle ?? null;
}

export async function collectJpegFiles(directory: FileSystemDirectoryHandle): Promise<File[]> {
  const files: File[] = [];
  async function visit(handle: FileSystemDirectoryHandle): Promise<void> {
    for await (const entry of handle.values()) {
      if (entry.kind === "directory") {
        await visit(entry);
      } else if (/\.(jpe?g)$/i.test(entry.name)) {
        files.push(await entry.getFile());
      }
    }
  }
  await visit(directory);
  return files;
}

export async function requestFolderReadPermission(handle: FileSystemDirectoryHandle): Promise<boolean> {
  const descriptor = { mode: "read" as const };
  const permissionHandle = handle as FileSystemDirectoryHandle & {
    queryPermission(options: { mode: "read" }): Promise<PermissionState>;
    requestPermission(options: { mode: "read" }): Promise<PermissionState>;
  };
  const current = await permissionHandle.queryPermission(descriptor);
  if (current === "granted") return true;
  return (await permissionHandle.requestPermission(descriptor)) === "granted";
}
