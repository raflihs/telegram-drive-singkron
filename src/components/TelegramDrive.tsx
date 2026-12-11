import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Check,
  Cloud,
  CloudUpload,
  FolderOpen,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  RotateCcw,
  ShieldCheck,
  Smartphone,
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

interface AuthStatus {
  passwordConfigured: boolean;
  authenticated: boolean;
}

interface TelegramStatus {
  configured: boolean;
  connected: boolean;
  account: string;
  channel: string;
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

function TelegramDrive({ initialFiles, onInitialFilesQueued }: TelegramDriveProps) {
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
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [backupFolder, setBackupFolder] = useState<FileSystemDirectoryHandle | null>(null);
  const [backupEnabled, setBackupEnabled] = useState(localStorage.getItem("luma-backup-enabled") === "true");
  const [backupFiles, setBackupFiles] = useState<File[]>([]);
  const [job, setJob] = useState<UploadJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");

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
    const chosen = pairedJpegs(files);
    if (!chosen.length) {
      setErrorMessage("Pilih setidaknya satu foto JPG/JPEG. File _ORIG dengan pasangan _EDIT dilewati.");
      return false;
    }
    setBusy(true);
    setErrorMessage("");
    setMessage(`Menyiapkan ${chosen.length} foto untuk Telegram Drive…`);
    try {
      const formData = new FormData();
      chosen.forEach((file) => formData.append("files", file, file.name));
      const newJob = await apiRequest<UploadJob>("/api/telegram/uploads", {
        method: "POST",
        body: formData,
      });
      setJob(newJob);
      setMessage(`${chosen.length} foto masuk antrean upload.`);
      setSelectedFiles([]);
      setBackupFiles([]);
      return true;
    } catch (error) {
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

  const createChannel = async () => {
    setBusy(true);
    setErrorMessage("");
    try {
      const result = await apiRequest<{ title: string }>("/api/telegram/channel", { method: "POST" });
      setTelegram((current) => current ? { ...current, channel: result.title } : current);
      setMessage(`Channel privat “${result.title}” siap digunakan.`);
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
      setMessage("Akun Telegram dan sesi aplikasi telah diputus.");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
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
                  <h3>{telegram.channel || "Buat channel Telegram Drive"}</h3>
                  <p>{telegram.channel ? "Channel privat ini terpisah dari Saved Messages." : "Luma akan membuat channel privat khusus untuk file foto."}</p>
                </div>
                {!telegram.channel && <button className="button button-dark" disabled={busy} onClick={() => void createChannel()}><Cloud size={16} />Buat channel privat</button>}
              </section>
              {telegram.channel && (
                <>
                  <section className="telegram-card telegram-upload-card">
                    <div className="telegram-section-heading">
                      <span className="telegram-card-icon"><CloudUpload size={19} /></span>
                      <div><p className="eyebrow">UNGGAH SEBAGAI DOKUMEN</p><h3>Pilih JPG/JPEG atau folder</h3></div>
                    </div>
                    <p className="telegram-muted">File lokal tidak dihapus. Upload berjalan satu per satu; nama yang sudah ada akan dilewati.</p>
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
                        {job.files.some((file) => file.status === "failed") && <button className="button button-outline button-small" onClick={() => void retryFailed()}><RotateCcw size={14} />Coba lagi</button>}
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
