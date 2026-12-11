const STORAGE_KEY = "luma-backup-history";

export interface BackupHistoryItem {
  id: string;
  action: "upload" | "retry" | "download" | "convert";
  name: string;
  status: "complete" | "failed" | "cancelled";
  createdAt: string;
}

export function readBackupHistory(): BackupHistoryItem[] {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return [];
    const parsed: unknown = JSON.parse(saved);
    if (!Array.isArray(parsed)) throw new Error("Format riwayat backup tidak valid.");
    return parsed.filter((item): item is BackupHistoryItem =>
      item !== null &&
      typeof item === "object" &&
      "id" in item &&
      typeof item.id === "string" &&
      "action" in item &&
      ["upload", "retry", "download", "convert"].includes(String(item.action)) &&
      "name" in item &&
      typeof item.name === "string" &&
      "status" in item &&
      ["complete", "failed", "cancelled"].includes(String(item.status)) &&
      "createdAt" in item &&
      typeof item.createdAt === "string",
    );
  } catch (error) {
    console.error("Riwayat backup lokal tidak dapat dibaca.", error);
    return [];
  }
}

export function recordBackupHistory(item: BackupHistoryItem): void {
  const updated = [item, ...readBackupHistory().filter((entry) => entry.id !== item.id)].slice(0, 50);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
  } catch (error) {
    console.error("Riwayat backup lokal tidak dapat disimpan.", error);
  }
}
