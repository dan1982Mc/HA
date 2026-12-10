"""Import daily solar CSV profiles as native Home Assistant statistics."""

from __future__ import annotations

import hashlib
import json
import logging
from datetime import date, datetime, time, timedelta
from math import isfinite
from typing import Any
from zoneinfo import ZoneInfo

import voluptuous as vol

from homeassistant.components.recorder.models import (
    StatisticData,
    StatisticMeanType,
    StatisticMetaData,
)
from homeassistant.components.recorder.statistics import async_add_external_statistics
from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.helpers.event import (
    async_call_later,
    async_track_state_change_event,
    async_track_time_interval,
)
from homeassistant.helpers.typing import ConfigType

DOMAIN = "solar_energy"
SOURCE_ENTITY = "sensor.solar_electricity_time_of_day_averages"
PROFILE_ATTRIBUTE = "daily_profile"
REFRESH_INTERVAL = timedelta(minutes=15)

_LOGGER = logging.getLogger(__name__)

PERIODS = {
    "daytime": ("Daytime · 08:00–18:00", "daytime_kwh"),
    "evening": ("Evening · 18:00–21:00", "evening_kwh"),
    "overnight": ("Overnight · 21:00–08:00", "overnight_kwh"),
}

CONFIG_SCHEMA = vol.Schema(
    {DOMAIN: vol.Schema({})},
    extra=vol.ALLOW_EXTRA,
)


def _daily_statistics(
    profile: list[dict[str, Any]],
    value_key: str,
    timezone: ZoneInfo,
) -> list[StatisticData]:
    """Build cumulative daily statistics from complete CSV-profile days."""
    by_date: dict[date, float] = {}

    for item in profile:
        if not isinstance(item, dict):
            continue
        try:
            day = date.fromisoformat(str(item["date"]))
            value = float(item[value_key])
        except (KeyError, TypeError, ValueError):
            continue
        if not isfinite(value) or value < 0:
            continue
        by_date[day] = round(value, 3)

    if not by_date:
        return []

    first_day = min(by_date)
    baseline_day = first_day - timedelta(days=1)
    baseline_start = datetime.combine(baseline_day, time(23, 0), tzinfo=timezone)

    # Daily statistics are timestamped at 23:00 local time. That makes each
    # row the final cumulative value for its calendar date, so HA's native
    # daily "change" reduction calculates the day's consumption correctly.
    statistics: list[StatisticData] = [
        {"start": baseline_start, "state": 0.0, "sum": 0.0}
    ]
    cumulative = 0.0

    for day in sorted(by_date):
        cumulative += by_date[day]
        sample_start = datetime.combine(day, time(23, 0), tzinfo=timezone)
        value = round(cumulative, 3)
        statistics.append(
            {
                "start": sample_start,
                "state": value,
                "sum": value,
            }
        )

    return statistics


async def _import_profile(hass: HomeAssistant, profile: object) -> None:
    """Import the retained complete-day profile when it changes."""
    if not isinstance(profile, list) or not profile:
        return

    digest = hashlib.sha256(
        json.dumps(profile, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    integration_data = hass.data[DOMAIN]
    if digest == integration_data.get("last_digest"):
        return

    try:
        timezone = ZoneInfo(hass.config.time_zone)
        for period, (name, value_key) in PERIODS.items():
            statistics = _daily_statistics(profile, value_key, timezone)
            if not statistics:
                continue

            metadata: StatisticMetaData = {
                "statistic_id": f"{DOMAIN}:{period}",
                "source": DOMAIN,
                "name": name,
                "unit_of_measurement": "kWh",
                "unit_class": "energy",
                "mean_type": StatisticMeanType.NONE,
                "has_sum": True,
            }
            async_add_external_statistics(hass, metadata, statistics)
    except Exception:  # noqa: BLE001
        _LOGGER.exception("Unable to import solar daily electricity statistics")
        return

    integration_data["last_digest"] = digest
    _LOGGER.info(
        "Queued native solar statistics for %s complete days across %s periods",
        len(profile),
        len(PERIODS),
    )


async def _import_current_profile(hass: HomeAssistant) -> None:
    """Import the current command-line sensor profile."""
    state = hass.states.get(SOURCE_ENTITY)
    if state is not None:
        await _import_profile(hass, state.attributes.get(PROFILE_ATTRIBUTE))


@callback
def _source_changed(hass: HomeAssistant, event: Event) -> None:
    """Import when the command-line sensor publishes a new daily profile."""
    new_state = event.data.get("new_state")
    if new_state is not None:
        # State listeners may be invoked from a worker thread by command_line.
        # HomeAssistant.add_job is thread-safe and schedules this coroutine
        # on the event loop before it calls Recorder's async statistics API.
        hass.add_job(
            _import_profile,
            hass,
            new_state.attributes.get(PROFILE_ATTRIBUTE),
        )


@callback
def _scheduled_refresh(hass: HomeAssistant, _now: datetime) -> None:
    """Retry after startup and periodically; unchanged profiles are skipped."""
    hass.add_job(_import_current_profile, hass)


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Set up the YAML-configured solar statistics bridge."""
    hass.data.setdefault(DOMAIN, {"last_digest": None})

    unsubscribe_state = async_track_state_change_event(
        hass,
        [SOURCE_ENTITY],
        lambda event: _source_changed(hass, event),
    )
    unsubscribe_interval = async_track_time_interval(
        hass,
        lambda now: _scheduled_refresh(hass, now),
        REFRESH_INTERVAL,
    )
    unsubscribe_startup = async_call_later(
        hass,
        30,
        lambda _now: hass.add_job(_import_current_profile, hass),
    )

    hass.data[DOMAIN]["unsubscribers"] = [
        unsubscribe_state,
        unsubscribe_interval,
        unsubscribe_startup,
    ]
    return True
