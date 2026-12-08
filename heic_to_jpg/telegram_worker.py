"""Background Telegram operations, isolated from the Qt event loop."""

import asyncio
import threading
from pathlib import Path
from typing import Any

from PySide6.QtCore import QThread, Signal
from telethon import TelegramClient
from telethon.errors import FloodWaitError, RPCError, SessionPasswordNeededError
from telethon.sessions import StringSession
from telethon.tl import functions, types
from telethon.tl.types import InputPeerChannel

from .telegram_client import (
    data_directory,
    get_api_credentials,
    load_drive_channel,
    load_session,
    remove_session,
    save_drive_channel,
    save_session,
)


class UploadCancelled(Exception):
    pass


class TelegramWorker(QThread):
    auth_required = Signal(str)
    account_changed = Signal(str)
    drive_channel_changed = Signal(str)
    files_loaded = Signal(list)
    file_progress = Signal(str, int, int, int)
    status_changed = Signal(str)
    file_finished = Signal(str, bool, str)
    file_skipped = Signal(str, str)
    download_finished = Signal(str, str, bool, str, int)
    preview_finished = Signal(str, str)
    thumbnail_loaded = Signal(int, str, str)
    task_finished = Signal(str)
    task_error = Signal(str)

    def __init__(
        self,
        operation: str,
        file_paths: list[Path] | None = None,
        message_ids: list[int] | None = None,
        download_dir: Path | None = None,
    ) -> None:
        super().__init__()
        self.operation = operation
        self.file_paths = file_paths or []
        self.message_ids = message_ids or []
        self.download_dir = download_dir
        self._cancel_requested = threading.Event()
        self._input_ready = threading.Event()
        self._input_value: str | None = None

    def cancel(self) -> None:
        self._cancel_requested.set()

    def provide_auth_input(self, value: str | None) -> None:
        self._input_value = value
        self._input_ready.set()

    def run(self) -> None:
        try:
            asyncio.run(self._run_operation())
        except Exception as error:
            self.task_error.emit(f"{type(error).__name__}: {error}")

    async def _run_operation(self) -> None:
        api_id, api_hash = get_api_credentials()
        session = load_session()
        client = TelegramClient(session, api_id, api_hash)
        try:
            await client.connect()
            if self.operation == "connect":
                await self._connect_account(client, session)
            elif self.operation == "status":
                await self._require_authorized(client)
                user = await client.get_me()
                if user is None:
                    raise RuntimeError("Telegram tidak mengembalikan informasi akun.")
                name = " ".join(
                    part for part in (user.first_name, user.last_name) if part
                )
                self.account_changed.emit(name or user.username or str(user.id))
                channel = load_drive_channel()
                self.drive_channel_changed.emit(channel["title"] if channel else "")
                self.task_finished.emit("status")
            elif self.operation == "disconnect":
                if await client.is_user_authorized():
                    await client.log_out()
                remove_session()
                self.account_changed.emit("")
                self.task_finished.emit("disconnect")
            elif self.operation == "setup_drive":
                await self._require_authorized(client)
                await self._setup_drive_channel(client)
                self.task_finished.emit("setup_drive")
            elif self.operation == "refresh":
                await self._require_authorized(client)
                channel = await self._get_drive_channel_entity(client)
                self.files_loaded.emit(await self._get_drive_files(client, channel))
                self.task_finished.emit("refresh")
            elif self.operation == "upload":
                await self._require_authorized(client)
                channel = await self._get_drive_channel_entity(client)
                try:
                    self.status_changed.emit(
                        "Memeriksa nama file yang sudah ada di Telegram…"
                    )
                    existing_filenames = await self._get_existing_filenames(
                        client, channel
                    )
                    await self._upload_files(client, channel, existing_filenames)
                except UploadCancelled:
                    for path in self.file_paths:
                        self.file_finished.emit(str(path), False, "Dibatalkan")
                self.task_finished.emit("upload")
            elif self.operation in {"download", "preview", "thumbnails"}:
                await self._require_authorized(client)
                channel = await self._get_drive_channel_entity(client)
                if self.operation == "download":
                    await self._download_files(client, channel)
                elif self.operation == "thumbnails":
                    await self._download_thumbnails(client, channel)
                else:
                    await self._preview_file(client, channel)
                self.task_finished.emit(self.operation)
            else:
                raise ValueError(f"Operasi Telegram tidak dikenal: {self.operation}")
        finally:
            if client.is_connected():
                await client.disconnect()

    async def _connect_account(
        self, client: TelegramClient, session: StringSession
    ) -> None:
        if not await client.is_user_authorized():
            phone = await self._request_auth_input("phone")
            if not phone:
                raise RuntimeError("Login Telegram dibatalkan.")
            sent_code = await client.send_code_request(phone)
            code = await self._request_auth_input("code")
            if not code:
                raise RuntimeError("Login Telegram dibatalkan.")
            try:
                await client.sign_in(phone, code, phone_code_hash=sent_code.phone_code_hash)
            except SessionPasswordNeededError:
                password = await self._request_auth_input("password")
                if not password:
                    raise RuntimeError("Login Telegram dibatalkan.")
                await client.sign_in(password=password)

        user = await client.get_me()
        if user is None:
            raise RuntimeError("Telegram tidak mengembalikan informasi akun.")
        name = " ".join(part for part in (user.first_name, user.last_name) if part)
        self.account_changed.emit(name or user.username or str(user.id))
        save_session(session)
        channel = load_drive_channel()
        self.drive_channel_changed.emit(channel["title"] if channel else "")
        self.task_finished.emit("connect")

    async def _request_auth_input(self, kind: str) -> str | None:
        self._input_value = None
        self._input_ready.clear()
        self.auth_required.emit(kind)
        await asyncio.to_thread(self._input_ready.wait)
        return self._input_value

    async def _require_authorized(self, client: TelegramClient) -> None:
        if not await client.is_user_authorized():
            remove_session()
            raise RuntimeError("Akun Telegram tidak terhubung. Hubungkan akun kembali.")

    async def _setup_drive_channel(self, client: TelegramClient) -> None:
        user = await client.get_me()
        if user is None:
            raise RuntimeError("Telegram tidak mengembalikan informasi akun.")

        configured = load_drive_channel()
        if configured:
            if configured["owner_id"] != user.id:
                raise RuntimeError(
                    "Channel Telegram Drive tersimpan untuk akun Telegram lain. "
                    "Gunakan Reset Channel sebelum membuat channel baru."
                )
            try:
                await client.get_entity(
                    InputPeerChannel(
                        configured["channel_id"], configured["access_hash"]
                    )
                )
            except (OSError, RPCError, ValueError) as error:
                raise RuntimeError(
                    "Channel Telegram Drive yang tersimpan tidak dapat diakses. "
                    "Gunakan Reset Channel untuk menautkan channel baru."
                ) from error
            self.drive_channel_changed.emit(configured["title"])
            return

        created = await client(
            functions.channels.CreateChannelRequest(
                title="Telegram Drive",
                about="Private file storage for HEIC to JPG Converter.",
                broadcast=True,
                megagroup=False,
            )
        )
        channel = next(
            (chat for chat in created.chats if isinstance(chat, types.Channel)),
            None,
        )
        if channel is None or channel.access_hash is None:
            raise RuntimeError("Telegram tidak mengembalikan channel yang dapat diakses.")
        save_drive_channel(
            channel.id,
            channel.access_hash,
            channel.title,
            user.id,
        )
        self.drive_channel_changed.emit(channel.title)

    async def _get_drive_channel_entity(self, client: TelegramClient) -> InputPeerChannel:
        channel = load_drive_channel()
        if channel is None:
            raise RuntimeError(
                "Channel privat Telegram Drive belum dibuat. "
                "Tekan Set Up Private Channel terlebih dahulu."
            )
        user = await client.get_me()
        if user is None or channel["owner_id"] != user.id:
            raise RuntimeError(
                "Channel Telegram Drive tidak terhubung ke akun Telegram saat ini. "
                "Periksa pengaturan channel."
            )
        entity = InputPeerChannel(channel["channel_id"], channel["access_hash"])
        try:
            await client.get_entity(entity)
        except (OSError, RPCError, ValueError) as error:
            raise RuntimeError(
                "Channel Telegram Drive tidak dapat diakses. "
                "Periksa koneksi atau reset pengaturan channel."
            ) from error
        return entity

    async def _get_drive_files(
        self, client: TelegramClient, channel: InputPeerChannel
    ) -> list[dict[str, Any]]:
        files: list[dict[str, Any]] = []
        async for message in client.iter_messages(channel, limit=None):
            document = message.document
            if document is None:
                continue
            filename = self._document_filename(document) or "File tanpa nama"
            files.append(
                {
                    "name": filename,
                    "size": int(document.size or 0),
                    "mime_type": str(document.mime_type or ""),
                    "date": message.date.astimezone().strftime("%Y-%m-%d %H:%M"),
                    "message_id": message.id,
                }
            )
        return files

    async def _download_thumbnails(
        self, client: TelegramClient, channel: InputPeerChannel
    ) -> None:
        cache_dir = data_directory() / "thumbnails"
        cache_dir.mkdir(parents=True, exist_ok=True)
        for message_id in self.message_ids:
            try:
                message = await client.get_messages(channel, ids=message_id)
                if message is None or message.document is None:
                    raise RuntimeError("Dokumen tidak ditemukan di Telegram.")
                thumbnails = getattr(message.document, "thumbs", None)
                if not thumbnails:
                    raise RuntimeError("Thumbnail tidak tersedia untuk file ini.")
                thumbnail_index = min(1, len(thumbnails) - 1)
                thumbnail_path = cache_dir / f"{message_id}-medium.jpg"
                saved_path = await client.download_media(
                    message, file=str(thumbnail_path), thumb=thumbnail_index
                )
                if saved_path is None:
                    raise RuntimeError("Telegram tidak mengirim thumbnail.")
                self.thumbnail_loaded.emit(message_id, str(saved_path), "")
            except Exception as error:
                self.thumbnail_loaded.emit(
                    message_id, "", f"{type(error).__name__}: {error}"
                )

    async def _download_files(
        self, client: TelegramClient, channel: InputPeerChannel
    ) -> None:
        if self.download_dir is None:
            raise ValueError("Folder tujuan download belum dipilih.")
        self.download_dir.mkdir(parents=True, exist_ok=True)
        for message_id in self.message_ids:
            try:
                message = await client.get_messages(channel, ids=message_id)
                if message is None or message.document is None:
                    self.download_finished.emit(
                        f"Message {message_id}", "", False,
                        "Dokumen tidak ditemukan di Telegram.", 0
                    )
                    continue
                filename = self._document_filename(message.document) or "File tanpa nama"
                target = self._unique_download_path(self.download_dir, filename)
                saved_path = await client.download_media(message, file=str(target))
                if saved_path is None:
                    raise RuntimeError("Telegram tidak menyediakan file untuk diunduh.")
                destination = Path(saved_path)
                self.download_finished.emit(
                    filename,
                    str(destination),
                    True,
                    "Berhasil diunduh",
                    destination.stat().st_size,
                )
            except Exception as error:
                self.download_finished.emit(
                    f"Message {message_id}",
                    "",
                    False,
                    f"{type(error).__name__}: {error}",
                    0,
                )

    async def _preview_file(
        self, client: TelegramClient, channel: InputPeerChannel
    ) -> None:
        if not self.message_ids:
            self.preview_finished.emit("", "Pilih file untuk preview.")
            return
        message_id = self.message_ids[0]
        try:
            message = await client.get_messages(channel, ids=message_id)
            if message is None or message.document is None:
                raise RuntimeError("Dokumen tidak ditemukan di Telegram.")
            thumbnails = getattr(message.document, "thumbs", None)
            if not thumbnails:
                raise RuntimeError("Thumbnail tidak tersedia untuk file ini.")
            cache_dir = data_directory() / "thumbnails"
            cache_dir.mkdir(parents=True, exist_ok=True)
            thumbnail_path = cache_dir / f"{message_id}.jpg"
            saved_path = await client.download_media(
                message, file=str(thumbnail_path), thumb=-1
            )
            if saved_path is None:
                raise RuntimeError("Telegram tidak mengirim thumbnail untuk file ini.")
            self.preview_finished.emit(str(saved_path), "")
        except Exception as error:
            self.preview_finished.emit(
                "", f"{type(error).__name__}: {error}"
            )

    @staticmethod
    def _unique_download_path(directory: Path, filename: str) -> Path:
        safe_name = Path(filename).name or "File tanpa nama"
        candidate = directory / safe_name
        suffix = 1
        while candidate.exists():
            candidate = directory / f"{Path(safe_name).stem} ({suffix}){Path(safe_name).suffix}"
            suffix += 1
        return candidate

    async def _get_existing_filenames(
        self, client: TelegramClient, channel: InputPeerChannel
    ) -> set[str]:
        filenames: set[str] = set()
        async for message in client.iter_messages(channel, limit=None):
            if self._cancel_requested.is_set():
                raise UploadCancelled()
            document = message.document
            if document is None:
                continue
            filename = self._document_filename(document)
            if filename:
                filenames.add(filename.casefold())
        return filenames

    @staticmethod
    def _document_filename(document: Any) -> str | None:
        return next(
            (
                attribute.file_name
                for attribute in document.attributes
                if getattr(attribute, "file_name", None)
            ),
            None,
        )

    async def _upload_files(
        self,
        client: TelegramClient,
        channel: InputPeerChannel,
        existing_filenames: set[str],
    ) -> None:
        for file_index, path in enumerate(self.file_paths):
            if self._cancel_requested.is_set():
                self.file_finished.emit(str(path), False, "Dibatalkan")
                continue
            if not path.is_file():
                self.file_finished.emit(str(path), False, "File tidak ditemukan.")
                continue
            normalized_name = path.name.casefold()
            if normalized_name in existing_filenames:
                self.file_skipped.emit(
                    str(path), "Nama file sudah ada di Telegram."
                )
                continue

            attempts = 0
            while True:
                try:
                    if self._cancel_requested.is_set():
                        raise UploadCancelled()

                    def report_progress(sent: int, total: int) -> None:
                        if self._cancel_requested.is_set():
                            raise UploadCancelled()
                        percent = int(sent * 100 / total) if total else 0
                        self.file_progress.emit(str(path), sent, total, percent)

                    await client.send_file(
                        channel,
                        str(path),
                        force_document=True,
                        progress_callback=report_progress,
                    )
                    self.file_finished.emit(str(path), True, "Berhasil diunggah")
                    existing_filenames.add(normalized_name)
                    break
                except FloodWaitError as error:
                    attempts += 1
                    if attempts > 3:
                        self.file_finished.emit(
                            str(path),
                            False,
                            f"FloodWait berulang; coba lagi dalam {error.seconds} detik.",
                        )
                        break
                    self.status_changed.emit(
                        f"Telegram meminta jeda {error.seconds} detik; upload akan dilanjutkan."
                    )
                    for _ in range(error.seconds):
                        if self._cancel_requested.wait(1):
                            self.file_finished.emit(str(path), False, "Dibatalkan")
                            for pending_path in self.file_paths[file_index + 1 :]:
                                self.file_finished.emit(
                                    str(pending_path), False, "Dibatalkan"
                                )
                            return
                except UploadCancelled:
                    self.file_finished.emit(str(path), False, "Dibatalkan")
                    for pending_path in self.file_paths[file_index + 1 :]:
                        self.file_finished.emit(str(pending_path), False, "Dibatalkan")
                    return
                except Exception as error:
                    self.file_finished.emit(
                        str(path), False, f"{type(error).__name__}: {error}"
                    )
                    break
