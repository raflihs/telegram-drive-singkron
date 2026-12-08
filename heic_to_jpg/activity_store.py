"""Persistent local activity history and dashboard statistics."""

import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Any

from .telegram_client import data_directory


def _database_path() -> Path:
    return data_directory() / "activity.sqlite3"


def initialize_activity_store() -> None:
    with sqlite3.connect(_database_path()) as connection:
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS activity (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                occurred_at TEXT NOT NULL,
                action TEXT NOT NULL,
                filename TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                status TEXT NOT NULL,
                details TEXT NOT NULL
            )
            """
        )


def record_activity(
    action: str,
    filename: str,
    size_bytes: int,
    status: str,
    details: str = "",
) -> None:
    with sqlite3.connect(_database_path()) as connection:
        connection.execute(
            """
            INSERT INTO activity
                (occurred_at, action, filename, size_bytes, status, details)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                datetime.now().astimezone().isoformat(timespec="seconds"),
                action,
                filename,
                max(0, size_bytes),
                status,
                details,
            ),
        )


def get_activity_page(
    page: int, page_size: int, query: str = ""
) -> tuple[list[dict[str, Any]], int]:
    search = f"%{query.strip()}%"
    condition = (
        "WHERE filename LIKE ? OR action LIKE ? OR status LIKE ? OR details LIKE ?"
        if query.strip()
        else ""
    )
    parameters: tuple[Any, ...] = (search, search, search, search) if query.strip() else ()
    with sqlite3.connect(_database_path()) as connection:
        connection.row_factory = sqlite3.Row
        count = connection.execute(
            f"SELECT COUNT(*) FROM activity {condition}", parameters
        ).fetchone()[0]
        rows = connection.execute(
            f"""
            SELECT occurred_at, action, filename, size_bytes, status, details
            FROM activity {condition}
            ORDER BY id DESC
            LIMIT ? OFFSET ?
            """,
            (*parameters, page_size, page * page_size),
        ).fetchall()
    return [dict(row) for row in rows], int(count)


def get_statistics() -> dict[str, int]:
    with sqlite3.connect(_database_path()) as connection:
        row = connection.execute(
            """
            SELECT
                COUNT(DISTINCT CASE
                    WHEN action IN ('upload', 'retry', 'auto_backup')
                        AND status = 'success'
                    THEN filename END),
                SUM(CASE
                    WHEN action IN ('upload', 'retry', 'auto_backup')
                        AND status = 'success'
                    THEN 1 ELSE 0 END),
                SUM(CASE
                    WHEN action IN ('upload', 'retry', 'auto_backup')
                        AND status = 'success'
                    THEN size_bytes ELSE 0 END),
                SUM(CASE
                    WHEN action = 'conversion' AND status = 'success'
                    THEN 1 ELSE 0 END)
            FROM activity
            """
        ).fetchone()
    return {
        "files": int(row[0] or 0),
        "uploads": int(row[1] or 0),
        "uploaded_bytes": int(row[2] or 0),
        "conversions": int(row[3] or 0),
    }
