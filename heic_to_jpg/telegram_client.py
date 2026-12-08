"""Telegram client configuration and encrypted local session storage."""

import ctypes
import json
import os
import sys
from ctypes import wintypes
from pathlib import Path
from typing import Any

from telethon.sessions import StringSession


APP_DIRECTORY = "HEIC to JPG Converter"


def data_directory() -> Path:
    root = os.environ.get("APPDATA")
    if not root:
        root = str(Path.home() / "AppData" / "Roaming")
    directory = Path(root) / APP_DIRECTORY
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def settings_path() -> Path:
    return data_directory() / "telegram.json"


def session_path() -> Path:
    return data_directory() / "telegram.session.dpapi"


def load_settings() -> dict[str, Any]:
    path = settings_path()
    if not path.exists():
        return {}
    with path.open("r", encoding="utf-8") as settings_file:
        settings = json.load(settings_file)
    if not isinstance(settings, dict):
        raise ValueError("Format pengaturan Telegram tidak valid.")
    return settings


def save_settings(api_id: int, api_hash: str) -> None:
    settings = load_settings()
    settings["api_id"] = api_id
    settings["api_hash"] = api_hash
    _write_settings(settings)


def load_auto_backup_settings() -> tuple[bool, Path | None]:
    settings = load_settings()
    enabled = settings.get("auto_backup_enabled", False)
    folder = settings.get("auto_backup_folder")
    if not isinstance(enabled, bool):
        raise ValueError("Pengaturan status Auto Backup tidak valid.")
    if folder is not None and not isinstance(folder, str):
        raise ValueError("Pengaturan folder Auto Backup tidak valid.")
    return enabled, Path(folder) if folder else None


def save_auto_backup_settings(enabled: bool, folder: Path | None) -> None:
    settings = load_settings()
    settings["auto_backup_enabled"] = enabled
    settings["auto_backup_folder"] = str(folder) if folder else ""
    _write_settings(settings)


def _write_settings(settings: dict[str, Any]) -> None:
    settings_path().write_text(json.dumps(settings, indent=2), encoding="utf-8")


def load_drive_channel() -> dict[str, Any] | None:
    channel = load_settings().get("drive_channel")
    if channel is None:
        return None
    if not isinstance(channel, dict):
        raise ValueError("Konfigurasi channel Telegram Drive tidak valid.")
    try:
        return {
            "channel_id": int(channel["channel_id"]),
            "access_hash": int(channel["access_hash"]),
            "title": str(channel["title"]),
            "owner_id": int(channel["owner_id"]),
        }
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("Konfigurasi channel Telegram Drive tidak valid.") from error


def save_drive_channel(
    channel_id: int, access_hash: int, title: str, owner_id: int
) -> None:
    settings = load_settings()
    settings["drive_channel"] = {
        "channel_id": channel_id,
        "access_hash": access_hash,
        "title": title,
        "owner_id": owner_id,
    }
    _write_settings(settings)


def remove_drive_channel() -> None:
    settings = load_settings()
    settings.pop("drive_channel", None)
    _write_settings(settings)


def get_api_credentials() -> tuple[int, str]:
    settings = load_settings()
    try:
        api_id = int(settings["api_id"])
        api_hash = str(settings["api_hash"]).strip()
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("Masukkan API ID dan API HASH di halaman Settings.") from error
    if api_id <= 0 or not api_hash:
        raise ValueError("API ID dan API HASH belum diatur dengan benar.")
    return api_id, api_hash


class _DataBlob(ctypes.Structure):
    _fields_ = [
        ("cbData", wintypes.DWORD),
        ("pbData", ctypes.POINTER(ctypes.c_ubyte)),
    ]


def _protect(data: bytes, decrypt: bool) -> bytes:
    if sys.platform != "win32":
        raise RuntimeError("Penyimpanan sesi terenkripsi hanya didukung di Windows.")

    source_buffer = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    source = _DataBlob(len(data), source_buffer)
    result = _DataBlob()
    crypt = ctypes.windll.crypt32
    kernel = ctypes.windll.kernel32
    crypt.CryptProtectData.argtypes = [
        ctypes.POINTER(_DataBlob),
        wintypes.LPCWSTR,
        ctypes.POINTER(_DataBlob),
        wintypes.LPVOID,
        wintypes.LPVOID,
        wintypes.DWORD,
        ctypes.POINTER(_DataBlob),
    ]
    crypt.CryptProtectData.restype = wintypes.BOOL
    crypt.CryptUnprotectData.argtypes = [
        ctypes.POINTER(_DataBlob),
        ctypes.POINTER(wintypes.LPWSTR),
        ctypes.POINTER(_DataBlob),
        wintypes.LPVOID,
        wintypes.LPVOID,
        wintypes.DWORD,
        ctypes.POINTER(_DataBlob),
    ]
    crypt.CryptUnprotectData.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    if decrypt:
        succeeded = crypt.CryptUnprotectData(
            ctypes.byref(source),
            None,
            None,
            None,
            None,
            0x1,
            ctypes.byref(result),
        )
    else:
        succeeded = crypt.CryptProtectData(
            ctypes.byref(source),
            "HEIC to JPG Converter Telegram session",
            None,
            None,
            None,
            0x1,
            ctypes.byref(result),
        )
    if not succeeded:
        raise ctypes.WinError()
    try:
        return ctypes.string_at(result.pbData, result.cbData)
    finally:
        kernel.LocalFree(result.pbData)


def load_session() -> StringSession:
    path = session_path()
    if not path.exists():
        return StringSession()
    try:
        session_string = _protect(path.read_bytes(), decrypt=True).decode("utf-8")
        return StringSession(session_string)
    except (OSError, UnicodeError, ValueError) as error:
        raise RuntimeError(
            "Sesi Telegram tidak dapat dibuka. Hubungkan ulang akun melalui aplikasi."
        ) from error


def save_session(session: StringSession) -> None:
    session_path().write_bytes(_protect(session.save().encode("utf-8"), decrypt=False))


def remove_session() -> None:
    path = session_path()
    if path.exists():
        path.unlink()
