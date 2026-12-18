# Heating Study

The Heating Study compares thermostat experiments using measured household gas, outdoor conditions, heating runtime and indoor comfort. It keeps a detailed short-term 15-minute view while maintaining a separate 400-day archive for long-term comparisons.

## Dashboard sections

- **Weekly table** — rolling seven days of 15-minute aligned thermometer and thermostat history. Each value is the latest Recorder reading at or before its slot; values are not interpolated. The detailed table includes the T6, the faster-refreshing living-room SwitchBot reference, the three bedroom thermometers, the glass extension, outdoor temperature, active heating mode, target temperature and experiment label. The CSV export remains available.
- **History graphs** — seven-day Recorder graphs for room temperatures, outdoor sensors and the thermostat.
- **Comparison** — three comparison methods backed by the dedicated archive:
  - **Calendar periods:** compare any two complete weeks or months.
  - **Experiments:** compare two distinct runs, including separate runs that reuse the same experiment name.
  - **Heating modes:** compare operating runtime and temperature performance for two modes over a selected date range. Gas is deliberately not allocated to individual modes.
- **Experiment settings** — name and activate a test, configure the outdoor sensor and optionally enter a validated observed background-gas baseline, as well as review thermostat targets and schedule settings.
- **Measured gas** — a responsive 2:1 section layout on wide screens. The left contains the household-meter explanation and background-gas baseline/monthly table; the right contains an hourly stacked gas-by-mode chart, the daily measured-gas graph and manual baseline override. The hourly chart uses actual cumulative-meter increments between successive (normally hourly) meter reports. It distributes the estimated heating portion by active heating minutes in Away/Home/Night and the remaining household gas by time in mode. Hot water and cooking are included in that estimated remainder, so this is mode attribution, not separate boiler metering. Boost is grouped with Night; temporary window/manual states inherit the nearest stable mode where available.

## Comparison priorities

The comparison puts the energy outcome first, followed by heating performance and indoor comfort. Individual room diagnostics are collapsed by default.

### Energy outcome

- Measured whole-house gas total (m³).
- Average gas per valid meter-boundary day (m³/day).
- Measured household gas per heating-degree-day (m³/HDD), using an 18°C base.
- Heating degree days and the number of days with valid gas boundaries.
- Change in gas/HDD between A and B.
- **Weather-adjusted saving estimate** only when the observed background-gas baseline is greater than zero and both periods have valid gas and HDD data. The estimate subtracts the configured background gas/day, applies A's gas-above-background per HDD to B's HDD, and compares that expected B value with B's observed gas above background.

The gas meter measures the whole household, including hot water and cooking. Gas/HDD is therefore a household gas-intensity indicator, not a pure space-heating efficiency measurement. A zero manual background-baseline override enables automatic learning; a positive value takes precedence. The automatic baseline is the median of complete, valid days with no more than 15 minutes of thermostat heating and at least 95% HVAC coverage in the trailing 180 days. At least seven qualifying days are required. The comparison card uses this learned baseline automatically when the manual override is 0; before seven qualifying days exist, it does not treat the provisional summer-use fallback as an observed baseline. HDD is deliberately not a qualification condition because the purpose is to measure household gas use while space heating is not operating; HDD calculations and weather-normalised comparisons are unchanged. The monthly table reports average, median, sample count and gas-data coverage for each month represented in the existing archive. Monthly history is derived from the same 400-day CSV, not a second file, and therefore follows the same retention window. A zero baseline still disables the absolute weather-adjusted saving estimate only when no automatic baseline has yet been learned and the provisional fallback is not treated as an observed value.

### Heating performance and comfort

The main comparison shows heating runtime per complete day, average thermostat target, average outdoor temperature, average living-room temperature, combined average bedroom temperature and data coverage.

The collapsed room diagnostics show the separate big, Eva and small bedroom averages and the glass-extension average. They are secondary diagnostic indicators rather than the headline result.

### Heating-mode comparisons

The mode comparison reports mode duration per day, T6 heating runtime while in that mode, heating runtime as a share of the mode's duration, share of all heating runtime, average target and average living/bedroom/outdoor temperatures while the mode was active.

The household gas meter is not a mode-level gas meter. The comparison therefore does not claim that a mode consumed or saved a specific number of m³. Use experiment or calendar comparisons for gas outcomes.

## Dedicated 400-day archive

heating_study_logger.py writes one snapshot every 15 minutes to:

/config/heating_study/heating_study_15min.csv

The snapshot stores:
- Timestamp, actual interval duration and interval quality (baseline, ok or gap).
- Household cumulative gas meter value and the timestamp of its latest report.
- T6 heating action and active heating-control mode.
- Experiment name and whether experiment recording was active.
- Thermostat target, outdoor temperature, living-room reference, three bedrooms and glass-extension temperature.

The CSV is the durable source of truth. A command-line sensor exposes compact daily summaries to the comparison card and refreshes hourly; the raw archive still records every 15 minutes. The summary includes an explicit row for every calendar date between the first and last sample, including dates with no valid samples. That prevents a missing day from silently disappearing from a month or week comparison. The summary sensor is excluded from Recorder so its 400-day attribute profile is not repeatedly written to the main Home Assistant database. This does not change global Recorder retention for the other sensors.

The archive is pruned weekly to retain 400 days. Include /config/heating_study/ in Home Assistant backups.

### Daily data quality and gas boundaries

A daily record is complete when at least 95% of the expected 15-minute time is covered by valid adjacent samples. Gaps are not interpolated. Days that fail this threshold remain in the archive summary but are excluded from comparisons.

Daily gas is calculated from cumulative meter snapshots around local midnight. A boundary is accepted only when the nearest archive sample is within 90 minutes and the gas meter's latest report is no more than 120 minutes old. Both daily boundaries must be valid and the meter must not have decreased. The gas meter updates approximately hourly, so daily gas values are approximate and the age of the boundary reports is retained in the archive. A day without two valid boundaries is excluded from gas totals but may still contribute to temperature/runtime comparisons. A week, month or experiment gas total is shown only when every expected day has complete sample coverage and valid gas boundaries; otherwise the total is blank instead of summing a misleading subset. Average gas per valid day and valid-day counts remain visible.

Heating degree days are only calculated when outdoor-temperature coverage is at least 95% of the day's covered time. HDD is the sum of max(0, 18°C - daily mean outdoor temperature) for each eligible day.

### Experiment identity

An experiment run is identified by its name and the timestamp at which recording became active. Reusing a name later creates a separate selectable run. A daily record receives an experiment label only when the same active run covers at least 95% of that day's valid samples. Transition days are therefore excluded from experiment comparisons when the experiment changes during the day.

### Archive limitations

The archive starts when the logger is installed. It does not backfill historical 15-minute values, heating modes or experiment identities from Recorder. Comparisons will become more useful as the archive accumulates complete days. The retention window is 400 days; older daily records are pruned.

## Experiment name persistence

The experiment-name text helper deliberately has no YAML initial value. Home Assistant therefore restores the last entered name after a restart instead of resetting it to a default label. Set the desired name once after deploying this change if the previous startup override has already replaced it.

## Start a test

1. In Experiment settings, enter a clear test name such as Baseline, Test A or Test B.
2. Turn on Record this experiment before the new settings take effect.
3. Change thermostat targets, overnight times, boost times or boost parameters. The configuration log continues to record timestamped settings snapshots.
4. Turn experiment recording off when the test ends.

For useful gas comparisons, keep each test stable for at least 14 days where practical. Avoid changing several thermostat settings halfway through a test. Keep occupancy and hot-water habits broadly comparable between periods. Compare complete days only.

## Temperature sensors used

- sensor.tstat_838e9c_current_temperature: original T6 living-room temperature; retained for reference and fallback in the weekly view.
- sensor.meter_4a50_temperature: faster-refreshing living-room SwitchBot beside the T6. This is the preferred living-room reference.
- sensor.meter_7376_temperature: actual outdoor thermometer on the rear side; used for HDD.
- sensor.meter_3826_temperature: rear corner of the fully glazed extension.
- sensor.miaomiaoce_t2_da88_temperature: big bedroom.
- sensor.miaomiaoce_t2_8089_temperature: Eva bedroom.
- sensor.meter_53c4: small-bedroom SwitchBot.

## Installation / update

1. Copy heating-study-history-card.js into Home Assistant's /config/www/ directory, overwriting the previous file. Keep one Lovelace resource for /local/heating-study-history-card.js as a JavaScript module.
2. Copy heating_study_logger.py into /config/heating_study_logger.py.
3. Replace the active Energy package with Energy/slimmelezer_habits.yaml. This adds the archive sampling/pruning automations, the summary sensor and a Recorder exclusion for sensor.heating_study_archive.
**Recorder configuration note:** If Recorder already has an exclude section elsewhere in your Home Assistant configuration, merge sensor.heating_study_archive into that existing exclude.entities list instead of defining a second exclude section.
4. Replace the active Heating Study dashboard YAML with heating-study.yaml.
5. Restart Home Assistant so the package and command-line sensor are loaded.
6. Update the existing Lovelace resource URL with a new cache-busting query string, for example /local/heating-study-history-card.js?v=20261214-1. Do not add a duplicate resource.
7. Hard-refresh the Home Assistant browser. In Chrome on Windows, use Ctrl+Shift+R or Ctrl+F5.

The legacy heating_study_dashboard.yaml remains in the folder. The recommended active dashboard is heating-study.yaml.

## Existing energy attribution sensors

The Energy package retains its older time-weighted helper sensors for existing Energy-dashboard/history uses. They are estimates and are not used to calculate gas per Heating Study mode. The Heating Study archive records the actual whole-house gas meter and thermostat operating context separately.
