# Dedicated 15-minute electricity archive

This logger records only household electricity use for solar-panel and battery sizing. It does not extend Home Assistant Recorder retention and does not copy other entities into the archive.

## What it records

The automation samples the existing cumulative meter entity `sensor.slimmelezer_electricity_total` every 15 minutes and calculates the difference from the previous successful sample.

The CSV columns are:

- `interval_start` and `interval_end`: local, timezone-aware interval boundaries
- `duration_minutes`: actual elapsed time between readings
- `consumption_kwh`: electricity used during that interval
- `average_power_w`: average power over the actual interval
- `meter_start_kwh` and `meter_end_kwh`: cumulative meter values used for the calculation
- `quality`: `ok`, `gap`, `long_gap`, or `meter_reset`

If Home Assistant is unavailable for longer than 20 minutes, the next row records the actual elapsed interval and marks it as a gap. It never labels a multi-hour aggregate as a normal 15-minute interval. If the cumulative meter falls unexpectedly, that interval is marked `meter_reset` and its consumption is left blank.

## Installation

1. Copy `Energy/solar_energy_logger.py` from this repository to `/config/solar_energy_logger.py` in Home Assistant. The script creates `/config/solar_energy/` and the CSV automatically.
2. Copy `Energy/custom_components/solar_energy/` to `/config/custom_components/solar_energy/` in Home Assistant.
3. Copy the updated `Energy/slimmelezer_habits.yaml` package into the location where the existing Energy package is loaded.
4. Restart Home Assistant so the package and Solar Energy Statistics custom integration load.

No File integration, Recorder allowlist, extra database, or global Recorder retention change is required.

## Operation

- The first successful run establishes the cumulative meter baseline. It does not create a false first interval.
- The first CSV row is written at the following 15-minute run.
- The CSV is stored at `/config/solar_energy/electricity_15min.csv`.
- A weekly Sunday cleanup removes rows older than 400 days. The extra retention is a buffer so the summary can build a full rolling year of qualifying complete days despite partial boundary days and occasional data gaps. This keeps a 400-day rolling archive (up to one extra week until the next cleanup).
- The archive is inside `/config`, so include it in Home Assistant backups.
- No historical 15-minute data is backfilled. Existing long-term statistics remain available separately for older hourly/monthly trends.

## Dashboard checks

The Solar & battery view shows whether a baseline has been initialized, the last successful sample time, the last interval's kWh and duration, and its quality result.

## Time-of-day averages

The Solar & battery dashboard also shows average daily electricity use in three local-time periods:

- Daytime: 08:00–18:00
- Evening: 18:00–21:00
- Overnight: 21:00–08:00

The updated Python logger provides a read-only `summary` command. A Home Assistant command-line sensor runs it every 15 minutes and exposes the three averages and their shares of the daily total. Averages use only the latest 365 qualifying complete days from the dedicated CSV (or all qualifying days available while the archive is still building). Each period must have at least 98% of its expected duration in valid `ok` intervals. Partial days and days affected by missing intervals or meter resets are excluded. The displayed date range and number of complete days make the available sample period visible. The 400-day retention window provides enough buffer to reach 365 complete days.

The first time-of-day averages appear after the archive contains at least one complete day. No historical 15-minute readings are backfilled.

## Native daily electricity chart

The 30-day `Daily electricity consumption` card uses Home Assistant's native `statistics-graph` card in stacked-bar mode. Its three independently selectable legend series are daytime (08:00–18:00), evening (18:00–21:00), and overnight (21:00–08:00). The custom `solar_energy` integration imports the complete daily profiles exposed by the existing command-line sensor as three external long-term statistic series (`solar_energy:daytime`, `solar_energy:evening`, and `solar_energy:overnight`). It imports only complete days from the dedicated CSV, and reuses the same daily values when a profile is unchanged. The graph displays the latest 30 calendar days. These are three compact statistics series; this does not extend raw Recorder state history or change global Recorder retention.

## Rolling 30-day comparison

The Solar & battery dashboard compares the energy-year daily electricity and gas averages with a rolling 30-day daily average. A package automation requests the retained hourly long-term statistics for the two cumulative meter entities and updates helper values once per hour. This uses Home Assistant's existing hourly statistics rather than extending raw Recorder history. The comparison is shown only when the returned statistics cover at least 29.5 days and include at least 706 hourly records.

## Daytime pop-up breakdown

Clicking the main daytime row (08:00–18:00) opens a pop-up with three sub-period averages calculated from the same 15-minute CSV archive:

- Morning: 08:00–10:00
- Main solar window: 10:00–16:00
- Late afternoon: 16:00–18:00

The pop-up reports average kWh per day and each sub-period's share of total daily electricity consumption. The total daytime row shows the combined daytime share of the whole day; it is not shown as 100%. The three daytime sub-period shares therefore add up to the overall daytime percentage, not to 100%. It uses the same complete-day filter as the main daytime, evening and overnight averages.


## Provisional PV panel estimate

The dashboard continues to show a provisional panel estimate while the seasonal record is incomplete. It annualises the average daily electricity use observed so far to 365 days and divides by the assumed yield of 435 Wp panels at 875 kWh/kWp/year. The dashboard labels this result as provisional until 365 qualifying complete days are available. Even after that threshold, it is an annual-energy match only; it does not yet model roof orientation, shading, inverter limits or solar self-consumption.

## Interval-based battery scenarios

The logger also evaluates each complete local 18:00–08:00 night using the individual valid 15-minute consumption intervals. It compares nominal battery capacities of 0, 2.5, 5, 7.5 and 10 kWh. Each night is modelled independently with the battery assumed to be fully charged at 18:00, 90% usable capacity and 95% discharge efficiency. The results report average delivered energy per night, the share of night demand covered, and the percentage of nights fully covered. At least 30 complete nights are required before the dashboard displays the comparison.

This is a night-load coverage simulation, not yet a full PV/battery dispatch model: it does not determine whether daytime solar surplus can charge the battery, and it does not apply charge/discharge power limits or a battery reserve setting. The CSV retains 400 days, while the simulator uses at most the latest 365 qualifying complete nights.


## Monthly profiles, weekday/weekend, data quality and demand peaks

The `summary` command now publishes additional compact attributes from the same 15-minute archive:

- `monthly_profiles`: one entry per calendar month, showing the number of qualifying complete days, average daily total/daytime/evening/overnight use, the three daytime sub-period averages, valid and invalid interval counts, expected and estimated missing quarter-hour intervals, data coverage percentage, the number of near-quarter-hour samples eligible for peak analysis, and the highest observed 15-minute average demand for that month.
- `weekday_weekend_profiles`: average daily consumption profiles for Monday–Friday and Saturday–Sunday, based on qualifying complete days.
- `data_quality`: archive-wide row counts, valid/invalid interval counts, gap/long-gap/meter-reset counts, estimated missing quarter-hour intervals, valid covered minutes, observed time span, valid-data percentage, and first/last sample timestamps.
- `peak_15min_demand_w` and related attributes: the highest average power from valid intervals lasting 12–18 minutes, its timestamp and interval duration, the number of eligible intervals, the average of each complete day's maximum, and the highest demand by the five existing time-of-day periods.

A complete day still requires at least 98% valid coverage in each consumption period. Monthly average consumption uses qualifying complete days only. Monthly data quality uses the union of valid interval coverage divided by the observed time window for that month, so overlapping intervals cannot inflate the percentage. Month boundaries are clipped to the first and last timestamps available in the archive.

The original 15-minute interval rows remain in `electricity_15min.csv`; the logger does not copy tens of thousands of raw samples into Home Assistant entity attributes. The existing battery scenarios continue to use individual valid readings directly. Peak-demand calculations only use valid intervals between 12 and 18 minutes, so longer gaps are not mislabelled as 15-minute demand. The month-by-month profiles are aggregated attributes and can be used by the dashboard without duplicating the raw archive.
