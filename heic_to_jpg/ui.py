from collections import deque
from pathlib import Path
from typing import Callable, Iterable

from PySide6.QtCore import QSize, Qt, QTimer, QUrl, Signal
from PySide6.QtGui import (
    QCloseEvent,
    QDesktopServices,
    QDragEnterEvent,
    QDropEvent,
    QIcon,
    QPixmap,
)
from PySide6.QtWidgets import (
    QCheckBox,
    QDialog,
    QFileDialog,
    QFormLayout,
    QFrame,
    QGridLayout,
    QHeaderView,
    QHBoxLayout,
    QInputDialog,
    QLabel,
    QLineEdit,
    QListWidget,
    QListWidgetItem,
    QMainWindow,
    QMessageBox,
    QProgressBar,
    QPushButton,
    QTabWidget,
    QTableWidget,
    QTableWidgetItem,
    QVBoxLayout,
    QWidget,
)

from .activity_store import (
    get_activity_page,
    get_statistics,
    initialize_activity_store,
    record_activity,
)
from .converter import format_size, format_size_change
from .telegram_client import (
    get_api_credentials,
    load_auto_backup_settings,
    load_drive_channel,
    load_settings,
    remove_drive_channel,
    data_directory,
    save_auto_backup_settings,
    session_path,
    save_settings,
)
from .telegram_worker import TelegramWorker
from .worker import ConversionWorker


SUPPORTED_EXTENSIONS = {".heic", ".heif"}


class DropArea(QFrame):
    files_dropped = Signal(list)

    def __init__(
        self,
        title_text: str = "Tarik & lepas file HEIC / HEIF di sini",
        hint_text: str = "atau gunakan tombol Pilih File di bawah",
    ) -> None:
        super().__init__()
        self.setAcceptDrops(True)
        self.setObjectName("dropArea")
        layout = QVBoxLayout(self)
        layout.setContentsMargins(20, 18, 20, 18)
        title = QLabel(title_text)
        title.setObjectName("dropTitle")
        title.setAlignment(Qt.AlignmentFlag.AlignCenter)
        hint = QLabel(hint_text)
        hint.setObjectName("mutedText")
        hint.setAlignment(Qt.AlignmentFlag.AlignCenter)
        layout.addWidget(title)
        layout.addWidget(hint)

    def dragEnterEvent(self, event: QDragEnterEvent) -> None:
        if event.mimeData().hasUrls():
            event.acceptProposedAction()
        else:
            event.ignore()

    def dropEvent(self, event: QDropEvent) -> None:
        paths = [
            Path(url.toLocalFile())
            for url in event.mimeData().urls()
            if url.isLocalFile()
        ]
        if paths:
            self.files_dropped.emit(paths)
            event.acceptProposedAction()
        else:
            event.ignore()


class MainWindow(QMainWindow):
    def __init__(self) -> None:
        super().__init__()
        self.setWindowTitle("HEIC to JPG Converter")
        self.resize(1040, 700)
        self.setMinimumSize(820, 560)
        self.output_dir = Path.home() / "Pictures" / "HEIC to JPG"
        self.worker: ConversionWorker | None = None
        self.telegram_worker: TelegramWorker | None = None
        self._pending_auto_uploads: list[tuple[Path, int]] = []
        self._auto_upload_rows: dict[str, int] = {}
        self._auto_upload_requested = False
        self._upload_results = {"success": 0, "failed": 0, "skipped": 0}
        self._drive_add_queue: deque[Path] = deque()
        self._drive_add_timer_active = False
        self._drive_add_count = 0
        self._drive_known_paths: set[Path] = set()
        self._drive_rows_by_path: dict[Path, int] = {}
        self._drive_add_finished_callback: Callable[[], None] | None = None
        self._drive_total_queued_bytes = 0
        self._drive_uploaded_bytes = 0
        self._drive_uploaded_paths: set[Path] = set()
        self._drive_file_sizes: dict[Path, int] = {}
        self._drive_inflight_path: Path | None = None
        self._drive_inflight_bytes = 0
        self._auto_backup_enabled = False
        self._auto_backup_folder: Path | None = None
        self._auto_backup_error = ""
        self._drive_channel_configured = False
        self._library_files: list[dict[str, object]] = []
        self._library_loaded = False
        self._dashboard_upload_delta: list[tuple[str, int]] = []
        self._gallery_files: list[dict[str, object]] = []
        self._gallery_page = 0
        self._gallery_page_size = 30
        self._gallery_thumbnail_ids_pending: list[int] = []
        self._gallery_items_by_id: dict[int, QListWidgetItem] = {}
        self._gallery_thumbnail_total = 0
        self._gallery_thumbnail_completed = 0
        self._gallery_thumbnail_failed = 0
        self._library_page = 0
        self._library_page_size = 50
        self._refresh_after_session_check = False
        self._history_page = 0
        self._history_page_size = 25
        self._activity_refresh_pending = False
        self._active_upload_action = "upload"
        self._download_results = {"success": 0, "failed": 0}
        initialize_activity_store()
        try:
            (
                self._auto_backup_enabled,
                self._auto_backup_folder,
            ) = load_auto_backup_settings()
        except (OSError, ValueError) as error:
            self._auto_backup_error = str(error)
        self._build_ui()
        self._apply_styles()
        try:
            channel = load_drive_channel()
        except (OSError, ValueError) as error:
            self.drive_destination_label.setText(
                f"Tujuan: konfigurasi channel tidak valid — {error}"
            )
        else:
            self._on_drive_channel_changed(channel["title"] if channel else "")
        if session_path().exists():
            try:
                get_api_credentials()
            except (OSError, ValueError):
                pass
            else:
                self.telegram_status_label.setText("Memverifikasi sesi…")
                self._start_telegram_operation("status")

    def _build_ui(self) -> None:
        tabs = QTabWidget()
        central = QWidget()
        root = QVBoxLayout(central)
        root.setContentsMargins(28, 24, 28, 24)
        root.setSpacing(16)

        header = QHBoxLayout()
        heading = QVBoxLayout()
        title = QLabel("HEIC to JPG Converter")
        title.setObjectName("pageTitle")
        subtitle = QLabel("Konversi lokal dengan kualitas JPEG maksimum.")
        subtitle.setObjectName("mutedText")
        heading.addWidget(title)
        heading.addWidget(subtitle)
        header.addLayout(heading)
        header.addStretch()
        self.success_label = QLabel("Berhasil: 0")
        self.success_label.setObjectName("successCount")
        header.addWidget(self.success_label, alignment=Qt.AlignmentFlag.AlignVCenter)
        root.addLayout(header)

        self.drop_area = DropArea()
        self.drop_area.files_dropped.connect(self._add_files)
        root.addWidget(self.drop_area)

        controls = QHBoxLayout()
        self.add_button = QPushButton("Pilih File")
        self.add_button.clicked.connect(self._choose_files)
        self.output_button = QPushButton("Pilih Folder Output")
        self.output_button.clicked.connect(self._choose_output_folder)
        self.output_label = QLabel()
        self.output_label.setObjectName("mutedText")
        self._update_output_label()
        controls.addWidget(self.add_button)
        controls.addWidget(self.output_button)
        controls.addWidget(self.output_label, stretch=1)
        root.addLayout(controls)

        self.table = QTableWidget(0, 6)
        self.table.setHorizontalHeaderLabels(
            ["Nama File", "Ukuran Asli", "Ukuran JPG", "Perubahan", "Resolusi", "Status"]
        )
        self.table.setSelectionBehavior(QTableWidget.SelectionBehavior.SelectRows)
        self.table.setEditTriggers(QTableWidget.EditTrigger.NoEditTriggers)
        self.table.setAlternatingRowColors(True)
        self.table.verticalHeader().setVisible(False)
        self.table.horizontalHeader().setStretchLastSection(True)
        self.table.horizontalHeader().setSectionResizeMode(0, QHeaderView.ResizeMode.Stretch)
        self.table.setColumnWidth(1, 100)
        self.table.setColumnWidth(2, 100)
        self.table.setColumnWidth(3, 95)
        self.table.setColumnWidth(4, 115)
        root.addWidget(self.table, stretch=1)

        progress_row = QHBoxLayout()
        self.progress_label = QLabel("Siap")
        self.progress_label.setObjectName("mutedText")
        self.progress_bar = QProgressBar()
        self.progress_bar.setRange(0, 1)
        self.progress_bar.setValue(0)
        progress_row.addWidget(self.progress_label)
        progress_row.addWidget(self.progress_bar, stretch=1)
        root.addLayout(progress_row)

        footer = QHBoxLayout()
        self.quality_note = QLabel(
            "JPEG 100% · 4:4:4 · tanpa resize · ukuran hasil dapat berbeda dari HEIC."
        )
        self.quality_note.setObjectName("mutedText")
        self.clear_button = QPushButton("Clear List")
        self.clear_button.clicked.connect(self._clear_list)
        self.open_button = QPushButton("Open Output Folder")
        self.open_button.clicked.connect(self._open_output_folder)
        self.convert_button = QPushButton("Convert")
        self.convert_button.setObjectName("primaryButton")
        self.convert_button.clicked.connect(self._start_conversion)
        footer.addWidget(self.quality_note, stretch=1)
        self.convert_upload_checkbox = QCheckBox("Convert & Upload to Telegram")
        footer.addWidget(self.convert_upload_checkbox)
        footer.addWidget(self.clear_button)
        footer.addWidget(self.open_button)
        footer.addWidget(self.convert_button)
        root.addLayout(footer)

        tabs.addTab(central, "Converter")
        self._build_telegram_drive_tab(tabs)
        self._build_library_tab(tabs)
        self._build_thumbnail_gallery_tab(tabs)
        self._build_dashboard_tab(tabs)
        self._build_history_tab(tabs)
        self._build_settings_tab(tabs)
        self.setCentralWidget(tabs)

    def _build_telegram_drive_tab(self, tabs: QTabWidget) -> None:
        page = QWidget()
        root = QVBoxLayout(page)
        root.setContentsMargins(28, 24, 28, 24)
        root.setSpacing(14)

        header = QHBoxLayout()
        heading = QVBoxLayout()
        title = QLabel("Telegram Drive")
        title.setObjectName("pageTitle")
        subtitle = QLabel("Simpan file pada channel privat Telegram milik Anda.")
        subtitle.setObjectName("mutedText")
        heading.addWidget(title)
        heading.addWidget(subtitle)
        header.addLayout(heading)
        header.addStretch()
        self.telegram_status_label = QLabel("Disconnected")
        self.telegram_status_label.setObjectName("mutedText")
        self.telegram_account_label = QLabel("Belum terhubung")
        self.telegram_account_label.setObjectName("successCount")
        header.addWidget(self.telegram_status_label)
        header.addWidget(self.telegram_account_label)
        root.addLayout(header)
        self.drive_destination_label = QLabel("Tujuan: channel privat belum dibuat")
        self.drive_destination_label.setObjectName("mutedText")
        root.addWidget(self.drive_destination_label)

        self.drive_drop_area = DropArea(
            "Tarik & lepas file JPG / JPEG di sini",
            "File disimpan sebagai dokumen di channel privat dan tetap tersimpan lokal.",
        )
        self.drive_drop_area.files_dropped.connect(self._add_drive_files)
        root.addWidget(self.drive_drop_area)

        channel_controls = QHBoxLayout()
        self.drive_setup_button = QPushButton("Set Up Private Channel")
        self.drive_setup_button.clicked.connect(
            lambda: self._start_telegram_operation("setup_drive")
        )
        self.drive_reset_button = QPushButton("Reset Channel")
        self.drive_reset_button.clicked.connect(self._reset_drive_channel)
        channel_controls.addWidget(self.drive_setup_button)
        channel_controls.addWidget(self.drive_reset_button)
        channel_controls.addStretch()
        root.addLayout(channel_controls)

        auto_backup = QHBoxLayout()
        self.auto_backup_checkbox = QCheckBox("Auto Backup (pindai manual)")
        self.auto_backup_checkbox.setChecked(self._auto_backup_enabled)
        self.auto_backup_checkbox.toggled.connect(self._set_auto_backup_enabled)
        self.auto_backup_folder_label = QLabel(
            str(self._auto_backup_folder) if self._auto_backup_folder else "Folder belum dipilih"
        )
        self.auto_backup_folder_label.setObjectName("mutedText")
        self.auto_backup_folder_label.setToolTip(self.auto_backup_folder_label.text())
        self.auto_backup_folder_button = QPushButton("Pilih Folder Backup")
        self.auto_backup_folder_button.clicked.connect(self._choose_auto_backup_folder)
        self.auto_backup_scan_button = QPushButton("Pindai & Upload")
        self.auto_backup_scan_button.clicked.connect(self._scan_auto_backup_folder)
        self.auto_backup_scan_button.setEnabled(self._auto_backup_enabled)
        auto_backup.addWidget(self.auto_backup_checkbox)
        auto_backup.addWidget(self.auto_backup_folder_button)
        auto_backup.addWidget(self.auto_backup_folder_label, stretch=1)
        auto_backup.addWidget(self.auto_backup_scan_button)
        root.addLayout(auto_backup)
        self.auto_backup_status_label = QLabel(self._auto_backup_error)
        self.auto_backup_status_label.setObjectName("mutedText")
        root.addWidget(self.auto_backup_status_label)
        self._auto_backup_status()

        controls = QHBoxLayout()
        self.drive_choose_button = QPushButton("Upload Files")
        self.drive_choose_button.clicked.connect(self._choose_drive_files)
        self.drive_folder_button = QPushButton("Pilih Folder")
        self.drive_folder_button.clicked.connect(self._choose_drive_folder)
        self.drive_upload_button = QPushButton("Upload Queue")
        self.drive_upload_button.setObjectName("primaryButton")
        self.drive_upload_button.clicked.connect(self._upload_drive_queue)
        self.drive_retry_button = QPushButton("Retry Failed")
        self.drive_retry_button.clicked.connect(self._retry_failed_uploads)
        controls.addWidget(self.drive_choose_button)
        controls.addWidget(self.drive_folder_button)
        controls.addWidget(self.drive_upload_button)
        controls.addWidget(self.drive_retry_button)
        controls.addStretch()
        self.drive_refresh_button = QPushButton("Refresh")
        self.drive_refresh_button.clicked.connect(lambda: self._start_telegram_operation("refresh"))
        self.open_telegram_button = QPushButton("Open Telegram")
        self.open_telegram_button.clicked.connect(self._open_telegram)
        self.drive_connect_button = QPushButton("Connect Telegram")
        self.drive_connect_button.clicked.connect(self._connect_telegram)
        self.drive_disconnect_button = QPushButton("Disconnect")
        self.drive_disconnect_button.clicked.connect(self._disconnect_telegram)
        controls.addWidget(self.drive_refresh_button)
        controls.addWidget(self.open_telegram_button)
        controls.addWidget(self.drive_connect_button)
        controls.addWidget(self.drive_disconnect_button)
        root.addLayout(controls)

        self.drive_table = QTableWidget(0, 4)
        self.drive_table.setHorizontalHeaderLabels(
            ["Nama File", "Ukuran", "Tanggal Upload", "Status"]
        )
        self.drive_table.setSelectionBehavior(QTableWidget.SelectionBehavior.SelectRows)
        self.drive_table.setEditTriggers(QTableWidget.EditTrigger.NoEditTriggers)
        self.drive_table.setAlternatingRowColors(True)
        self.drive_table.verticalHeader().setVisible(False)
        self.drive_table.horizontalHeader().setStretchLastSection(True)
        self.drive_table.horizontalHeader().setSectionResizeMode(
            0, QHeaderView.ResizeMode.Stretch
        )
        self.drive_table.setColumnWidth(1, 120)
        self.drive_table.setColumnWidth(2, 150)
        root.addWidget(self.drive_table, stretch=1)

        self.drive_size_label = QLabel()
        self.drive_size_label.setObjectName("mutedText")
        self._update_drive_size_label()
        root.addWidget(self.drive_size_label)

        progress = QHBoxLayout()
        self.drive_progress_label = QLabel("Siap")
        self.drive_progress_label.setObjectName("mutedText")
        self.drive_progress_bar = QProgressBar()
        self.drive_progress_bar.setRange(0, 100)
        self.drive_progress_bar.setValue(0)
        self.drive_cancel_button = QPushButton("Cancel Upload")
        self.drive_cancel_button.setEnabled(False)
        self.drive_cancel_button.clicked.connect(self._cancel_upload)
        progress.addWidget(self.drive_progress_label)
        progress.addWidget(self.drive_progress_bar, stretch=1)
        progress.addWidget(self.drive_cancel_button)
        root.addLayout(progress)
        tabs.addTab(page, "Telegram Drive")

    def _build_library_tab(self, tabs: QTabWidget) -> None:
        page = QWidget()
        root = QVBoxLayout(page)
        root.setContentsMargins(28, 24, 28, 24)
        root.setSpacing(12)
        title = QLabel("Telegram Drive Library")
        title.setObjectName("pageTitle")
        root.addWidget(title)

        controls = QHBoxLayout()
        self.library_search_input = QLineEdit()
        self.library_search_input.setPlaceholderText("Cari nama file…")
        self.library_search_input.textChanged.connect(self._search_library)
        self.library_preview_button = QPushButton("Preview Thumbnail")
        self.library_preview_button.clicked.connect(self._preview_library_selection)
        self.library_download_button = QPushButton("Download Selected")
        self.library_download_button.clicked.connect(self._download_library_selection)
        self.library_refresh_button = QPushButton("Refresh Files")
        self.library_refresh_button.clicked.connect(
            lambda: self._start_telegram_operation("refresh")
        )
        controls.addWidget(self.library_search_input, stretch=1)
        controls.addWidget(self.library_preview_button)
        controls.addWidget(self.library_download_button)
        controls.addWidget(self.library_refresh_button)
        root.addLayout(controls)

        self.library_table = QTableWidget(0, 3)
        self.library_table.setHorizontalHeaderLabels(["Nama File", "Ukuran", "Tanggal Upload"])
        self.library_table.setSelectionBehavior(QTableWidget.SelectionBehavior.SelectRows)
        self.library_table.setSelectionMode(QTableWidget.SelectionMode.ExtendedSelection)
        self.library_table.setEditTriggers(QTableWidget.EditTrigger.NoEditTriggers)
        self.library_table.setAlternatingRowColors(True)
        self.library_table.verticalHeader().setVisible(False)
        self.library_table.horizontalHeader().setSectionResizeMode(
            0, QHeaderView.ResizeMode.Stretch
        )
        self.library_table.setColumnWidth(1, 120)
        self.library_table.setColumnWidth(2, 160)
        root.addWidget(self.library_table, stretch=1)

        pagination = QHBoxLayout()
        self.library_page_label = QLabel("Belum dimuat")
        self.library_page_label.setObjectName("mutedText")
        self.library_previous_button = QPushButton("Sebelumnya")
        self.library_previous_button.clicked.connect(
            lambda: self._change_library_page(-1)
        )
        self.library_next_button = QPushButton("Berikutnya")
        self.library_next_button.clicked.connect(
            lambda: self._change_library_page(1)
        )
        pagination.addWidget(self.library_page_label)
        pagination.addStretch()
        pagination.addWidget(self.library_previous_button)
        pagination.addWidget(self.library_next_button)
        root.addLayout(pagination)
        tabs.addTab(page, "Library")

    def _build_thumbnail_gallery_tab(self, tabs: QTabWidget) -> None:
        page = QWidget()
        root = QVBoxLayout(page)
        root.setContentsMargins(28, 24, 28, 24)
        root.setSpacing(12)
        header = QHBoxLayout()
        title = QLabel("Photo Thumbnail Gallery")
        title.setObjectName("pageTitle")
        self.gallery_refresh_button = QPushButton("Refresh Files")
        self.gallery_refresh_button.clicked.connect(
            lambda: self._start_telegram_operation("refresh")
        )
        header.addWidget(title)
        header.addStretch()
        header.addWidget(self.gallery_refresh_button)
        root.addLayout(header)

        self.gallery_search_input = QLineEdit()
        self.gallery_search_input.setPlaceholderText("Cari nama foto…")
        self.gallery_search_input.textChanged.connect(self._search_gallery)
        root.addWidget(self.gallery_search_input)

        self.gallery_list = QListWidget()
        self.gallery_list.setViewMode(QListWidget.ViewMode.IconMode)
        self.gallery_list.setResizeMode(QListWidget.ResizeMode.Adjust)
        self.gallery_list.setMovement(QListWidget.Movement.Static)
        self.gallery_list.setWrapping(True)
        self.gallery_list.setWordWrap(True)
        self.gallery_list.setIconSize(QSize(150, 125))
        self.gallery_list.setGridSize(QSize(190, 175))
        self.gallery_list.itemDoubleClicked.connect(self._preview_gallery_item)
        root.addWidget(self.gallery_list, stretch=1)

        footer = QHBoxLayout()
        self.gallery_status_label = QLabel("Refresh file untuk memuat thumbnail.")
        self.gallery_status_label.setObjectName("mutedText")
        self.gallery_page_label = QLabel("Belum dimuat")
        self.gallery_page_label.setObjectName("mutedText")
        self.gallery_previous_button = QPushButton("Sebelumnya")
        self.gallery_previous_button.clicked.connect(
            lambda: self._change_gallery_page(-1)
        )
        self.gallery_next_button = QPushButton("Berikutnya")
        self.gallery_next_button.clicked.connect(
            lambda: self._change_gallery_page(1)
        )
        footer.addWidget(self.gallery_status_label, stretch=1)
        footer.addWidget(self.gallery_page_label)
        footer.addWidget(self.gallery_previous_button)
        footer.addWidget(self.gallery_next_button)
        root.addLayout(footer)
        tabs.addTab(page, "Thumbnails")

    def _build_dashboard_tab(self, tabs: QTabWidget) -> None:
        page = QWidget()
        root = QVBoxLayout(page)
        root.setContentsMargins(28, 24, 28, 24)
        root.setSpacing(16)
        header = QHBoxLayout()
        title = QLabel("Storage Dashboard")
        title.setObjectName("pageTitle")
        refresh = QPushButton("Refresh Statistics")
        refresh.clicked.connect(self._refresh_dashboard)
        header.addWidget(title)
        header.addStretch()
        header.addWidget(refresh)
        root.addLayout(header)

        grid = QGridLayout()
        self.dashboard_values: dict[str, QLabel] = {}
        statistics = (
            ("files", "File di Telegram"),
            ("uploads", "Upload berhasil"),
            ("uploaded_bytes", "Ukuran upload berhasil"),
            ("conversions", "Konversi berhasil"),
        )
        for index, (key, label_text) in enumerate(statistics):
            card = QFrame()
            card.setObjectName("dropArea")
            card_layout = QVBoxLayout(card)
            label = QLabel(label_text)
            label.setObjectName("mutedText")
            value = QLabel("0")
            value.setObjectName("pageTitle")
            self.dashboard_values[key] = value
            card_layout.addWidget(label)
            card_layout.addWidget(value)
            grid.addWidget(card, index // 2, index % 2)
        root.addLayout(grid)
        root.addStretch()
        tabs.addTab(page, "Dashboard")
        self._refresh_dashboard()

    def _build_history_tab(self, tabs: QTabWidget) -> None:
        page = QWidget()
        root = QVBoxLayout(page)
        root.setContentsMargins(28, 24, 28, 24)
        root.setSpacing(12)
        title = QLabel("Backup History")
        title.setObjectName("pageTitle")
        root.addWidget(title)

        self.history_search_input = QLineEdit()
        self.history_search_input.setPlaceholderText(
            "Cari aktivitas, nama file, status…"
        )
        self.history_search_input.textChanged.connect(self._search_history)
        root.addWidget(self.history_search_input)

        self.history_table = QTableWidget(0, 6)
        self.history_table.setHorizontalHeaderLabels(
            ["Waktu", "Aktivitas", "Nama File", "Ukuran", "Status", "Detail"]
        )
        self.history_table.setEditTriggers(QTableWidget.EditTrigger.NoEditTriggers)
        self.history_table.setAlternatingRowColors(True)
        self.history_table.verticalHeader().setVisible(False)
        self.history_table.horizontalHeader().setSectionResizeMode(
            2, QHeaderView.ResizeMode.Stretch
        )
        self.history_table.horizontalHeader().setSectionResizeMode(
            5, QHeaderView.ResizeMode.Stretch
        )
        root.addWidget(self.history_table, stretch=1)

        pagination = QHBoxLayout()
        self.history_page_label = QLabel()
        self.history_page_label.setObjectName("mutedText")
        self.history_previous_button = QPushButton("Sebelumnya")
        self.history_previous_button.clicked.connect(
            lambda: self._change_history_page(-1)
        )
        self.history_next_button = QPushButton("Berikutnya")
        self.history_next_button.clicked.connect(
            lambda: self._change_history_page(1)
        )
        pagination.addWidget(self.history_page_label)
        pagination.addStretch()
        pagination.addWidget(self.history_previous_button)
        pagination.addWidget(self.history_next_button)
        root.addLayout(pagination)
        tabs.addTab(page, "History")
        self._refresh_history()

    def _set_auto_backup_enabled(self, enabled: bool) -> None:
        try:
            save_auto_backup_settings(enabled, self._auto_backup_folder)
        except (OSError, ValueError) as error:
            self.auto_backup_checkbox.blockSignals(True)
            self.auto_backup_checkbox.setChecked(self._auto_backup_enabled)
            self.auto_backup_checkbox.blockSignals(False)
            QMessageBox.warning(self, "Pengaturan Auto Backup gagal", str(error))
            return
        self._auto_backup_enabled = enabled
        self._auto_backup_status()

    def _choose_auto_backup_folder(self) -> None:
        start = str(self._auto_backup_folder or Path.home())
        selected = QFileDialog.getExistingDirectory(
            self, "Pilih folder sumber Auto Backup", start
        )
        if not selected:
            return
        folder = Path(selected)
        try:
            save_auto_backup_settings(self._auto_backup_enabled, folder)
        except (OSError, ValueError) as error:
            QMessageBox.warning(self, "Folder Auto Backup gagal disimpan", str(error))
            return
        self._auto_backup_folder = folder
        self.auto_backup_folder_label.setText(str(folder))
        self.auto_backup_folder_label.setToolTip(str(folder))
        self._auto_backup_status()

    def _auto_backup_status(self) -> None:
        if self._auto_backup_error:
            self.auto_backup_status_label.setText(
                f"Pengaturan Auto Backup tidak dapat dibaca: {self._auto_backup_error}"
            )
        elif not self._auto_backup_enabled:
            self.auto_backup_status_label.setText("Auto Backup nonaktif.")
        elif self._auto_backup_folder is None:
            self.auto_backup_status_label.setText("Pilih folder sumber terlebih dahulu.")
        else:
            self.auto_backup_status_label.setText(
                "Aktif. Tekan Pindai & Upload untuk mencari JPG baru."
            )
        self._update_auto_backup_controls()

    def _update_auto_backup_controls(self) -> None:
        busy = self.telegram_worker is not None or self._drive_add_timer_active
        self.auto_backup_scan_button.setEnabled(
            self._auto_backup_enabled
            and self._auto_backup_folder is not None
            and not busy
        )

    def _scan_auto_backup_folder(self) -> None:
        if not self._auto_backup_enabled or self._auto_backup_folder is None:
            return
        try:
            if not self._auto_backup_folder.is_dir():
                raise OSError("Folder Auto Backup tidak ditemukan.")
            paths = [
                path
                for path in self._auto_backup_folder.iterdir()
                if path.is_file() and path.suffix.lower() in {".jpg", ".jpeg"}
            ]
        except OSError as error:
            self.auto_backup_status_label.setText(f"Pemindaian gagal: {error}")
            self._record_activity("auto_backup", "", 0, "failed", str(error))
            return
        if not paths:
            self.auto_backup_status_label.setText("Tidak ada JPG/JPEG di folder tersebut.")
            self._record_activity(
                "auto_backup", str(self._auto_backup_folder), 0, "skipped",
                "Tidak ada JPG/JPEG untuk diunggah.",
            )
            return
        self.auto_backup_status_label.setText(
            f"Menyiapkan {len(paths)} file untuk upload…"
        )
        self._drive_add_finished_callback = lambda: self._start_auto_backup_upload(
            paths
        )
        self._add_drive_files(paths)

    def _start_auto_backup_upload(self, paths: list[Path]) -> None:
        if not self._start_drive_upload(paths, activity_action="auto_backup"):
            message = "Upload belum dimulai. Periksa koneksi Telegram dan channel."
            self.auto_backup_status_label.setText(message)
            self._record_activity(
                "auto_backup",
                str(self._auto_backup_folder or ""),
                0,
                "failed",
                message,
            )

    def _search_library(self, _query: str) -> None:
        self._library_page = 0
        self._render_library_page()

    def _change_library_page(self, delta: int) -> None:
        self._library_page += delta
        self._render_library_page()

    def _render_library_page(self) -> None:
        query = self.library_search_input.text().strip().casefold()
        matches = [
            item
            for item in self._library_files
            if not query or query in str(item["name"]).casefold()
        ]
        page_count = max(
            1, (len(matches) + self._library_page_size - 1) // self._library_page_size
        )
        self._library_page = max(0, min(self._library_page, page_count - 1))
        start = self._library_page * self._library_page_size
        page = matches[start : start + self._library_page_size]
        self.library_table.setRowCount(len(page))
        for row, file in enumerate(page):
            name_item = QTableWidgetItem(str(file["name"]))
            name_item.setData(Qt.ItemDataRole.UserRole, int(file["message_id"]))
            name_item.setToolTip(str(file["name"]))
            self.library_table.setItem(row, 0, name_item)
            self.library_table.setItem(
                row, 1, QTableWidgetItem(format_size(int(file["size"])))
            )
            self.library_table.setItem(row, 2, QTableWidgetItem(str(file["date"])))
        self.library_page_label.setText(
            f"Halaman {self._library_page + 1}/{page_count} · "
            f"{len(matches)} file"
        )
        self.library_previous_button.setEnabled(self._library_page > 0)
        self.library_next_button.setEnabled(self._library_page + 1 < page_count)

    def _search_gallery(self, _query: str) -> None:
        self._gallery_page = 0
        self._render_thumbnail_gallery()

    def _change_gallery_page(self, delta: int) -> None:
        self._gallery_page += delta
        self._render_thumbnail_gallery()

    def _render_thumbnail_gallery(self) -> None:
        query = self.gallery_search_input.text().strip().casefold()
        matches = [
            item
            for item in self._gallery_files
            if not query or query in str(item["name"]).casefold()
        ]
        page_count = max(
            1, (len(matches) + self._gallery_page_size - 1) // self._gallery_page_size
        )
        self._gallery_page = max(0, min(self._gallery_page, page_count - 1))
        start = self._gallery_page * self._gallery_page_size
        page = matches[start : start + self._gallery_page_size]
        self.gallery_list.clear()
        self._gallery_items_by_id.clear()
        self._gallery_thumbnail_ids_pending = []
        self._gallery_thumbnail_total = len(page)
        self._gallery_thumbnail_completed = 0
        self._gallery_thumbnail_failed = 0
        cache_dir = data_directory() / "thumbnails"
        for file in page:
            message_id = int(file["message_id"])
            name = str(file["name"])
            item = QListWidgetItem(name)
            item.setData(Qt.ItemDataRole.UserRole, message_id)
            item.setToolTip(f"{name} · {format_size(int(file['size']))}")
            self.gallery_list.addItem(item)
            self._gallery_items_by_id[message_id] = item
            thumbnail_path = cache_dir / f"{message_id}-medium.jpg"
            pixmap = QPixmap(str(thumbnail_path))
            if not pixmap.isNull():
                item.setIcon(
                    QIcon(
                        pixmap.scaled(
                            150,
                            125,
                            Qt.AspectRatioMode.KeepAspectRatio,
                            Qt.TransformationMode.SmoothTransformation,
                        )
                    )
                )
                self._gallery_thumbnail_completed += 1
            else:
                self._gallery_thumbnail_ids_pending.append(message_id)
        self.gallery_page_label.setText(
            f"Halaman {self._gallery_page + 1}/{page_count} · "
            f"{len(matches)} foto"
        )
        self.gallery_previous_button.setEnabled(self._gallery_page > 0)
        self.gallery_next_button.setEnabled(self._gallery_page + 1 < page_count)
        if not page:
            self.gallery_status_label.setText("Tidak ada thumbnail untuk ditampilkan.")
        elif self._gallery_thumbnail_ids_pending:
            self.gallery_status_label.setText(
                f"Memuat thumbnail {self._gallery_thumbnail_completed}/{len(page)}…"
            )
        else:
            self.gallery_status_label.setText(
                f"Thumbnail siap: {self._gallery_thumbnail_completed}/{len(page)}"
            )
        self._start_gallery_thumbnail_load()

    def _start_gallery_thumbnail_load(self) -> None:
        if self.telegram_worker is not None or not self._gallery_thumbnail_ids_pending:
            return
        message_ids = self._gallery_thumbnail_ids_pending.copy()
        if self._start_telegram_operation("thumbnails", message_ids=message_ids):
            self._gallery_thumbnail_ids_pending.clear()
        else:
            self.gallery_status_label.setText(
                "Hubungkan Telegram untuk memuat thumbnail."
            )

    def _on_gallery_thumbnail_loaded(
        self, message_id: int, path_text: str, error: str
    ) -> None:
        item = self._gallery_items_by_id.get(message_id)
        if item is None:
            return
        if error:
            item.setToolTip(f"{item.text()} — {error}")
            self._gallery_thumbnail_failed += 1
        else:
            pixmap = QPixmap(path_text)
            if pixmap.isNull():
                item.setToolTip(f"{item.text()} — Thumbnail tidak dapat dibuka.")
                self._gallery_thumbnail_failed += 1
            else:
                item.setIcon(
                    QIcon(
                        pixmap.scaled(
                            150,
                            125,
                            Qt.AspectRatioMode.KeepAspectRatio,
                            Qt.TransformationMode.SmoothTransformation,
                        )
                    )
                )
        self._gallery_thumbnail_completed += 1
        self.gallery_status_label.setText(
            f"Thumbnail diproses: {self._gallery_thumbnail_completed}/"
            f"{self._gallery_thumbnail_total} · gagal: "
            f"{self._gallery_thumbnail_failed}"
        )

    def _preview_gallery_item(self, item: QListWidgetItem) -> None:
        message_id = item.data(Qt.ItemDataRole.UserRole)
        if message_id is not None:
            self._start_telegram_operation("preview", message_ids=[int(message_id)])

    def _selected_library_message_ids(self) -> list[int]:
        rows = sorted({item.row() for item in self.library_table.selectedItems()})
        ids = []
        for row in rows:
            message_id = self.library_table.item(row, 0).data(Qt.ItemDataRole.UserRole)
            if message_id is not None:
                ids.append(int(message_id))
        return ids

    def _preview_library_selection(self) -> None:
        message_ids = self._selected_library_message_ids()
        if len(message_ids) != 1:
            QMessageBox.information(
                self, "Pilih satu foto", "Pilih tepat satu foto untuk preview thumbnail."
            )
            return
        self._start_telegram_operation("preview", message_ids=message_ids)

    def _download_library_selection(self) -> None:
        message_ids = self._selected_library_message_ids()
        if not message_ids:
            QMessageBox.information(
                self, "Tidak ada file dipilih", "Pilih satu atau beberapa file untuk diunduh."
            )
            return
        directory = QFileDialog.getExistingDirectory(
            self, "Pilih folder tujuan download", str(Path.home())
        )
        if directory:
            self._download_results = {"success": 0, "failed": 0}
            self._start_telegram_operation(
                "download",
                message_ids=message_ids,
                download_dir=Path(directory),
            )

    def _on_preview_finished(self, path_text: str, error: str) -> None:
        if error:
            QMessageBox.warning(self, "Preview tidak tersedia", error)
            return
        image_path = Path(path_text)
        pixmap = QPixmap(str(image_path))
        if pixmap.isNull():
            QMessageBox.warning(
                self, "Preview tidak tersedia", "Thumbnail tidak dapat dibuka."
            )
            return
        dialog = QDialog(self)
        dialog.setWindowTitle("Preview Thumbnail")
        layout = QVBoxLayout(dialog)
        image = QLabel()
        image.setAlignment(Qt.AlignmentFlag.AlignCenter)
        available = self.screen().availableGeometry()
        preview_width = min(1100, max(320, available.width() - 80))
        preview_height = min(850, max(240, available.height() - 140))
        image.setPixmap(
            pixmap.scaled(
                preview_width,
                preview_height,
                Qt.AspectRatioMode.KeepAspectRatio,
                Qt.TransformationMode.SmoothTransformation,
            )
        )
        layout.addWidget(image)
        dialog.resize(preview_width + 32, preview_height + 52)
        dialog.exec()
        try:
            image_path.unlink(missing_ok=True)
        except OSError as error:
            self.drive_progress_label.setText(
                f"Preview selesai, tetapi thumbnail sementara tidak dapat dihapus: {error}"
            )

    def _on_download_finished(
        self, filename: str, path_text: str, succeeded: bool, details: str, size: int
    ) -> None:
        self._download_results["success" if succeeded else "failed"] += 1
        self._record_activity(
            "download",
            filename,
            size if succeeded else 0,
            "success" if succeeded else "failed",
            path_text if succeeded else details,
        )
        self.drive_progress_label.setText(
            f"{'Diunduh' if succeeded else 'Gagal mengunduh'}: {filename}"
        )

    def _search_history(self, _query: str) -> None:
        self._history_page = 0
        self._refresh_history()

    def _change_history_page(self, delta: int) -> None:
        self._history_page += delta
        self._refresh_history()

    def _refresh_history(self) -> None:
        query = self.history_search_input.text()
        entries, total = get_activity_page(
            self._history_page, self._history_page_size, query
        )
        requested_page = self._history_page
        page_count = max(
            1, (total + self._history_page_size - 1) // self._history_page_size
        )
        self._history_page = max(0, min(self._history_page, page_count - 1))
        if self._history_page != requested_page:
            entries, total = get_activity_page(
                self._history_page, self._history_page_size, query
            )
        self.history_table.setRowCount(len(entries))
        action_names = {
            "upload": "Upload",
            "retry": "Retry",
            "auto_backup": "Auto Backup",
            "download": "Download",
            "conversion": "Konversi",
        }
        status_names = {
            "success": "Berhasil",
            "failed": "Gagal",
            "skipped": "Dilewati",
            "cancelled": "Dibatalkan",
        }
        for row, entry in enumerate(entries):
            values = (
                entry["occurred_at"],
                action_names.get(entry["action"], entry["action"]),
                entry["filename"],
                format_size(int(entry["size_bytes"])),
                status_names.get(entry["status"], entry["status"]),
                entry["details"],
            )
            for column, value in enumerate(values):
                self.history_table.setItem(row, column, QTableWidgetItem(str(value)))
        self.history_page_label.setText(
            f"Halaman {self._history_page + 1}/{page_count} · {total} aktivitas"
        )
        self.history_previous_button.setEnabled(self._history_page > 0)
        self.history_next_button.setEnabled(self._history_page + 1 < page_count)

    def _refresh_dashboard(self) -> None:
        stats = get_statistics()
        if self._library_loaded:
            unique_names = {
                str(file["name"]).casefold() for file in self._library_files
            }
            unique_names.update(name.casefold() for name, _ in self._dashboard_upload_delta)
            self.dashboard_values["files"].setText(str(len(unique_names)))
            self.dashboard_values["uploads"].setText(
                str(len(self._library_files) + len(self._dashboard_upload_delta))
            )
            uploaded_bytes = sum(
                int(file["size"]) for file in self._library_files
            ) + sum(size for _, size in self._dashboard_upload_delta)
        else:
            self.dashboard_values["files"].setText("Belum dimuat")
            self.dashboard_values["uploads"].setText(str(stats["uploads"]))
            uploaded_bytes = stats["uploaded_bytes"]
        self.dashboard_values["uploaded_bytes"].setText(format_size(uploaded_bytes))
        self.dashboard_values["conversions"].setText(str(stats["conversions"]))

    def _record_activity(
        self, action: str, filename: str, size: int, status: str, details: str = ""
    ) -> None:
        record_activity(action, filename, size, status, details)
        if not self._activity_refresh_pending:
            self._activity_refresh_pending = True
            QTimer.singleShot(250, self._flush_activity_views)

    def _flush_activity_views(self) -> None:
        if not self._activity_refresh_pending:
            return
        self._activity_refresh_pending = False
        self._refresh_dashboard()
        self._refresh_history()

    def _build_settings_tab(self, tabs: QTabWidget) -> None:
        page = QWidget()
        root = QVBoxLayout(page)
        root.setContentsMargins(28, 24, 28, 24)
        root.setSpacing(16)
        title = QLabel("Settings")
        title.setObjectName("pageTitle")
        explanation = QLabel(
            "Masukkan API ID dan API HASH milik Anda dari my.telegram.org. "
            "Nilai ini disimpan lokal di profil Windows."
        )
        explanation.setObjectName("mutedText")
        explanation.setWordWrap(True)
        root.addWidget(title)
        root.addWidget(explanation)

        form = QFormLayout()
        settings_error = ""
        try:
            saved = load_settings()
        except (OSError, ValueError) as error:
            saved = {}
            settings_error = f"Pengaturan yang tersimpan tidak dapat dibaca: {error}"
        self.api_id_input = QLineEdit(str(saved.get("api_id", "")))
        self.api_id_input.setPlaceholderText("API ID")
        self.api_hash_input = QLineEdit(str(saved.get("api_hash", "")))
        self.api_hash_input.setPlaceholderText("API HASH")
        self.api_hash_input.setEchoMode(QLineEdit.EchoMode.Password)
        form.addRow("API ID", self.api_id_input)
        form.addRow("API HASH", self.api_hash_input)
        root.addLayout(form)
        self.save_settings_button = QPushButton("Save Telegram Settings")
        self.save_settings_button.clicked.connect(self._save_telegram_settings)
        root.addWidget(self.save_settings_button, alignment=Qt.AlignmentFlag.AlignLeft)
        self.settings_status_label = QLabel(settings_error)
        self.settings_status_label.setObjectName("mutedText")
        self.settings_status_label.setWordWrap(True)
        root.addWidget(self.settings_status_label)
        root.addStretch()
        tabs.addTab(page, "Settings")

    def _apply_styles(self) -> None:
        self.setStyleSheet(
            """
            QMainWindow, QWidget { background: #111827; color: #e5e7eb; }
            QTabWidget::pane { border: 1px solid #2b3648; border-radius: 8px; }
            QTabBar::tab { background: #172033; color: #9ca3af; padding: 10px 18px;
                border: 1px solid #2b3648; border-bottom: none; }
            QTabBar::tab:selected { background: #202c40; color: #f9fafb; }
            QLabel#pageTitle { font-size: 24px; font-weight: 700; color: #f9fafb; }
            QLabel#mutedText { color: #9ca3af; }
            QLabel#dropTitle { font-size: 16px; font-weight: 600; color: #dbeafe; }
            QLabel#successCount { color: #86efac; font-weight: 600; padding: 8px 12px;
                background: #153329; border-radius: 8px; }
            QFrame#dropArea { background: #172033; border: 2px dashed #3b82f6; border-radius: 12px; }
            QPushButton { background: #263244; color: #e5e7eb; border: 1px solid #374151;
                border-radius: 7px; padding: 9px 14px; }
            QPushButton:hover { background: #34445c; }
            QPushButton:disabled { color: #6b7280; background: #1f2937; }
            QPushButton#primaryButton { background: #2563eb; border-color: #3b82f6;
                color: white; font-weight: 700; padding-left: 22px; padding-right: 22px; }
            QPushButton#primaryButton:hover { background: #1d4ed8; }
            QLineEdit { background: #172033; border: 1px solid #374151;
                border-radius: 6px; padding: 8px; color: #e5e7eb; }
            QCheckBox { color: #cbd5e1; spacing: 6px; }
            QTableWidget { background: #172033; alternate-background-color: #1b2639;
                gridline-color: #2b3648; border: 1px solid #2b3648; border-radius: 8px; }
            QHeaderView::section { background: #202c40; color: #cbd5e1; padding: 9px;
                border: none; border-bottom: 1px solid #374151; font-weight: 600; }
            QTableWidget QTableCornerButton::section { background: #202c40; border: none; }
            QProgressBar { background: #202c40; color: #e5e7eb; border: none;
                border-radius: 5px; height: 12px; text-align: center; }
            QProgressBar::chunk { background: #3b82f6; border-radius: 5px; }
            """
        )

    def _save_telegram_settings(self) -> None:
        try:
            api_id = int(self.api_id_input.text().strip())
            api_hash = self.api_hash_input.text().strip()
            if api_id <= 0 or not api_hash:
                raise ValueError("API ID harus positif dan API HASH tidak boleh kosong.")
            save_settings(api_id, api_hash)
        except (OSError, ValueError) as error:
            QMessageBox.warning(self, "Pengaturan tidak valid", str(error))
            return
        self.settings_status_label.setText("Pengaturan Telegram berhasil disimpan.")

    def _connect_telegram(self) -> None:
        self._start_telegram_operation("connect")

    def _disconnect_telegram(self) -> None:
        answer = QMessageBox.question(
            self,
            "Disconnect Telegram",
            "Putuskan akun ini dan cabut sesi aplikasi dari Telegram?",
        )
        if answer == QMessageBox.StandardButton.Yes:
            self._start_telegram_operation("disconnect")

    def _start_telegram_operation(
        self,
        operation: str,
        message_ids: list[int] | None = None,
        download_dir: Path | None = None,
    ) -> bool:
        if self.telegram_worker is not None:
            return False
        try:
            get_api_credentials()
        except (OSError, ValueError) as error:
            QMessageBox.warning(self, "Telegram belum dikonfigurasi", str(error))
            return False
        worker = TelegramWorker(
            operation, message_ids=message_ids, download_dir=download_dir
        )
        self._attach_telegram_worker(worker)
        self.drive_progress_label.setText(self._telegram_operation_status(operation))
        worker.start()
        return True

    @staticmethod
    def _telegram_operation_status(operation: str) -> str:
        return {
            "connect": "Menghubungkan…",
            "preview": "Mengambil thumbnail…",
            "download": "Mengunduh file…",
            "refresh": "Memuat daftar file…",
            "thumbnails": "Mengambil thumbnail…",
        }.get(operation, "Memproses…")

    def _attach_telegram_worker(self, worker: TelegramWorker) -> None:
        self.telegram_worker = worker
        worker.auth_required.connect(self._request_telegram_auth)
        worker.account_changed.connect(self._on_telegram_account_changed)
        worker.drive_channel_changed.connect(self._on_drive_channel_changed)
        worker.files_loaded.connect(self._show_saved_files)
        worker.file_progress.connect(self._on_upload_progress)
        worker.status_changed.connect(self.drive_progress_label.setText)
        worker.file_finished.connect(self._on_upload_file_finished)
        worker.file_skipped.connect(self._on_upload_file_skipped)
        worker.download_finished.connect(self._on_download_finished)
        worker.preview_finished.connect(self._on_preview_finished)
        worker.thumbnail_loaded.connect(self._on_gallery_thumbnail_loaded)
        worker.task_finished.connect(self._on_telegram_task_finished)
        worker.task_error.connect(self._on_telegram_error)
        worker.finished.connect(self._release_telegram_worker)
        self._set_drive_controls_enabled(False)

    def _request_telegram_auth(self, kind: str) -> None:
        prompts = {
            "phone": ("Nomor telepon", "Nomor telepon Telegram dengan kode negara:"),
            "code": ("Kode Telegram", "Masukkan kode login yang dikirim Telegram:"),
            "password": ("Verifikasi 2FA", "Masukkan password verifikasi dua langkah:"),
        }
        title, prompt = prompts[kind]
        echo_mode = (
            QLineEdit.EchoMode.Password
            if kind == "password"
            else QLineEdit.EchoMode.Normal
        )
        value, accepted = QInputDialog.getText(
            self, title, prompt, echo=echo_mode
        )
        if self.telegram_worker is not None:
            self.telegram_worker.provide_auth_input(value if accepted else None)

    def _on_telegram_account_changed(self, account_name: str) -> None:
        connected = bool(account_name)
        self.telegram_status_label.setText("Connected" if connected else "Disconnected")
        self.telegram_account_label.setText(account_name or "Belum terhubung")

    def _on_drive_channel_changed(self, channel_title: str) -> None:
        self._drive_channel_configured = bool(channel_title)
        if channel_title:
            self.drive_destination_label.setText(
                f"Tujuan: Channel privat — {channel_title}"
            )
        else:
            self.drive_destination_label.setText(
                "Tujuan: channel privat belum dibuat"
            )

    def _on_telegram_task_finished(self, operation: str) -> None:
        self._flush_activity_views()
        if operation == "status":
            self._refresh_after_session_check = self._drive_channel_configured
        if operation == "upload" and self._active_upload_action == "auto_backup":
            self.auto_backup_status_label.setText(
                f"Pindai selesai — {self._upload_results['success']} berhasil, "
                f"{self._upload_results['skipped']} dilewati, "
                f"{self._upload_results['failed']} gagal."
            )
        messages = {
            "connect": "Akun Telegram terhubung.",
            "status": (
                "Sesi Telegram terverifikasi."
                if self._drive_channel_configured
                else "Telegram terhubung; siapkan channel Telegram Drive."
            ),
            "disconnect": "Akun Telegram diputuskan.",
            "setup_drive": "Channel privat Telegram Drive siap digunakan.",
            "refresh": f"Riwayat channel dimuat: {len(self._library_files)} file.",
            "upload": (
                f"Upload selesai — {self._upload_results['success']} berhasil, "
                f"{self._upload_results['skipped']} dilewati karena nama sudah ada, "
                f"{self._upload_results['failed']} gagal."
            ),
            "download": (
                f"Download selesai — {self._download_results['success']} berhasil, "
                f"{self._download_results['failed']} gagal."
            ),
            "preview": "Thumbnail siap ditampilkan.",
            "thumbnails": "Gallery thumbnail selesai dimuat.",
        }
        self.drive_progress_label.setText(messages.get(operation, "Selesai"))

    def _on_telegram_error(self, message: str) -> None:
        self.drive_progress_label.setText("Operasi Telegram gagal.")
        if (
            self.telegram_worker is not None
            and self.telegram_worker.operation == "upload"
        ):
            if self._active_upload_action == "auto_backup":
                self.auto_backup_status_label.setText(
                    f"Auto Backup gagal: {message}"
                )
            self._drive_inflight_path = None
            self._drive_inflight_bytes = 0
            self._update_drive_size_label()
            for row in range(self.drive_table.rowCount()):
                status = self.drive_table.item(row, 3)
                if status.text().startswith("Mengunggah"):
                    status.setText(f"Gagal — {message}")
                    self._upload_results["failed"] += 1
                    name_item = self.drive_table.item(row, 0)
                    self._record_activity(
                        self._active_upload_action,
                        name_item.text(),
                        0,
                        "failed",
                        message,
                    )
        if (
            self.telegram_worker is not None
            and self.telegram_worker.operation == "status"
        ):
            self.telegram_status_label.setText("Tidak dapat diverifikasi")
            self.telegram_account_label.setText("Sesi belum terverifikasi")
        if (
            self.telegram_worker is not None
            and self.telegram_worker.operation == "download"
        ):
            self._download_results["failed"] += 1
            self._record_activity("download", "Download batch", 0, "failed", message)
        if (
            self.telegram_worker is not None
            and self.telegram_worker.operation == "thumbnails"
        ):
            self.gallery_status_label.setText(
                f"Gagal memuat thumbnail: {message}. Refresh untuk mencoba lagi."
            )
        if self._auto_upload_rows:
            for path, row in self._auto_upload_rows.items():
                if row < self.table.rowCount():
                    status = self.table.item(row, 5)
                    status.setText("Converted, upload failed")
                    status.setToolTip(message)
        QMessageBox.warning(self, "Kesalahan Telegram", message)

    def _release_telegram_worker(self) -> None:
        self.telegram_worker = None
        self.drive_cancel_button.setEnabled(False)
        self._set_drive_controls_enabled(True)
        if self._auto_upload_rows:
            self._auto_upload_rows.clear()
            self._set_conversion_controls_enabled(True)
        if self._refresh_after_session_check:
            self._refresh_after_session_check = False
            if self._start_telegram_operation("refresh"):
                return
        if self._gallery_thumbnail_ids_pending:
            self._start_gallery_thumbnail_load()

    def _set_drive_controls_enabled(self, enabled: bool) -> None:
        for button in (
            self.drive_choose_button,
            self.drive_folder_button,
            self.drive_upload_button,
            self.drive_retry_button,
            self.drive_refresh_button,
            self.drive_connect_button,
            self.drive_disconnect_button,
            self.drive_setup_button,
            self.drive_reset_button,
            self.auto_backup_checkbox,
            self.auto_backup_folder_button,
            self.auto_backup_scan_button,
            self.library_preview_button,
            self.library_download_button,
            self.library_refresh_button,
            self.gallery_refresh_button,
            self.gallery_previous_button,
            self.gallery_next_button,
        ):
            button.setEnabled(enabled)
        self.library_search_input.setEnabled(enabled)
        self.gallery_search_input.setEnabled(enabled)
        self.gallery_list.setEnabled(enabled)
        self.drive_drop_area.setAcceptDrops(enabled)
        self.open_telegram_button.setEnabled(True)
        self.drive_cancel_button.setEnabled(
            not enabled
            and self.telegram_worker is not None
            and self.telegram_worker.operation == "upload"
        )
        if enabled and self._drive_add_timer_active:
            for button in (
                self.drive_choose_button,
                self.drive_folder_button,
                self.drive_upload_button,
                self.drive_retry_button,
                self.drive_refresh_button,
                self.auto_backup_checkbox,
                self.auto_backup_folder_button,
                self.auto_backup_scan_button,
                self.library_preview_button,
                self.library_download_button,
                self.library_refresh_button,
                self.gallery_refresh_button,
                self.gallery_previous_button,
                self.gallery_next_button,
            ):
                button.setEnabled(False)
            self.library_search_input.setEnabled(False)
            self.gallery_search_input.setEnabled(False)
            self.gallery_list.setEnabled(False)
            self.drive_drop_area.setAcceptDrops(False)
        elif enabled:
            self._update_auto_backup_controls()

    def _add_drive_files(self, paths: Iterable[Path]) -> None:
        if self.telegram_worker is not None:
            return
        was_idle = not self._drive_add_queue and not self._drive_add_timer_active
        if was_idle:
            self._drive_add_count = 0
        self._drive_add_queue.extend(paths)
        if not self._drive_add_queue:
            if was_idle:
                self.drive_progress_label.setText("Pilih file JPG/JPEG yang valid.")
            return
        if not self._drive_add_timer_active:
            self._drive_add_timer_active = True
            for button in (
                self.drive_choose_button,
                self.drive_folder_button,
                self.drive_upload_button,
                self.drive_retry_button,
                self.drive_refresh_button,
                self.auto_backup_checkbox,
                self.auto_backup_folder_button,
                self.auto_backup_scan_button,
                self.library_preview_button,
                self.library_download_button,
                self.library_refresh_button,
                self.gallery_refresh_button,
                self.gallery_previous_button,
                self.gallery_next_button,
            ):
                button.setEnabled(False)
            self.library_search_input.setEnabled(False)
            self.gallery_search_input.setEnabled(False)
            self.gallery_list.setEnabled(False)
            self.drive_drop_area.setAcceptDrops(False)
            self.drive_progress_label.setText("Menyiapkan antrean upload…")
            QTimer.singleShot(0, self._process_drive_add_batch)

    def _process_drive_add_batch(self) -> None:
        added_this_batch = 0
        self.drive_table.setUpdatesEnabled(False)
        try:
            for _ in range(50):
                if not self._drive_add_queue:
                    break
                path = self._drive_add_queue.popleft()
                if not path.is_file() or path.suffix.lower() not in {".jpg", ".jpeg"}:
                    continue
                resolved = path.resolve()
                if resolved in self._drive_known_paths:
                    continue
                self._drive_known_paths.add(resolved)
                row = self.drive_table.rowCount()
                self.drive_table.insertRow(row)
                self._drive_rows_by_path[resolved] = row
                name = QTableWidgetItem(path.name)
                name.setData(Qt.ItemDataRole.UserRole, str(path))
                name.setToolTip(str(path))
                self.drive_table.setItem(row, 0, name)
                previous_size = self._drive_file_sizes.get(resolved)
                try:
                    file_size = path.stat().st_size
                    size = format_size(file_size)
                except OSError:
                    file_size = previous_size if previous_size is not None else 0
                    size = "Tidak tersedia"
                if previous_size is None:
                    self._drive_total_queued_bytes += file_size
                else:
                    self._drive_total_queued_bytes += file_size - previous_size
                self._drive_file_sizes[resolved] = file_size
                self.drive_table.setItem(row, 1, QTableWidgetItem(size))
                self.drive_table.setItem(row, 2, QTableWidgetItem("—"))
                self.drive_table.setItem(row, 3, QTableWidgetItem("Menunggu"))
                added_this_batch += 1
        finally:
            self.drive_table.setUpdatesEnabled(True)

        self._update_drive_size_label()
        self._drive_add_count += added_this_batch
        if self._drive_add_queue:
            self.drive_progress_label.setText(
                f"Menyiapkan antrean upload… {self._drive_add_count} file ditambahkan"
            )
            QTimer.singleShot(0, self._process_drive_add_batch)
            return

        self._drive_add_timer_active = False
        if self.telegram_worker is None:
            for button in (
                self.drive_choose_button,
                self.drive_folder_button,
                self.drive_upload_button,
                self.drive_retry_button,
                self.drive_refresh_button,
                self.auto_backup_checkbox,
                self.auto_backup_folder_button,
                self.auto_backup_scan_button,
                self.library_preview_button,
                self.library_download_button,
                self.library_refresh_button,
                self.gallery_refresh_button,
                self.gallery_previous_button,
                self.gallery_next_button,
            ):
                button.setEnabled(True)
            self.library_search_input.setEnabled(True)
            self.gallery_search_input.setEnabled(True)
            self.gallery_list.setEnabled(True)
            self.drive_drop_area.setAcceptDrops(True)
            self._update_auto_backup_controls()
        if self._drive_add_count:
            self.drive_progress_label.setText(
                f"{self._drive_add_count} file ditambahkan ke antrean."
            )
        else:
            self.drive_progress_label.setText("Pilih file JPG/JPEG yang valid.")
        callback = self._drive_add_finished_callback
        self._drive_add_finished_callback = None
        if callback is not None:
            callback()

    def _choose_drive_files(self) -> None:
        selected, _ = QFileDialog.getOpenFileNames(
            self,
            "Pilih file JPG / JPEG",
            str(Path.home()),
            "Gambar JPEG (*.jpg *.jpeg *.JPG *.JPEG)",
        )
        self._add_drive_files([Path(path) for path in selected])

    def _choose_drive_folder(self) -> None:
        selected = QFileDialog.getExistingDirectory(
            self, "Pilih folder gambar JPG", str(Path.home())
        )
        if selected:
            folder = Path(selected)
            self._add_drive_files(folder.iterdir())

    def _upload_drive_queue(self) -> None:
        queued: list[Path] = []
        for row in range(self.drive_table.rowCount()):
            name_item = self.drive_table.item(row, 0)
            path_text = name_item.data(Qt.ItemDataRole.UserRole)
            status = self.drive_table.item(row, 3).text()
            if path_text and status == "Menunggu":
                queued.append(Path(path_text))
        if not queued:
            self.drive_progress_label.setText("Tidak ada file yang menunggu upload.")
            return
        self._start_drive_upload(queued)

    def _retry_failed_uploads(self) -> None:
        failed: list[Path] = []
        for row in range(self.drive_table.rowCount()):
            name_item = self.drive_table.item(row, 0)
            path_text = name_item.data(Qt.ItemDataRole.UserRole)
            status = self.drive_table.item(row, 3).text()
            if path_text and (status.startswith("Gagal") or status == "Dibatalkan"):
                failed.append(Path(path_text))
        if not failed:
            self.drive_progress_label.setText("Tidak ada upload gagal untuk dicoba ulang.")
            return
        self._start_drive_upload(failed, activity_action="retry")

    def _start_drive_upload(
        self,
        paths: list[Path],
        converter_rows: dict[str, int] | None = None,
        activity_action: str = "upload",
    ) -> bool:
        if self.telegram_worker is not None:
            return False
        if not session_path().exists():
            QMessageBox.warning(
                self, "Telegram belum terhubung", "Hubungkan akun Telegram terlebih dahulu."
            )
            if converter_rows:
                for row in converter_rows.values():
                    self.table.item(row, 5).setText("Converted, upload failed")
                    self.table.item(row, 5).setToolTip("Akun Telegram belum terhubung.")
            return False
        try:
            channel = load_drive_channel()
        except (OSError, ValueError) as error:
            QMessageBox.warning(self, "Channel Telegram Drive tidak valid", str(error))
            if converter_rows:
                for row in converter_rows.values():
                    self.table.item(row, 5).setText("Converted, upload failed")
                    self.table.item(row, 5).setToolTip(str(error))
            return False
        if channel is None:
            QMessageBox.warning(
                self,
                "Channel belum dibuat",
                "Tekan Set Up Private Channel sebelum mengunggah file.",
            )
            if converter_rows:
                for row in converter_rows.values():
                    self.table.item(row, 5).setText("Converted, upload failed")
                    self.table.item(row, 5).setToolTip("Channel privat belum dibuat.")
            return False
        unique_paths = list(dict.fromkeys(path.resolve() for path in paths))
        if not unique_paths:
            return False
        missing_paths = [
            path for path in unique_paths if path not in self._drive_known_paths
        ]
        if missing_paths:
            self._drive_add_finished_callback = lambda: self._start_drive_upload(
                unique_paths, converter_rows, activity_action
            )
            self._add_drive_files(missing_paths)
            return True
        self._upload_results = {"success": 0, "failed": 0, "skipped": 0}
        self._active_upload_action = activity_action
        self._auto_upload_rows = converter_rows or {}
        self._drive_inflight_path = None
        self._drive_inflight_bytes = 0
        self.drive_progress_bar.setValue(0)
        self.drive_progress_label.setText(f"Mengunggah 0/{len(unique_paths)}")
        self._update_drive_size_label()
        for path in unique_paths:
            row = self._find_drive_row(path)
            if row < 0:
                self._add_drive_files([path])
                row = self._find_drive_row(path)
            if row >= 0:
                self.drive_table.item(row, 3).setText("Mengunggah 0%")
        worker = TelegramWorker("upload", unique_paths)
        self._attach_telegram_worker(worker)
        worker.start()
        return True

    def _reset_drive_channel(self) -> None:
        answer = QMessageBox.question(
            self,
            "Reset Channel",
            "Hapus tautan channel dari aplikasi? Channel Telegram yang sudah ada "
            "tidak akan dihapus.",
        )
        if answer != QMessageBox.StandardButton.Yes:
            return
        try:
            remove_drive_channel()
        except (OSError, ValueError) as error:
            QMessageBox.warning(self, "Channel tidak dapat direset", str(error))
            return
        self._on_drive_channel_changed("")
        self.drive_progress_label.setText(
            "Tautan channel dihapus. Channel Telegram yang lama tetap ada."
        )

    def _find_drive_row(self, path: Path) -> int:
        return self._drive_rows_by_path.get(path.resolve(), -1)

    def _on_upload_progress(
        self, path_text: str, sent: int, total: int, percent: int
    ) -> None:
        path = Path(path_text)
        resolved = path.resolve()
        previous_size = self._drive_file_sizes.get(resolved)
        if previous_size is None:
            self._drive_file_sizes[resolved] = total
            self._drive_total_queued_bytes += total
        elif previous_size != total:
            self._drive_file_sizes[resolved] = total
            self._drive_total_queued_bytes += total - previous_size
        self._drive_inflight_path = resolved
        self._drive_inflight_bytes = sent
        row = self._find_drive_row(path)
        if row >= 0:
            self.drive_table.item(row, 3).setText(f"Mengunggah {percent}%")
        self.drive_progress_bar.setValue(percent)
        self.drive_progress_label.setText(f"Mengunggah {path.name} — {percent}%")
        self._update_drive_size_label()

    def _on_upload_file_finished(
        self, path_text: str, succeeded: bool, details: str
    ) -> None:
        path = Path(path_text)
        row = self._find_drive_row(path)
        if row >= 0:
            self.drive_table.item(row, 3).setText(
                "Berhasil diunggah" if succeeded else f"Gagal — {details}"
            )
        if succeeded:
            self._upload_results["success"] += 1
            resolved_path = path.resolve()
            if resolved_path not in self._drive_uploaded_paths:
                self._drive_uploaded_paths.add(resolved_path)
                uploaded_size = self._drive_file_sizes.get(resolved_path, 0)
                self._drive_uploaded_bytes += uploaded_size
                if self._library_loaded:
                    self._dashboard_upload_delta.append((path.name, uploaded_size))
        else:
            self._upload_results["failed"] += 1
        if self._drive_inflight_path == path.resolve():
            self._drive_inflight_path = None
            self._drive_inflight_bytes = 0
        self._update_drive_size_label()
        self._record_activity(
            self._active_upload_action,
            path.name,
            self._drive_file_sizes.get(path.resolve(), 0) if succeeded else 0,
            "success" if succeeded else (
                "cancelled" if details == "Dibatalkan" else "failed"
            ),
            details,
        )
        converter_row = self._auto_upload_rows.get(str(path.resolve()))
        if converter_row is not None and converter_row < self.table.rowCount():
            status = self.table.item(converter_row, 5)
            status.setText("Converted & Uploaded" if succeeded else "Converted, upload failed")
            status.setToolTip(details)

    def _on_upload_file_skipped(self, path_text: str, details: str) -> None:
        path = Path(path_text)
        row = self._find_drive_row(path)
        if row >= 0:
            self.drive_table.item(row, 3).setText(
                "Dilewati — sudah ada di Telegram"
            )
        self._upload_results["skipped"] += 1
        self._record_activity(
            self._active_upload_action, path.name, 0, "skipped", details
        )
        converter_row = self._auto_upload_rows.get(str(path.resolve()))
        if converter_row is not None and converter_row < self.table.rowCount():
            status = self.table.item(converter_row, 5)
            status.setText("Converted, upload skipped")
            status.setToolTip(details)

    def _update_drive_size_label(self) -> None:
        uploaded_bytes = self._drive_uploaded_bytes + self._drive_inflight_bytes
        self.drive_size_label.setText(
            f"Total antrean: {format_size(self._drive_total_queued_bytes)}"
            f"  |  Sudah diunggah: {format_size(uploaded_bytes)}"
        )

    def _show_saved_files(self, files: list[dict[str, object]]) -> None:
        self._library_files = files
        self._library_loaded = True
        self._dashboard_upload_delta.clear()
        self._library_page = 0
        image_extensions = {".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp"}
        self._gallery_files = [
            file
            for file in files
            if str(file.get("mime_type", "")).startswith("image/")
            or Path(str(file["name"])).suffix.lower() in image_extensions
        ]
        self._gallery_page = 0
        self._render_library_page()
        self._render_thumbnail_gallery()
        self._refresh_dashboard()
        queued: list[tuple[str, str, str, str, str]] = []
        for row in range(self.drive_table.rowCount()):
            name_item = self.drive_table.item(row, 0)
            path_text = name_item.data(Qt.ItemDataRole.UserRole)
            status = self.drive_table.item(row, 3).text()
            if path_text and (
                status == "Menunggu"
                or status.startswith("Gagal")
                or status == "Dibatalkan"
            ):
                queued.append(
                    (
                        name_item.text(),
                        self.drive_table.item(row, 1).text(),
                        self.drive_table.item(row, 2).text(),
                        status,
                        str(path_text),
                    )
                )
        self.drive_table.setRowCount(0)
        self._drive_known_paths.clear()
        self._drive_rows_by_path.clear()
        for file in files[:300]:
            row = self.drive_table.rowCount()
            self.drive_table.insertRow(row)
            self.drive_table.setItem(row, 0, QTableWidgetItem(str(file["name"])))
            self.drive_table.setItem(row, 1, QTableWidgetItem(format_size(int(file["size"]))))
            self.drive_table.setItem(row, 2, QTableWidgetItem(str(file["date"])))
            self.drive_table.setItem(row, 3, QTableWidgetItem("Di channel privat"))
        for name, size, date, status, path_text in queued:
            row = self.drive_table.rowCount()
            self.drive_table.insertRow(row)
            name_item = QTableWidgetItem(name)
            name_item.setData(Qt.ItemDataRole.UserRole, path_text)
            self.drive_table.setItem(row, 0, name_item)
            resolved_path = Path(path_text).resolve()
            self._drive_known_paths.add(resolved_path)
            self._drive_rows_by_path[resolved_path] = row
            self.drive_table.setItem(row, 1, QTableWidgetItem(size))
            self.drive_table.setItem(row, 2, QTableWidgetItem(date))
            self.drive_table.setItem(row, 3, QTableWidgetItem(status))

    def _cancel_upload(self) -> None:
        if self.telegram_worker is not None:
            self.telegram_worker.cancel()
            self.drive_progress_label.setText("Membatalkan upload…")

    def _open_telegram(self) -> None:
        if not QDesktopServices.openUrl(QUrl("https://web.telegram.org/")):
            QMessageBox.warning(self, "Tidak dapat membuka Telegram", "Browser gagal dibuka.")

    def _choose_files(self) -> None:
        selected, _ = QFileDialog.getOpenFileNames(
            self,
            "Pilih file HEIC / HEIF",
            str(Path.home()),
            "Gambar HEIC/HEIF (*.heic *.HEIC *.heif *.HEIF)",
        )
        self._add_files([Path(path) for path in selected])

    def _choose_output_folder(self) -> None:
        selected = QFileDialog.getExistingDirectory(
            self, "Pilih folder output", str(self.output_dir)
        )
        if selected:
            self.output_dir = Path(selected)
            self._update_output_label()

    def _update_output_label(self) -> None:
        self.output_label.setText(f"Output: {self.output_dir}")
        self.output_label.setToolTip(str(self.output_dir))

    def _add_files(self, paths: list[Path]) -> None:
        if self.worker is not None:
            return
        known_paths = {
            Path(self.table.item(row, 0).data(Qt.ItemDataRole.UserRole)).resolve()
            for row in range(self.table.rowCount())
        }
        added = 0
        for path in paths:
            if not path.is_file() or path.suffix.lower() not in SUPPORTED_EXTENSIONS:
                continue
            resolved_path = path.resolve()
            if resolved_path in known_paths:
                continue
            known_paths.add(resolved_path)
            row = self.table.rowCount()
            self.table.insertRow(row)
            name_item = QTableWidgetItem(path.name)
            name_item.setData(Qt.ItemDataRole.UserRole, str(path))
            name_item.setToolTip(str(path))
            self.table.setItem(row, 0, name_item)
            try:
                original_size = path.stat().st_size
                original_text = format_size(original_size)
            except OSError:
                original_size = 0
                original_text = "Tidak tersedia"
            self.table.setItem(row, 1, QTableWidgetItem(original_text))
            self.table.setItem(row, 2, QTableWidgetItem("—"))
            self.table.setItem(row, 3, QTableWidgetItem("—"))
            self.table.setItem(row, 4, QTableWidgetItem("—"))
            status = QTableWidgetItem("Menunggu")
            status.setData(Qt.ItemDataRole.UserRole, original_size)
            self.table.setItem(row, 5, status)
            added += 1
        if added:
            self.progress_label.setText(f"{self.table.rowCount()} file dalam daftar")
        elif paths:
            self.progress_label.setText("Tidak ada file HEIC/HEIF baru yang valid.")

    def _start_conversion(self) -> None:
        if (
            self.worker is not None
            or self.telegram_worker is not None
            or self.table.rowCount() == 0
        ):
            return
        self._auto_upload_requested = self.convert_upload_checkbox.isChecked()
        if self._auto_upload_requested:
            try:
                get_api_credentials()
                if not session_path().exists():
                    raise ValueError("Hubungkan akun Telegram terlebih dahulu.")
                if load_drive_channel() is None:
                    raise ValueError("Buat channel privat Telegram Drive terlebih dahulu.")
            except (OSError, ValueError) as error:
                QMessageBox.warning(self, "Telegram belum siap", str(error))
                return
        sources = [
            Path(self.table.item(row, 0).data(Qt.ItemDataRole.UserRole))
            for row in range(self.table.rowCount())
        ]
        try:
            self.output_dir.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            QMessageBox.critical(
                self, "Folder output tidak dapat dibuat", str(error)
            )
            return
        self.progress_bar.setRange(0, len(sources))
        self.progress_bar.setValue(0)
        self.progress_label.setText(f"Memproses 0/{len(sources)}")
        self._set_conversion_controls_enabled(False)
        for row in range(self.table.rowCount()):
            self.table.item(row, 2).setText("—")
            self.table.item(row, 3).setText("—")
            self.table.item(row, 4).setText("—")
            status = self.table.item(row, 5)
            status.setText("Memproses…")
            status.setToolTip("")
        self.success_label.setText("Berhasil: 0")

        self.worker = ConversionWorker(sources, self.output_dir)
        self.worker.file_finished.connect(self._on_file_finished)
        self.worker.progress_changed.connect(self._on_progress)
        self.worker.conversion_finished.connect(self._on_conversion_finished)
        self.worker.finished.connect(self._release_worker)
        self.worker.start()

    def _on_file_finished(
        self,
        index: int,
        succeeded: bool,
        output_path: str,
        input_size: int,
        output_size: int,
        details: str,
    ) -> None:
        self.table.item(index, 1).setText(format_size(input_size))
        if succeeded:
            self.table.item(index, 2).setText(format_size(output_size))
            self.table.item(index, 3).setText(format_size_change(input_size, output_size))
            self.table.item(index, 4).setText(details)
            status = self.table.item(index, 5)
            status.setText("Berhasil")
            status.setToolTip(output_path)
        else:
            status = self.table.item(index, 5)
            status.setText(f"Gagal — {details}")
            status.setToolTip(details)
        source_path = Path(
            self.table.item(index, 0).data(Qt.ItemDataRole.UserRole)
        )
        self._record_activity(
            "conversion",
            source_path.name,
            output_size if succeeded else input_size,
            "success" if succeeded else "failed",
            output_path if succeeded else details,
        )

    def _on_progress(self, completed: int, total: int) -> None:
        self.progress_bar.setValue(completed)
        self.progress_label.setText(f"Memproses {completed}/{total}")

    def _on_conversion_finished(self, successful_count: int) -> None:
        total = self.table.rowCount()
        self.success_label.setText(f"Berhasil: {successful_count}/{total}")
        self.progress_label.setText(
            f"Selesai — {successful_count} berhasil, {total - successful_count} gagal."
        )
        if self._auto_upload_requested and successful_count:
            self._pending_auto_uploads = []
            for row in range(self.table.rowCount()):
                status = self.table.item(row, 5)
                if status.text() == "Berhasil":
                    output_path = Path(status.toolTip())
                    self._pending_auto_uploads.append((output_path, row))
            self.progress_label.setText("Konversi selesai; menyiapkan upload Telegram…")
            return
        self._auto_upload_requested = False
        self._set_conversion_controls_enabled(True)

    def _release_worker(self) -> None:
        self.worker = None
        if self._pending_auto_uploads:
            pending = self._pending_auto_uploads
            self._pending_auto_uploads = []
            row_map = {str(path.resolve()): row for path, row in pending}
            paths = [path for path, _ in pending]
            if self._start_drive_upload(paths, row_map):
                self.progress_label.setText("Mengunggah hasil JPG ke Telegram…")
                return
        self._auto_upload_requested = False
        self._set_conversion_controls_enabled(True)

    def _set_conversion_controls_enabled(self, enabled: bool) -> None:
        for button in (
            self.convert_button,
            self.add_button,
            self.output_button,
            self.clear_button,
        ):
            button.setEnabled(enabled)
        self.convert_upload_checkbox.setEnabled(enabled)
        self.drop_area.setAcceptDrops(enabled)

    def closeEvent(self, event: QCloseEvent) -> None:
        if self.worker is not None or self.telegram_worker is not None:
            QMessageBox.information(
                self,
                "Proses sedang berjalan",
                "Tunggu sampai proses selesai. Upload yang berjalan dapat dibatalkan "
                "menggunakan tombol Cancel Upload.",
            )
            event.ignore()
            return
        event.accept()

    def _clear_list(self) -> None:
        if self.worker is not None:
            return
        self.table.setRowCount(0)
        self.progress_bar.setRange(0, 1)
        self.progress_bar.setValue(0)
        self.progress_label.setText("Siap")
        self.success_label.setText("Berhasil: 0")

    def _open_output_folder(self) -> None:
        try:
            self.output_dir.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            QMessageBox.warning(
                self, "Folder output tidak dapat dibuat", str(error)
            )
            return
        if not QDesktopServices.openUrl(QUrl.fromLocalFile(str(self.output_dir))):
            QMessageBox.warning(
                self,
                "Tidak dapat membuka folder",
                f"Folder output tidak dapat dibuka:\n{self.output_dir}",
            )
