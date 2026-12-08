import sys

from PySide6.QtWidgets import QApplication

from heic_to_jpg.ui import MainWindow


def main() -> int:
    app = QApplication(sys.argv)
    app.setApplicationName("HEIC to JPG Converter")
    app.setOrganizationName("HEIC to JPG Converter")
    window = MainWindow()
    window.show()
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())
