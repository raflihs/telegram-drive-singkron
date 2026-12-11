# Luma — Galeri Foto Pribadi

Luma adalah aplikasi web untuk mengelola foto dan mengonversi HEIC/HEIF ke JPG. Galeri dan pemrosesan foto tetap berjalan di browser. Fitur Telegram Drive memakai backend Node.js terpisah agar autentikasi MTProto dan unggahan dapat dilakukan dengan aman.

## Fitur

- Impor beberapa foto atau seluruh folder, termasuk HEIC/HEIF, JPG/JPEG, PNG, WebP, dan AVIF.
- Jika satu pilihan impor berisi foto dengan nama dasar yang sama dan akhiran `_EDIT` serta `_ORIG`, file `_ORIG` dilewati. Jika tidak ada pasangan `_EDIT`, file `_ORIG` tetap diimpor.
- Konversi foto HEIC/HEIF yang dipilih menjadi JPG dan simpan langsung ke folder tujuan jika browser mendukungnya; browser lain mengunduh JPG satu per satu ke lokasi unduhan. Tidak membuat ZIP.
- Pilih beberapa file HEIC/HEIF atau folder sumber untuk konversi, dengan rincian ukuran/resolusi dan log progres di terminal server.
- Galeri berdasarkan tahun, bulan, dan tanggal pengambilan.
- Galeri menampilkan thumbnail foto dari channel Telegram; jelajah tanggal memakai pola nama kamera seperti `2026_06_14_07_46_53_IMG_0429`.
- Deteksi salinan identik menggunakan SHA-256 dan foto yang tampak mirip menggunakan perceptual hash (jarak Hamming maksimal 8).
- Detail foto: tanggal, kamera, resolusi, ISO, focal length, ukuran file, dan GPS jika metadata menyediakannya.
- Tandai favorit, gunakan label Keluarga, Liburan, Pekerjaan, Dokumentasi, serta buat label sendiri.
- Hapus foto dari galeri lokal tanpa menghapus file asli di perangkat.
- UI responsif, pencarian foto, filter favorit/kemiripan/label, drag & drop, dan preview foto.
- Foto, database SQLite, favorit, dan label disimpan di penyimpanan browser pada perangkat ini. File foto tidak dikirim ke server.
- Telegram Drive: login nomor telepon, OTP, dan password 2FA; membuat channel privat; memindai nama file di channel sebelum kompresi/unggah; unggah JPG/JPEG berurutan dengan progress, cancel, retry file gagal, dan pemeriksaan ulang duplikat saat upload.
- Penyimpanan Telegram dapat memakai channel yang sudah ada dengan username, tautan publik, tautan `t.me/c`, ID, atau nama tepat channel yang terlihat di akun; jika dikosongkan, Luma dapat membuat channel privat otomatis.
- Sebelum diunggah, JPG dikompresi ulang pada kualitas JPEG 80% tanpa mengubah resolusi; thumbnail kecil juga dikirim agar foto punya preview di Telegram.
- Auto Backup manual dari folder pilihan; pemindaian dan unggah hanya berjalan saat tombol ditekan. Konversi HEIC dapat langsung mengantrekan JPG untuk Telegram jika opsi tersebut dipilih.
- Telegram Drive Library dan Thumbnails dengan pencarian nama file, pagination, preview thumbnail yang di-cache sementara hingga satu jam, unduhan satu file atau ZIP hingga 100 MB, serta dashboard berdasarkan seluruh pesan dan file di channel Telegram.
- Backup History tersimpan pada browser untuk aktivitas upload, retry, unduhan, konversi, dan kegagalan.
- Sesi Telegram dienkripsi di server. UI Telegram dilindungi kata sandi aplikasi dan sesi login aplikasi bertahan hingga tiga hari; kredensial Telegram tetap di konfigurasi server.

## Menjalankan lokal

Persyaratan: Node.js 20.19+ atau 22.12+.

1. Salin `.env.example` menjadi `.env`.
2. Atur `APP_PASSWORD` dengan kata sandi acak minimal 16 karakter.
3. Dapatkan `TELEGRAM_API_ID` dan `TELEGRAM_API_HASH` di [my.telegram.org](https://my.telegram.org), lalu isi di `.env`.
4. Jalankan aplikasi:

```powershell
npm install
npm run dev
```

Buka alamat Vite, biasanya `http://localhost:5173`, lalu pilih **Telegram Drive** di menu dan masuk dengan `APP_PASSWORD`. Sesi aplikasi berlaku hingga tiga hari, termasuk setelah refresh atau restart server selama `APP_PASSWORD` tidak berubah. Setelah mengubah `.env`, mulai ulang server. Saat pertama kali mengunggah, masukkan nomor telepon, kode Telegram, dan password 2FA bila diminta. Channel privat bernama **Telegram Drive** dibuat khusus jika belum tersedia.

`npm run dev` menjalankan Vite dan API Telegram bersamaan. API hanya mendengarkan `127.0.0.1:8787` secara default; Vite meneruskan permintaan API ke alamat tersebut. File foto tetap berada di browser sampai pengguna memilih upload. Auto Backup meminta akses folder lokal dan memerlukan browser yang mendukung File System Access API; browser tanpa dukungan tersebut hanya menyimpan pilihan folder untuk sesi saat ini.

File JPG/JPEG diunggah sebagai dokumen, satu per satu. File lokal tidak dihapus. Berkas sesi dan upload sementara berada di `.data/`, yang tidak masuk Git. Secara default kunci enkripsi lokal disimpan di `.data/telegram-session.key`. Untuk hosting persisten, atur `TELEGRAM_SESSION_KEY` dengan base64 dari 32 byte acak (buat dengan `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`) dan gunakan volume privat persisten untuk `.data/`.

Untuk menjalankan versi production setelah build:

```powershell
npm run build
npm start
```

Server Node menyajikan berkas `site/` sekaligus API Telegram pada port `8787` (dapat diubah dengan `API_PORT` atau `PORT`). Deploy sebagai layanan Node dengan HTTPS, `HOST=0.0.0.0`, `APP_PASSWORD` kuat, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_KEY`, dan penyimpanan persisten privat untuk `.data/`. Jangan deploy hanya folder `site/` ke hosting statis jika ingin memakai Telegram Drive. Jangan menaruh `.env`, kunci sesi, atau `.data/` di Git atau direktori publik.

## Deploy online gratis dari GitHub dengan Render

GitHub menyimpan kode sumber, tetapi GitHub Pages hanya melayani file statis dan tidak dapat menjalankan backend Node/Telegram Luma. Blueprint [render.yaml](./render.yaml) menyiapkan aplikasi full-stack di Render; setiap push ke branch `main` akan dideploy otomatis setelah repository dihubungkan.

> **Gratis dengan batasan:** Blueprint menggunakan layanan web Render Free tanpa disk berbayar. Layanan gratis tidur setelah 15 menit tidak aktif dan dapat butuh sekitar satu menit untuk hidup kembali. Penyimpanan server bersifat sementara; setelah tidur, restart, atau deploy, sesi dan pilihan channel Telegram perlu disiapkan ulang. Jangan tambahkan metode pembayaran ke Render jika ingin menghindari biaya; jika kuota gratis habis, layanan dapat ditangguhkan sampai kuota bulanan pulih.

1. Masuk ke Render, pilih **New → Blueprint**, lalu hubungkan repository GitHub `raflihs/telegram-drive-singkron` dan branch `main`.
2. Pastikan plan yang ditampilkan adalah **Free** dan tidak ada disk berbayar sebelum menekan **Apply**.
3. Saat diminta, isi `TELEGRAM_API_ID` dan `TELEGRAM_API_HASH` sebagai environment variables rahasia di Render. Blueprint membuat `APP_PASSWORD` dan `TELEGRAM_SESSION_KEY` secara acak; jangan menaruh nilainya di repository atau file `.env`.
4. Setelah deploy selesai, buka URL `onrender.com` yang diberikan Render. Lihat nilai `APP_PASSWORD` pada halaman Environment service untuk login ke Luma, lalu hubungkan akun Telegram melalui aplikasi.
5. Deploy berikutnya akan otomatis mengikuti push ke `main`. Jika layanan tidur atau restart, login Telegram dan pilih channel lagi.

Foto galeri lokal tetap disimpan di browser/perangkat masing-masing dan tidak ikut tersinkron ke Render. Server yang online menyediakan backend Telegram untuk pengguna yang mengetahui kata sandi aplikasi.

## Privasi dan penyimpanan

- Pemrosesan gambar, perhitungan hash, dan konversi terjadi di browser. Aplikasi tidak mengunggah foto ke internet.
- Jika API Node tersedia, log konversi mengirim nama file, ukuran, progres, dan hasil ke terminal server; konten foto tetap diproses di browser dan tidak dikirim oleh fitur log.
- Database SQLite berjalan dengan WebAssembly dan file database-nya disimpan di IndexedDB. Blob foto asli dan preview juga disimpan di IndexedDB.
- Data hanya tersedia pada profil browser/perangkat yang sama; build website statis tidak menyinkronkan data antarperangkat.
- Foto baru dikirim ke Telegram hanya setelah pengguna memulai unggahan. Telegram Drive membuat channel privat dan mengirim JPG/JPEG sebagai dokumen.
- Jika aplikasi di-host online, URL web dapat diakses melalui internet dan pengguna yang mengetahui kata sandi aplikasi dapat memakai integrasi Telegram. Gunakan HTTPS, jaga kata sandi tetap rahasia, dan bagikan URL hanya kepada pengguna tepercaya.
- Sesi Telegram disimpan terenkripsi di server Node, terpisah dari foto galeri lokal. API ID/hash berada di environment server; password aplikasi tidak disimpan di browser.
- Menghapus data situs/browser dapat menghapus galeri lokal. Buat salinan foto asli secara terpisah.
- Gunakan browser modern berbasis Chromium untuk dukungan impor folder terbaik. Browser dapat meminta izin penyimpanan atau menerapkan batas kuota lokal.
- Unggah foto GPS ke internet dengan hati-hati; koordinat hanya ditampilkan jika tersedia di metadata foto.

## Pemeriksaan

```powershell
npm test
npm run build
```
