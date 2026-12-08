# HEIC to JPG Converter

Aplikasi desktop Windows untuk mengonversi gambar HEIC/HEIF ke JPEG secara lokal dan, bila diinginkan, mengirim JPG sebagai dokumen ke channel privat Telegram Drive yang terpisah dari Saved Messages. UI menggunakan PySide6, pembacaan HEIC/HEIF menggunakan `pillow-heif`, encoding menggunakan Pillow, dan integrasi Telegram menggunakan Telethon.

## Fitur

- Converter: pilih banyak file atau drag & drop; batch berjalan di thread terpisah.
- JPEG quality 100, subsampling 4:4:4, tanpa resize/crop; orientasi EXIF diterapkan sebelum disimpan.
- Mempertahankan ICC color profile dan metadata EXIF yang didukung Pillow.
- Nama JPG yang sudah ada tidak ditimpa; nama unik otomatis dipilih.
- Telegram Drive: autentikasi nomor telepon, OTP, dan password 2FA; upload JPG/JPEG tunggal atau batch; pilih folder; drag & drop; progress tiap file; retry file gagal; dan cancel.
- Auto Backup manual: simpan folder sumber, aktifkan/nonaktifkan fitur, lalu pindai dan unggah JPG/JPEG dari folder itu saat tombol ditekan.
- File diunggah sebagai dokumen agar Telegram tidak mengubahnya menjadi foto terkompresi. File lokal tidak dihapus.
- Aplikasi dapat membuat channel privat Telegram Drive khusus; upload dan riwayatnya terpisah dari Saved Messages.
- Library Telegram Drive dengan pencarian nama file, pagination, multi-select, preview thumbnail Telegram, dan download file.
- Tab **Thumbnails** menampilkan galeri foto dari Telegram Drive dengan thumbnail yang sedikit lebih besar agar lebih jelas, pencarian, pagination, dan double-click untuk membuka preview yang lebih besar.
- Backup History tersimpan lokal untuk aktivitas upload, retry, download, konversi, dan kegagalan; Storage Dashboard merangkum file di channel, upload berhasil, ukuran upload, dan konversi.
- Pilihan **Convert & Upload to Telegram** untuk mengirim hasil konversi sesudah tersimpan di folder output. Secara default opsi ini tidak dicentang sehingga perilaku converter tetap lokal.
- Upload diproses satu per satu untuk menghindari beban berlebihan; FloodWait Telegram ditunggu dengan opsi pembatalan.

JPEG adalah format lossy. Quality 100 dan subsampling 4:4:4 memaksimalkan kualitas encoding JPEG, tetapi tidak membuat konversi menjadi lossless. JPEG tidak mendukung transparansi; jika gambar sumber memilikinya, transparansi diratakan ke latar putih.

## Struktur proyek

```text
heic-jpg-converter/
├── heic_to_jpg/
│   ├── __init__.py
│   ├── activity_store.py
│   ├── converter.py
│   ├── telegram_client.py
│   ├── telegram_worker.py
│   ├── ui.py
│   └── worker.py
├── build_windows.bat
├── main.py
├── README.md
└── requirements.txt
```

## Persyaratan dan instalasi

- Windows 10/11 64-bit.
- Python 3.10–3.13 64-bit.
- Koneksi internet untuk autentikasi dan upload Telegram.

Buka PowerShell di folder proyek:

```powershell
py -3 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
python main.py
```

Jika PowerShell memblokir aktivasi environment, gunakan interpreter venv secara langsung:

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe main.py
```

## Menyiapkan Telegram

1. Masuk ke [my.telegram.org](https://my.telegram.org) dengan nomor akun Telegram Anda.
2. Buka **API development tools**, buat aplikasi, lalu salin API ID dan API HASH yang diberikan.
3. Di aplikasi, buka tab **Settings**, masukkan API ID dan API HASH Anda, lalu tekan **Save Telegram Settings**. Aplikasi tidak menyertakan kredensial bawaan.
4. Buka tab **Telegram Drive**, tekan **Connect Telegram**, masukkan nomor telepon dengan kode negara, OTP yang dikirim Telegram, dan password 2FA jika diminta.
5. Setelah tersambung, tekan **Set Up Private Channel**. Aplikasi membuat channel privat bernama **Telegram Drive** di akun Anda dan mengingat channel tersebut untuk pemakaian berikutnya.
6. Tab menampilkan status akun serta tujuan channel. **Disconnect** mencabut sesi aplikasi dari Telegram dan menghapus salinan sesi lokal.

## Menggunakan Telegram Drive

- Tambahkan JPG/JPEG dengan **Upload Files**, drag & drop, atau **Pilih Folder** (file JPG/JPEG langsung di dalam folder yang dipilih). Penambahan folder besar dilakukan bertahap agar jendela tetap responsif.
- Tinjau nama dan ukuran file, lalu tekan **Upload Queue**. Upload berjalan berurutan, satu file pada satu waktu, di thread latar belakang; tidak perlu menekan tombol lagi setiap 10 file. Progres dan status ditampilkan untuk setiap file.
- Sebelum upload, aplikasi memeriksa nama dokumen di seluruh riwayat channel. Nama yang sama (tanpa membedakan huruf besar/kecil) dilewati, termasuk nama duplikat dalam antrean yang sama setelah file pertama berhasil diunggah.
- Ringkasan di bawah daftar menampilkan total ukuran file yang dimasukkan ke antrean dan ukuran yang sudah dikirim. Ukuran terunggah bertambah selama transfer dan hanya dihitung penuh setelah upload berhasil.
- Jika satu file gagal, file lain tetap diproses. Tekan **Retry Failed** untuk mencoba lagi. **Cancel Upload** menghentikan file yang sedang dikirim dan membatalkan antrean sisanya.
- File masuk ke channel privat **Telegram Drive**, bukan Saved Messages. Channel tersebut hanya dibuat satu kali dan tidak dipublikasikan.
- **Refresh** membaca dokumen dari channel tersebut. Daftar ini berasal dari Telegram, bukan hanya riwayat lokal aplikasi. Tekan **Open Telegram** untuk membuka Telegram Web; channel privat dapat ditemukan di daftar chat Telegram.
- Jika sesi Telegram sudah tersimpan saat aplikasi dibuka, aplikasi memverifikasi sesi lalu otomatis memuat ulang daftar Telegram Drive. Library, galeri thumbnail, dan statistik dashboard ikut tersinkron.
- Tekan **Refresh Files** di tab **Library** untuk memuat file dari channel. Setelah itu, cari nama file dan navigasikan hasil per halaman. Pilih beberapa baris untuk **Download Selected**; pilih satu file untuk **Preview Thumbnail**. Preview memakai thumbnail terbesar yang disediakan Telegram, bukan mengunduh foto penuh.
- Tab **Thumbnails** menampilkan foto dari channel dengan thumbnail Telegram berukuran lebih besar yang tersedia, disimpan di cache lokal per halaman. Gunakan pencarian dan pagination; double-click foto untuk melihat preview yang lebih besar. File penuh tidak diunduh untuk galeri.
- **Auto Backup (pindai manual)** tidak memantau folder di background: aktifkan, pilih folder, lalu tekan **Pindai & Upload** untuk mengirim JPG/JPEG yang ditemukan. Nonaktifkan checkbox untuk mematikan fitur.
- **Dashboard** dan **History** menyimpan statistik serta aktivitas secara lokal di profil Windows. Duplikasi upload masih diperiksa berdasarkan nama file.
- **Reset Channel** hanya menghapus tautan channel yang disimpan aplikasi. Channel Telegram yang sudah dibuat tidak dihapus; membuat channel baru setelah reset akan menghasilkan channel lain.
- Telegram tidak menyediakan kapasitas cloud pribadi yang dapat diverifikasi aplikasi ini, sehingga aplikasi tidak menampilkan angka kapasitas.

Untuk konversi langsung, tambahkan file HEIC/HEIF di tab **Converter**, pilih opsi **Convert & Upload to Telegram**, lalu tekan **Convert**. JPG tetap disimpan di folder output lokal sebelum mulai diunggah. Tanpa mencentang opsi tersebut, proses konversi tetap berperilaku seperti sebelumnya.

## Keamanan

- Sesi Telethon berisi kredensial akses akun. Aplikasi menyimpan session string dalam bentuk terenkripsi menggunakan Windows DPAPI, terikat ke akun pengguna Windows yang sama, di `%APPDATA%\HEIC to JPG Converter\telegram.session.dpapi`.
- API ID dan API HASH disimpan lokal di `%APPDATA%\HEIC to JPG Converter\telegram.json`; jangan membagikan folder tersebut, session, OTP, atau password 2FA.
- ID channel dan access hash disimpan bersama konfigurasi agar aplikasi dapat kembali ke channel privat yang sama.
- Riwayat aktivitas lokal disimpan di `%APPDATA%\HEIC to JPG Converter\activity.sqlite3`; database ini berisi nama file, waktu, status, dan detail operasi.
- OTP dan password 2FA hanya diminta saat login, digunakan sementara di memori, dan tidak disimpan oleh aplikasi.
- Upload hanya dilakukan setelah pengguna memilih file atau mengaktifkan opsi upload setelah konversi. File lokal tetap ada.
- Perlindungan DPAPI mengurangi risiko jika file sesi disalin, tetapi tidak melindungi dari malware atau pengguna yang sedang mengakses akun Windows Anda.

## Build menjadi EXE

Pasang semua dependency dengan langkah instalasi, lalu jalankan:

```powershell
.\.venv\Scripts\python.exe -m PyInstaller --noconfirm --clean --windowed --name "HEIC to JPG Converter" --collect-all pillow_heif --collect-all telethon main.py
```

Atau jalankan `build_windows.bat` setelah dependency tersedia pada interpreter Python yang dipanggil. Hasilnya ada di:

```text
dist\HEIC to JPG Converter\HEIC to JPG Converter.exe
```

Build menggunakan mode onedir. Distribusikan seluruh folder hasil build, bukan EXE saja. Data konfigurasi dan sesi tetap berada di profil Windows pengguna, bukan di folder temporary PyInstaller.
