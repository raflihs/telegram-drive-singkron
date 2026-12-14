import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudUpload,
  Download,
  Eye,
  FolderOpen,
  HardDrive,
  History,
  Images,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  RotateCcw,
  ShieldCheck,
  Smartphone,
  Search,
  Upload,
  X,
} from "lucide-react";
import { filterPairedOriginals } from "../lib/photo-utils";
import {
  collectJpegFiles,
  getBackupFolder,
  requestFolderReadPermission,
  saveBackupFolder,
} from "../lib/telegram-backup";
import {
  normalizeTelegramDuplicateName,
  prepareTelegramUpload,
  removeDuplicateNamedCopies,
} from "../lib/telegram-upload";
import { readBackupHistory, recordBackupHistory, type BackupHistoryItem } from "../lib/backup-history";

interface AuthStatus {
  passwordConfigured: boolean;
  authenticated: boolean;
}

interface TelegramStatus {
  configured: boolean;
  connected: boolean;
  account: string;
  channel: string;
  thumbnailCacheKey: string;
}

interface UploadFileStatus {
  name: string;
  size: number;
  status: "queued" | "uploading" | "complete" | "failed" | "cancelled" | "skipped";
  progress: number;
  error: string;
}

interface UploadJob {
  id: string;
  status: string;
  files: UploadFileStatus[];
  createdAt: string;
  retryCount: number;
}

const UPLOAD_BATCH_SIZE = 100;

function allowsNumberedCopiesOnThisDevice(): boolean {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

interface DriveFile {
  id: number;
  name: string;
  size: number;
  date: string;
  mimeType: string;
  hasThumbnail: boolean;
}

interface DriveFilesPage {
  files: DriveFile[];
  hasMore: boolean;
  nextOffsetId: number | null;
}

interface StorageDashboard {
  messageCount: number;
  fileCount: number;
  totalBytes: number;
  photoCount: number;
  photoBytes: number;
  otherFileCount: number;
}

interface TelegramDriveProps {
  initialFiles: File[];
  onInitialFilesQueued: () => void;
}

async function apiRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", ...init });
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = body && typeof body === "object" && "error" in body
      ? String(body.error)
      : `Permintaan gagal (${response.status}).`;
    throw new Error(error);
  }
  return body as T;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUploadDate(value: string): string {
  return new Intl.DateTimeFormat("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date(value));
}

function fileStatusLabel(status: UploadFileStatus["status"]): string {
  return {
    queued: "Menunggu",
    uploading: "Mengunggah",
    complete: "Selesai",
    failed: "Gagal",
    cancelled: "Dibatalkan",
    skipped: "Dilewati",
  }[status];
}

function pairedJpegs(files: File[]): File[] {
  return filterPairedOriginals(files.filter((file) => /\.(jpe?g)$/i.test(file.name))).files;
}

function TelegramDrive({
  initialFiles,
  onInitialFilesQueued,
}: TelegramDriveProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadFolderInput = useRef<HTMLInputElement>(null);
  const backupFolderInput = useRef<HTMLInputElement>(null);
  const processedInitialFiles = useRef<File[] | null>(null);
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [telegram, setTelegram] = useState<TelegramStatus | null>(null);
  const [appPassword, setAppPassword] = useState("");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [twoFactorPassword, setTwoFactorPassword] = useState("");
  const [loginStep, setLoginStep] = useState<"phone" | "code" | "password">("phone");
  const [channelReference, setChannelReference] = useState("");
  const [editingChannel, setEditingChannel] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [backupFolder, setBackupFolder] = useState<FileSystemDirectoryHandle | null>(null);
  const [backupEnabled, setBackupEnabled] = useState(localStorage.getItem("luma-backup-enabled") === "true");
  const [backupFiles, setBackupFiles] = useState<File[]>([]);
  const [job, setJob] = useState<UploadJob | null>(null);
  const [driveFiles, setDriveFiles] = useState<DriveFile[]>([]);
  const [driveSearchInput, setDriveSearchInput] = useState("");
  const [activeDriveSearch, setActiveDriveSearch] = useState("");
  const [driveCursorStack, setDriveCursorStack] = useState<string[]>([""]);
  const [driveNextCursor, setDriveNextCursor] = useState<number | null>(null);
  const [driveHasMore, setDriveHasMore] = useState(false);
  const [driveLoading, setDriveLoading] = useState(false);
  const [driveMode, setDriveMode] = useState<"library" | "thumbnails">("library");
  const [selectedDriveIds, setSelectedDriveIds] = useState<Set<number>>(new Set());
  const [previewFile, setPreviewFile] = useState<DriveFile | null>(null);
  const [storageDashboard, setStorageDashboard] = useState<StorageDashboard | null>(null);
  const [history, setHistory] = useState<BackupHistoryItem[]>(readBackupHistory);
  const [driveRefreshVersion, setDriveRefreshVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const driveRequestId = useRef(0);

  const addHistoryItem = useCallback((item: BackupHistoryItem) => {
    recordBackupHistory(item);
    setHistory(readBackupHistory());
  }, []);

  useEffect(() => {
    if (!previewFile) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPreviewFile(null);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [previewFile]);

  const refreshTelegramStatus = useCallback(async () => {
    const status = await apiRequest<TelegramStatus>("/api/telegram/status");
    setTelegram(status);
    return status;
  }, []);

  useEffect(() => {
    let active = true;
    apiRequest<AuthStatus>("/api/auth/status")
      .then(async (status) => {
        if (!active) return;
        setAuth(status);
        if (status.authenticated) {
          const current = await apiRequest<TelegramStatus>("/api/telegram/status");
          if (active) setTelegram(current);
        }
      })
      .catch((error: unknown) => {
        if (active) setErrorMessage(error instanceof Error ? error.message : String(error));
      });
    getBackupFolder()
      .then((handle) => { if (active) setBackupFolder(handle); })
      .catch((error: unknown) => console.error("Folder Auto Backup tidak dapat dibaca.", error));
    return () => { active = false; };
  }, []);

  const enqueueFiles = useCallback(async (files: File[]) => {
    const paired = pairedJpegs(files);
    const allowNumberedCopies = allowsNumberedCopiesOnThisDevice();
    const chosen = removeDuplicateNamedCopies(paired, allowNumberedCopies);
    const skippedCopies = paired.length - chosen.length;
    if (!chosen.length) {
      setErrorMessage("Pilih setidaknya satu foto JPG/JPEG. File _ORIG dengan pasangan _EDIT dilewati.");
      return false;
    }
    setBusy(true);
    setErrorMessage("");
    const scanBatchCount = Math.ceil(chosen.length / UPLOAD_BATCH_SIZE);
    const uploadDuplicates = new Set<string>();
    try {
      for (let batchIndex = 0; batchIndex < scanBatchCount; batchIndex += 1) {
        const batch = chosen.slice(
          batchIndex * UPLOAD_BATCH_SIZE,
          (batchIndex + 1) * UPLOAD_BATCH_SIZE,
        );
        setMessage(`Memindai batch ${batchIndex + 1}/${scanBatchCount} (${batch.length} foto) di channel Telegram…`);
        const scan = await apiRequest<{ duplicates: string[] }>("/api/telegram/uploads/scan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            names: batch.map((file) => normalizeTelegramDuplicateName(file.name, allowNumberedCopies)),
            allowNumberedCopies,
          }),
        });
        for (const name of scan.duplicates) {
          uploadDuplicates.add(normalizeTelegramDuplicateName(name, allowNumberedCopies));
        }
      }

      const newFiles = chosen.filter((file) =>
        !uploadDuplicates.has(normalizeTelegramDuplicateName(file.name, allowNumberedCopies)),
      );
      const duplicateNames = Array.from(uploadDuplicates).slice(0, 5).join(", ");
      const moreDuplicates = uploadDuplicates.size > 5
        ? ` dan ${uploadDuplicates.size - 5} lainnya`
        : "";
      const duplicateSummary = uploadDuplicates.size
        ? `${uploadDuplicates.size} file dilewati karena sudah ada di channel: ${duplicateNames}${moreDuplicates}`
        : "";
      const localCopySummary = skippedCopies && !allowNumberedCopies
        ? `${skippedCopies} salinan lokal dengan akhiran (1) dilewati.`
        : "";
      if (!newFiles.length) {
        setMessage([localCopySummary, duplicateSummary || "Semua file sudah ada di channel Telegram."].filter(Boolean).join(" "));
        setSelectedFiles([]);
        setBackupFiles([]);
        return true;
      }

      const uploadBatchCount = Math.ceil(newFiles.length / UPLOAD_BATCH_SIZE);
      let completedFiles = 0;
      for (let batchIndex = 0; batchIndex < uploadBatchCount; batchIndex += 1) {
        const batch = newFiles.slice(
          batchIndex * UPLOAD_BATCH_SIZE,
          (batchIndex + 1) * UPLOAD_BATCH_SIZE,
        );
        setMessage(`Menyiapkan batch upload ${batchIndex + 1}/${uploadBatchCount} (${batch.length} foto)…`);
        const formData = new FormData();
        for (const [index, file] of batch.entries()) {
          const asset = await prepareTelegramUpload(file);
          formData.append("files", asset.file, asset.file.name);
          formData.append("thumbnails", asset.thumbnail, `telegram-preview-${index}.jpg`);
        }
        formData.append("allowNumberedCopies", String(allowNumberedCopies));
        setMessage(`Mengunggah batch ${batchIndex + 1}/${uploadBatchCount}…`);
        let currentJob = await apiRequest<UploadJob>("/api/telegram/uploads", {
          method: "POST",
          body: formData,
        });
        setJob(currentJob);
        while (["queued", "running"].includes(currentJob.status) || currentJob.status.startsWith("waiting:")) {
          await new Promise((resolve) => window.setTimeout(resolve, 900));
          currentJob = await apiRequest<UploadJob>(`/api/telegram/uploads/${currentJob.id}`);
          setJob(currentJob);
        }
        if (currentJob.status !== "complete") {
          setMessage(`Upload dihentikan pada batch ${batchIndex + 1}/${uploadBatchCount}. Periksa file gagal atau dibatalkan sebelum melanjutkan.`);
          return false;
        }
        completedFiles += currentJob.files.filter((file) => file.status === "complete").length;
        setMessage(`Batch ${batchIndex + 1}/${uploadBatchCount} selesai · ${completedFiles}/${newFiles.length} foto berhasil diunggah.`);
      }
      setMessage([
        `${completedFiles} foto baru berhasil diunggah dalam ${uploadBatchCount} batch.`,
        localCopySummary,
        duplicateSummary,
      ].filter(Boolean).join(" "));
      setSelectedFiles([]);
      setBackupFiles([]);
      return true;
    } catch (error) {
      setMessage("");
      setErrorMessage(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!initialFiles.length || !auth?.authenticated || !telegram?.connected || !telegram.channel || processedInitialFiles.current === initialFiles) return;
    void enqueueFiles(initialFiles).then((queued) => {
      if (!queued) return;
      processedInitialFiles.current = initialFiles;
      onInitialFilesQueued();
    });
  }, [initialFiles, auth?.authenticated, telegram?.connected, telegram?.channel, enqueueFiles, onInitialFilesQueued]);

  useEffect(() => {
    if (!job || !["queued", "running"].includes(job.status) && !job.status.startsWith("waiting:")) return;
    let active = true;
    const refresh = async () => {
      try {
        const updated = await apiRequest<UploadJob>(`/api/telegram/uploads/${job.id}`);
        if (active) setJob(updated);
      } catch (error) {
        if (active) setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    };
    const timer = window.setInterval(() => void refresh(), 900);
    void refresh();
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [job?.id, job?.status]);

  useEffect(() => {
    if (!auth?.authenticated || !telegram?.connected || !telegram.channel) return;
    let active = true;
    const requestId = ++driveRequestId.current;
    const cursor = driveCursorStack[driveCursorStack.length - 1] ?? "";
    const query = new URLSearchParams({ limit: "30" });
    if (cursor) query.set("offsetId", cursor);
    if (activeDriveSearch) query.set("search", activeDriveSearch);
    setDriveLoading(true);
    Promise.all([
      apiRequest<DriveFilesPage>(`/api/telegram/files?${query.toString()}`),
      apiRequest<StorageDashboard>("/api/telegram/files/dashboard"),
    ]).then(([page, dashboard]) => {
      if (!active || driveRequestId.current !== requestId) return;
      setDriveFiles(page.files);
      setDriveHasMore(page.hasMore);
      setDriveNextCursor(page.nextOffsetId);
      setStorageDashboard(dashboard);
      setSelectedDriveIds(new Set());
    }).catch((error: unknown) => {
      if (active && driveRequestId.current === requestId) {
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    }).finally(() => {
      if (active && driveRequestId.current === requestId) setDriveLoading(false);
    });
    return () => { active = false; };
  }, [
    auth?.authenticated,
    telegram?.connected,
    telegram?.channel,
    driveCursorStack,
    activeDriveSearch,
    driveRefreshVersion,
  ]);

  useEffect(() => {
    if (!job || !["complete", "failed", "cancelled"].includes(job.status)) return;
    const status = job.files.some((file) => file.status === "failed")
      ? "failed"
      : job.files.some((file) => file.status === "cancelled")
        ? "cancelled"
        : "complete";
    const action = job.retryCount > 0 ? "retry" : "upload";
    addHistoryItem({
      id: `${action}:${job.id}:${job.retryCount}`,
      action,
      name: `${job.files.length} file · ${job.files.filter((file) => file.status === "complete").length} berhasil`,
      status,
      createdAt: job.createdAt,
    });
    if (status === "complete") setDriveRefreshVersion((value) => value + 1);
  }, [job?.id, job?.status, job?.retryCount, addHistoryItem]);

  const login = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setErrorMessage("");
    try {
      await apiRequest("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: appPassword }),
      });
      const status = await apiRequest<AuthStatus>("/api/auth/status");
      setAuth(status);
      setAppPassword("");
      setTelegram(await refreshTelegramStatus());
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const sendCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setErrorMessage("");
    try {
      const result = await apiRequest<{ delivery: string }>("/api/telegram/send-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phoneNumber: phone }),
      });
      setLoginStep("code");
      setMessage(`Kode verifikasi dikirim melalui ${result.delivery}.`);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const verifyCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setErrorMessage("");
    try {
      const result = await apiRequest<{ result: string; status?: TelegramStatus }>("/api/telegram/verify-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      if (result.result === "password_required") {
        setLoginStep("password");
        setMessage("Akun ini menggunakan verifikasi kata sandi 2FA Telegram.");
      } else {
        setTelegram(result.status ?? await refreshTelegramStatus());
        setLoginStep("phone");
        setCode("");
        setMessage("Akun Telegram berhasil dihubungkan.");
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const verifyPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setErrorMessage("");
    try {
      setTelegram(await apiRequest<TelegramStatus>("/api/telegram/verify-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: twoFactorPassword }),
      }));
      setLoginStep("phone");
      setTwoFactorPassword("");
      setMessage("Akun Telegram berhasil dihubungkan.");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const setupChannel = async (reference = "") => {
    setBusy(true);
    setErrorMessage("");
    try {
      const result = await apiRequest<{ title: string; thumbnailCacheKey: string }>("/api/telegram/channel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reference }),
      });
      setTelegram((current) => current ? {
        ...current,
        channel: result.title,
        thumbnailCacheKey: result.thumbnailCacheKey,
      } : current);
      setMessage(`Channel “${result.title}” siap digunakan.`);
      setChannelReference("");
      setEditingChannel(false);
      setDriveRefreshVersion((value) => value + 1);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const chooseBackupFolder = async () => {
    const picker = (window as Window & {
      showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>;
    }).showDirectoryPicker;
    if (!picker) {
      backupFolderInput.current?.click();
      return;
    }
    try {
      const handle = await picker();
      await saveBackupFolder(handle);
      setBackupFolder(handle);
      setBackupFiles([]);
      setMessage(`Folder “${handle.name}” disimpan untuk Auto Backup.`);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const scanBackupFolder = async () => {
    if (!backupEnabled) {
      setErrorMessage("Aktifkan Auto Backup sebelum memindai folder.");
      return;
    }
    setBusy(true);
    setErrorMessage("");
    try {
      if (backupFolder) {
        if (!await requestFolderReadPermission(backupFolder)) {
          throw new Error("Izin membaca folder backup tidak diberikan.");
        }
        setBackupFiles(pairedJpegs(await collectJpegFiles(backupFolder)));
      } else {
        setBackupFiles(pairedJpegs(backupFiles));
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const submitSelectedFiles = () => void enqueueFiles(selectedFiles);
  const submitBackupFiles = () => void enqueueFiles(backupFiles);

  const cancelUpload = async () => {
    if (!job) return;
    try {
      setJob(await apiRequest<UploadJob>(`/api/telegram/uploads/${job.id}/cancel`, { method: "POST" }));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const retryFailed = async () => {
    if (!job) return;
    try {
      setJob(await apiRequest<UploadJob>(`/api/telegram/uploads/${job.id}/retry`, { method: "POST" }));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      await apiRequest("/api/telegram/disconnect", { method: "POST" });
      await apiRequest("/api/auth/logout", { method: "POST" });
      setAuth((current) => current ? { ...current, authenticated: false } : current);
      setTelegram(null);
      setJob(null);
      setDriveFiles([]);
      setStorageDashboard(null);
      setMessage("Akun Telegram dan sesi aplikasi telah diputus.");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const submitDriveSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setActiveDriveSearch(driveSearchInput.trim());
    setDriveCursorStack([""]);
  };

  const toggleDriveSelection = (id: number) => {
    setSelectedDriveIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const downloadDriveFile = async (file: DriveFile) => {
    setBusy(true);
    setErrorMessage("");
    try {
      const response = await fetch(`/api/telegram/files/${file.id}/download`, { credentials: "same-origin" });
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => ({}));
        throw new Error(body && typeof body === "object" && "error" in body ? String(body.error) : "File tidak dapat diunduh.");
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = file.name;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      const createdAt = new Date().toISOString();
      addHistoryItem({
        id: `download:${file.id}:${createdAt}`,
        action: "download",
        name: file.name,
        status: "complete",
        createdAt,
      });
    } catch (error) {
      const createdAt = new Date().toISOString();
      addHistoryItem({
        id: `download-failed:${file.id}:${createdAt}`,
        action: "download",
        name: file.name,
        status: "failed",
        createdAt,
      });
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const downloadSelectedFiles = async () => {
    if (!selectedDriveIds.size) return;
    setBusy(true);
    setErrorMessage("");
    try {
      const response = await fetch("/api/telegram/files/download-zip", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: Array.from(selectedDriveIds) }),
      });
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => ({}));
        throw new Error(body && typeof body === "object" && "error" in body ? String(body.error) : "File terpilih tidak dapat diunduh.");
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "telegram-drive.zip";
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      const createdAt = new Date().toISOString();
      addHistoryItem({
        id: `download-zip:${createdAt}`,
        action: "download",
        name: `${selectedDriveIds.size} file · telegram-drive.zip`,
        status: "complete",
        createdAt,
      });
      setSelectedDriveIds(new Set());
    } catch (error) {
      const createdAt = new Date().toISOString();
      addHistoryItem({
        id: `download-zip-failed:${createdAt}`,
        action: "download",
        name: `${selectedDriveIds.size} file · telegram-drive.zip`,
        status: "failed",
        createdAt,
      });
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const goToNextDrivePage = () => {
    if (!driveHasMore || driveNextCursor === null) return;
    setDriveCursorStack((previous) => [...previous, String(driveNextCursor)]);
  };

  const goToPreviousDrivePage = () => {
    if (driveCursorStack.length <= 1) return;
    setDriveCursorStack((previous) => previous.slice(0, -1));
  };

  const busyFiles = job?.files.some((file) => file.status === "queued" || file.status === "uploading");

  return (
    <section
      className="telegram-layout"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (event.dataTransfer.files.length) void enqueueFiles(Array.from(event.dataTransfer.files));
      }}
    >
      {errorMessage && (
        <div className="alert alert-error" role="alert">
          <AlertCircle size={17} /><span>{errorMessage}</span>
          <button onClick={() => setErrorMessage("")} aria-label="Tutup"><X size={16} /></button>
        </div>
      )}
      {message && (
        <div className="alert alert-info" role="status">
          <Check size={16} /><span>{message}</span>
          <button onClick={() => setMessage("")} aria-label="Tutup"><X size={16} /></button>
        </div>
      )}

      {!auth?.passwordConfigured ? (
        <section className="telegram-card telegram-setup-card">
          <span className="telegram-card-icon"><LockKeyhole size={21} /></span>
          <div>
            <p className="eyebrow">PENYIAPAN AMAN</p>
            <h2>Tambahkan kata sandi aplikasi</h2>
            <p>Buat file <code>.env</code> dari <code>.env.example</code>, lalu atur <code>APP_PASSWORD</code> dan kredensial Telegram sebelum menyalakan server.</p>
          </div>
        </section>
      ) : !auth.authenticated ? (
        <form className="telegram-card telegram-auth-card" onSubmit={(event) => void login(event)}>
          <span className="telegram-card-icon"><KeyRound size={21} /></span>
          <p className="eyebrow">AKSES PRIBADI</p>
          <h2>Masuk ke Telegram Drive</h2>
          <p>Gunakan kata sandi aplikasi yang kamu atur pada file <code>.env</code>.</p>
          <label className="telegram-field">
            <span>Kata sandi aplikasi</span>
            <input autoComplete="current-password" type="password" value={appPassword} onChange={(event) => setAppPassword(event.target.value)} required />
          </label>
          <button className="button button-dark" disabled={busy}><LockKeyhole size={16} />{busy ? "Memeriksa…" : "Masuk"}</button>
        </form>
      ) : (
        <>
          <section className="telegram-card telegram-account-card">
            <div className="telegram-account-mark"><Cloud size={23} /></div>
            <div className="telegram-account-copy">
              <p className="eyebrow">TELEGRAM DRIVE</p>
              <h2>{telegram?.connected ? telegram.account : "Hubungkan akun Telegram"}</h2>
              <p>{telegram?.connected ? "Akun terhubung dan siap mengunggah foto sebagai dokumen." : "Masuk menggunakan nomor telepon, kode OTP, dan kata sandi 2FA bila diminta."}</p>
            </div>
            {telegram?.connected && (
              <button className="button button-outline" disabled={busy || Boolean(busyFiles)} onClick={() => void disconnect()}><LogOut size={15} />Putuskan akun</button>
            )}
          </section>

          {!telegram?.configured ? (
            <div className="telegram-notice"><AlertCircle size={17} /><span>Atur <code>TELEGRAM_API_ID</code> dan <code>TELEGRAM_API_HASH</code> pada file <code>.env</code>, lalu mulai ulang server.</span></div>
          ) : !telegram?.connected ? (
            <form className="telegram-card telegram-login-card" onSubmit={(event) => {
              if (loginStep === "phone") void sendCode(event);
              else if (loginStep === "code") void verifyCode(event);
              else void verifyPassword(event);
            }}>
              <div className="telegram-step-heading">
                <span>{loginStep === "phone" ? <Smartphone size={17} /> : <KeyRound size={17} />}</span>
                <div><p className="eyebrow">VERIFIKASI TELEGRAM</p><h3>{loginStep === "phone" ? "Nomor telepon" : loginStep === "code" ? "Kode verifikasi" : "Kata sandi 2FA"}</h3></div>
              </div>
              {loginStep === "phone" ? (
                <label className="telegram-field"><span>Nomor internasional</span><input type="tel" placeholder="+628123456789" value={phone} onChange={(event) => setPhone(event.target.value)} required /></label>
              ) : loginStep === "code" ? (
                <label className="telegram-field"><span>Kode yang dikirim Telegram</span><input autoComplete="one-time-code" inputMode="numeric" value={code} onChange={(event) => setCode(event.target.value)} required /></label>
              ) : (
                <label className="telegram-field"><span>Kata sandi Telegram 2FA</span><input autoComplete="current-password" type="password" value={twoFactorPassword} onChange={(event) => setTwoFactorPassword(event.target.value)} required /></label>
              )}
              <div className="telegram-form-actions">
                {loginStep !== "phone" && <button className="text-button" type="button" onClick={() => setLoginStep("phone")}>Ubah nomor</button>}
                <button className="button button-dark" disabled={busy}>
                  {busy ? <LoaderCircle className="spin" size={16} /> : loginStep === "phone" ? <Smartphone size={16} /> : <KeyRound size={16} />}
                  {busy ? "Memproses…" : loginStep === "phone" ? "Kirim kode" : "Verifikasi"}
                </button>
              </div>
            </form>
          ) : (
            <>
              <section className="telegram-card telegram-channel-card">
                <div>
                  <p className="eyebrow">PENYIMPANAN PRIBADI</p>
                  <h3>{telegram.channel || "Pilih channel Telegram"}</h3>
                  <p>{telegram.channel ? "File baru akan masuk ke channel ini, terpisah dari Saved Messages." : "Gunakan channel yang sudah ada atau buat channel privat khusus secara otomatis."}</p>
                </div>
                {telegram.channel && !editingChannel && (
                  <button className="button button-outline button-small" disabled={busy} onClick={() => setEditingChannel(true)}>
                    <RotateCcw size={14} />Ganti channel
                  </button>
                )}
                {(!telegram.channel || editingChannel) && (
                  <div className="telegram-channel-config">
                    <label className="telegram-field">
                      <span>Channel yang sudah ada</span>
                      <input
                        type="text"
                        value={channelReference}
                        onChange={(event) => setChannelReference(event.target.value)}
                        placeholder="@username, tautan t.me, ID, atau nama tepat"
                        aria-label="Username, tautan, ID, atau nama channel Telegram"
                      />
                    </label>
                    <p className="telegram-channel-help">Untuk channel privat, masukkan nama tepat atau ID channel yang sudah terlihat di daftar chat akun ini. Luma tidak akan bergabung melalui tautan undangan.</p>
                    <div className="telegram-upload-actions">
                      <button className="button button-outline button-small" disabled={busy || !channelReference.trim()} onClick={() => void setupChannel(channelReference.trim())}>
                        <Cloud size={14} />Gunakan channel ini
                      </button>
                      {!telegram.channel && (
                        <button className="button button-dark button-small" disabled={busy} onClick={() => void setupChannel()}>
                          <Cloud size={14} />Buat channel otomatis
                        </button>
                      )}
                      {telegram.channel && (
                        <button className="text-button" disabled={busy} onClick={() => {
                          setEditingChannel(false);
                          setChannelReference("");
                        }}>Batal</button>
                      )}
                    </div>
                  </div>
                )}
              </section>
              {telegram.channel && (
                <>
                  <section className="telegram-card telegram-upload-card">
                    <div className="telegram-section-heading">
                      <span className="telegram-card-icon"><CloudUpload size={19} /></span>
                      <div><p className="eyebrow">UNGGAH SEBAGAI DOKUMEN</p><h3>Pilih JPG/JPEG atau folder</h3></div>
                    </div>
                    <p className="telegram-muted">File lokal tidak dihapus. Upload berjalan satu per satu; nama yang sudah ada akan dilewati.{allowsNumberedCopiesOnThisDevice() ? " Di perangkat mobile, akhiran (1) dianggap sebagai nama file berbeda." : ""}</p>
                    <p className="telegram-muted">Foto dikompresi ke JPEG kualitas 80% tanpa mengubah resolusi. Thumbnail dibuat untuk preview di Telegram Drive.</p>
                    <div className="telegram-upload-actions">
                      <button className="button button-coral" disabled={busy || Boolean(busyFiles)} onClick={() => fileInput.current?.click()}><Upload size={16} />Pilih banyak foto</button>
                      <button className="button button-outline" disabled={busy || Boolean(busyFiles)} onClick={() => uploadFolderInput.current?.click()}><FolderOpen size={16} />Pilih folder</button>
                    </div>
                    <input ref={fileInput} className="visually-hidden" type="file" accept=".jpg,.jpeg,image/jpeg" multiple onChange={(event) => {
                      setSelectedFiles(event.target.files ? pairedJpegs(Array.from(event.target.files)) : []);
                      event.target.value = "";
                    }} />
                    <input ref={(element) => {
                      uploadFolderInput.current = element;
                      element?.setAttribute("webkitdirectory", "");
                      element?.setAttribute("directory", "");
                    }} className="visually-hidden" type="file" multiple onChange={(event) => {
                      setSelectedFiles(event.target.files ? pairedJpegs(Array.from(event.target.files)) : []);
                      event.target.value = "";
                    }} />
                    {selectedFiles.length > 0 && (
                      <div className="telegram-selection">
                        <span><strong>{selectedFiles.length}</strong> foto dipilih · {formatBytes(selectedFiles.reduce((sum, file) => sum + file.size, 0))}</span>
                        <button className="button button-dark button-small" disabled={busy || Boolean(busyFiles)} onClick={submitSelectedFiles}><CloudUpload size={14} />Mulai upload</button>
                      </div>
                    )}
                  </section>

                  <section className="telegram-card telegram-backup-card">
                    <div className="telegram-section-heading">
                      <span className="telegram-card-icon"><ShieldCheck size={19} /></span>
                      <div><p className="eyebrow">AUTO BACKUP MANUAL</p><h3>Cadangkan folder saat dibutuhkan</h3></div>
                    </div>
                    <p className="telegram-muted">Pilih folder sumber satu kali, lalu pindai dan unggah JPG/JPEG hanya saat tombol ditekan.</p>
                    <div className="telegram-backup-controls">
                      <label className="telegram-toggle"><input type="checkbox" checked={backupEnabled} onChange={(event) => {
                        const enabled = event.target.checked;
                        setBackupEnabled(enabled);
                        localStorage.setItem("luma-backup-enabled", String(enabled));
                      }} /><span className="toggle-track" /><span>Auto Backup {backupEnabled ? "aktif" : "nonaktif"}</span></label>
                      <div className="telegram-upload-actions">
                        <button className="button button-outline button-small" disabled={busy} onClick={() => void chooseBackupFolder()}><FolderOpen size={14} />{backupFolder?.name || "Pilih folder sumber"}</button>
                        <button className="button button-outline button-small" disabled={busy || !backupEnabled || (!backupFolder && !backupFiles.length)} onClick={() => void scanBackupFolder()}><RotateCcw size={14} />Pindai folder</button>
                      </div>
                    </div>
                    <input ref={(element) => {
                      backupFolderInput.current = element;
                      element?.setAttribute("webkitdirectory", "");
                      element?.setAttribute("directory", "");
                    }} className="visually-hidden" type="file" multiple onChange={(event) => {
                      setBackupFiles(event.target.files ? pairedJpegs(Array.from(event.target.files)) : []);
                      setBackupFolder(null);
                      event.target.value = "";
                    }} />
                    {backupFiles.length > 0 && (
                      <div className="telegram-selection">
                        <span><strong>{backupFiles.length}</strong> JPG/JPEG ditemukan{backupFolder ? ` di ${backupFolder.name}` : ""}.</span>
                        <button className="button button-dark button-small" disabled={busy || Boolean(busyFiles)} onClick={submitBackupFiles}><CloudUpload size={14} />Pindai & unggah</button>
                      </div>
                    )}
                  </section>
                  {job && (
                    <section className="telegram-card telegram-job-card">
                      <div className="telegram-job-heading">
                        <div><p className="eyebrow">ANTREAN UPLOAD</p><h3>{job.status.startsWith("waiting:") ? `Jeda Telegram · ${job.status.split(":")[1]} dtk` : job.status === "running" ? "Sedang mengunggah" : job.status === "complete" ? "Upload selesai" : job.status === "failed" ? "Beberapa file gagal" : job.status === "cancelled" ? "Upload dibatalkan" : "Menunggu upload"}</h3></div>
                        {busyFiles && <button className="button button-outline button-small" onClick={() => void cancelUpload()}><X size={14} />Batalkan</button>}
                        {job.files.some((file) => file.status === "failed") && <button className="button button-outline button-small" disabled={Boolean(busyFiles)} onClick={() => void retryFailed()}><RotateCcw size={14} />Coba lagi</button>}
                      </div>
                      <div className="telegram-file-list">
                        {job.files.map((file, index) => (
                          <div className="telegram-file-row" key={`${file.name}-${index}`}>
                            <span className={`telegram-file-icon telegram-file-${file.status}`}>
                              {file.status === "complete" ? <Check size={14} /> : file.status === "failed" ? <AlertCircle size={14} /> : file.status === "uploading" ? <LoaderCircle className="spin" size={14} /> : <Cloud size={14} />}
                            </span>
                            <div className="telegram-file-info"><div><strong title={file.name}>{file.name}</strong><span>{formatBytes(file.size)}</span></div>
                              <div className="telegram-progress"><span style={{ width: `${file.progress}%` }} /></div>
                              {file.error && <small>{file.error}</small>}
                            </div>
                            <span className={`telegram-file-state telegram-state-${file.status}`}>{fileStatusLabel(file.status)}{file.status === "uploading" ? ` ${file.progress}%` : ""}</span>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}
                  {storageDashboard && (
                    <section className="telegram-card telegram-dashboard-card">
                      <div className="telegram-section-heading">
                        <span className="telegram-card-icon"><HardDrive size={19} /></span>
                        <div><p className="eyebrow">STORAGE DASHBOARD</p><h3>Ringkasan Telegram Drive</h3></div>
                      </div>
                      <div className="telegram-dashboard-stats">
                        <div><span>Total pesan channel</span><strong>{storageDashboard.messageCount.toLocaleString("id-ID")}</strong></div>
                        <div><span>Foto di Telegram</span><strong>{storageDashboard.photoCount.toLocaleString("id-ID")}</strong></div>
                        <div><span>Ukuran foto Telegram</span><strong>{formatBytes(storageDashboard.photoBytes)}</strong></div>
                        <div><span>Dokumen channel</span><strong>{storageDashboard.fileCount.toLocaleString("id-ID")}</strong></div>
                        <div><span>Dokumen non-foto</span><strong>{storageDashboard.otherFileCount.toLocaleString("id-ID")}</strong></div>
                        <div><span>Total ukuran channel</span><strong>{formatBytes(storageDashboard.totalBytes)}</strong></div>
                      </div>
                    </section>
                  )}
                  <section className="telegram-card telegram-library-card">
                    <div className="telegram-library-heading">
                      <div className="telegram-section-heading">
                        <span className="telegram-card-icon"><Images size={19} /></span>
                        <div><p className="eyebrow">FILE DI TELEGRAM</p><h3>Telegram Drive Library</h3></div>
                      </div>
                      <button className="button button-outline button-small" disabled={driveLoading} onClick={() => setDriveRefreshVersion((value) => value + 1)}>
                        <RotateCcw size={14} />Segarkan
                      </button>
                    </div>
                    <div className="telegram-library-toolbar">
                      <form className="telegram-search-form" onSubmit={submitDriveSearch}>
                        <Search size={15} />
                        <input aria-label="Cari file Telegram" placeholder="Cari nama file" value={driveSearchInput} onChange={(event) => setDriveSearchInput(event.target.value)} />
                        <button type="submit">Cari</button>
                      </form>
                      <div className="telegram-view-tabs" role="tablist" aria-label="Tampilan Telegram Drive">
                        <button className={driveMode === "library" ? "telegram-view-tab telegram-view-tab-active" : "telegram-view-tab"} onClick={() => setDriveMode("library")}><Images size={14} />Library</button>
                        <button className={driveMode === "thumbnails" ? "telegram-view-tab telegram-view-tab-active" : "telegram-view-tab"} onClick={() => setDriveMode("thumbnails")}><Eye size={14} />Thumbnails</button>
                      </div>
                    </div>
                    <div className="telegram-selection-toolbar">
                      <span>{driveLoading ? "Memuat file…" : `${driveFiles.length} file di halaman ini · halaman ${driveCursorStack.length}`}</span>
                      <div>
                        <button className="text-button" disabled={!driveFiles.length} onClick={() => setSelectedDriveIds(
                          selectedDriveIds.size === driveFiles.length ? new Set() : new Set(driveFiles.map((file) => file.id)),
                        )}>{selectedDriveIds.size === driveFiles.length ? "Batal pilih semua" : "Pilih halaman"}</button>
                        {selectedDriveIds.size > 0 && (
                          <button className="button button-dark button-small" disabled={busy || selectedDriveIds.size > 25} onClick={() => void downloadSelectedFiles()}>
                            <Download size={14} />Unduh {selectedDriveIds.size} terpilih (ZIP)
                          </button>
                        )}
                      </div>
                    </div>
                    {selectedDriveIds.size > 25 && <p className="telegram-muted telegram-selection-limit">Pilih maksimal 25 file untuk setiap ZIP.</p>}
                    {driveFiles.length > 0 ? driveMode === "library" ? (
                      <div className="telegram-drive-file-list">
                        {driveFiles.map((file) => (
                          <div className="telegram-drive-file-row" key={file.id}>
                            <label className="telegram-select-file" aria-label={`Pilih ${file.name}`}>
                              <input type="checkbox" checked={selectedDriveIds.has(file.id)} onChange={() => toggleDriveSelection(file.id)} />
                            </label>
                            <button className="telegram-drive-file-name" onClick={() => setPreviewFile(file)} title={file.name}>
                              <strong>{file.name}</strong><span>{formatBytes(file.size)} · {formatUploadDate(file.date)}</span>
                            </button>
                            <button className="telegram-icon-button" aria-label={`Preview ${file.name}`} disabled={!file.hasThumbnail} onClick={() => setPreviewFile(file)}><Eye size={15} /></button>
                            <button className="telegram-icon-button" aria-label={`Unduh ${file.name}`} disabled={busy} onClick={() => void downloadDriveFile(file)}><Download size={15} /></button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="telegram-thumbnail-grid">
                        {driveFiles.map((file) => (
                          <article className="telegram-thumbnail-card" key={file.id} onDoubleClick={() => setPreviewFile(file)} tabIndex={0} onKeyDown={(event) => {
                            if (event.key === "Enter") setPreviewFile(file);
                          }}>
                            <div className="telegram-thumbnail-image" onClick={() => setPreviewFile(file)}>
                              {file.hasThumbnail ? <img src={`/api/telegram/files/${file.id}/thumbnail?v=${encodeURIComponent(telegram?.thumbnailCacheKey ?? "")}`} alt={file.name} loading="lazy" onError={(event) => {
                                event.currentTarget.style.display = "none";
                              }} /> : <Cloud size={24} />}
                              <label className="telegram-thumbnail-select" aria-label={`Pilih ${file.name}`} onClick={(event) => event.stopPropagation()}>
                                <input type="checkbox" checked={selectedDriveIds.has(file.id)} onChange={() => toggleDriveSelection(file.id)} />
                              </label>
                            </div>
                            <div className="telegram-thumbnail-info"><strong title={file.name}>{file.name}</strong><span>{formatBytes(file.size)} · {formatUploadDate(file.date)}</span></div>
                          </article>
                        ))}
                      </div>
                    ) : (
                      <div className="telegram-library-empty">
                        {driveLoading ? <LoaderCircle className="spin" size={22} /> : <Cloud size={23} />}
                        <strong>{driveLoading ? "Memuat Telegram Drive…" : activeDriveSearch ? "Tidak ada file yang cocok" : "Belum ada file di channel"}</strong>
                        {!driveLoading && <span>{activeDriveSearch ? "Coba nama file yang berbeda." : "Pilih JPG/JPEG di atas untuk memulai backup."}</span>}
                      </div>
                    )}
                    <div className="telegram-pagination">
                      <button className="button button-outline button-small" disabled={driveCursorStack.length <= 1 || driveLoading} onClick={goToPreviousDrivePage}><ChevronLeft size={15} />Sebelumnya</button>
                      <span>Halaman {driveCursorStack.length}</span>
                      <button className="button button-outline button-small" disabled={!driveHasMore || driveLoading} onClick={goToNextDrivePage}>Berikutnya<ChevronRight size={15} /></button>
                    </div>
                    {driveMode === "thumbnails" && <p className="telegram-muted telegram-thumbnail-hint">Klik dua kali thumbnail untuk membuka preview, atau pilih beberapa file untuk diunduh sebagai ZIP.</p>}
                  </section>
                  <section className="telegram-card telegram-history-card">
                    <div className="telegram-section-heading">
                      <span className="telegram-card-icon"><History size={19} /></span>
                      <div><p className="eyebrow">TERSIMPAN DI BROWSER INI</p><h3>Backup History</h3></div>
                    </div>
                    {history.length ? (
                      <div className="telegram-history-list">
                        {history.slice(0, 10).map((item) => (
                          <div className="telegram-history-row" key={item.id}>
                            <span className={`telegram-history-status telegram-history-${item.status}`} />
                            <strong>{item.name}</strong>
                            <span>{item.action === "upload" ? "Upload" : item.action === "retry" ? "Retry" : item.action === "download" ? "Download" : "Konversi"}</span>
                            <time>{formatUploadDate(item.createdAt)}</time>
                          </div>
                        ))}
                      </div>
                    ) : <p className="telegram-muted">Aktivitas upload, retry, download, dan konversi akan muncul di sini.</p>}
                  </section>
                  {previewFile && (
                    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setPreviewFile(null)}>
                      <section className="telegram-preview-dialog" role="dialog" aria-modal="true" aria-label="Preview foto Telegram">
                        <button className="modal-close" onClick={() => setPreviewFile(null)} aria-label="Tutup preview"><X size={18} /></button>
                        {previewFile.hasThumbnail ? <img src={`/api/telegram/files/${previewFile.id}/thumbnail?v=${encodeURIComponent(telegram?.thumbnailCacheKey ?? "")}`} alt={previewFile.name} /> : <div className="telegram-preview-placeholder"><Cloud size={34} /><span>Thumbnail tidak tersedia</span></div>}
                        <div className="telegram-preview-copy"><strong>{previewFile.name}</strong><span>{formatBytes(previewFile.size)} · {formatUploadDate(previewFile.date)}</span></div>
                        <button className="button button-dark" disabled={busy} onClick={() => void downloadDriveFile(previewFile)}><Download size={15} />Unduh file</button>
                      </section>
                    </div>
                  )}
                  <p className="telegram-privacy-note"><ShieldCheck size={15} />Foto browser tetap lokal hingga kamu memilih upload. Sesi Telegram disimpan terenkripsi di server ini.</p>
                </>
              )}
              <button className="telegram-logout" disabled={busy || Boolean(busyFiles)} onClick={() => void disconnect()}><LogOut size={15} />Keluar dari aplikasi</button>
            </>
          )}
        </>
      )}
    </section>
  );
}

export default TelegramDrive;
