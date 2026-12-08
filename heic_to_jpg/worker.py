from pathlib import Path

from PySide6.QtCore import QThread, Signal

from .converter import convert_heic_to_jpg, describe_error


class ConversionWorker(QThread):
    file_finished = Signal(int, bool, str, int, int, str)
    progress_changed = Signal(int, int)
    conversion_finished = Signal(int)

    def __init__(self, source_paths: list[Path], output_dir: Path) -> None:
        super().__init__()
        self.source_paths = source_paths
        self.output_dir = output_dir

    def run(self) -> None:
        successful_count = 0
        total = len(self.source_paths)
        for index, source_path in enumerate(self.source_paths):
            try:
                result = convert_heic_to_jpg(source_path, self.output_dir)
                successful_count += 1
                self.file_finished.emit(
                    index,
                    True,
                    str(result.output_path),
                    result.input_size,
                    result.output_size,
                    f"{result.width} × {result.height}",
                )
            except Exception as error:
                try:
                    input_size = source_path.stat().st_size
                except OSError:
                    input_size = 0
                self.file_finished.emit(
                    index,
                    False,
                    "",
                    input_size,
                    0,
                    describe_error(error),
                )
            self.progress_changed.emit(index + 1, total)
        self.conversion_finished.emit(successful_count)
