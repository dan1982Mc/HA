#!/usr/bin/env python3
"""Append and maintain a dedicated rolling 365-day household electricity CSV."""

from __future__ import annotations

import csv
import json
import os
import sys
import tempfile
from datetime import datetime, time, timedelta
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



def summarise_archive(path: Path = CSV_PATH) -> dict[str, object]:
    """Return daily averages for top-level periods and daytime sub-periods.

    Only complete days are included. Each period must have at least 98% of
    its expected duration recorded in quality='ok' intervals. This excludes
    partial days and days affected by meter resets or missing samples.
    """
    result: dict[str, object] = {
        "complete_days": 0,
        "daytime_kwh_per_day": None,
        "evening_kwh_per_day": None,
        "overnight_kwh_per_day": None,
        "morning_kwh_per_day": None,
        "solar_window_kwh_per_day": None,
        "late_afternoon_kwh_per_day": None,
        "morning_share_total_day_percent": None,
        "solar_window_share_total_day_percent": None,
        "late_afternoon_share_total_day_percent": None,
        "total_kwh_per_day": None,
        "daytime_share_percent": None,
        "evening_share_percent": None,
        "overnight_share_percent": None,
        "first_date": None,
        "last_date": None,
        "daily_profile": [],
    }
    if not path.exists() or path.stat().st_size == 0:
        return result

    expected_minutes = {
        "daytime": 10 * 60,       # 08:00–18:00
        "morning": 2 * 60,        # 08:00–10:00
        "solar_window": 6 * 60,   # 10:00–16:00
        "late_afternoon": 2 * 60, # 16:00–18:00
        "evening": 3 * 60,        # 18:00–21:00
        "overnight": 11 * 60,     # 21:00–08:00
    }
    daily: dict[object, dict[str, dict[str, float]]] = {}
    first_observed_date = None
    last_observed_date = None

    with path.open("r", encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames != FIELDNAMES:
            raise ValueError("Archive header does not match the expected schema")

        for row in reader:
            try:
                start = parse_datetime(row["interval_start"])
                end = parse_datetime(row["interval_end"])
            except (TypeError, ValueError, KeyError):
                continue

            local_start = start.astimezone()
            sample_date = local_start.date()
            first_observed_date = (
                sample_date if first_observed_date is None
                else min(first_observed_date, sample_date)
            )
            last_observed_date = (
                sample_date if last_observed_date is None
                else max(last_observed_date, sample_date)
            )

            if row.get("quality") != "ok":
                continue
            try:
                consumption = float(row["consumption_kwh"])
                duration_minutes = (end - start).total_seconds() / 60
            except (TypeError, ValueError, KeyError):
                continue

            if duration_minutes <= 0 or duration_minutes > 20 or consumption < 0:
                continue

            clock = local_start.time().replace(tzinfo=None)

            if time(8, 0) <= clock < time(10, 0):
                period_date = local_start.date()
                period_names = ("daytime", "morning")
            elif time(10, 0) <= clock < time(16, 0):
                period_date = local_start.date()
                period_names = ("daytime", "solar_window")
            elif time(16, 0) <= clock < time(18, 0):
                period_date = local_start.date()
                period_names = ("daytime", "late_afternoon")
            elif time(18, 0) <= clock < time(21, 0):
                period_date = local_start.date()
                period_names = ("evening",)
            elif clock >= time(21, 0):
                period_date = local_start.date() + timedelta(days=1)
                period_names = ("overnight",)
            else:
                period_date = local_start.date()
                period_names = ("overnight",)

            day = daily.setdefault(
                period_date,
                {
                    name: {"kwh": 0.0, "minutes": 0.0}
                    for name in expected_minutes
                },
            )
            for period in period_names:
                day[period]["kwh"] += consumption
                day[period]["minutes"] += duration_minutes

    # Consider every calendar date between the first and last archive samples.
    # This ensures an entirely missing day is not silently left out of the average.
    complete_dates = []
    if first_observed_date is not None and last_observed_date is not None:
        candidate_date = first_observed_date + timedelta(days=1)
        while candidate_date < last_observed_date:
            periods = daily.get(candidate_date, {})
            if periods and all(
                periods.get(name, {}).get("minutes", 0.0) >= expected * 0.98
                for name, expected in expected_minutes.items()
            ):
                complete_dates.append(candidate_date)
            candidate_date += timedelta(days=1)

    if not complete_dates:
        return result

    averages = {
        name: sum(daily[date][name]["kwh"] for date in complete_dates) / len(complete_dates)
        for name in expected_minutes
    }

    # Keep the latest 30 complete daily profiles for the dashboard's stacked chart.
    # Overnight usage is assigned to the date on which the overnight period ends.
    daily_profile = []
    for date in complete_dates[-30:]:
        periods = daily[date]
        daytime = periods["daytime"]["kwh"]
        evening = periods["evening"]["kwh"]
        overnight = periods["overnight"]["kwh"]
        daily_profile.append(
            {
                "date": date.isoformat(),
                "daytime_kwh": round(daytime, 3),
                "evening_kwh": round(evening, 3),
                "overnight_kwh": round(overnight, 3),
                "total_kwh": round(daytime + evening + overnight, 3),
            }
        )

    # Count the three top-level periods only; daytime sub-periods are
    # a breakdown of daytime and must not be added again to the daily total.
    total_average = averages["daytime"] + averages["evening"] + averages["overnight"]

    result.update(
        {
            "complete_days": len(complete_dates),
            "daytime_kwh_per_day": round(averages["daytime"], 3),
            "evening_kwh_per_day": round(averages["evening"], 3),
            "overnight_kwh_per_day": round(averages["overnight"], 3),
            "morning_kwh_per_day": round(averages["morning"], 3),
            "solar_window_kwh_per_day": round(averages["solar_window"], 3),
            "late_afternoon_kwh_per_day": round(averages["late_afternoon"], 3),
            "morning_share_total_day_percent": round(averages["morning"] / total_average * 100, 1)
            if total_average > 0 else 0.0,
            "solar_window_share_total_day_percent": round(averages["solar_window"] / total_average * 100, 1)
            if total_average > 0 else 0.0,
            "late_afternoon_share_total_day_percent": round(averages["late_afternoon"] / total_average * 100, 1)
            if total_average > 0 else 0.0,
            "total_kwh_per_day": round(total_average, 3),
            "daytime_share_percent": round(averages["daytime"] / total_average * 100, 1)
            if total_average > 0 else 0.0,
            "evening_share_percent": round(averages["evening"] / total_average * 100, 1)
            if total_average > 0 else 0.0,
            "overnight_share_percent": round(averages["overnight"] / total_average * 100, 1)
            if total_average > 0 else 0.0,
            "first_date": complete_dates[0].isoformat(),
            "last_date": complete_dates[-1].isoformat(),
            "daily_profile": daily_profile,
        }
    )
    return result

def main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[1] == "prune":
        prune_old_rows()
        return 0
    if len(argv) == 2 and argv[1] == "summary":
        print(json.dumps(summarise_archive(), separators=(",", ":"), allow_nan=False))
        return 0
    if len(argv) == 6 and argv[1] == "append":
        append_row(argv[2], argv[3], argv[4], argv[5])
        return 0
    print(
        "Usage: solar_energy_logger.py append CURRENT_KWH PREVIOUS_KWH START_ISO END_ISO\n"
        "       solar_energy_logger.py prune\n"
        "       solar_energy_logger.py summary",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv))
    except Exception as error:  # Fail non-zero so Home Assistant does not advance its snapshot.
        print(f"Solar electricity logger error: {error}", file=sys.stderr)
        raise SystemExit(1)
