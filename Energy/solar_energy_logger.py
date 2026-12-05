#!/usr/bin/env python3
"""Append and maintain a dedicated rolling 365-day household electricity CSV."""

from __future__ import annotations

import csv
import os
import sys
import tempfile
from datetime import datetime, timedelta
from pathlib import Path

ARCHIVE_DIR = Path("/config/solar_energy")
CSV_PATH = ARCHIVE_DIR / "electricity_15min.csv"
RETENTION_DAYS = 365
FIELDNAMES = [
    "interval_start",
    "interval_end",
    "duration_minutes",
    "consumption_kwh",
    "average_power_w",
    "meter_start_kwh",
    "meter_end_kwh",
    "quality",
]


def parse_datetime(value: str) -> datetime:
    """Parse ISO/local Home Assistant timestamps and return local aware time."""
    parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.astimezone()
    return parsed.astimezone()


def append_row(current_text: str, previous_text: str, start_text: str, end_text: str) -> None:
    current = float(current_text)
    previous = float(previous_text)
    if current < 0 or previous < 0:
        raise ValueError("Meter readings must be non-negative")

    start = parse_datetime(start_text)
    end = parse_datetime(end_text)
    duration_seconds = (end - start).total_seconds()
    if duration_seconds < 60:
        raise ValueError(f"Refusing an interval shorter than 60 seconds: {duration_seconds}")

    delta = current - previous
    if delta < -0.001:
        consumption = ""
        average_power = ""
        quality = "meter_reset"
    else:
        consumption_value = max(delta, 0.0)
        consumption = f"{consumption_value:.4f}"
        average_power = f"{(consumption_value * 3_600_000 / duration_seconds):.1f}"
        if duration_seconds > 24 * 60 * 60:
            quality = "long_gap"
        elif duration_seconds > 20 * 60:
            quality = "gap"
        else:
            quality = "ok"

    ARCHIVE_DIR.mkdir(parents=True, exist_ok=True)
    needs_header = not CSV_PATH.exists() or CSV_PATH.stat().st_size == 0
    row = {
        "interval_start": start.isoformat(timespec="seconds"),
        "interval_end": end.isoformat(timespec="seconds"),
        "duration_minutes": f"{duration_seconds / 60:.1f}",
        "consumption_kwh": consumption,
        "average_power_w": average_power,
        "meter_start_kwh": f"{previous:.3f}",
        "meter_end_kwh": f"{current:.3f}",
        "quality": quality,
    }

    with CSV_PATH.open("a", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=FIELDNAMES)
        if needs_header:
            writer.writeheader()
        writer.writerow(row)
        handle.flush()
        os.fsync(handle.fileno())

    print(
        f"Appended {quality} interval: {row['duration_minutes']} min, "
        f"{consumption or 'excluded'} kWh"
    )


def prune_old_rows() -> None:
    if not CSV_PATH.exists() or CSV_PATH.stat().st_size == 0:
        print("Archive does not exist yet; nothing to prune")
        return

    cutoff = datetime.now().astimezone() - timedelta(days=RETENTION_DAYS)
    kept_rows = []
    removed = 0

    with CSV_PATH.open("r", encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames != FIELDNAMES:
            raise ValueError("Archive header does not match the expected schema")
        for row in reader:
            try:
                sample_end = parse_datetime(row["interval_end"])
            except (TypeError, ValueError, KeyError):
                # Preserve malformed rows for manual inspection rather than deleting data.
                kept_rows.append(row)
                continue
            if sample_end >= cutoff:
                kept_rows.append(row)
            else:
                removed += 1

    ARCHIVE_DIR.mkdir(parents=True, exist_ok=True)
    temp_name = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="",
            dir=ARCHIVE_DIR,
            prefix="electricity_15min_",
            suffix=".tmp",
            delete=False,
        ) as handle:
            temp_name = handle.name
            writer = csv.DictWriter(handle, fieldnames=FIELDNAMES)
            writer.writeheader()
            writer.writerows(kept_rows)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_name, CSV_PATH)
    finally:
        if temp_name and os.path.exists(temp_name):
            os.unlink(temp_name)

    print(f"Pruned {removed} rows older than {RETENTION_DAYS} days; retained {len(kept_rows)}")


def main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[1] == "prune":
        prune_old_rows()
        return 0
    if len(argv) == 6 and argv[1] == "append":
        append_row(argv[2], argv[3], argv[4], argv[5])
        return 0
    print(
        "Usage: solar_energy_logger.py append CURRENT_KWH PREVIOUS_KWH START_ISO END_ISO\n"
        "       solar_energy_logger.py prune",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv))
    except Exception as error:  # Fail non-zero so Home Assistant does not advance its snapshot.
        print(f"Solar electricity logger error: {error}", file=sys.stderr)
        raise SystemExit(1)
