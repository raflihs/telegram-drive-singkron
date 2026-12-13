import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from "react";
import {
  Aperture,
  ArrowDownToLine,
  ArrowRight,
  CalendarDays,
  Check,
  ChevronDown,
  CircleHelp,
  CloudOff,
  CloudUpload,
  FolderOpen,
  Heart,
  ImagePlus,
  Images,
  Info,
  MapPin,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Tags,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  getPhotoMedia,
  getPhotos,
  createPhotoTag,
  initializePhotoLibrary,
  insertPhotos,
  listPhotoTags,
  removePhotoFromLibrary,
  savePhotoMedia,
  setPhotoFavorite,
  setPhotoTag,
  type PhotoRecord,
  type PhotoTag,
} from "./lib/photo-library";
import { importPhoto } from "./lib/import-photo";
import { dateFromFileName, filterPairedOriginals, findSimilarGroups, isHeicFile, isSupportedImageFile } from "./lib/photo-utils";
import TelegramDrive from "./components/TelegramDrive";
import TelegramGallery from "./components/TelegramGallery";
import { recordBackupHistory } from "./lib/backup-history";

type View = "overview" | "gallery" | "converter" | "telegram";
type GalleryScope = "all" | "favorites" | "similar";
type TelegramDateArchive = Record<string, Record<string, Record<string, number>>>;
type ConversionDetail = {
  fileName: string;
  status: "complete" | "failed";
  inputBytes: number;
  outputBytes?: number;
  width: number;
  height: number;
  message?: string;
};
type ConversionLogEntry = {
  event: "started" | "file_complete" | "file_failed" | "completed";
  fileName?: string;
  index?: number;
  total?: number;
  inputBytes?: number;
  outputBytes?: number;
  width?: number;
  height?: number;
  durationMs?: number;
  outputFolder?: string;
  converted?: number;
  failed?: number;
  error?: string;
};

const MONTH_NAMES = Array.from({ length: 12 }, (_, index) =>
  new Intl.DateTimeFormat("id-ID", { month: "long" }).format(new Date(2026, index, 1)),
);

function formatNumber(value: number): string {
  return new Intl.NumberFormat("id-ID").format(value);
}

function formatDate(value: string): string {
  const date = new Date(value);
  return new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "long", year: "numeric" }).format(date);
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileDateParts(dateTaken: string): { year: string; month: string; day: string } {
  return { year: dateTaken.slice(0, 4), month: dateTaken.slice(5, 7), day: dateTaken.slice(8, 10) };
}

function photoNavigationDate(photo: PhotoRecord): string {
  const filenameDate = dateFromFileName(photo.fileName);
  return filenameDate ? `${filenameDate}T00:00:00` : photo.dateTaken;
}

async function uniqueJpegName(
  directory: FileSystemDirectoryHandle | null,
  desiredName: string,
  reservedNames: Set<string>,
): Promise<string> {
  const extension = ".jpg";
  const baseName = desiredName.replace(/\.jpg$/i, "");
  let candidate = `${baseName}${extension}`;
  let suffix = 1;
  while (true) {
    if (reservedNames.has(candidate.toLocaleLowerCase())) {
      candidate = `${baseName} (${suffix})${extension}`;
      suffix += 1;
      continue;
    }
    if (!directory) return candidate;
    try {
      await directory.getFileHandle(candidate);
      candidate = `${baseName} (${suffix})${extension}`;
      suffix += 1;
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotFoundError") return candidate;
      if (error instanceof DOMException && error.name === "TypeMismatchError") {
        candidate = `${baseName} (${suffix}).jpg`;
        suffix += 1;
        continue;
      }
      throw error;
    }
  }
}

async function downloadJpegToBrowser(fileName: string, data: Blob): Promise<void> {
  const url = URL.createObjectURL(data);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  await new Promise((resolve) => window.setTimeout(resolve, 250));
}

async function postConversionLogs(entries: ConversionLogEntry[]): Promise<void> {
  const response = await fetch("/api/conversion/log", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ entries }),
  });
  if (!response.ok) {
    throw new Error(`Log terminal gagal dikirim (${response.status}).`);
  }
}

async function saveJpegToDirectory(
  directory: FileSystemDirectoryHandle,
  fileName: string,
  data: Blob,
): Promise<void> {
  const fileHandle = await directory.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(data);
    await writable.close();
  } catch (error) {
    await writable.abort().catch((abortError: unknown) => {
      console.warn(`File sementara ${fileName} tidak dapat dibatalkan.`, abortError);
    });
    throw error;
  }
}

function PhotoPreview({
  photo,
  className = "",
}: {
  photo: PhotoRecord;
  className?: string;
}) {
  const [url, setUrl] = useState("");

  useEffect(() => {
    let active = true;
    let objectUrl = "";
    getPhotoMedia(photo.id)
      .then((media) => {
        if (!active || !media) return;
        objectUrl = URL.createObjectURL(media.preview);
        setUrl(objectUrl);
      })
      .catch((error: unknown) => console.error("Preview foto tidak dapat dibuka.", error));
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [photo.id]);

  return url ? (
    <img className={className} src={url} alt={photo.fileName} loading="lazy" />
  ) : (
    <div className={`photo-placeholder ${className}`} aria-label="Memuat foto">
      <Aperture size={23} strokeWidth={1.5} />
    </div>
  );
}

function PhotoCard({
  photo,
  similarKind,
  selectable,
  selected,
  onSelect,
  onOpen,
  onFavorite,
  onTag,
  tags,
}: {
  photo: PhotoRecord;
  similarKind?: "identical" | "similar";
  selectable: boolean;
  selected: boolean;
  onSelect: () => void;
  onOpen: () => void;
  onFavorite: () => void;
  onTag: (tag: PhotoTag) => void;
  tags: PhotoTag[];
}) {
  return (
    <article
      className={`photo-card${selected ? " photo-card-selected" : ""}`}
      onClick={selectable ? onSelect : onOpen}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectable ? onSelect() : onOpen();
        }
      }}
      aria-label={`${selectable ? "Pilih" : "Lihat"} ${photo.fileName}`}
    >
      <div className="photo-card-image">
        <PhotoPreview photo={photo} />
        <button
          className={`favorite-button${photo.isFavorite ? " favorite-active" : ""}`}
          onClick={(event) => {
            event.stopPropagation();
            onFavorite();
          }}
          aria-label={photo.isFavorite ? "Hapus dari favorit" : "Tandai sebagai favorit"}
        >
          <Heart size={17} fill={photo.isFavorite ? "currentColor" : "none"} />
        </button>
        {selectable && (
          <span className={`selection-indicator${selected ? " selection-indicator-active" : ""}`}>
            {selected && <Check size={14} />}
          </span>
        )}
        {similarKind && (
          <span className={`similar-badge${similarKind === "identical" ? " identical-badge" : ""}`}>
            {similarKind === "identical" ? "Sama persis" : "Mirip"}
          </span>
        )}
      </div>
      <div className="photo-card-copy">
        <div className="photo-card-heading">
          <p className="photo-card-name" title={photo.fileName}>{photo.fileName}</p>
          <span className="photo-file-size">{formatFileSize(photo.fileSize)}</span>
        </div>
        <p className="photo-card-date">{formatDate(photoNavigationDate(photo))}</p>
        <div className="photo-card-tags">
          {photo.tags.map((tagName) => {
            const tag = tags.find((item) => item.name === tagName);
            return (
              <span className="tag-pill" key={tagName} style={{ "--tag-color": tag?.color ?? "#a9aa9f" } as CSSProperties}>
                {tagName}
              </span>
            );
          })}
          {photo.isHeic && <span className="format-pill">HEIC</span>}
        </div>
        <details
          className="quick-tag-menu"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <summary aria-label="Kelola label"><Tags size={14} /><span>Label</span></summary>
          <div className="quick-tag-options">
            {tags.map((tag) => (
              <button
                type="button"
                key={tag.name}
                onClick={() => onTag(tag)}
                className={photo.tags.includes(tag.name) ? "tag-option-active" : ""}
              >
                <span style={{ backgroundColor: tag.color }} />
                {tag.name}
                {photo.tags.includes(tag.name) && <Check size={13} />}
              </button>
            ))}
          </div>
        </details>
      </div>
    </article>
  );
}

function PhotoDetails({
  photo,
  onClose,
  onDelete,
}: {
  photo: PhotoRecord;
  onClose: () => void;
  onDelete: () => void;
}) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="photo-modal" role="dialog" aria-modal="true" aria-label="Detail foto">
        <button className="modal-close" onClick={onClose} aria-label="Tutup detail foto"><X size={19} /></button>
        <div className="modal-image-wrap"><PhotoPreview photo={photo} className="modal-image" /></div>
        <div className="modal-details">
          <p className="eyebrow">DETAIL FOTO</p>
          <h2>{photo.fileName}</h2>
          <p className="modal-date"><CalendarDays size={16} />{formatDate(photo.dateTaken)}</p>
          <div className="metadata-grid">
            <div><span>Perangkat</span><strong>{photo.camera || "Tidak tersedia"}</strong></div>
            <div><span>Resolusi</span><strong>{photo.width} × {photo.height} px</strong></div>
            <div><span>ISO</span><strong>{photo.iso ? `ISO ${photo.iso}` : "Tidak tersedia"}</strong></div>
            <div><span>Focal length</span><strong>{photo.focalLength ? `${photo.focalLength} mm` : "Tidak tersedia"}</strong></div>
            <div><span>Ukuran file</span><strong>{formatFileSize(photo.fileSize)}</strong></div>
            <div><span>Format</span><strong>{photo.isHeic ? "HEIC / HEIF" : photo.mimeType.replace("image/", "").toUpperCase()}</strong></div>
          </div>
          {photo.latitude !== null && photo.longitude !== null ? (
            <a className="gps-link" href={`https://www.google.com/maps?q=${photo.latitude},${photo.longitude}`} target="_blank" rel="noreferrer">
              <MapPin size={16} />Lokasi foto di peta<ArrowRight size={14} />
            </a>
          ) : (
            <p className="gps-unavailable"><MapPin size={15} />Data GPS tidak tersedia</p>
          )}
          <div className="modal-hash"><span>SHA-256</span><code>{photo.sha256}</code></div>
          <button
            className="delete-photo-button"
            onClick={() => {
              if (window.confirm("Hapus foto dan preview dari galeri Luma? File asli di perangkat tidak akan dihapus.")) {
                onDelete();
              }
            }}
          >
            <Trash2 size={14} />Hapus dari galeri
          </button>
        </div>
      </section>
    </div>
  );
}

function App() {
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const converterFileInput = useRef<HTMLInputElement>(null);
  const converterFolderInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [view, setView] = useState<View>("overview");
  const [scope, setScope] = useState<GalleryScope>("all");
  const [telegramDateArchive, setTelegramDateArchive] = useState<TelegramDateArchive>({});
  const [photos, setPhotos] = useState<PhotoRecord[]>([]);
  const [tags, setTags] = useState<PhotoTag[]>([]);
  const [activeTag, setActiveTag] = useState("");
  const [newTagName, setNewTagName] = useState("");
  const [search, setSearch] = useState("");
  const [selectedDate, setSelectedDate] = useState("");
  const [selectedPhoto, setSelectedPhoto] = useState<PhotoRecord | null>(null);
  const [selectedForConversion, setSelectedForConversion] = useState<Set<string>>(new Set());
  const [conversionOutputDirectory, setConversionOutputDirectory] = useState<FileSystemDirectoryHandle | null>(null);
  const [conversionBrowserDownloads, setConversionBrowserDownloads] = useState(() =>
    typeof window !== "undefined" &&
    typeof (window as Window & { showDirectoryPicker?: unknown }).showDirectoryPicker !== "function",
  );
  const [conversionDetails, setConversionDetails] = useState<ConversionDetail[]>([]);
  const [terminalLogWarning, setTerminalLogWarning] = useState(false);
  const [uploadConverted, setUploadConverted] = useState(() =>
    localStorage.getItem("luma-conversion-upload-telegram") === "true",
  );
  const [pendingTelegramFiles, setPendingTelegramFiles] = useState<File[]>([]);
  const [loading, setLoading] = useState(true);
  const [importProgress, setImportProgress] = useState("");
  const [conversionProgress, setConversionProgress] = useState("");
  const [notice, setNotice] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [isDragging, setIsDragging] = useState(false);

  const reloadLibrary = useCallback(async () => {
    const [allPhotos, allTags] = await Promise.all([getPhotos(), listPhotoTags()]);
    setPhotos(allPhotos);
    setTags(allTags);
  }, []);

  useEffect(() => {
    let active = true;
    initializePhotoLibrary()
      .then(async () => {
        if (!active) return;
        await reloadLibrary();
        if (active) setLoading(false);
      })
      .catch((error: unknown) => {
        console.error("Database galeri tidak dapat dibuka.", error);
        if (active) {
          setErrorMessage("Penyimpanan lokal tidak dapat dibuka. Coba muat ulang halaman atau gunakan browser terbaru.");
          setLoading(false);
        }
      });
    return () => { active = false; };
  }, [reloadLibrary]);

  useEffect(() => {
    const handleSearchShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === "k") {
        event.preventDefault();
        setView("gallery");
        window.setTimeout(() => searchInput.current?.focus(), 0);
      }
    };
    window.addEventListener("keydown", handleSearchShortcut);
    return () => window.removeEventListener("keydown", handleSearchShortcut);
  }, []);

  useEffect(() => {
    let active = true;
    const loadTelegramArchive = async () => {
      try {
        const authResponse = await fetch("/api/auth/status", { credentials: "same-origin" });
        if (!authResponse.ok) throw new Error(`Status aplikasi gagal (${authResponse.status}).`);
        const auth = await authResponse.json() as { authenticated: boolean };
        if (!auth.authenticated) {
          if (active) setTelegramDateArchive({});
          return;
        }

        const statusResponse = await fetch("/api/telegram/status", { credentials: "same-origin" });
        if (!statusResponse.ok) throw new Error(`Status Telegram gagal (${statusResponse.status}).`);
        const status = await statusResponse.json() as { connected: boolean; channel: string };
        if (!status.connected || !status.channel) {
          if (active) setTelegramDateArchive({});
          return;
        }

        const archiveResponse = await fetch("/api/telegram/gallery/dates", { credentials: "same-origin" });
        if (!archiveResponse.ok) throw new Error(`Arsip tanggal Telegram gagal (${archiveResponse.status}).`);
        const result = await archiveResponse.json() as { archive: TelegramDateArchive };
        if (active) setTelegramDateArchive(result.archive);
      } catch (error) {
        if (active) {
          console.error("Jelajah waktu Telegram tidak dapat dimuat.", error);
          setTelegramDateArchive({});
        }
      }
    };
    void loadTelegramArchive();
    return () => { active = false; };
  }, [view]);

  const similarGroups = useMemo(
    () => findSimilarGroups(photos.map((photo) => ({
      id: photo.id,
      sha256: photo.sha256,
      perceptualHash: photo.perceptualHash,
    }))),
    [photos],
  );
  const similarKindById = useMemo(() => {
    const result = new Map<string, "identical" | "similar">();
    for (const group of similarGroups) {
      for (const id of group.ids) result.set(id, group.kind);
    }
    return result;
  }, [similarGroups]);
  const heicPhotos = useMemo(() => photos.filter((photo) => photo.isHeic), [photos]);

  const dateArchive = useMemo(() => {
    const archive = new Map<string, Map<string, Map<string, number>>>();
    for (const photo of photos) {
      const { year, month, day } = fileDateParts(photoNavigationDate(photo));
      const yearMap = archive.get(year) ?? new Map<string, Map<string, number>>();
      const monthMap = yearMap.get(month) ?? new Map<string, number>();
      monthMap.set(day, (monthMap.get(day) ?? 0) + 1);
      yearMap.set(month, monthMap);
      archive.set(year, yearMap);
    }
    return archive;
  }, [photos]);

  const visiblePhotos = useMemo(() => {
    const normalizedSearch = search.trim().toLocaleLowerCase();
    return photos.filter((photo) => {
      const { year, month, day } = fileDateParts(photoNavigationDate(photo));
      if (scope === "favorites" && !photo.isFavorite) return false;
      if (scope === "similar" && !similarKindById.has(photo.id)) return false;
      if (selectedDate && !`${year}-${month}-${day}`.startsWith(selectedDate)) return false;
      if (activeTag && !photo.tags.includes(activeTag)) return false;
      if (
        normalizedSearch &&
        !photo.fileName.toLocaleLowerCase().includes(normalizedSearch) &&
        !photo.camera.toLocaleLowerCase().includes(normalizedSearch)
      ) return false;
      return true;
    });
  }, [photos, search, scope, selectedDate, activeTag, similarKindById]);

  const duplicatePhotoCount = useMemo(
    () => similarGroups.reduce((total, group) => total + group.ids.length, 0),
    [similarGroups],
  );
  const recentPhotos = photos.slice(0, 4);
  const clearPendingTelegramFiles = useCallback(() => setPendingTelegramFiles([]), []);

  const showNotice = (message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(""), 5000);
  };

  const importFiles = async (inputFiles: FileList | File[], returnView: View = "gallery") => {
    if (importProgress) return;
    const chosen = Array.from(inputFiles);
    const accepted = chosen.filter((file) =>
      returnView === "converter" ? isHeicFile(file) : isSupportedImageFile(file),
    );
    if (!accepted.length) {
      setErrorMessage(returnView === "converter"
        ? "File yang dipilih bukan HEIC/HEIF. Pilih foto HEIC/HEIF di konverter atau gunakan impor galeri."
        : "Tidak ada foto yang didukung. Pilih HEIC, HEIF, JPG, PNG, WebP, atau AVIF.");
      return;
    }
    const filtered = filterPairedOriginals(accepted);
    if (!filtered.files.length) {
      showNotice("Semua file _ORIG dilewati karena foto pasangannya _EDIT sudah dipilih.");
      return;
    }

    setErrorMessage("");
    setImportProgress(`Menyiapkan ${formatNumber(filtered.files.length)} foto…`);
    setSelectedDate("");
    setActiveTag("");
    let imported = 0;
    let failed = 0;
    const records: (PhotoRecord | undefined)[] = new Array(filtered.files.length);
    const failureDetails: string[] = [];
    let nextIndex = 0;
    let completed = 0;
    const importWorker = async () => {
      while (nextIndex < filtered.files.length) {
        const index = nextIndex++;
        const file = filtered.files[index];
        try {
          const result = await importPhoto(file);
          await savePhotoMedia(result.media);
          records[index] = result.record;
          imported += 1;
        } catch (error) {
          failed += 1;
          const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
          failureDetails.push(`${file.name} — ${detail}`);
          console.error(`Foto ${file.name} gagal diimpor.`, error);
        } finally {
          completed += 1;
          setImportProgress(`Membaca ${completed} dari ${filtered.files.length} foto…`);
        }
      }
    };
    setImportProgress(`Membaca isi ${formatNumber(filtered.files.length)} foto…`);
    await Promise.all(
      Array.from({ length: Math.min(3, filtered.files.length) }, () => importWorker()),
    );
    const savedRecords = records.filter((record): record is PhotoRecord => Boolean(record));

    try {
      if (savedRecords.length) await insertPhotos(savedRecords);
      await reloadLibrary();
      setImportProgress("");
      setView(returnView);
      setScope("all");
      showNotice(
        `${imported} foto ditambahkan${filtered.skippedOriginals ? ` · ${filtered.skippedOriginals} file _ORIG dilewati` : ""}${failed ? ` · ${failed} file gagal dibaca` : ""}.`,
      );
      if (failed) {
        const shownDetails = failureDetails.slice(0, 3).join(" · ");
        const remaining = failed > 3 ? ` · dan ${failed - 3} lainnya` : "";
        setErrorMessage(`${failed} foto gagal diimpor${imported ? "" : "; tidak ada foto yang berhasil dibaca"}. ${shownDetails}${remaining}`);
      }
    } catch (error) {
      console.error("Data foto tidak dapat disimpan.", error);
      setImportProgress("");
      setErrorMessage("Foto sudah diproses, tetapi tidak dapat disimpan ke penyimpanan browser. Periksa ruang penyimpanan.");
    }
  };

  const toggleFavorite = async (photo: PhotoRecord) => {
    try {
      await setPhotoFavorite(photo.id, !photo.isFavorite);
      await reloadLibrary();
      if (selectedPhoto?.id === photo.id) {
        setSelectedPhoto({ ...photo, isFavorite: !photo.isFavorite });
      }
    } catch (error) {
      console.error("Status favorit tidak dapat disimpan.", error);
      setErrorMessage("Perubahan favorit tidak dapat disimpan.");
    }
  };

  const toggleTag = async (photo: PhotoRecord, tag: PhotoTag) => {
    try {
      await setPhotoTag(photo.id, tag, !photo.tags.includes(tag.name));
      await reloadLibrary();
    } catch (error) {
      console.error("Label foto tidak dapat disimpan.", error);
      setErrorMessage("Label foto tidak dapat disimpan ke browser.");
    }
  };

  const removePhoto = async (photo: PhotoRecord) => {
    try {
      await removePhotoFromLibrary(photo.id);
      setSelectedPhoto(null);
      await reloadLibrary();
      showNotice(`${photo.fileName} dihapus dari galeri. File asli tetap ada di perangkat.`);
    } catch (error) {
      console.error("Foto tidak dapat dihapus dari galeri.", error);
      setErrorMessage("Foto tidak dapat dihapus dari penyimpanan lokal.");
    }
  };

  const toggleSelection = (id: string) => {
    setSelectedForConversion((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllHeic = () => {
    setSelectedForConversion((previous) =>
      previous.size === heicPhotos.length ? new Set() : new Set(heicPhotos.map((photo) => photo.id)),
    );
  };

  const chooseConversionOutputFolder = async () => {
    const picker = (window as Window & {
      showDirectoryPicker?: (options?: { mode: "readwrite" }) => Promise<FileSystemDirectoryHandle>;
    }).showDirectoryPicker;
    if (!picker) {
      setConversionOutputDirectory(null);
      setConversionBrowserDownloads(true);
      setConversionDetails([]);
      setErrorMessage("");
      showNotice("Browser ini tidak menyediakan pemilih folder. JPG akan diunduh satu per satu ke lokasi unduhan browser.");
      return;
    }
    try {
      const directory = await picker.call(window, { mode: "readwrite" });
      setConversionOutputDirectory(directory);
      setConversionBrowserDownloads(false);
      setErrorMessage("");
      setConversionDetails([]);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      console.error("Folder tujuan konversi tidak dapat dipilih.", error);
      setConversionOutputDirectory(null);
      setConversionBrowserDownloads(true);
      setConversionDetails([]);
      setErrorMessage("");
      showNotice("Pemilih folder tidak dapat digunakan; JPG akan diunduh satu per satu ke lokasi unduhan browser.");
    }
  };

  const useBrowserDownloadFolder = () => {
    setConversionOutputDirectory(null);
    setConversionBrowserDownloads(true);
    setConversionDetails([]);
    setErrorMessage("");
  };

  const convertSelected = async () => {
    const selected = heicPhotos.filter((photo) => selectedForConversion.has(photo.id));
    if (!selected.length) return;
    const outputDirectory = conversionOutputDirectory;
    if (!outputDirectory && !conversionBrowserDownloads) {
      setErrorMessage("Pilih folder tujuan atau gunakan folder unduhan browser sebelum memulai konversi.");
      return;
    }
    const outputFolderName = outputDirectory?.name ?? "unduhan browser";
    setErrorMessage("");
    setConversionDetails([]);
    setTerminalLogWarning(false);
    let heicTo: typeof import("heic-to").heicTo;
    try {
      ({ heicTo } = await import("heic-to"));
    } catch (error) {
      console.error("Modul konversi HEIC tidak dapat dimuat.", error);
      setErrorMessage("Modul konversi tidak dapat dimuat. Periksa koneksi lalu coba lagi.");
      return;
    }
    const names = new Set<string>();
    let converted = 0;
    let failed = 0;
    const failedNames: string[] = [];
    const convertedFiles: File[] = [];
    const details: ConversionDetail[] = [];
    const logBuffer: ConversionLogEntry[] = [];
    let terminalLoggingAvailable = true;
    const flushTerminalLogs = async () => {
      if (!terminalLoggingAvailable || !logBuffer.length) return;
      const batch = logBuffer.splice(0, logBuffer.length);
      try {
        await postConversionLogs(batch);
      } catch (error) {
        terminalLoggingAvailable = false;
        setTerminalLogWarning(true);
        console.error("Log konversi tidak dapat dikirim ke terminal server.", error);
      }
    };
    logBuffer.push({
      event: "started",
      total: selected.length,
      outputFolder: outputFolderName,
    });
    await flushTerminalLogs();

    for (const [index, photo] of selected.entries()) {
      const startedAt = performance.now();
      setConversionProgress(`Mengonversi ${index + 1} dari ${selected.length}: ${photo.fileName}`);
      try {
        const media = await getPhotoMedia(photo.id);
        if (!media) throw new Error("File asli foto tidak ditemukan di penyimpanan lokal.");
        const jpg = await heicTo({ blob: media.source, type: "image/jpeg", quality: 0.98 });
        const baseName = photo.fileName.replace(/\.(heic|heif)$/i, "");
        const outputName = await uniqueJpegName(outputDirectory, `${baseName}.jpg`, names);
        if (outputDirectory) await saveJpegToDirectory(outputDirectory, outputName, jpg);
        else await downloadJpegToBrowser(outputName, jpg);
        names.add(outputName.toLocaleLowerCase());
        convertedFiles.push(new File([jpg], outputName, { type: "image/jpeg" }));
        converted += 1;
        details.push({
          fileName: outputName,
          status: "complete",
          inputBytes: photo.fileSize,
          outputBytes: jpg.size,
          width: photo.width,
          height: photo.height,
        });
        logBuffer.push({
          event: "file_complete",
          fileName: photo.fileName,
          index: index + 1,
          total: selected.length,
          inputBytes: photo.fileSize,
          outputBytes: jpg.size,
          width: photo.width,
          height: photo.height,
          durationMs: Math.round(performance.now() - startedAt),
        });
      } catch (error) {
        failed += 1;
        failedNames.push(photo.fileName);
        const message = error instanceof Error ? error.message : String(error);
        details.push({
          fileName: photo.fileName,
          status: "failed",
          inputBytes: photo.fileSize,
          width: photo.width,
          height: photo.height,
          message,
        });
        logBuffer.push({
          event: "file_failed",
          fileName: photo.fileName,
          index: index + 1,
          total: selected.length,
          inputBytes: photo.fileSize,
          width: photo.width,
          height: photo.height,
          durationMs: Math.round(performance.now() - startedAt),
          error: message,
        });
        console.error(`Konversi ${photo.fileName} gagal.`, error);
      }
      setConversionDetails([...details]);
      if (logBuffer.length >= 5) await flushTerminalLogs();
    }

    try {
      logBuffer.push({
        event: "completed",
        converted,
        failed,
        total: selected.length,
        outputFolder: outputFolderName,
      });
      await flushTerminalLogs();
      setConversionProgress("");
      setSelectedForConversion(new Set());
      showNotice(`${converted} JPG berhasil ${outputDirectory ? `disimpan di ${outputDirectory.name}` : "diunduh satu per satu"}${failed ? ` · ${failed} foto gagal` : ""}.`);
      if (uploadConverted && convertedFiles.length) {
        setPendingTelegramFiles(convertedFiles);
        changeView("telegram");
      }
      const historyTime = new Date().toISOString();
      if (converted) {
        recordBackupHistory({
          id: `convert:${historyTime}`,
          action: "convert",
          name: `${converted} foto HEIC dikonversi ke ${outputFolderName}`,
          status: "complete",
          createdAt: historyTime,
        });
      }
      failedNames.forEach((name, index) => recordBackupHistory({
        id: `convert-failed:${historyTime}:${index}`,
        action: "convert",
        name,
        status: "failed",
        createdAt: historyTime,
      }));
      if (failed && !converted) {
        setErrorMessage("Konversi atau penyimpanan gagal untuk semua file. Periksa detail hasil dan coba lagi.");
      }
    } catch (error) {
      console.error("Hasil konversi tidak dapat disiapkan.", error);
      setConversionProgress("");
      const historyTime = new Date().toISOString();
      recordBackupHistory({
        id: `convert-save-failed:${historyTime}`,
        action: "convert",
        name: `Penyimpanan JPG ke ${outputFolderName}`,
        status: "failed",
        createdAt: historyTime,
      });
      setErrorMessage("Hasil JPG tidak dapat disimpan atau diunduh. Periksa detail dan coba lagi.");
    }
  };

  const changeView = (nextView: View) => {
    setView(nextView);
    setSelectedDate("");
    setActiveTag("");
    if (nextView === "converter") setScope("all");
  };

  const clearFilters = () => {
    setSearch("");
    setSelectedDate("");
    setActiveTag("");
    setScope("all");
  };

  const addTag = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = newTagName.trim().slice(0, 24);
    if (!name) return;
    const colors = ["#e9a47e", "#77b7a5", "#8199d2", "#c59ac8", "#d4a84e", "#7da5b3"];
    try {
      const created = await createPhotoTag({
        name,
        color: colors[tags.length % colors.length],
      });
      if (!created) {
        setErrorMessage("Label dengan nama tersebut sudah ada.");
        return;
      }
      setNewTagName("");
      await reloadLibrary();
      showNotice(`Label “${name}” berhasil dibuat.`);
    } catch (error) {
      console.error("Label baru tidak dapat disimpan.", error);
      setErrorMessage("Label baru tidak dapat disimpan ke browser.");
    }
  };

  const title =
    view === "overview" ? "Ruang cerita dalam foto." :
      view === "converter" ? "JPG, tanpa ribet." :
        view === "telegram" ? "Simpan kenanganmu dengan aman." :
        scope === "favorites" ? "Foto kesayangan." :
          scope === "similar" ? "Foto yang serupa." : "Semua kenangan.";
  const subtitle =
    view === "overview"
      ? "Satu rumah untuk semua foto, detail, dan kenangan yang ingin kamu simpan."
      : view === "converter"
        ? "Konversi HEIC ke JPG, simpan ke folder tujuan atau unduh satu per satu."
        : view === "telegram"
          ? "Unggah foto JPG/JPEG ke channel privat Telegram Drive."
        : "Jelajahi momen berdasarkan waktu, kamera, atau label favoritmu.";

  return (
    <div className="app-shell" onDragOver={(event) => {
      if (view === "telegram") return;
      event.preventDefault();
      setIsDragging(true);
    }}>
      <input
        ref={fileInput}
        className="visually-hidden"
        type="file"
        aria-label="Pilih foto"
        multiple
        accept="image/heic,image/heif,image/jpeg,image/png,image/webp,image/avif,.heic,.heif,.jpg,.jpeg,.png,.webp,.avif"
        onChange={(event) => {
          if (event.target.files) void importFiles(event.target.files);
          event.target.value = "";
        }}
      />
      <input
        ref={(element) => {
          folderInput.current = element;
          element?.setAttribute("webkitdirectory", "");
          element?.setAttribute("directory", "");
        }}
        className="visually-hidden"
        type="file"
        aria-label="Pilih folder foto"
        multiple
        onChange={(event) => {
          if (event.target.files) void importFiles(event.target.files);
          event.target.value = "";
        }}
      />
      <input
        ref={converterFileInput}
        className="visually-hidden"
        type="file"
        aria-label="Pilih foto HEIC atau HEIF untuk dikonversi"
        multiple
        accept="image/heic,image/heif,.heic,.heif"
        onChange={(event) => {
          if (event.target.files) void importFiles(event.target.files, "converter");
          event.target.value = "";
        }}
      />
      <input
        ref={(element) => {
          converterFolderInput.current = element;
          element?.setAttribute("webkitdirectory", "");
          element?.setAttribute("directory", "");
        }}
        className="visually-hidden"
        type="file"
        aria-label="Pilih folder foto HEIC atau HEIF untuk dikonversi"
        multiple
        onChange={(event) => {
          if (event.target.files) {
            const heicFiles = Array.from(event.target.files).filter(isHeicFile);
            if (heicFiles.length) void importFiles(heicFiles, "converter");
            else setErrorMessage("Folder yang dipilih tidak berisi foto HEIC/HEIF.");
          }
          event.target.value = "";
        }}
      />
      <aside className="sidebar">
        <button className="brand-lockup" onClick={() => changeView("overview")} aria-label="Luma beranda">
          <span className="brand-mark"><Aperture size={22} strokeWidth={1.8} /></span>
          <span className="brand-name">luma<span>.</span></span>
        </button>
        <div className="sidebar-library-label">LIBRARY</div>
        <nav className="main-nav" aria-label="Menu utama">
          <button className={view === "overview" ? "nav-link nav-link-active" : "nav-link"} onClick={() => changeView("overview")}>
            <Images size={18} /><span>Ringkasan</span>
          </button>
          <button className={view === "gallery" && scope === "all" ? "nav-link nav-link-active" : "nav-link"} onClick={() => { changeView("gallery"); setScope("all"); }}>
            <ImagePlus size={18} /><span>Galeri</span><span className="nav-count">{formatNumber(photos.length)}</span>
          </button>
          <button className={view === "converter" ? "nav-link nav-link-active" : "nav-link"} onClick={() => changeView("converter")}>
            <ArrowDownToLine size={18} /><span>Konversi HEIC</span>{heicPhotos.length > 0 && <span className="nav-count">{formatNumber(heicPhotos.length)}</span>}
          </button>
          <button className={view === "telegram" ? "nav-link nav-link-active" : "nav-link"} onClick={() => changeView("telegram")}>
            <CloudUpload size={18} /><span>Telegram Drive</span>
          </button>
          <button className={view === "gallery" && scope === "favorites" ? "nav-link nav-link-active" : "nav-link"} onClick={() => { changeView("gallery"); setScope("favorites"); }}>
            <Heart size={18} /><span>Favorit</span><span className="nav-count">{formatNumber(photos.filter((photo) => photo.isFavorite).length)}</span>
          </button>
          <button className={view === "gallery" && scope === "similar" ? "nav-link nav-link-active" : "nav-link"} onClick={() => { changeView("gallery"); setScope("similar"); }}>
            <Sparkles size={18} /><span>Foto serupa</span>{similarGroups.length > 0 && <span className="nav-count">{formatNumber(similarGroups.length)}</span>}
          </button>
        </nav>

        <div className="archive-heading"><span>JELAJAH WAKTU</span><CalendarDays size={15} /></div>
        <div className="date-archive">
          {Array.from(dateArchive.entries()).sort(([a], [b]) => b.localeCompare(a)).map(([year, months]) => (
            <details className="archive-year" key={year}>
              <summary><ChevronDown size={14} /><span>{year}</span><small>{formatNumber(Array.from(months.values()).reduce((sum, days) => sum + Array.from(days.values()).reduce((a, b) => a + b, 0), 0))}</small></summary>
              <div className="archive-months">
                {Array.from(months.entries()).sort(([a], [b]) => b.localeCompare(a)).map(([month, days]) => {
                  const key = `${year}-${month}`;
                  const count = Array.from(days.values()).reduce((sum, value) => sum + value, 0);
                  return (
                    <details className="archive-month" key={key} open={selectedDate.startsWith(key)}>
                      <summary onClick={(event) => {
                        const details = event.currentTarget.parentElement;
                        const wasOpen = details instanceof HTMLDetailsElement && details.open;
                        setSelectedDate(key);
                        setView("gallery");
                        if (wasOpen) event.preventDefault();
                      }}>
                        <ChevronDown size={13} /><span>{MONTH_NAMES[Number(month) - 1]}</span><small>{formatNumber(count)}</small>
                      </summary>
                      <div className="archive-days">
                        {Array.from(days.entries()).sort(([a], [b]) => b.localeCompare(a)).map(([day, dayCount]) => {
                          const dateKey = `${key}-${day}`;
                          return (
                            <button
                              className={selectedDate === dateKey ? "archive-day archive-day-active" : "archive-day"}
                              key={dateKey}
                              onClick={() => {
                                setSelectedDate(dateKey);
                                setView("gallery");
                                setScope("all");
                              }}
                            >
                              <span>{Number(day)} {MONTH_NAMES[Number(month) - 1]}</span><small>{dayCount}</small>
                            </button>
                          );
                        })}
                      </div>
                    </details>
                  );
                })}
              </div>
            </details>
          ))}
          {Object.keys(telegramDateArchive).length > 0 && (
            <div className="telegram-archive-source">
              <div className="archive-source-label"><CloudUpload size={13} /><span>Telegram Drive</span></div>
              {Object.entries(telegramDateArchive).sort(([left], [right]) => right.localeCompare(left)).map(([year, months]) => {
                const yearCount = Object.values(months).reduce(
                  (total, days) => total + Object.values(days).reduce((sum, count) => sum + count, 0),
                  0,
                );
                return (
                  <details className="archive-year" key={`telegram-${year}`} open={selectedDate.startsWith(year)}>
                    <summary><ChevronDown size={14} /><span>{year}</span><small>{formatNumber(yearCount)}</small></summary>
                    <div className="archive-months">
                      {Object.entries(months).sort(([left], [right]) => right.localeCompare(left)).map(([month, days]) => {
                        const monthKey = `${year}-${month}`;
                        const monthCount = Object.values(days).reduce((sum, count) => sum + count, 0);
                        return (
                          <details className="archive-month" key={monthKey} open={selectedDate.startsWith(monthKey)}>
                            <summary onClick={(event) => {
                              const details = event.currentTarget.parentElement;
                              const wasOpen = details instanceof HTMLDetailsElement && details.open;
                              setSelectedDate(monthKey);
                              setActiveTag("");
                              setScope("all");
                              setView("gallery");
                              if (wasOpen) event.preventDefault();
                            }}>
                              <ChevronDown size={13} /><span>{MONTH_NAMES[Number(month) - 1]}</span><small>{formatNumber(monthCount)}</small>
                            </summary>
                            <div className="archive-days">
                              {Object.entries(days).sort(([left], [right]) => right.localeCompare(left)).map(([day, dayCount]) => {
                                const dateKey = `${monthKey}-${day}`;
                                return (
                                  <button
                                    className={selectedDate === dateKey ? "archive-day archive-day-active" : "archive-day"}
                                    key={dateKey}
                                    onClick={() => {
                                      setSelectedDate(dateKey);
                                      setActiveTag("");
                                      setScope("all");
                                      setView("gallery");
                                    }}
                                  >
                                    <span>{Number(day)} {MONTH_NAMES[Number(month) - 1]}</span><small>{formatNumber(dayCount)}</small>
                                  </button>
                                );
                              })}
                            </div>
                          </details>
                        );
                      })}
                    </div>
                  </details>
                );
              })}
            </div>
          )}
          {!photos.length && !loading && !Object.keys(telegramDateArchive).length && <p className="archive-empty">Impor foto untuk mulai menjelajah.</p>}
        </div>

        <div className="sidebar-bottom">
          <div className="privacy-card">
            <span className="privacy-icon"><ShieldCheck size={17} /></span>
            <div><strong>Privat sejak awal</strong><p>Foto tetap di perangkatmu.</p></div>
          </div>
          <button className="sidebar-help" onClick={() => showNotice("Luma menyimpan koleksi dan label di browser ini. Foto tidak diunggah ke server.")}>
            <CircleHelp size={17} /> Tentang penyimpanan
          </button>
        </div>
      </aside>

      <main
        className={`main-content${isDragging ? " main-content-dragging" : ""}`}
        onDrop={(event) => {
          if (view === "telegram") return;
          event.preventDefault();
          setIsDragging(false);
          if (event.dataTransfer.files.length) void importFiles(event.dataTransfer.files);
        }}
        onDragLeave={(event) => {
          if (event.currentTarget === event.target) setIsDragging(false);
        }}
      >
        <header className="topbar">
          <div className="breadcrumb"><span>Ruang foto</span><span className="breadcrumb-dot">/</span><strong>{view === "converter" ? "Konversi" : view === "overview" ? "Ringkasan" : view === "telegram" ? "Telegram Drive" : "Galeri"}</strong></div>
          <div className="topbar-actions">
            <span className="local-status"><span />{view === "telegram" ? "Upload manual" : view === "gallery" ? "Perangkat + Telegram" : "Tersimpan di perangkat"}</span>
            {view !== "telegram" && view !== "converter" && <button className="button button-dark button-small" onClick={() => folderInput.current?.click()}><FolderOpen size={16} />Impor folder</button>}
          </div>
        </header>

        <div className="page-content">
          <section className="page-intro">
            <div>
              <p className="eyebrow">{view === "converter" ? "ALAT KECIL, HASIL BESAR" : view === "telegram" ? "CADANGAN PRIBADI" : "MOMENMU, TERTATA"}</p>
              <h1>{title}</h1>
              <p className="page-subtitle">{subtitle}</p>
            </div>
            {view !== "converter" && view !== "telegram" && (
              <button className="button button-coral" onClick={() => fileInput.current?.click()}><Upload size={17} />Tambah foto</button>
            )}
          </section>

          {errorMessage && (
            <div className="alert alert-error" role="alert">
              <Info size={17} /><span>{errorMessage}</span><button onClick={() => setErrorMessage("")} aria-label="Tutup"><X size={16} /></button>
            </div>
          )}
          {(notice || importProgress || conversionProgress) && (
            <div className="alert alert-info" role="status">
              <span className="status-pulse" /><span>{importProgress || conversionProgress || notice}</span>
              {notice && !importProgress && !conversionProgress && <button onClick={() => setNotice("")} aria-label="Tutup"><X size={16} /></button>}
            </div>
          )}
          {isDragging && (
            <div className="drop-overlay" onDragLeave={() => setIsDragging(false)}>
              <div><Upload size={28} /><strong>Lepaskan foto di sini</strong><span>File akan tetap tersimpan di perangkatmu</span></div>
            </div>
          )}

          {view === "overview" && (
            <>
              <section className="welcome-panel">
                <div className="welcome-copy">
                  <span className="welcome-kicker"><Sparkles size={14} /> SEDIKIT LEBIH RAPI, BANYAK LEBIH BERARTI</span>
                  <h2>Foto-fotomu punya<br />tempat pulang.</h2>
                  <p>Impor satu folder, lalu biarkan Luma menyusun kenangan berdasarkan tanggal dan detail fotonya.</p>
                  <button className="button button-light" onClick={() => folderInput.current?.click()}><FolderOpen size={17} />Pilih folder foto<ArrowRight size={16} /></button>
                </div>
                <div className="welcome-art" aria-hidden="true">
                  <div className="art-sun" />
                  <div className="art-photo art-photo-back"><div className="art-landscape art-landscape-back" /></div>
                  <div className="art-photo art-photo-front"><div className="art-landscape"><span /></div></div>
                  <span className="art-sparkle art-sparkle-one">✳</span><span className="art-sparkle art-sparkle-two">✦</span>
                </div>
              </section>
              <section className="stats-row" aria-label="Ringkasan koleksi">
                <div className="stat-card"><span className="stat-icon stat-icon-peach"><Images size={18} /></span><div><span>Total foto</span><strong>{formatNumber(photos.length)}</strong></div><small>di koleksi</small></div>
                <div className="stat-card"><span className="stat-icon stat-icon-pink"><Heart size={18} /></span><div><span>Favorit</span><strong>{formatNumber(photos.filter((photo) => photo.isFavorite).length)}</strong></div><small>momen pilihan</small></div>
                <div className="stat-card"><span className="stat-icon stat-icon-lilac"><Sparkles size={18} /></span><div><span>Foto serupa</span><strong>{formatNumber(duplicatePhotoCount)}</strong></div><small>{similarGroups.length} grup ditemukan</small></div>
              </section>
              <section className="content-section">
                <div className="section-heading">
                  <div><p className="eyebrow">BARU DI KOLEKSI</p><h2>Kenangan terkini</h2></div>
                  {photos.length > 0 && <button className="text-button" onClick={() => changeView("gallery")}>Lihat semua<ArrowRight size={15} /></button>}
                </div>
                {loading ? <div className="loading-panel"><span className="spinner" />Menyiapkan galerimu…</div> :
                  recentPhotos.length > 0 ? (
                    <div className="photo-grid photo-grid-recent">
                      {recentPhotos.map((photo) => (
                        <PhotoCard
                          key={photo.id}
                          photo={photo}
                          selectable={false}
                          selected={false}
                          onSelect={() => undefined}
                          onOpen={() => setSelectedPhoto(photo)}
                          onFavorite={() => void toggleFavorite(photo)}
                          onTag={(tag) => void toggleTag(photo, tag)}
                          tags={tags}
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="empty-panel">
                      <div className="empty-icon"><Images size={25} /></div>
                      <h3>Galeri kamu masih kosong</h3>
                      <p>Pilih folder berisi HEIC, JPG, atau foto lain. Semua tetap tersimpan di perangkat ini.</p>
                      <button className="button button-outline" onClick={() => folderInput.current?.click()}><FolderOpen size={16} />Pilih folder</button>
                    </div>
                  )}
              </section>
              <section className="privacy-note"><CloudOff size={17} /><p><strong>Foto tidak diunggah ke internet.</strong> Luma memproses semuanya langsung di browser dan menyimpan koleksi di perangkat ini.</p></section>
            </>
          )}

          {view === "gallery" && (
            <>
              <section className="gallery-toolbar">
                <div className="scope-tabs" role="tablist" aria-label="Filter galeri">
                  <button className={scope === "all" ? "scope-tab scope-tab-active" : "scope-tab"} onClick={() => setScope("all")}>Semua <span>{formatNumber(photos.length)}</span></button>
                  <button className={scope === "favorites" ? "scope-tab scope-tab-active" : "scope-tab"} onClick={() => setScope("favorites")}>Favorit <span>{formatNumber(photos.filter((photo) => photo.isFavorite).length)}</span></button>
                  <button className={scope === "similar" ? "scope-tab scope-tab-active" : "scope-tab"} onClick={() => setScope("similar")}>Serupa <span>{formatNumber(duplicatePhotoCount)}</span></button>
                </div>
                <label className="search-field"><Search size={16} /><input ref={searchInput} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Cari nama atau kamera" /><kbd>Ctrl K</kbd></label>
              </section>
              <section className="tag-filter-row" aria-label="Filter berdasarkan label">
                <span>Label</span>
                {tags.map((tag) => (
                  <button key={tag.name} className={activeTag === tag.name ? "filter-tag filter-tag-active" : "filter-tag"} onClick={() => setActiveTag(activeTag === tag.name ? "" : tag.name)}>
                    <span style={{ backgroundColor: tag.color }} />{tag.name}
                  </button>
                ))}
                <form className="new-tag-form" onSubmit={(event) => void addTag(event)}>
                  <input aria-label="Nama label baru" value={newTagName} onChange={(event) => setNewTagName(event.target.value)} placeholder="+ Label baru" maxLength={24} />
                  <button type="submit" aria-label="Tambah label" disabled={!newTagName.trim()}><Plus size={13} /></button>
                </form>
                {(selectedDate || activeTag || search || scope !== "all") && <button className="clear-filter" onClick={clearFilters}>Hapus filter</button>}
              </section>
              {selectedDate && <div className="active-date-heading"><CalendarDays size={17} /><strong>{selectedDate.length === 10 ? formatDate(`${selectedDate}T00:00:00`) : selectedDate.length === 7 ? `${MONTH_NAMES[Number(selectedDate.slice(5, 7)) - 1]} ${selectedDate.slice(0, 4)}` : selectedDate}</strong><button onClick={() => setSelectedDate("")}><X size={15} /></button></div>}
              {scope === "similar" && (
                <div className="similar-explainer"><Sparkles size={16} /><span>Foto dibandingkan dengan SHA-256 untuk salinan identik dan perceptual hash untuk tampilan visual yang mirip (jarak maksimal 8 bit).</span></div>
              )}
              {activeTag && <div className="active-tag-heading"><Tags size={16} />Label: <strong>{activeTag}</strong></div>}
              {!loading && visiblePhotos.length > 0 ? (
                <div className="photo-grid">
                  {visiblePhotos.map((photo) => (
                    <PhotoCard
                      key={photo.id}
                      photo={photo}
                      similarKind={scope === "similar" ? similarKindById.get(photo.id) : undefined}
                      selectable={false}
                      selected={false}
                      onSelect={() => undefined}
                      onOpen={() => setSelectedPhoto(photo)}
                      onFavorite={() => void toggleFavorite(photo)}
                      onTag={(tag) => void toggleTag(photo, tag)}
                      tags={tags}
                    />
                  ))}
                </div>
              ) : (
                <div className="empty-panel empty-panel-short">
                  <div className="empty-icon"><Search size={23} /></div>
                  <h3>{photos.length ? "Belum ada foto yang cocok" : "Belum ada foto di galeri"}</h3>
                  <p>{photos.length ? "Coba ubah pencarian atau filter yang dipilih." : "Impor folder foto untuk mulai membangun koleksimu."}</p>
                  {photos.length ? <button className="button button-outline" onClick={clearFilters}>Hapus filter</button> : <button className="button button-outline" onClick={() => folderInput.current?.click()}><FolderOpen size={16} />Pilih folder</button>}
                </div>
              )}
              {visiblePhotos.length > 0 && <p className="results-note">{formatNumber(visiblePhotos.length)} foto ditampilkan</p>}
              <TelegramGallery
                archive={telegramDateArchive}
                selectedDate={selectedDate}
                onSelectedDateChange={(date) => {
                  setSelectedDate(date);
                  setActiveTag("");
                  setScope("all");
                }}
                onOpenTelegram={() => changeView("telegram")}
              />
            </>
          )}

          {view === "converter" && (
            <>
              <section className="converter-info">
                <div className="converter-icon"><Aperture size={21} /></div>
                <div><strong>Konversi tetap di perangkatmu</strong><p>Foto diproses di browser; JPG disimpan ke folder pilihan atau diunduh satu per satu jika browser tidak mendukung pemilih folder. Tidak dibuat ZIP.</p></div>
                <span className="converter-format">HEIC <ArrowRight size={13} /> JPG</span>
              </section>
              <section className="converter-destination">
                <div className="converter-destination-copy">
                  <FolderOpen size={17} />
                  <div><strong>Folder hasil</strong><span>{conversionOutputDirectory ? conversionOutputDirectory.name : conversionBrowserDownloads ? "Unduhan browser · JPG terpisah" : "Pilih folder tujuan atau gunakan unduhan browser"}</span></div>
                </div>
                <div className="converter-destination-actions">
                  <button className="button button-outline button-small" disabled={Boolean(conversionProgress)} onClick={() => void chooseConversionOutputFolder()}>
                    <FolderOpen size={14} />Pilih folder tujuan
                  </button>
                  <button
                    className="button button-outline button-small"
                    aria-pressed={conversionBrowserDownloads}
                    title="Setiap JPG diunduh terpisah. Lokasi penyimpanan mengikuti pengaturan unduhan browser."
                    disabled={Boolean(conversionProgress)}
                    onClick={useBrowserDownloadFolder}
                  >
                    <ArrowDownToLine size={14} />Unduh JPG ke folder browser
                  </button>
                  <button className="button button-dark button-small" disabled={Boolean(importProgress || conversionProgress)} onClick={() => converterFileInput.current?.click()}>
                    <Images size={14} />Pilih foto HEIC
                  </button>
                  <button className="button button-dark button-small" disabled={Boolean(importProgress || conversionProgress)} onClick={() => converterFolderInput.current?.click()}>
                    <FolderOpen size={14} />Pilih folder sumber
                  </button>
                </div>
              </section>
              <div className="conversion-footer converter-upload-setting">
                <div>
                  <label className="convert-upload-option">
                    <input
                      type="checkbox"
                      checked={uploadConverted}
                      onChange={(event) => {
                        const enabled = event.target.checked;
                        setUploadConverted(enabled);
                        localStorage.setItem("luma-conversion-upload-telegram", String(enabled));
                      }}
                    />
                    <CloudUpload size={14} />
                    <span>Otomatis unggah JPG ke Telegram Drive setelah konversi</span>
                  </label>
                  {uploadConverted && (
                    <span className="convert-upload-hint">
                      JPG tetap disimpan atau diunduh, lalu otomatis dikirim ke Telegram. Jika belum terhubung, aplikasi akan meminta login.
                    </span>
                  )}
                </div>
              </div>
              {heicPhotos.length > 0 ? (
                <>
                  <div className="converter-toolbar">
                    <span>{formatNumber(selectedForConversion.size)} dari {formatNumber(heicPhotos.length)} dipilih</span>
                    <button className="text-button" onClick={selectAllHeic}>{selectedForConversion.size === heicPhotos.length ? "Batal pilih semua" : "Pilih semua"}</button>
                  </div>
                  <div className="photo-grid">
                    {heicPhotos.map((photo) => (
                      <PhotoCard
                        key={photo.id}
                        photo={photo}
                        selectable
                        selected={selectedForConversion.has(photo.id)}
                        onSelect={() => toggleSelection(photo.id)}
                        onOpen={() => setSelectedPhoto(photo)}
                        onFavorite={() => void toggleFavorite(photo)}
                        onTag={(tag) => void toggleTag(photo, tag)}
                        tags={tags}
                      />
                    ))}
                  </div>
                  <div className="conversion-footer">
                    <div><strong>{selectedForConversion.size ? `${selectedForConversion.size} foto siap dikonversi` : "Pilih foto HEIC untuk mulai"}</strong><span>{conversionOutputDirectory ? `JPG disimpan satu per satu ke folder ${conversionOutputDirectory.name}.` : conversionBrowserDownloads ? "JPG diunduh satu per satu ke folder unduhan browser; lokasi folder diatur melalui pengaturan browser." : "Pilih folder tujuan atau gunakan unduhan browser."}</span><span>Resolusi asli dipertahankan; kualitas JPEG 98%.</span>
                    </div>
                    <button className="button button-coral" disabled={!selectedForConversion.size || (!conversionOutputDirectory && !conversionBrowserDownloads) || Boolean(conversionProgress)} onClick={() => void convertSelected()}>
                      {uploadConverted ? <CloudUpload size={17} /> : <ArrowDownToLine size={17} />}
                      {conversionProgress ? "Sedang mengonversi…" : uploadConverted ? "Konversi & unggah" : "Konversi ke JPG"}
                    </button>
                  </div>
                </>
              ) : (
                <div className="empty-panel empty-panel-converter">
                  <div className="empty-icon"><Aperture size={24} /></div>
                  <h3>Belum ada file HEIC</h3>
                  <p>Pilih beberapa file foto HEIC/HEIF langsung atau impor folder sumber untuk memulai.</p>
                  <div className="converter-empty-actions">
                    <button className="button button-outline" onClick={() => converterFileInput.current?.click()}><Images size={16} />Pilih foto</button>
                    <button className="button button-outline" onClick={() => converterFolderInput.current?.click()}><FolderOpen size={16} />Pilih folder</button>
                  </div>
                </div>
              )}
              {terminalLogWarning && <div className="converter-log-warning" role="status">Konversi tetap selesai, tetapi log tidak dapat dikirim ke terminal server. Pastikan API Luma berjalan.</div>}
              {conversionDetails.length > 0 && (
                <section className="conversion-details">
                  <div className="conversion-details-heading">
                    <div><p className="eyebrow">RINCIAN HASIL</p><h3>Detail konversi</h3></div>
                    <span>{formatNumber(conversionDetails.filter((item) => item.status === "complete").length)} berhasil · {formatNumber(conversionDetails.filter((item) => item.status === "failed").length)} gagal</span>
                  </div>
                  <div className="conversion-details-list">
                    {conversionDetails.map((detail, index) => (
                      <div className="conversion-detail-row" key={`${detail.fileName}-${index}`}>
                        <span className={`conversion-detail-status${detail.status === "failed" ? " conversion-detail-failed" : ""}`}>
                          {detail.status === "complete" ? <Check size={13} /> : <Info size={13} />}
                        </span>
                        <div className="conversion-detail-file">
                          <strong title={detail.fileName}>{detail.fileName}</strong>
                          <span>{detail.width} × {detail.height} px · {formatFileSize(detail.inputBytes)} → {detail.outputBytes === undefined ? "—" : formatFileSize(detail.outputBytes)}</span>
                          {detail.message && <small>{detail.message}</small>}
                        </div>
                        <span className={`conversion-detail-label${detail.status === "failed" ? " conversion-detail-label-failed" : ""}`}>
                          {detail.status === "complete" ? "Selesai" : "Gagal"}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}

          {view === "telegram" && (
            <TelegramDrive
              initialFiles={pendingTelegramFiles}
              onInitialFilesQueued={clearPendingTelegramFiles}
            />
          )}
          <footer className="page-footer"><span>luma.</span><span>Kenanganmu tetap milikmu.</span><span><CloudOff size={14} />{view === "telegram" ? "Unggah hanya sesuai pilihanmu" : view === "gallery" ? "Telegram opsional" : "Semua proses lokal"}</span></footer>
        </div>
      </main>
      {selectedPhoto && <PhotoDetails photo={selectedPhoto} onClose={() => setSelectedPhoto(null)} onDelete={() => void removePhoto(selectedPhoto)} />}
    </div>
  );
}

export default App;
