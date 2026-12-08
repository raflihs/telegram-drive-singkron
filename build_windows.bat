@echo off
setlocal
cd /d "%~dp0"

python -m PyInstaller --noconfirm --clean --windowed --name "HEIC to JPG Converter" --collect-all pillow_heif --collect-all telethon main.py
if errorlevel 1 (
    echo Build gagal. Periksa pesan error di atas.
    exit /b 1
)

echo Selesai. File aplikasi berada di dist\HEIC to JPG Converter\
endlocal
