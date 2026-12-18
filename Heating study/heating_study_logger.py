#!/usr/bin/env python3
"""Maintain a dedicated 400-day, 15-minute Heating Study archive."""

from __future__ import annotations

import base64
import csv
import json
import os
import sys
import tempfile
from collections import defaultdict
from datetime import datetime, time, timedelta
from math import isfinite
from pathlib import Path
from typing import Any

ARCHIVE_DIR = Path("/config/heating_study")
CSV_PATH = ARCHIVE_DIR / "heating_study_15min.csv"
RETENTION_DAYS = 400
FIELDS = [
    "timestamp", "interval_minutes", "quality",
    "gas_meter_m3", "gas_meter_reported_at",
    "hvac_action", "heating_mode", "experiment", "experiment_active",
    "target_c", "outdoor_c", "living_c",
    "bedroom_big_c", "bedroom_eva_c", "bedroom_small_c", "glass_c",
]
TEMPERATURE_FIELDS = (
    "target_c", "outdoor_c", "living_c",
    "bedroom_big_c", "bedroom_eva_c", "bedroom_small_c", "glass_c",
)
MODE_LABELS = (
    "normal_home", "normal_away", "normal_night",
    "boost", "window", "boost_window", "manual", "unknown",
)
HDD_BASE_C = 18.0

# Energy P1 gas split is an indicative household estimate, not boiler-level metering.
# Provisional background baseline from observed July/August 2025 household use:
# (12 + 23) m³ across 62 days ≈ 0.565 m³/day.
GAS_SPLIT_DEFAULT_OTHER_M3_PER_DAY = 0.565
GAS_SPLIT_DEFAULT_GAS_PER_HEATING_HOUR = 1.0
GAS_SPLIT_BASELINE_LOOKBACK_DAYS = 180
GAS_SPLIT_RATE_LOOKBACK_DAYS = 90
GAS_SPLIT_MIN_BASELINE_DAYS = 7
GAS_SPLIT_MIN_RATE_DAYS = 14
GAS_SPLIT_MIN_ROLLING_DAYS = 1
GAS_SPLIT_HVAC_COVERAGE_MIN_PERCENT = 95.0
GAS_SPLIT_BACKGROUND_MAX_HEATING_HOURS = 0.25


def parse_datetime(value: str) -> datetime:
    parsed = datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.astimezone()
    # Keep the offset supplied by Home Assistant. Converting to the container's
    # local timezone could shift calendar dates if the host runs in UTC.
    return parsed


def safe_number(value: object) -> float | None:
    try:
        result = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    return result if isfinite(result) else None


def read_last_row() -> dict[str, str] | None:
    if not CSV_PATH.exists() or CSV_PATH.stat().st_size == 0:
        return None
    last: dict[str, str] | None = None
    with CSV_PATH.open("r", encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames != FIELDS:
            raise ValueError("Heating Study archive header does not match the expected schema")
        for row in reader:
            last = row
    return last


def append_sample(encoded_payload: str) -> None:
    payload = json.loads(base64.b64decode(encoded_payload).decode("utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("Sample payload must be a JSON object")

    timestamp = parse_datetime(str(payload.get("timestamp", "")))
    previous = read_last_row()
    interval_minutes = 0.0
    quality = "baseline"
    if previous:
        previous_time = parse_datetime(previous["timestamp"])
        interval_minutes = (timestamp - previous_time).total_seconds() / 60
        if interval_minutes <= 0:
            print("Skipped duplicate or out-of-order sample")
            return
        quality = "ok" if interval_minutes <= 20 else "gap"

    row: dict[str, str] = {
        "timestamp": timestamp.isoformat(timespec="seconds"),
        "interval_minutes": f"{interval_minutes:.1f}",
        "quality": quality,
        "gas_meter_m3": "",
        "gas_meter_reported_at": "",
        "hvac_action": str(payload.get("hvac_action") or "unknown").strip().lower(),
        "heating_mode": str(payload.get("heating_mode") or "unknown").strip().lower(),
        "experiment": str(payload.get("experiment") or "").strip()[:60],
        "experiment_active": "1" if payload.get("experiment_active") in (True, 1, "1", "on", "true") else "0",
    }

    gas = safe_number(payload.get("gas_meter_m3"))
    if gas is not None and gas >= 0:
        row["gas_meter_m3"] = f"{gas:.3f}"
        reported = payload.get("gas_meter_reported_at")
        if reported:
            try:
                row["gas_meter_reported_at"] = parse_datetime(str(reported)).isoformat(timespec="seconds")
            except (TypeError, ValueError):
                row["gas_meter_reported_at"] = timestamp.isoformat(timespec="seconds")

    for field in TEMPERATURE_FIELDS:
        value = safe_number(payload.get(field))
        row[field] = f"{value:.3f}" if value is not None else ""

    mode = row["heating_mode"]
    if mode not in MODE_LABELS:
        row["heating_mode"] = "unknown"

    ARCHIVE_DIR.mkdir(parents=True, exist_ok=True)
    needs_header = not CSV_PATH.exists() or CSV_PATH.stat().st_size == 0
    with CSV_PATH.open("a", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=FIELDS)
        if needs_header:
            writer.writeheader()
        writer.writerow(row)
        handle.flush()
        os.fsync(handle.fileno())

    print(f"Archived {timestamp.isoformat()} ({quality}, {interval_minutes:.1f} min)")


def prune_archive() -> None:
    if not CSV_PATH.exists() or CSV_PATH.stat().st_size == 0:
        print("Heating Study archive does not exist yet; nothing to prune")
        return

    cutoff = datetime.now().astimezone() - timedelta(days=RETENTION_DAYS)
    kept: list[dict[str, str]] = []
    removed = 0
    with CSV_PATH.open("r", encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames != FIELDS:
            raise ValueError("Heating Study archive header does not match the expected schema")
        for row in reader:
            try:
                sample_time = parse_datetime(row["timestamp"])
            except (TypeError, ValueError, KeyError):
                kept.append(row)
                continue
            if sample_time >= cutoff:
                kept.append(row)
            else:
                removed += 1

    temp_name = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="", dir=ARCHIVE_DIR,
            prefix="heating_study_", suffix=".tmp", delete=False,
        ) as handle:
            temp_name = handle.name
            writer = csv.DictWriter(handle, fieldnames=FIELDS)
            writer.writeheader()
            writer.writerows(kept)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_name, CSV_PATH)
    finally:
        if temp_name and os.path.exists(temp_name):
            os.unlink(temp_name)

    print(f"Pruned {removed} rows older than {RETENTION_DAYS} days; retained {len(kept)}")


def _new_bucket() -> dict[str, Any]:
    return {
        "covered_seconds": 0.0,
        "heating_seconds": 0.0,
        "hvac_known_seconds": 0.0,
        "mode_seconds": defaultdict(float),
        "mode_heating_seconds": defaultdict(float),
        "mode_means": defaultdict(lambda: defaultdict(lambda: [0.0, 0.0])),
        "means": defaultdict(lambda: [0.0, 0.0]),
        "experiment_seconds": defaultdict(float),
        "experiment_names": {},
    }


def _add_mean(bucket: dict[str, Any], key: str, value: float | None, seconds: float) -> None:
    if value is None:
        return
    bucket["means"][key][0] += value * seconds
    bucket["means"][key][1] += seconds


def _add_mode_mean(bucket: dict[str, Any], mode: str, key: str, value: float | None, seconds: float) -> None:
    if value is None:
        return
    pair = bucket["mode_means"][mode][key]
    pair[0] += value * seconds
    pair[1] += seconds


def _mean(pair: list[float] | tuple[float, float]) -> float | None:
    return round(pair[0] / pair[1], 2) if pair[1] > 0 else None


def _boundary_reading(rows: list[dict[str, Any]], boundary: datetime) -> tuple[float, int] | None:
    """Return the latest archived meter value at/before a local midnight."""
    for row in reversed(rows):
        stamp = row["dt"]
        if stamp <= boundary:
            distance = (boundary - stamp).total_seconds()
            if distance > 90 * 60:
                break
            meter = row["gas"]
            if meter is not None:
                reported = row["gas_reported"] or stamp
                report_age_seconds = (boundary - reported).total_seconds()
                if 0 <= report_age_seconds <= 120 * 60:
                    age = max(0, int(report_age_seconds / 60))
                    return meter, age
    return None


def _median(values: list[float]) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    middle = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[middle]
    return (ordered[middle - 1] + ordered[middle]) / 2


def _is_valid_gas_split_day(row: dict[str, Any]) -> bool:
    return (
        row.get("complete") is True
        and row.get("gas_valid") is True
        and safe_number(row.get("gas_m3")) is not None
        and safe_number(row.get("heating_hours")) is not None
        and (safe_number(row.get("hvac_coverage_percent")) or 0.0)
            >= GAS_SPLIT_HVAC_COVERAGE_MIN_PERCENT
    )


def _is_background_gas_day(row: dict[str, Any]) -> bool:
    """Return true for a complete, well-covered day with virtually no heating."""
    return (
        _is_valid_gas_split_day(row)
        and (safe_number(row.get("heating_hours")) or 0.0)
            <= GAS_SPLIT_BACKGROUND_MAX_HEATING_HOURS
    )


def _summarise_background_gas_months(
    parsed_rows: list[tuple[Any, dict[str, Any]]],
) -> list[dict[str, Any]]:
    """Summarise qualifying no-heating days by month from the retained daily archive."""
    buckets: dict[str, dict[str, Any]] = {}
    for day, row in parsed_rows:
        month = day.strftime("%Y-%m")
        bucket = buckets.setdefault(month, {
            "archived_days": 0,
            "valid_gas_days": 0,
            "qualifying_values": [],
        })
        bucket["archived_days"] += 1
        if _is_valid_gas_split_day(row):
            bucket["valid_gas_days"] += 1
        if _is_background_gas_day(row):
            bucket["qualifying_values"].append(float(row["gas_m3"]))

    history: list[dict[str, Any]] = []
    for month in sorted(buckets):
        bucket = buckets[month]
        values = bucket["qualifying_values"]
        archived_days = bucket["archived_days"]
        valid_gas_days = bucket["valid_gas_days"]
        gas_coverage = (valid_gas_days / archived_days * 100.0) if archived_days else 0.0
        history.append({
            "month": month,
            "archived_days": archived_days,
            "valid_gas_days": valid_gas_days,
            "gas_coverage_percent": round(gas_coverage, 1),
            "qualifying_days": len(values),
            "average_m3_per_day": round(sum(values) / len(values), 3) if values else None,
            "median_m3_per_day": round(_median(values), 3) if values else None,
            "sample_status": (
                "usable" if len(values) >= GAS_SPLIT_MIN_BASELINE_DAYS
                else "insufficient_samples" if values
                else "no_samples"
            ),
            "data_quality": "good_coverage" if gas_coverage >= 95.0 else "limited_coverage",
        })
    return history


def _hourly_mode_bucket(mode: str) -> str | None:
    """Map recorded thermostat labels to the three requested primary periods."""
    normalized = str(mode or "unknown").strip().lower()
    direct = {
        "normal_away": "away",
        "normal_home": "home",
        "normal_night": "night",
    }
    if normalized in direct:
        return direct[normalized]
    # The bedroom boost is an overnight function (20:00–04:30), so include
    # boost-only samples with the night period instead of inventing a fourth mode.
    if normalized in ("boost", "boost_window"):
        return "night"
    return None


def _resolve_hourly_mode_buckets(samples: list[dict[str, Any]]) -> list[str | None]:
    """Resolve temporary window/manual labels to the nearest stable scheduled mode.

    The archive keeps the original control-mode label for Heating Study history.
    This separate classification only affects the gas-by-mode estimate.
    """
    direct = [_hourly_mode_bucket(sample.get("heating_mode", "unknown")) for sample in samples]
    resolved = list(direct)
    for index, value in enumerate(direct):
        if value is not None:
            continue
        mode = str(samples[index].get("heating_mode") or "unknown").lower()
        # A temporary window or manual override normally sits between two
        # samples of the underlying schedule. Use the closest stable mode,
        # searching up to two hours (eight 15-minute archive intervals).
        for distance in range(1, 9):
            previous = direct[index - distance] if index - distance >= 0 else None
            following = direct[index + distance] if index + distance < len(direct) else None
            if previous and following:
                resolved[index] = previous if distance <= distance else following
                break
            if previous:
                resolved[index] = previous
                break
            if following:
                resolved[index] = following
                break
        # If manual control has no nearby scheduled sample, home is the most
        # reasonable display category. Unknown stays unallocated and lowers coverage.
        if resolved[index] is None and mode == "manual":
            resolved[index] = "home"
    return resolved


def _summarise_hourly_mode_gas(
    samples: list[dict[str, Any]],
    background_gas_m3_per_day: float | None,
    gas_per_heating_hour_m3: float | None,
    limit: int = 24,
) -> list[dict[str, Any]]:
    """Allocate each positive hourly meter increment across away/home/night.

    The total of the three segments always equals the measured cumulative-meter
    delta. The estimated heating portion is distributed by actual heating time
    in each mode; the remaining household gas is distributed by time in mode.
    This is an indicative attribution, not separate mode-level metering.
    """
    if len(samples) < 2:
        return []

    baseline = max(0.0, safe_number(background_gas_m3_per_day) or GAS_SPLIT_DEFAULT_OTHER_M3_PER_DAY)
    gas_rate = max(0.0, safe_number(gas_per_heating_hour_m3) or GAS_SPLIT_DEFAULT_GAS_PER_HEATING_HOUR)
    resolved_modes = _resolve_hourly_mode_buckets(samples)

    # Build one event per actual meter-value increase. Repeated 15-minute
    # snapshots of the same cumulative reading do not create extra windows.
    meter_events: list[dict[str, Any]] = []
    previous_reading: dict[str, Any] | None = None
    for sample in samples:
        meter = sample.get("gas")
        if meter is None:
            continue
        if previous_reading is None:
            previous_reading = sample
            continue
        difference = float(meter) - float(previous_reading["gas"])
        if difference < -0.000001:
            # Meter replacement/reset: establish a new anchor, never make a
            # negative allocation across the reset.
            previous_reading = sample
            continue
        if difference <= 0.000001:
            continue
        start = previous_reading.get("gas_reported") or previous_reading["dt"]
        end = sample.get("gas_reported") or sample["dt"]
        if end <= start:
            previous_reading = sample
            continue
        duration_seconds = (end - start).total_seconds()
        previous_reading = sample
        # The gas meter normally reports about hourly. Ignore stale multi-hour
        # gaps and very short bursts; the next valid report starts a fresh window.
        if duration_seconds < 20 * 60 or duration_seconds > 120 * 60:
            continue
        meter_events.append({
            "start": start,
            "end": end,
            "duration_seconds": duration_seconds,
            "gas_delta": difference,
        })

    profile: list[dict[str, Any]] = []
    sample_index = 0
    for event in meter_events:
        start = event["start"]
        end = event["end"]
        duration_seconds = event["duration_seconds"]
        mode_seconds = {"away": 0.0, "home": 0.0, "night": 0.0}
        heating_seconds = {"away": 0.0, "home": 0.0, "night": 0.0}
        covered_seconds = 0.0

        while sample_index < len(samples) - 1 and samples[sample_index + 1]["dt"] <= start:
            sample_index += 1
        index = max(0, sample_index)
        while index < len(samples) - 1:
            previous = samples[index]
            current = samples[index + 1]
            slot_start = previous["dt"]
            slot_end = current["dt"]
            if slot_start >= end:
                break
            overlap_start = max(slot_start, start)
            overlap_end = min(slot_end, end)
            overlap = max(0.0, (overlap_end - overlap_start).total_seconds())
            slot_seconds = (slot_end - slot_start).total_seconds()
            if (
                overlap > 0
                and current.get("quality") == "ok"
                and 0 < slot_seconds <= 20 * 60
            ):
                covered_seconds += overlap
                mode_bucket = resolved_modes[index]
                if mode_bucket in mode_seconds:
                    mode_seconds[mode_bucket] += overlap
                    if previous.get("hvac_action") == "heating":
                        heating_seconds[mode_bucket] += overlap
            index += 1

        mode_covered_seconds = sum(mode_seconds.values())
        sample_coverage = covered_seconds / duration_seconds * 100.0 if duration_seconds else 0.0
        mode_coverage = mode_covered_seconds / duration_seconds * 100.0 if duration_seconds else 0.0
        if sample_coverage < 80.0 or mode_coverage < 75.0 or mode_covered_seconds <= 0:
            continue

        gas_delta = max(0.0, float(event["gas_delta"]))
        interval_hours = duration_seconds / 3600.0
        heating_seconds_total = sum(heating_seconds.values())

        # Reserve the expected non-heating household baseline for the window,
        # then limit the heating part to measured gas above that baseline and
        # the learned/provisional gas-per-heating-hour estimate.
        expected_background = min(gas_delta, baseline * duration_seconds / 86400.0)
        expected_heating = gas_rate * heating_seconds_total / 3600.0
        allocated_heating = min(max(0.0, gas_delta - expected_background), expected_heating)
        remaining_household_gas = max(0.0, gas_delta - allocated_heating)

        mode_values: dict[str, float] = {}
        for mode in ("away", "home", "night"):
            time_share = mode_seconds[mode] / mode_covered_seconds if mode_covered_seconds else 0.0
            heating_share = (
                heating_seconds[mode] / heating_seconds_total
                if heating_seconds_total > 0 else 0.0
            )
            mode_values[mode] = remaining_household_gas * time_share + allocated_heating * heating_share

        measured_rounded = round(gas_delta, 5)
        away = round(mode_values["away"], 5)
        home = round(mode_values["home"], 5)
        # Keep the three displayed segments equal to the meter increment after rounding.
        night = round(max(0.0, measured_rounded - away - home), 5)
        profile.append({
            "window_start": start.isoformat(timespec="seconds"),
            "reported_at": end.isoformat(timespec="seconds"),
            "duration_minutes": round(duration_seconds / 60.0, 1),
            "gas_delta_m3": measured_rounded,
            "away_m3": away,
            "home_m3": home,
            "night_m3": night,
            "estimated_heating_m3": round(allocated_heating, 5),
            "estimated_other_m3": round(remaining_household_gas, 5),
            "heating_minutes": round(heating_seconds_total / 60.0, 1),
            "sample_coverage_percent": round(sample_coverage, 1),
            "mode_coverage_percent": round(mode_coverage, 1),
            "complete": True,
        })
    return profile[-limit:]


def _apply_gas_split(
    daily_profile: list[dict[str, Any]],
    baseline_override_m3_per_day: float | None,
    latest_day: Any,
) -> dict[str, Any]:
    """Allocate complete daily household gas using a rolling demand estimate.

    No individual meter increment is assigned to a thermostat state. A
    trailing seven-calendar-day mean of heating runtime determines the
    expected heating-vs-background ratio, which is applied to each complete
    day's measured household gas. Days with incomplete meter or HVAC coverage
    remain unallocated in Energy P1.
    """
    if not daily_profile:
        return {
            "gas_split_model_status": "no_archive",
            "gas_split_baseline_source": "unavailable",
            "gas_split_rate_source": "unavailable",
            "gas_split_baseline_m3_per_day": None,
            "gas_split_gas_per_heating_hour_m3": None,
            "gas_split_baseline_sample_days": 0,
            "gas_split_background_monthly": [],
            "gas_split_rate_training_days": 0,
            "gas_split_average_heating_hours_7d": None,
            "gas_split_average_outdoor_c_7d": None,
            "gas_split_complete_days_7d": 0,
            "gas_split_month_heating_m3": 0.0,
            "gas_split_month_other_m3": 0.0,
            "gas_split_month_estimated_days": 0,
            "gas_split_month_expected_days": max(0, latest_day.day - 1) if hasattr(latest_day, "day") else 0,
        }

    latest_date = latest_day if hasattr(latest_day, "year") else datetime.fromisoformat(str(latest_day)).date()
    parsed_rows: list[tuple[Any, dict[str, Any]]] = []
    for row in daily_profile:
        try:
            row_day = datetime.fromisoformat(str(row.get("date"))).date()
        except (TypeError, ValueError):
            continue
        parsed_rows.append((row_day, row))

    # Monthly history uses all retained daily rows. It is derived from the
    # existing 400-day archive, so no second CSV or Recorder history is needed.
    monthly_background = _summarise_background_gas_months(parsed_rows)

    # Prefer an explicit, validated background-gas value from the Heating Study
    # settings. Otherwise learn it from complete days with almost no thermostat
    # heating demand. Outdoor HDD remains available for comparisons but does not
    # determine whether a no-heating day can train the household baseline.
    baseline_override = safe_number(baseline_override_m3_per_day)
    baseline_rows = [
        row for day, row in parsed_rows
        if day >= latest_date - timedelta(days=GAS_SPLIT_BASELINE_LOOKBACK_DAYS - 1)
        and _is_background_gas_day(row)
    ]
    baseline_values = [float(row["gas_m3"]) for row in baseline_rows]
    if baseline_override is not None and baseline_override > 0:
        baseline = baseline_override
        baseline_source = "configured Heating Study background baseline"
    elif len(baseline_values) >= GAS_SPLIT_MIN_BASELINE_DAYS:
        learned_median = _median(baseline_values)
        baseline = learned_median if learned_median is not None else GAS_SPLIT_DEFAULT_OTHER_M3_PER_DAY
        baseline_source = "learned from complete no-heating days"
    else:
        baseline = GAS_SPLIT_DEFAULT_OTHER_M3_PER_DAY
        baseline_source = "provisional July/August summer-use reference"

    # Learn typical gas-above-background per recorded heating hour from daily
    # totals. The median resists unusually high hot-water/cooking days.
    rate_rows = [
        row for day, row in parsed_rows
        if day >= latest_date - timedelta(days=GAS_SPLIT_RATE_LOOKBACK_DAYS - 1)
        and _is_valid_gas_split_day(row)
        and (safe_number(row.get("heating_hours")) or 0.0) >= 0.5
        and (safe_number(row.get("gas_m3")) or 0.0) > baseline
    ]
    rate_values = [
        (float(row["gas_m3"]) - baseline) / float(row["heating_hours"])
        for row in rate_rows
        if float(row["heating_hours"]) > 0
    ]
    if len(rate_values) >= GAS_SPLIT_MIN_RATE_DAYS:
        gas_per_heating_hour = min(
            2.5,
            max(0.1, _median(rate_values) or GAS_SPLIT_DEFAULT_GAS_PER_HEATING_HOUR),
        )
        rate_source = "learned from daily gas and heating runtime"
    else:
        gas_per_heating_hour = GAS_SPLIT_DEFAULT_GAS_PER_HEATING_HOUR
        rate_source = "provisional 1.0 m³ per heating hour"

    # Compute a trailing seven-calendar-day runtime mean for each daily row.
    # At least three valid days are required; missing/unknown HVAC periods are
    # never silently treated as idle.
    for day, row in parsed_rows:
        window_rows = [
            candidate for candidate_day, candidate in parsed_rows
            if day - timedelta(days=6) <= candidate_day <= day
            and _is_valid_gas_split_day(candidate)
        ]
        window_hours = [
            float(candidate["heating_hours"]) for candidate in window_rows
            if safe_number(candidate.get("heating_hours")) is not None
        ]
        window_outdoor = [
            float(candidate["outdoor_mean_c"]) for candidate in window_rows
            if safe_number(candidate.get("outdoor_mean_c")) is not None
            and (safe_number(candidate.get("outdoor_coverage_percent")) or 0.0) >= 95.0
        ]
        row["gas_split_average_heating_hours_7d"] = (
            round(sum(window_hours) / len(window_hours), 2) if window_hours else None
        )
        row["gas_split_average_outdoor_c_7d"] = (
            round(sum(window_outdoor) / len(window_outdoor), 2) if window_outdoor else None
        )
        row["gas_split_complete_days_7d"] = len(window_rows)
        row["gas_split_heating_m3"] = None
        row["gas_split_other_m3"] = None
        row["gas_split_heating_share_percent"] = None

        if not _is_valid_gas_split_day(row) or len(window_rows) < GAS_SPLIT_MIN_ROLLING_DAYS:
            continue

        average_heating_hours = sum(window_hours) / len(window_hours)
        expected_heating = max(0.0, gas_per_heating_hour * average_heating_hours)
        expected_other = max(0.0, baseline)
        measured_gas = max(0.0, float(row["gas_m3"]))

        # Keep the measured non-heating baseline intact when household gas is
        # low. Attribute no more to heating than both (a) measured gas above
        # baseline and (b) the runtime-based expected heating demand.
        heating_gas = min(
            max(0.0, measured_gas - expected_other),
            expected_heating,
        )
        other_gas = measured_gas - heating_gas
        heating_share = heating_gas / measured_gas if measured_gas > 0 else 0.0
        row["gas_split_heating_m3"] = round(heating_gas, 4)
        row["gas_split_other_m3"] = round(other_gas, 4)
        row["gas_split_heating_share_percent"] = round(heating_share * 100, 1)

    # Seven-day diagnostics use only complete gas days with at least 95% known
    # thermostat-state coverage. Outdoor temperature has its own coverage gate.
    recent_rows = [
        row for day, row in parsed_rows
        if latest_date - timedelta(days=6) <= day <= latest_date
        and _is_valid_gas_split_day(row)
    ]
    recent_hours = [
        float(row["heating_hours"]) for row in recent_rows
        if safe_number(row.get("heating_hours")) is not None
    ]
    recent_outdoor = [
        float(row["outdoor_mean_c"]) for row in recent_rows
        if safe_number(row.get("outdoor_mean_c")) is not None
        and (safe_number(row.get("outdoor_coverage_percent")) or 0.0) >= 95.0
    ]

    current_month = latest_date.strftime("%Y-%m")
    month_rows = [
        row for day, row in parsed_rows
        if day.strftime("%Y-%m") == current_month
    ]
    latest_day_complete = any(
        day == latest_date and _is_valid_gas_split_day(row)
        for day, row in parsed_rows
    )
    expected_month_days = (
        latest_date.day if latest_day_complete else max(0, latest_date.day - 1)
    )
    estimated_month_rows = [
        row for row in month_rows
        if safe_number(row.get("gas_split_heating_m3")) is not None
        and safe_number(row.get("gas_split_other_m3")) is not None
    ]
    month_heating = sum(float(row["gas_split_heating_m3"]) for row in estimated_month_rows)
    month_other = sum(float(row["gas_split_other_m3"]) for row in estimated_month_rows)
    model_is_provisional = (
        baseline_source.startswith("provisional")
        or rate_source.startswith("provisional")
    )

    return {
        "gas_split_model_status": "provisional" if model_is_provisional else "calibrated",
        "gas_split_baseline_source": baseline_source,
        "gas_split_rate_source": rate_source,
        "gas_split_baseline_m3_per_day": round(baseline, 3),
        "gas_split_gas_per_heating_hour_m3": round(gas_per_heating_hour, 3),
        "gas_split_baseline_sample_days": len(baseline_values),
        "gas_split_background_monthly": monthly_background,
        "gas_split_rate_training_days": len(rate_values),
        "gas_split_average_heating_hours_7d": (
            round(sum(recent_hours) / len(recent_hours), 2) if recent_hours else None
        ),
        "gas_split_average_outdoor_c_7d": (
            round(sum(recent_outdoor) / len(recent_outdoor), 2) if recent_outdoor else None
        ),
        "gas_split_complete_days_7d": len(recent_rows),
        "gas_split_month_heating_m3": round(month_heating, 4),
        "gas_split_month_other_m3": round(month_other, 4),
        "gas_split_month_estimated_days": len(estimated_month_rows),
        "gas_split_month_expected_days": expected_month_days,
    }


def summarise_archive(
    path: Path = CSV_PATH,
    baseline_override_m3_per_day: float | None = None,
    report_date: str | None = None,
) -> dict[str, Any]:
    """Build daily whole-house gas and an indicative demand-based heating split.

    Gas is measured only as a household daily meter delta. The split uses a
    rolling seven-day thermostat-runtime estimate plus a non-heating baseline;
    it is never allocated to individual heating modes or meter-update intervals.
    """
    report_day = (
        datetime.fromisoformat(report_date).date()
        if report_date else datetime.now().astimezone().date()
    )
    result: dict[str, Any] = {
        "archive_days": 0,
        "archive_first_date": None,
        "archive_last_date": None,
        "last_sample_at": None,
        "sample_count": 0,
        "valid_intervals": 0,
        "gap_intervals": 0,
        "daily_profile": [],
        "gas_split_hourly_mode_profile": [],
        "gas_split_model_status": "no_archive",
        "gas_split_baseline_source": "unavailable",
        "gas_split_rate_source": "unavailable",
        "gas_split_baseline_m3_per_day": None,
        "gas_split_gas_per_heating_hour_m3": None,
        "gas_split_baseline_sample_days": 0,
        "gas_split_background_monthly": [],
        "gas_split_rate_training_days": 0,
        "gas_split_average_heating_hours_7d": None,
        "gas_split_average_outdoor_c_7d": None,
        "gas_split_complete_days_7d": 0,
        "gas_split_month_heating_m3": 0.0,
        "gas_split_month_other_m3": 0.0,
        "gas_split_month_estimated_days": 0,
        "gas_split_month_expected_days": max(0, report_day.day - 1),
    }
    if not path.exists() or path.stat().st_size == 0:
        return result

    samples: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        if reader.fieldnames != FIELDS:
            raise ValueError("Heating Study archive header does not match the expected schema")
        for row in reader:
            try:
                stamp = parse_datetime(row["timestamp"])
            except (TypeError, ValueError, KeyError):
                continue
            gas = safe_number(row.get("gas_meter_m3"))
            reported = None
            if row.get("gas_meter_reported_at"):
                try:
                    reported = parse_datetime(row["gas_meter_reported_at"])
                except (TypeError, ValueError):
                    reported = None
            samples.append({
                "dt": stamp,
                "date": stamp.date(),
                "gas": gas,
                "gas_reported": reported,
                "quality": row.get("quality", "unknown"),
                "interval_minutes": safe_number(row.get("interval_minutes")) or 0.0,
                "hvac_action": str(row.get("hvac_action") or "unknown").lower(),
                "heating_mode": str(row.get("heating_mode") or "unknown").lower(),
                "experiment": str(row.get("experiment") or "").strip(),
                "experiment_active": row.get("experiment_active") == "1",
                **{field: safe_number(row.get(field)) for field in TEMPERATURE_FIELDS},
            })

    if not samples:
        return result
    samples.sort(key=lambda item: item["dt"])
    active_run_id = ""
    previous_active = False
    previous_name = ""
    for sample in samples:
        active = sample["experiment_active"] and bool(sample["experiment"])
        if active and (not previous_active or sample["experiment"] != previous_name):
            active_run_id = (
                f"{sample['experiment']}|"
                f"{sample['dt'].strftime('%Y-%m-%d %H:%M')}"
            )
        elif not active:
            active_run_id = ""
        sample["experiment_id"] = active_run_id if active else ""
        previous_active = active
        previous_name = sample["experiment"] if active else ""
    result["sample_count"] = len(samples)
    result["last_sample_at"] = samples[-1]["dt"].isoformat(timespec="seconds")
    result["archive_first_date"] = samples[0]["date"].isoformat()
    result["archive_last_date"] = samples[-1]["date"].isoformat()

    buckets: dict[Any, dict[str, Any]] = {}
    valid_intervals = 0
    gap_intervals = 0

    for previous, current in zip(samples, samples[1:]):
        seconds = (current["dt"] - previous["dt"]).total_seconds()
        if seconds <= 0:
            continue
        if current["quality"] != "ok" or seconds > 20 * 60:
            gap_intervals += 1
            continue
        valid_intervals += 1
        day = previous["date"]
        bucket = buckets.setdefault(day, _new_bucket())
        bucket["covered_seconds"] += seconds

        action = previous["hvac_action"]
        mode = previous["heating_mode"] if previous["heating_mode"] in MODE_LABELS else "unknown"
        bucket["mode_seconds"][mode] += seconds
        if action in ("heating", "idle", "off"):
            bucket["hvac_known_seconds"] += seconds
        if action == "heating":
            bucket["heating_seconds"] += seconds
            bucket["mode_heating_seconds"][mode] += seconds

        for field in TEMPERATURE_FIELDS:
            value = previous.get(field)
            _add_mean(bucket, field, value, seconds)
            _add_mode_mean(bucket, mode, field, value, seconds)

        bedroom_values = [
            previous.get("bedroom_big_c"),
            previous.get("bedroom_eva_c"),
            previous.get("bedroom_small_c"),
        ]
        bedroom_values = [value for value in bedroom_values if value is not None]
        if bedroom_values:
            bedroom_mean = sum(bedroom_values) / len(bedroom_values)
            _add_mean(bucket, "bedroom_mean_c", bedroom_mean, seconds)
            _add_mode_mean(bucket, mode, "bedroom_mean_c", bedroom_mean, seconds)

        if previous["experiment_active"] and previous.get("experiment_id"):
            experiment_id = previous["experiment_id"]
            bucket["experiment_seconds"][experiment_id] += seconds
            bucket["experiment_names"][experiment_id] = previous["experiment"]

    daily_profile: list[dict[str, Any]] = []
    samples_by_date: dict[Any, list[dict[str, Any]]] = defaultdict(list)
    for sample in samples:
        samples_by_date[sample["date"]].append(sample)

    # Keep an explicit row for every calendar date, including days with no
    # valid interval at all. Otherwise a missing day could disappear from a
    # week/month and make an incomplete gas total look like a full-period sum.
    all_dates: list[Any] = []
    cursor = samples[0]["date"]
    while cursor <= samples[-1]["date"]:
        all_dates.append(cursor)
        cursor += timedelta(days=1)

    available_dates = sorted(samples_by_date)
    for day in all_dates:
        bucket = buckets.get(day, _new_bucket())
        day_samples = samples_by_date.get(day, [])

        previous_available = next(
            (value for value in reversed(available_dates) if value < day),
            None,
        )
        previous_ref = samples_by_date[previous_available][-1] if previous_available else None
        next_available = next(
            (value for value in available_dates if value > day),
            None,
        )
        next_ref = samples_by_date[next_available][0] if next_available else None
        previous_is_adjacent = previous_available == day - timedelta(days=1)
        next_is_adjacent = next_available == day + timedelta(days=1)
        start_ref = (
            previous_ref if previous_is_adjacent
            else (day_samples[0] if day_samples else (previous_ref or next_ref))
        )
        end_ref = (
            next_ref if next_is_adjacent
            else (day_samples[-1] if day_samples else (next_ref or previous_ref))
        )
        if start_ref is None or end_ref is None:
            continue

        start_boundary = datetime.combine(day, time.min, tzinfo=start_ref["dt"].tzinfo)
        end_boundary = datetime.combine(
            day + timedelta(days=1), time.min, tzinfo=end_ref["dt"].tzinfo
        )
        expected_seconds = (end_boundary - start_boundary).total_seconds()
        coverage = (
            min(bucket["covered_seconds"] / expected_seconds * 100, 100.0)
            if expected_seconds > 0 else 0.0
        )
        complete = coverage >= 95.0

        # Boundaries are local midnight instants. Their offsets come from the
        # nearest observations on either side, including across a DST change.
        start_reading = _boundary_reading(samples, start_boundary)
        end_reading = _boundary_reading(samples, end_boundary)
        gas_valid = (
            complete and start_reading is not None and end_reading is not None
            and end_reading[0] >= start_reading[0]
        )
        gas_value = round(end_reading[0] - start_reading[0], 3) if gas_valid else None

        means = {key: _mean(pair) for key, pair in bucket["means"].items()}
        outdoor = means.get("outdoor_c")
        outdoor_pair = bucket["means"].get("outdoor_c", [0.0, 0.0])
        outdoor_coverage = (
            outdoor_pair[1] / bucket["covered_seconds"] * 100
            if bucket["covered_seconds"] > 0 else 0.0
        )
        hdd = (
            round(max(0.0, HDD_BASE_C - outdoor), 2)
            if outdoor is not None and coverage >= 95.0 and outdoor_coverage >= 95.0
            else None
        )

        experiment_id, experiment_seconds = max(
            bucket["experiment_seconds"].items(),
            key=lambda item: item[1],
            default=("", 0.0),
        )
        experiment_coverage = (
            experiment_seconds / bucket["covered_seconds"] * 100
            if bucket["covered_seconds"] > 0 else 0.0
        )
        full_experiment_id = (
            experiment_id if complete and experiment_coverage >= 95.0 else ""
        )
        full_experiment = bucket["experiment_names"].get(full_experiment_id, "")
        observed_experiment_id = experiment_id
        observed_experiment = bucket["experiment_names"].get(experiment_id, "")

        # If an entire day has no valid samples but the same active run is
        # visible immediately before and after it, retain that day as an
        # incomplete day of the same run rather than silently dropping it.
        if not observed_experiment_id and previous_ref and next_ref:
            previous_run = previous_ref.get("experiment_id", "")
            next_run = next_ref.get("experiment_id", "")
            if previous_run and previous_run == next_run:
                observed_experiment_id = previous_run
                observed_experiment = previous_ref.get("experiment", "")

        modes: dict[str, Any] = {}
        for mode in MODE_LABELS:
            mode_seconds = bucket["mode_seconds"].get(mode, 0.0)
            if mode_seconds <= 0:
                continue
            mode_means = bucket["mode_means"].get(mode, {})
            modes[mode] = {
                "hours": round(mode_seconds / 3600, 2),
                "heating_hours": round(bucket["mode_heating_seconds"].get(mode, 0.0) / 3600, 2),
                "heating_share_percent": round(
                    bucket["mode_heating_seconds"].get(mode, 0.0) / mode_seconds * 100, 1
                ) if mode_seconds > 0 else None,
                "target_mean_c": _mean(mode_means.get("target_c", [0.0, 0.0])),
                "living_mean_c": _mean(mode_means.get("living_c", [0.0, 0.0])),
                "bedroom_mean_c": _mean(mode_means.get("bedroom_mean_c", [0.0, 0.0])),
                "outdoor_mean_c": _mean(mode_means.get("outdoor_c", [0.0, 0.0])),
            }

        record: dict[str, Any] = {
            "date": day.isoformat(),
            "complete": complete,
            "coverage_percent": round(coverage, 1),
            "covered_hours": round(bucket["covered_seconds"] / 3600, 2),
            "hvac_coverage_percent": round(
                bucket["hvac_known_seconds"] / bucket["covered_seconds"] * 100, 1
            ) if bucket["covered_seconds"] > 0 else 0.0,
            "gas_m3": gas_value,
            "gas_valid": gas_valid,
            "gas_start_reading_age_min": start_reading[1] if start_reading else None,
            "gas_end_reading_age_min": end_reading[1] if end_reading else None,
            "outdoor_mean_c": outdoor,
            "outdoor_coverage_percent": round(outdoor_coverage, 1),
            "hdd18": hdd,
            "heating_hours": round(bucket["heating_seconds"] / 3600, 2),
            "target_mean_c": means.get("target_c"),
            "living_mean_c": means.get("living_c"),
            "bedroom_mean_c": means.get("bedroom_mean_c"),
            "bedroom_big_mean_c": means.get("bedroom_big_c"),
            "bedroom_eva_mean_c": means.get("bedroom_eva_c"),
            "bedroom_small_mean_c": means.get("bedroom_small_c"),
            "glass_mean_c": means.get("glass_c"),
            "experiment": full_experiment or observed_experiment,
            "experiment_id": full_experiment_id,
            "experiment_run_id": observed_experiment_id,
            "experiment_coverage_percent": round(experiment_coverage, 1),
            "modes": modes,
        }
        daily_profile.append(record)

    gas_split = _apply_gas_split(
        daily_profile,
        baseline_override_m3_per_day=baseline_override_m3_per_day,
        latest_day=report_day,
    )
    result.update(gas_split)
    result["gas_split_hourly_mode_profile"] = _summarise_hourly_mode_gas(
        samples,
        background_gas_m3_per_day=gas_split.get("gas_split_baseline_m3_per_day"),
        gas_per_heating_hour_m3=gas_split.get("gas_split_gas_per_heating_hour_m3"),
    )

    result["archive_days"] = len(daily_profile)
    result["valid_intervals"] = valid_intervals
    result["gap_intervals"] = gap_intervals
    result["daily_profile"] = daily_profile[-RETENTION_DAYS:]
    return result


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[1] == "append":
        append_sample(argv[2])
        return 0
    if len(argv) == 2 and argv[1] == "prune":
        prune_archive()
        return 0
    if len(argv) in (2, 3, 4) and argv[1] == "summary":
        baseline_override = safe_number(argv[2]) if len(argv) >= 3 else None
        report_date = argv[3] if len(argv) == 4 else None
        print(json.dumps(
            summarise_archive(
                baseline_override_m3_per_day=baseline_override,
                report_date=report_date,
            ),
            separators=(",", ":"),
            allow_nan=False,
        ))
        return 0
    print(
        "Usage: heating_study_logger.py append BASE64_JSON\n"
        "       heating_study_logger.py prune\n"
        "       heating_study_logger.py summary [BACKGROUND_GAS_M3_PER_DAY] [YYYY-MM-DD]",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv))
    except Exception as error:  # Fail non-zero so shell_command reports the failure.
        print(f"Heating Study archive error: {error}", file=sys.stderr)
        raise SystemExit(1)
