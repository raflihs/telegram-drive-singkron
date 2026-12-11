import { useEffect, useMemo, useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight, Cloud, CloudUpload, Images, LoaderCircle, Search } from "lucide-react";

interface TelegramGalleryFile {
  id: number;
  name: string;
  size: number;
  date: string;
  hasThumbnail: boolean;
}

interface TelegramGalleryPage {
  files: TelegramGalleryFile[];
  hasMore: boolean;
  nextOffsetId: number | null;
}

type TelegramDateArchive = Record<string, Record<string, Record<string, number>>>;

async function apiRequest<T>(url: string): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin" });
  const isJson = response.headers.get("content-type")?.includes("application/json") ?? false;
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = body && typeof body === "object" && "error" in body
      ? String(body.error)
      : response.status === 404 && !isJson
        ? "Endpoint Galeri Telegram belum tersedia. Restart backend Luma agar versi terbaru aktif."
        : `Permintaan gagal (${response.status}).`;
    throw new Error(message);
  }
  return body as T;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(dateKey: string): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  if (!year || !month || !day) return "Tanggal tidak diketahui";
  return new Intl.DateTimeFormat("id-ID", {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(year, month - 1, day));
}

function formatSelectedDate(dateKey: string): string {
  if (dateKey.length === 4) return dateKey;
  if (dateKey.length === 7) {
    const [year, month] = dateKey.split("-");
    return `${new Intl.DateTimeFormat("id-ID", { month: "long" }).format(new Date(Number(year), Number(month) - 1, 1))} ${year}`;
  }
  return formatDate(dateKey);
}

export default function TelegramGallery({ onOpenTelegram }: { onOpenTelegram: () => void }) {
  const [connection, setConnection] = useState<"loading" | "locked" | "disconnected" | "connected" | "error">("loading");
  const [connectionError, setConnectionError] = useState("");
  const [thumbnailCacheKey, setThumbnailCacheKey] = useState("");
  const [archive, setArchive] = useState<TelegramDateArchive>({});
  const [selectedYear, setSelectedYear] = useState("");
  const [selectedMonth, setSelectedMonth] = useState("");
  const [selectedDay, setSelectedDay] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [cursorStack, setCursorStack] = useState<string[]>([""]);
  const [page, setPage] = useState<TelegramGalleryPage | null>(null);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [pageError, setPageError] = useState("");

  const selectedDate = [selectedYear, selectedMonth, selectedDay].filter(Boolean).join("-");
  const years = useMemo(() => Object.keys(archive).sort((left, right) => right.localeCompare(left)), [archive]);
  const months = useMemo(
    () => Object.keys(archive[selectedYear] ?? {}).sort((left, right) => right.localeCompare(left)),
    [archive, selectedYear],
  );
  const days = useMemo(
    () => Object.keys(archive[selectedYear]?.[selectedMonth] ?? {}).sort((left, right) => right.localeCompare(left)),
    [archive, selectedYear, selectedMonth],
  );

  useEffect(() => {
    let active = true;
    const connect = async () => {
      try {
        const auth = await apiRequest<{ authenticated: boolean }>("/api/auth/status");
        if (!active) return;
        if (!auth.authenticated) {
          setConnection("locked");
          return;
        }
        const status = await apiRequest<{
          connected: boolean;
          channel: string;
          thumbnailCacheKey: string;
        }>("/api/telegram/status");
        if (!active) return;
        if (!status.connected || !status.channel) {
          setConnection("disconnected");
          return;
        }
        setThumbnailCacheKey(status.thumbnailCacheKey);
        const dates = await apiRequest<{ archive: TelegramDateArchive }>("/api/telegram/gallery/dates");
        if (active) {
          setArchive(dates.archive);
          setConnection("connected");
        }
      } catch (error) {
        if (active) {
          setConnection("error");
          setConnectionError(error instanceof Error ? error.message : String(error));
        }
      }
    };
    void connect();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (connection !== "connected") return;
    let active = true;
    const query = new URLSearchParams({ limit: "36" });
    const offsetId = cursorStack[cursorStack.length - 1] ?? "";
    if (offsetId) query.set("offsetId", offsetId);
    if (selectedDate) query.set("date", selectedDate);
    if (search) query.set("search", search);
    setLoadingFiles(true);
    setPageError("");
    apiRequest<TelegramGalleryPage>(`/api/telegram/gallery?${query.toString()}`)
      .then((result) => { if (active) setPage(result); })
      .catch((error: unknown) => {
        if (active) setPageError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => { if (active) setLoadingFiles(false); });
    return () => { active = false; };
  }, [connection, cursorStack, selectedDate, search]);

  const resetCursor = () => setCursorStack([""]);

  return (
    <section className="telegram-gallery-section">
      <div className="telegram-gallery-heading">
        <div>
          <p className="eyebrow">GALERI TELEGRAM</p>
          <h2>Foto di channel</h2>
          <p>Thumbnail diambil langsung dari Telegram. Tanggal memakai pola nama file seperti <code>2026_06_14</code>.</p>
        </div>
        <button className="button button-dark button-small" onClick={onOpenTelegram}>
          <CloudUpload size={15} />Buka Telegram Drive
        </button>
      </div>

      {connection === "loading" && (
        <div className="telegram-gallery-message"><LoaderCircle className="spin" size={18} />Memeriksa koneksi Telegram…</div>
      )}
      {(connection === "locked" || connection === "disconnected") && (
        <div className="telegram-gallery-message">
          <Cloud size={19} />
          <span>{connection === "locked" ? "Masuk ke Telegram Drive untuk menampilkan foto dari channel." : "Hubungkan Telegram dan pilih channel untuk melihat fotonya di galeri."}</span>
          <button className="text-button" onClick={onOpenTelegram}>Hubungkan sekarang<ChevronRight size={14} /></button>
        </div>
      )}
      {connection === "error" && (
        <div className="telegram-gallery-message telegram-gallery-error">
          <Cloud size={19} /><span>{connectionError || "Galeri Telegram tidak dapat dimuat."}</span>
        </div>
      )}
      {connection === "connected" && (
        <>
          <div className="telegram-gallery-filters">
            <label>
              <span>Tahun</span>
              <select value={selectedYear} onChange={(event) => {
                setSelectedYear(event.target.value);
                setSelectedMonth("");
                setSelectedDay("");
                resetCursor();
              }}>
                <option value="">Semua tahun</option>
                {years.map((year) => <option key={year} value={year}>{year}</option>)}
              </select>
            </label>
            <label>
              <span>Bulan</span>
              <select value={selectedMonth} disabled={!selectedYear} onChange={(event) => {
                setSelectedMonth(event.target.value);
                setSelectedDay("");
                resetCursor();
              }}>
                <option value="">Semua bulan</option>
                {months.map((month) => (
                  <option key={month} value={month}>
                    {new Intl.DateTimeFormat("id-ID", { month: "long" }).format(new Date(2026, Number(month) - 1, 1))}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>Tanggal</span>
              <select value={selectedDay} disabled={!selectedMonth} onChange={(event) => {
                setSelectedDay(event.target.value);
                resetCursor();
              }}>
                <option value="">Semua tanggal</option>
                {days.map((day) => <option key={day} value={day}>{Number(day)}</option>)}
              </select>
            </label>
            <form className="telegram-gallery-search" onSubmit={(event) => {
              event.preventDefault();
              setSearch(searchInput.trim());
              resetCursor();
            }}>
              <Search size={15} />
              <input value={searchInput} onChange={(event) => setSearchInput(event.target.value)} placeholder="Cari nama foto" />
              <button type="submit">Cari</button>
            </form>
          </div>

          {(selectedDate || search) && (
            <div className="telegram-gallery-active-filter">
              <CalendarDays size={15} />
              <span>{selectedDate ? formatSelectedDate(selectedDate) : "Semua tanggal"}{search ? ` · “${search}”` : ""}</span>
              <button onClick={() => {
                setSelectedYear("");
                setSelectedMonth("");
                setSelectedDay("");
                setSearch("");
                setSearchInput("");
                resetCursor();
              }}>Hapus filter</button>
            </div>
          )}

          {pageError && <div className="telegram-gallery-message telegram-gallery-error">{pageError}</div>}
          {loadingFiles ? (
            <div className="telegram-gallery-message"><LoaderCircle className="spin" size={18} />Memuat foto channel…</div>
          ) : page?.files.length ? (
            <>
              <div className="telegram-gallery-grid">
                {page.files.map((file) => (
                  <article className="telegram-gallery-tile" key={file.id}>
                    <div className="telegram-gallery-image">
                      {file.hasThumbnail
                        ? <img
                          src={`/api/telegram/gallery/${file.id}/thumbnail?v=${encodeURIComponent(thumbnailCacheKey)}`}
                          alt={file.name}
                          loading="lazy"
                          onError={(event) => {
                            event.currentTarget.hidden = true;
                            event.currentTarget.parentElement?.classList.add("thumbnail-unavailable");
                          }}
                        />
                        : <Images size={22} />}
                    </div>
                    <span className="telegram-gallery-name">{file.name}</span>
                    <span className="telegram-gallery-meta">{formatDate(file.date)} · {formatBytes(file.size)}</span>
                  </article>
                ))}
              </div>
              <div className="telegram-gallery-pagination">
                <span>{page.files.length} thumbnail pada halaman ini</span>
                <div>
                  <button className="button button-outline button-small" disabled={cursorStack.length <= 1 || loadingFiles} onClick={() => setCursorStack((current) => current.slice(0, -1))}>
                    <ChevronLeft size={14} />Sebelumnya
                  </button>
                  <button className="button button-outline button-small" disabled={!page.hasMore || page.nextOffsetId === null || loadingFiles} onClick={() => setCursorStack((current) => [...current, String(page.nextOffsetId)])}>
                    Berikutnya<ChevronRight size={14} />
                  </button>
                </div>
              </div>
            </>
          ) : (
            <div className="telegram-gallery-message">
              <Images size={20} />
              <span>{selectedDate ? `Tidak ada foto pada ${formatSelectedDate(selectedDate)}.` : search ? "Tidak ada nama foto yang cocok." : "Belum ada foto di channel Telegram."}</span>
            </div>
          )}
        </>
      )}
    </section>
  );
}
