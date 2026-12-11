#!/usr/bin/env python3
"""Append and maintain a dedicated rolling 400-day household electricity CSV."""

from __future__ import annotations

import csv
import json
import os
import sys
import tempfile
from datetime import date, datetime, time, timedelta
from math import isfinite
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
    """Summarise complete-day, monthly, weekday/weekend, quality and demand data.

    The raw CSV remains the source of truth for individual intervals. This
    function publishes compact statistical profiles rather than copying all
    raw interval rows into Home Assistant entity attributes.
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
        "monthly_profiles": [],
        "weekday_weekend_profiles": {
            "weekday": {"complete_days": 0},
            "weekend": {"complete_days": 0},
        },
        "data_quality": {
            "total_rows": 0,
            "valid_intervals": 0,
            "invalid_intervals": 0,
            "gap_intervals": 0,
            "long_gap_intervals": 0,
            "meter_reset_intervals": 0,
            "malformed_rows": 0,
            "expected_15min_intervals": 0,
            "estimated_missing_15min_intervals": 0,
            "valid_coverage_minutes": 0.0,
            "observed_span_minutes": 0.0,
            "valid_data_percent": None,
            "first_sample_at": None,
            "last_sample_at": None,
        },
        "peak_15min_demand_w": None,
        "peak_15min_demand_at": None,
        "peak_interval_duration_minutes": None,
        "average_daily_max_15min_demand_w": None,
        "peak_power_by_period": [],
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

    period_names = (
        "daytime",
        "morning",
        "solar_window",
        "late_afternoon",
        "evening",
        "overnight",
    )
    expected_fixed_minutes = {
        "daytime": 10 * 60,
        "morning": 2 * 60,
        "solar_window": 6 * 60,
        "late_afternoon": 2 * 60,
        "evening": 3 * 60,
    }
    demand_periods = (
        "Overnight · 21:00–08:00",
        "Morning · 08:00–10:00",
        "Main solar window · 10:00–16:00",
        "Late afternoon · 16:00–18:00",
        "Evening · 18:00–21:00",
    )
    demand_period_data: dict[str, dict[str, object]] = {
        name: {"peak_w": None, "peak_at": None, "duration_minutes": None}
        for name in demand_periods
    }

    # Archive rows keep their original quality labels. Valid intervals are
    # parsed once here and reused by daily profiles, monthly profiles and peaks.
    all_rows: list[tuple[datetime, datetime, str]] = []
    valid_intervals: list[tuple[datetime, datetime, float, float, float]] = []
    quality_counts = {
        "gap": 0,
        "long_gap": 0,
        "meter_reset": 0,
        "other_invalid": 0,
    }
    total_rows = 0
    malformed_rows = 0

    with path.open("r", encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames != FIELDNAMES:
            raise ValueError("Archive header does not match the expected schema")

        for row in reader:
            total_rows += 1
            quality = str(row.get("quality") or "unknown")
            try:
                start = parse_datetime(row["interval_start"])
                end = parse_datetime(row["interval_end"])
                duration_seconds = (end - start).total_seconds()
                if duration_seconds <= 0:
                    raise ValueError("Non-positive interval duration")
            except (TypeError, ValueError, KeyError):
                malformed_rows += 1
                quality_counts["other_invalid"] += 1
                continue

            all_rows.append((start, end, quality))

            try:
                consumption = float(row["consumption_kwh"])
                if not isfinite(consumption) or consumption < 0:
                    raise ValueError("Invalid consumption")
            except (TypeError, ValueError, KeyError):
                consumption = None

            is_valid = (
                quality == "ok"
                and consumption is not None
                and 0 < duration_seconds <= 20 * 60
            )
            if not is_valid:
                if quality in quality_counts:
                    quality_counts[quality] += 1
                else:
                    quality_counts["other_invalid"] += 1
                continue

            average_power_w = consumption * 3_600_000 / duration_seconds
            if not isfinite(average_power_w):
                quality_counts["other_invalid"] += 1
                continue
            valid_intervals.append(
                (start, end, consumption, duration_seconds, average_power_w)
            )

    if not all_rows:
        result["data_quality"]["total_rows"] = total_rows
        result["data_quality"]["malformed_rows"] = malformed_rows
        return result

    all_rows.sort(key=lambda item: item[0])
    valid_intervals.sort(key=lambda item: item[0])
    first_sample = min(item[0] for item in all_rows)
    last_sample = max(item[1] for item in all_rows)
    observed_span_seconds = max((last_sample - first_sample).total_seconds(), 0.0)

    def merged_coverage_seconds(
        intervals: list[tuple[datetime, datetime, float, float, float]],
        window_start: datetime,
        window_end: datetime,
    ) -> float:
        """Return union coverage, avoiding double-counting overlapping rows."""
        clipped: list[tuple[datetime, datetime]] = []
        for start, end, _kwh, _duration, _power in intervals:
            if end <= window_start:
                continue
            if start >= window_end:
                break
            left = max(start, window_start)
            right = min(end, window_end)
            if right > left:
                clipped.append((left, right))

        if not clipped:
            return 0.0
        clipped.sort(key=lambda item: item[0])
        covered = 0.0
        run_start, run_end = clipped[0]
        for next_start, next_end in clipped[1:]:
            if next_start <= run_end:
                run_end = max(run_end, next_end)
            else:
                covered += (run_end - run_start).total_seconds()
                run_start, run_end = next_start, next_end
        covered += (run_end - run_start).total_seconds()
        return covered

    valid_coverage_seconds = merged_coverage_seconds(
        valid_intervals, first_sample, last_sample
    )
    expected_intervals = int((observed_span_seconds + 899.999) // 900)
    valid_interval_count = len(valid_intervals)
    invalid_interval_count = total_rows - valid_interval_count
    result["data_quality"] = {
        "total_rows": total_rows,
        "valid_intervals": valid_interval_count,
        "invalid_intervals": invalid_interval_count,
        "gap_intervals": quality_counts["gap"],
        "long_gap_intervals": quality_counts["long_gap"],
        "meter_reset_intervals": quality_counts["meter_reset"],
        "malformed_rows": malformed_rows,
        "other_invalid_intervals": quality_counts["other_invalid"],
        "expected_15min_intervals": expected_intervals,
        "estimated_missing_15min_intervals": max(
            expected_intervals - valid_interval_count, 0
        ),
        "valid_coverage_minutes": round(valid_coverage_seconds / 60, 1),
        "observed_span_minutes": round(observed_span_seconds / 60, 1),
        "valid_data_percent": round(
            min(valid_coverage_seconds / observed_span_seconds * 100, 100.0), 1
        ) if observed_span_seconds > 0 else None,
        "first_sample_at": first_sample.isoformat(timespec="seconds"),
        "last_sample_at": last_sample.isoformat(timespec="seconds"),
    }

    def next_month_start(value: date) -> date:
        return date(value.year + (1 if value.month == 12 else 0),
                    1 if value.month == 12 else value.month + 1, 1)

    def local_midnight(value: date) -> datetime:
        return datetime.combine(value, time(0, 0)).astimezone()

    def expected_minutes_for_day(value: date) -> dict[str, float]:
        expected = {name: float(minutes) for name, minutes in expected_fixed_minutes.items()}
        overnight_start = datetime.combine(
            value - timedelta(days=1), time(21, 0)
        ).astimezone()
        overnight_end = datetime.combine(value, time(8, 0)).astimezone()
        expected["overnight"] = max(
            (overnight_end - overnight_start).total_seconds() / 60, 0.0
        )
        return expected

    # Aggregate valid measured energy by the calendar day and period to which
    # it belongs. Overnight use after 21:00 is assigned to the following day,
    # matching the existing daily chart convention.
    daily: dict[date, dict[str, dict[str, float]]] = {}
    daily_calendar_power: dict[date, list[tuple[datetime, float, float]]] = {}
    daily_slot_values: dict[date, dict[int, list[tuple[float, float]]]] = {}

    def classify_period(value: datetime) -> tuple[str, str, date]:
        clock = value.time().replace(tzinfo=None)
        if time(8, 0) <= clock < time(10, 0):
            return "daytime", "morning", value.date()
        if time(10, 0) <= clock < time(16, 0):
            return "daytime", "solar_window", value.date()
        if time(16, 0) <= clock < time(18, 0):
            return "daytime", "late_afternoon", value.date()
        if time(18, 0) <= clock < time(21, 0):
            return "evening", "evening", value.date()
        if clock >= time(21, 0):
            return "overnight", "overnight", value.date() + timedelta(days=1)
        return "overnight", "overnight", value.date()

    peak_candidates: list[tuple[datetime, float, float]] = []
    for start, end, consumption, duration_seconds, average_power_w in valid_intervals:
        local_start = start.astimezone()
        top_period, sub_period, period_date = classify_period(local_start)
        day = daily.setdefault(
            period_date,
            {
                name: {"kwh": 0.0, "minutes": 0.0}
                for name in period_names
            },
        )
        day[top_period]["kwh"] += consumption
        day[top_period]["minutes"] += duration_seconds / 60
        if sub_period != top_period:
            day[sub_period]["kwh"] += consumption
            day[sub_period]["minutes"] += duration_seconds / 60

        calendar_date = local_start.date()
        daily_calendar_power.setdefault(calendar_date, []).append(
            (start, average_power_w, duration_seconds / 60)
        )
        slot = local_start.hour * 4 + local_start.minute // 15
        daily_slot_values.setdefault(calendar_date, {}).setdefault(slot, []).append(
            (consumption, average_power_w)
        )

        # A peak labelled as a 15-minute demand uses near-quarter-hour records.
        # Longer gap rows are excluded from both the valid interval set and peak.
        duration_minutes = duration_seconds / 60
        if 12 <= duration_minutes <= 18:
            peak_candidates.append((start, average_power_w, duration_minutes))
            clock = local_start.time().replace(tzinfo=None)
            if clock >= time(21, 0) or clock < time(8, 0):
                demand_period = demand_periods[0]
            elif clock < time(10, 0):
                demand_period = demand_periods[1]
            elif clock < time(16, 0):
                demand_period = demand_periods[2]
            elif clock < time(18, 0):
                demand_period = demand_periods[3]
            else:
                demand_period = demand_periods[4]
            current_peak = demand_period_data[demand_period]["peak_w"]
            if current_peak is None or average_power_w > float(current_peak):
                demand_period_data[demand_period] = {
                    "peak_w": round(average_power_w, 1),
                    "peak_at": start.isoformat(timespec="seconds"),
                    "duration_minutes": round(duration_minutes, 1),
                }

    # A complete profile day needs >=98% coverage in all daily periods.
    # The first and last archive dates are allowed as candidates; incomplete
    # edges naturally fail the period coverage test.
    first_date = first_sample.astimezone().date()
    last_date = last_sample.astimezone().date()
    complete_dates: list[date] = []
    candidate_date = first_date + timedelta(days=1)
    while candidate_date <= last_date:
        periods = daily.get(candidate_date, {})
        expected = expected_minutes_for_day(candidate_date)
        if periods and all(
            periods.get(name, {}).get("minutes", 0.0) >= minutes * 0.98
            for name, minutes in expected.items()
        ):
            complete_dates.append(candidate_date)
        candidate_date += timedelta(days=1)

    # Keep one rolling year of qualifying complete days. The extra archive
    # retention is a buffer for partial edges and occasional gaps.
    complete_dates = complete_dates[-365:]
    complete_date_set = set(complete_dates)

    # Build the daily chart profile and aggregate daily maxima for inverter
    # sizing context. Demand peaks are measured interval averages, not spikes.
    daily_profile = []
    complete_daily_maxima: dict[date, float] = {}
    for value in complete_dates:
        periods = daily[value]
        daytime = periods["daytime"]["kwh"]
        evening = periods["evening"]["kwh"]
        overnight = periods["overnight"]["kwh"]
        candidates = [
            power for _start, power, duration in daily_calendar_power.get(value, [])
            if 12 <= duration <= 18
        ]
        if candidates:
            complete_daily_maxima[value] = max(candidates)
        daily_profile.append(
            {
                "date": value.isoformat(),
                "daytime_kwh": round(daytime, 3),
                "evening_kwh": round(evening, 3),
                "overnight_kwh": round(overnight, 3),
                "total_kwh": round(daytime + evening + overnight, 3),
                "peak_15min_demand_w": round(max(candidates), 1) if candidates else None,
            }
        )

    def average_day_group(days: list[date]) -> dict[str, object]:
        if not days:
            return {
                "complete_days": 0,
                "average_total_kwh_per_day": None,
                "daytime_kwh_per_day": None,
                "evening_kwh_per_day": None,
                "overnight_kwh_per_day": None,
            }
        totals = {
            name: sum(daily[value][name]["kwh"] for value in days) / len(days)
            for name in period_names
        }
        total = totals["daytime"] + totals["evening"] + totals["overnight"]
        return {
            "complete_days": len(days),
            "average_total_kwh_per_day": round(total, 3),
            "daytime_kwh_per_day": round(totals["daytime"], 3),
            "evening_kwh_per_day": round(totals["evening"], 3),
            "overnight_kwh_per_day": round(totals["overnight"], 3),
            "morning_kwh_per_day": round(totals["morning"], 3),
            "solar_window_kwh_per_day": round(totals["solar_window"], 3),
            "late_afternoon_kwh_per_day": round(totals["late_afternoon"], 3),
            "average_daily_max_15min_demand_w": round(
                sum(complete_daily_maxima[value] for value in days if value in complete_daily_maxima)
                / len([value for value in days if value in complete_daily_maxima]), 1
            ) if any(value in complete_daily_maxima for value in days) else None,
        }

    weekday_dates = [value for value in complete_dates if value.weekday() < 5]
    weekend_dates = [value for value in complete_dates if value.weekday() >= 5]
    result["weekday_weekend_profiles"] = {
        "weekday": average_day_group(weekday_dates),
        "weekend": average_day_group(weekend_dates),
    }

    # Generate a month-by-month profile. The 96-point profile for each month
    # is the average measured 15-minute energy at each clock slot across
    # qualifying complete days in that month; it does not duplicate raw CSV rows.
    month_keys: list[date] = []
    month_cursor = date(first_date.year, first_date.month, 1)
    last_month = date(last_date.year, last_date.month, 1)
    while month_cursor <= last_month:
        month_keys.append(month_cursor)
        month_cursor = next_month_start(month_cursor)

    monthly_profiles = []
    for month_start_date in month_keys:
        month_end_date = next_month_start(month_start_date)
        month_start_dt = local_midnight(month_start_date)
        month_end_dt = local_midnight(month_end_date)
        quality_window_start = max(first_sample, month_start_dt)
        quality_window_end = min(last_sample, month_end_dt)
        quality_window_seconds = max(
            (quality_window_end - quality_window_start).total_seconds(), 0.0
        )
        month_valid_coverage = merged_coverage_seconds(
            valid_intervals, quality_window_start, quality_window_end
        ) if quality_window_seconds > 0 else 0.0
        month_valid = [
            item for item in valid_intervals
            if month_start_date <= item[0].astimezone().date() < month_end_date
        ]
        month_rows = [
            item for item in all_rows
            if month_start_date <= item[0].astimezone().date() < month_end_date
        ]
        month_complete_dates = [
            value for value in complete_dates
            if month_start_date <= value < month_end_date
        ]
        month_peak_items = [
            item for item in peak_candidates
            if month_start_date <= item[0].astimezone().date() < month_end_date
        ]
        month_peak = max(month_peak_items, key=lambda item: item[1]) if month_peak_items else None

        monthly_average = average_day_group(month_complete_dates)
        slot_profile = []
        for slot in range(96):
            samples = [
                sample
                for value in month_complete_dates
                for sample in daily_slot_values.get(value, {}).get(slot, [])
            ]
            slot_profile.append(
                {
                    "time": f"{slot // 4:02d}:{(slot % 4) * 15:02d}",
                    "average_kwh_per_interval": round(
                        sum(sample[0] for sample in samples) / len(samples), 5
                    ) if samples else None,
                    "average_power_w": round(
                        sum(sample[1] for sample in samples) / len(samples), 1
                    ) if samples else None,
                    "sample_count": len(samples),
                }
            )

        month_expected_intervals = int(
            (quality_window_seconds + 899.999) // 900
        )
        month_invalid_count = len(month_rows) - len(month_valid)
        month_complete_maxima = [
            complete_daily_maxima[value]
            for value in month_complete_dates
            if value in complete_daily_maxima
        ]
        monthly_profiles.append(
            {
                "month": month_start_date.strftime("%Y-%m"),
                "complete_days": len(month_complete_dates),
                "average_total_kwh_per_day": monthly_average["average_total_kwh_per_day"],
                "daytime_kwh_per_day": monthly_average.get("daytime_kwh_per_day"),
                "evening_kwh_per_day": monthly_average.get("evening_kwh_per_day"),
                "overnight_kwh_per_day": monthly_average.get("overnight_kwh_per_day"),
                "morning_kwh_per_day": monthly_average.get("morning_kwh_per_day"),
                "solar_window_kwh_per_day": monthly_average.get("solar_window_kwh_per_day"),
                "late_afternoon_kwh_per_day": monthly_average.get("late_afternoon_kwh_per_day"),
                "valid_intervals": len(month_valid),
                "invalid_intervals": month_invalid_count,
                "estimated_missing_15min_intervals": max(
                    month_expected_intervals - len(month_valid), 0
                ),
                "valid_coverage_minutes": round(month_valid_coverage / 60, 1),
                "observed_span_minutes": round(quality_window_seconds / 60, 1),
                "valid_data_percent": round(
                    min(month_valid_coverage / quality_window_seconds * 100, 100.0), 1
                ) if quality_window_seconds > 0 else None,
                "peak_15min_demand_w": round(month_peak[1], 1) if month_peak else None,
                "peak_15min_demand_at": month_peak[0].isoformat(timespec="seconds") if month_peak else None,
                "average_daily_max_15min_demand_w": round(
                    sum(month_complete_maxima) / len(month_complete_maxima), 1
                ) if month_complete_maxima else None,
                "quarter_hour_profile": slot_profile,
            }
        )

    result["monthly_profiles"] = monthly_profiles

    if complete_dates:
        averages = {
            name: sum(daily[value][name]["kwh"] for value in complete_dates)
            / len(complete_dates)
            for name in period_names
        }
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
                "morning_share_total_day_percent": round(
                    averages["morning"] / total_average * 100, 1
                ) if total_average > 0 else 0.0,
                "solar_window_share_total_day_percent": round(
                    averages["solar_window"] / total_average * 100, 1
                ) if total_average > 0 else 0.0,
                "late_afternoon_share_total_day_percent": round(
                    averages["late_afternoon"] / total_average * 100, 1
                ) if total_average > 0 else 0.0,
                "total_kwh_per_day": round(total_average, 3),
                "daytime_share_percent": round(
                    averages["daytime"] / total_average * 100, 1
                ) if total_average > 0 else 0.0,
                "evening_share_percent": round(
                    averages["evening"] / total_average * 100, 1
                ) if total_average > 0 else 0.0,
                "overnight_share_percent": round(
                    averages["overnight"] / total_average * 100, 1
                ) if total_average > 0 else 0.0,
                "first_date": complete_dates[0].isoformat(),
                "last_date": complete_dates[-1].isoformat(),
                "daily_profile": daily_profile,
            }
        )

    if peak_candidates:
        overall_peak = max(peak_candidates, key=lambda item: item[1])
        result["peak_15min_demand_w"] = round(overall_peak[1], 1)
        result["peak_15min_demand_at"] = overall_peak[0].isoformat(timespec="seconds")
        result["peak_interval_duration_minutes"] = round(overall_peak[2], 1)

    if complete_daily_maxima:
        result["average_daily_max_15min_demand_w"] = round(
            sum(complete_daily_maxima.values()) / len(complete_daily_maxima), 1
        )

    result["peak_power_by_period"] = [
        {"period": name, **values}
        for name, values in demand_period_data.items()
    ]

    # Battery scenarios are retained and continue to use individual valid
    # interval data for each complete 18:00–08:00 night.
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
