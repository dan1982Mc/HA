#!/usr/bin/env python3
"""Append and maintain a dedicated rolling 400-day household electricity CSV."""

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
RETENTION_DAYS = 400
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




def summarise_battery_scenarios(path: Path = CSV_PATH) -> dict[str, object]:
    """Simulate evening/overnight battery discharge from individual valid intervals.

    Each complete 18:00–08:00 window is evaluated independently with the
    battery assumed to be fully charged at 18:00. This is a load-coverage
    comparison only: it does not model PV production or prove that the
    battery can be recharged from daytime solar surplus.
    """
    result: dict[str, object] = {
        "battery_complete_nights": 0,
        "battery_first_date": None,
        "battery_last_date": None,
        "battery_night_demand_kwh_per_night": None,
        "battery_usable_fraction": 0.90,
        "battery_discharge_efficiency": 0.95,
        "battery_scenarios": [],
    }
    if not path.exists() or path.stat().st_size == 0:
        return result

    intervals: list[tuple[datetime, datetime, float, float]] = []
    with path.open("r", encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames != FIELDNAMES:
            raise ValueError("Archive header does not match the expected schema")

        for row in reader:
            if row.get("quality") != "ok":
                continue
            try:
                start = parse_datetime(row["interval_start"])
                end = parse_datetime(row["interval_end"])
                consumption = float(row["consumption_kwh"])
            except (TypeError, ValueError, KeyError):
                continue

            duration_seconds = (end - start).total_seconds()
            if (
                duration_seconds <= 0
                or duration_seconds > 20 * 60
                or consumption < 0
            ):
                continue
            intervals.append((start, end, consumption, duration_seconds))

    if not intervals:
        return result

    intervals.sort(key=lambda item: item[0])
    first_date = min(item[0].astimezone().date() for item in intervals)
    last_date = max(item[1].astimezone().date() for item in intervals)
    # parse_datetime() normalises every sample to the host's local timezone.
    # Preserve the observed UTC offset for each local date so 13/15-hour DST
    # nights are checked against their actual elapsed duration.
    timezone_by_date = {
        start.astimezone().date(): start.astimezone().tzinfo
        for start, _end, _consumption, _duration in intervals
    }
    complete_nights: list[tuple[str, list[float], float]] = []
    interval_index = 0

    # The date labels the morning on which the 18:00–08:00 window ends.
    # Convert each wall-clock boundary separately so local DST changes are
    # reflected in the actual expected window duration.
    window_date = first_date + timedelta(days=1)
    while window_date <= last_date:
        start_date = window_date - timedelta(days=1)
        start_timezone = timezone_by_date.get(start_date, intervals[0][0].tzinfo)
        end_timezone = timezone_by_date.get(window_date, intervals[-1][0].tzinfo)
        window_start = datetime.combine(
            start_date, time(18, 0), tzinfo=start_timezone
        )
        window_end = datetime.combine(
            window_date, time(8, 0), tzinfo=end_timezone
        )
        expected_seconds = (window_end - window_start).total_seconds()

        covered_seconds = 0.0
        interval_loads: list[float] = []
        while (
            interval_index < len(intervals)
            and intervals[interval_index][1] <= window_start
        ):
            interval_index += 1

        next_interval_index = interval_index
        while (
            next_interval_index < len(intervals)
            and intervals[next_interval_index][0] < window_end
        ):
            start, end, consumption, duration_seconds = intervals[next_interval_index]
            overlap_start = max(start, window_start)
            overlap_end = min(end, window_end)
            overlap_seconds = (overlap_end - overlap_start).total_seconds()
            if overlap_seconds > 0:
                covered_seconds += overlap_seconds
                interval_loads.append(
                    consumption * overlap_seconds / duration_seconds
                )
            next_interval_index += 1
        interval_index = next_interval_index

        if expected_seconds > 0 and covered_seconds >= expected_seconds * 0.98:
            night_demand = sum(interval_loads)
            complete_nights.append(
                (window_date.isoformat(), interval_loads, night_demand)
            )
        window_date += timedelta(days=1)

    # As with the daytime profile, compare a rolling year rather than
    # allowing the 400-day retention buffer to overweight older seasons.
    complete_nights = complete_nights[-365:]
    if not complete_nights:
        return result

    total_night_demand = sum(item[2] for item in complete_nights)
    night_count = len(complete_nights)
    usable_fraction = 0.90
    discharge_efficiency = 0.95
    scenarios = []

    for capacity_kwh in (0.0, 2.5, 5.0, 7.5, 10.0):
        total_delivered = 0.0
        fully_covered_nights = 0

        for _date, interval_loads, night_demand in complete_nights:
            stored_kwh = capacity_kwh * usable_fraction
            delivered_this_night = 0.0

            for interval_kwh in interval_loads:
                available_output = stored_kwh * discharge_efficiency
                delivered = min(interval_kwh, available_output)
                delivered_this_night += delivered
                if discharge_efficiency > 0:
                    stored_kwh = max(
                        0.0, stored_kwh - delivered / discharge_efficiency
                    )

            total_delivered += delivered_this_night
            if delivered_this_night >= night_demand - max(0.01, night_demand * 0.001):
                fully_covered_nights += 1

        coverage_percent = (
            total_delivered / total_night_demand * 100
            if total_night_demand > 0 else 0.0
        )
        scenarios.append(
            {
                "capacity_kwh": capacity_kwh,
                "average_delivered_kwh_per_night": round(
                    total_delivered / night_count, 3
                ),
                "average_night_coverage_percent": round(coverage_percent, 1),
                "average_remaining_grid_kwh_per_night": round(
                    max(total_night_demand - total_delivered, 0) / night_count, 3
                ),
                "fully_covered_nights": fully_covered_nights,
                "fully_covered_nights_percent": round(
                    fully_covered_nights / night_count * 100, 1
                ),
            }
        )

    result.update(
        {
            "battery_complete_nights": night_count,
            "battery_first_date": complete_nights[0][0],
            "battery_last_date": complete_nights[-1][0],
            "battery_night_demand_kwh_per_night": round(
                total_night_demand / night_count, 3
            ),
            "battery_scenarios": scenarios,
        }
    )
    return result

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
        "battery_complete_nights": 0,
        "battery_first_date": None,
        "battery_last_date": None,
        "battery_night_demand_kwh_per_night": None,
        "battery_usable_fraction": 0.90,
        "battery_discharge_efficiency": 0.95,
        "battery_scenarios": [],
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
        result.update(summarise_battery_scenarios(path))
        return result

    # Keep a rolling year of qualifying complete days. The archive retains
    # 400 calendar days so boundary/partial days do not prevent reaching 365.
    complete_dates = complete_dates[-365:]

    averages = {
        name: sum(daily[date][name]["kwh"] for date in complete_dates) / len(complete_dates)
        for name in expected_minutes
    }

    # Daily values for the separate "Daily electricity consumption" dashboard chart.
    # Overnight usage belongs to the date on which the overnight period ends.
    daily_profile = []
    for date in complete_dates:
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
    result.update(summarise_battery_scenarios(path))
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
