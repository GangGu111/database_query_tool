"""Export service for converting query results into downloadable files.

Supports CSV and JSON export formats with streaming-friendly bytes output.
"""

from __future__ import annotations

import csv
import io
import json
import re
from datetime import datetime, date
from enum import Enum
from typing import Any, Iterable, List, Mapping, Sequence


class ExportFormat(str, Enum):
    """Supported export file formats."""

    CSV = "csv"
    JSON = "json"


# ---------------------------------------------------------------------------
# Public helpers
# ---------------------------------------------------------------------------

def sanitize_filename(name: str, fallback: str = "export") -> str:
    """Sanitize a user-provided file name so it is safe for most OSes."""
    cleaned = re.sub(r"[\\/:*?\"<>|\r\n\t]+", "_", name).strip(" .")
    return cleaned or fallback


def export_query_result(
    columns: Sequence[Mapping[str, Any]],
    rows: Sequence[Mapping[str, Any]],
    fmt: ExportFormat,
) -> tuple[bytes, str, str]:
    """Convert a query result into a file payload.

    Args:
        columns: List of column descriptors (must contain a ``name`` key).
        rows: Iterable of row dictionaries keyed by column name.
        fmt: Target export format.

    Returns:
        A tuple ``(file_bytes, media_type, file_extension)``.
    """
    if fmt == ExportFormat.CSV:
        return (_to_csv(columns, rows), "text/csv; charset=utf-8", "csv")
    if fmt == ExportFormat.JSON:
        return (
            _to_json(columns, rows),
            "application/json; charset=utf-8",
            "json",
        )
    raise ValueError(f"Unsupported export format: {fmt}")


def suggest_filename(sql: str, fmt: ExportFormat) -> str:
    """Best-effort extraction of a table name from a SQL statement."""
    table_match = re.search(
        r"\b(?:from|update|into|table)\s+[`\"]?([\w\.]+)[`\"]?",
        sql or "",
        re.IGNORECASE,
    )
    base = table_match.group(1) if table_match else "query_result"
    base = sanitize_filename(base.replace(".", "_"))
    timestamp = datetime.utcnow().strftime("%Y%m%d_%H%M%S")
    return f"{base}_{timestamp}.{fmt.value}"


# ---------------------------------------------------------------------------
# Internal converters
# ---------------------------------------------------------------------------

def _stringify(value: Any) -> Any:
    """Normalize a value so it can be safely serialized."""
    if value is None:
        return None
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray)):
        try:
            return value.decode("utf-8")
        except UnicodeDecodeError:
            return value.hex()
    if isinstance(value, (list, dict)):
        return json.dumps(value, ensure_ascii=False, default=str)
    if isinstance(value, bool):
        return value
    return value


def _to_csv(
    columns: Sequence[Mapping[str, Any]],
    rows: Sequence[Mapping[str, Any]],
) -> bytes:
    """Serialize rows to CSV bytes (UTF-8 with BOM for Excel compatibility)."""
    column_names: List[str] = [col["name"] for col in columns]

    buffer = io.StringIO()
    # BOM helps Excel recognize UTF-8
    buffer.write("\ufeff")
    writer = csv.DictWriter(
        buffer,
        fieldnames=column_names,
        extrasaction="ignore",
        quoting=csv.QUOTE_MINIMAL,
    )
    writer.writeheader()
    for row in rows:
        writer.writerow({name: _stringify(row.get(name)) for name in column_names})

    return buffer.getvalue().encode("utf-8")


def _to_json(
    columns: Sequence[Mapping[str, Any]],
    rows: Sequence[Mapping[str, Any]],
) -> bytes:
    """Serialize rows to a pretty-printed JSON payload."""
    column_names: List[str] = [col["name"] for col in columns]
    payload: dict[str, Any] = {
        "columns": [col for col in columns],
        "rows": [
            {name: _stringify(row.get(name)) for name in column_names} for row in rows
        ],
        "rowCount": len(rows),
        "exportedAt": datetime.utcnow().isoformat() + "Z",
    }
    return json.dumps(payload, ensure_ascii=False, indent=2, default=str).encode(
        "utf-8"
    )


# ---------------------------------------------------------------------------
# Natural-language trigger
# ---------------------------------------------------------------------------

# Very light-weight keyword classifier used by the AI assistant path.
# The goal is to detect an export intent expressed in natural language
# (e.g. "导出为 CSV", "export to json", "download these results").
_EXPORT_KEYWORDS = re.compile(
    r"(export|download|save|导出|下载|保存)|\b(csv|json)\b",
    re.IGNORECASE,
)


def detect_export_intent(message: str) -> tuple[bool, ExportFormat | None]:
    """Detect whether a user message expresses an export intent.

    Returns:
        ``(True, format)`` when the intent is an export and a format is detected.
        ``(True, None)`` when the intent is export but the format is ambiguous.
        ``(False, None)`` otherwise.
    """
    if not message or not _EXPORT_KEYWORDS.search(message):
        return False, None

    lower = message.lower()
    if "csv" in lower:
        return True, ExportFormat.CSV
    if "json" in lower:
        return True, ExportFormat.JSON
    return True, None