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


def summarise_archive(path: Path = CSV_PATH) -> dict[str, Any]:
    """Build daily records from valid consecutive 15-minute samples.

    Household gas remains a whole-house meter delta. Mode-level results are
    runtime and comfort indicators only; gas is never allocated to a mode.
    """
    result: dict[str, Any] = {
        "archive_days": 0,
        "archive_first_date": None,
        "archive_last_date": None,
        "last_sample_at": None,
        "sample_count": 0,
        "valid_intervals": 0,
        "gap_intervals": 0,
        "daily_profile": [],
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
    if len(argv) == 2 and argv[1] == "summary":
        print(json.dumps(summarise_archive(), separators=(",", ":"), allow_nan=False))
        return 0
    print(
        "Usage: heating_study_logger.py append BASE64_JSON\n"
        "       heating_study_logger.py prune\n"
        "       heating_study_logger.py summary",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv))
    except Exception as error:  # Fail non-zero so shell_command reports the failure.
        print(f"Heating Study archive error: {error}", file=sys.stderr)
        raise SystemExit(1)
