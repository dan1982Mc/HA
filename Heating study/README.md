# Heating Study

The Heating Study is designed to compare real thermostat settings with measured household gas use, while retaining a detailed view of room temperatures and how the heating system operated.

## Dashboard sections

- **Weekly table** — rolling seven days of 15-minute aligned thermometer and thermostat history. Each value is the latest Recorder reading at or before its slot; values are not interpolated. The four top indicators compare the current 08:30-to-latest-completed-slot window with the same window one day earlier: approximate T6 heating hours, bedroom temperature lag hours, estimated time-weighted heating gas and the gas difference. Yesterday's values are shown alongside the current values. Heating and bedroom figures are 15-minute estimates; estimated heating gas uses `sensor.slimmelezer_gas_heating_time_weighted`, whose source meter normally updates about hourly, so its boundary readings are approximate. The daily window refresh is aligned to 08:30. The table includes the T6, the faster-refreshing living-room SwitchBot reference, the three bedroom thermometers, the glass-extension sensor, the configured outdoor thermometer, the active thermostat mode, target temperature and experiment label.
- **History graphs** — seven-day Recorder graphs for the room thermometers, outdoor sensors and thermostat.
- **Period comparison** — compare two complete calendar weeks or months using Recorder long-term statistics. The primary metric is measured total gas, with average gas per day and gas per heating-degree-day (HDD) when outdoor data is complete. It also compares targets, the T6 and living-room temperatures, bedrooms, glass extension, outdoor temperature and experiment names.
- **Experiment settings** — name and activate a test, configure the outdoor sensor and optionally enter an observed background-gas baseline, as well as review the thermostat target and schedule settings.
- **Measured gas** — a simple daily gas-meter graph. It does not show estimated gas allocation by heating mode.

## Installation / update

1. Copy `heating-study-history-card.js` into Home Assistant's `/config/www/` directory, overwriting the previous file.
2. Keep one Lovelace resource for `/local/heating-study-history-card.js` as a JavaScript module. Both custom cards are registered by this same file; no second resource is required. After replacing the file, update the resource URL with a new cache-busting query string, for example `/local/heating-study-history-card.js?v=20261202-4`. Do not add a duplicate resource.
3. Replace the active Heating Study dashboard YAML with `heating-study.yaml`.
4. Update the Energy package from `Energy/slimmelezer_habits.yaml` only when its package changes, then restart Home Assistant so any helper, template sensor and automation changes are loaded.
5. Hard-refresh the Home Assistant browser after replacing the JavaScript file. In Chrome on Windows, use Ctrl+Shift+R or Ctrl+F5.

The legacy `heating_study_dashboard.yaml` remains in the folder. The recommended active dashboard is `heating-study.yaml`.

## Start a test

1. In Experiment settings, enter a clear test name such as Baseline, Test A or Test B.
2. Turn on Record this experiment before the new settings take effect.
3. Change thermostat targets, overnight times, boost times or boost parameters. The configuration log records timestamped snapshots of the relevant settings and actual T6 target.
4. Turn experiment recording off when the test ends. The period-comparison view will show the experiment names present in each selected period. The last 50 setting-change events are retained in the configuration-log sensor and can be exported from the weekly view.

Keep each test period as stable as practical. For useful comparisons, use complete seven-day blocks (or preferably 14-day blocks if household hot-water use varies substantially), and avoid changing several thermostat settings halfway through a test. Keep occupancy and hot-water habits broadly comparable between periods.

## Temperature sensors used

- `sensor.tstat_838e9c_current_temperature`: original T6 living-room temperature; retained for reference and fallback.
- `sensor.meter_4a50_temperature`: faster-refreshing living-room SwitchBot beside the T6. This is the preferred living-room reference for room-temperature differences; the T6 reading remains visible alongside it.
- `sensor.meter_7376_temperature`: actual outdoor thermometer on the rear side. This is the default selected source for outdoor long-term statistics and HDD comparisons.
- `sensor.meter_3826_temperature`: rear corner of the fully glazed extension, tracked separately and compared with the trusted living-room reference.
- `sensor.miaomiaoce_t2_da88_temperature`: big bedroom.
- `sensor.miaomiaoce_t2_8089_temperature`: Eva bedroom.
- `sensor.meter_53c4`: small-bedroom SwitchBot.

In the 15-minute table, bedroom and glass-extension differences are calculated against `sensor.meter_4a50_temperature`. The T6 is used as a fallback only for slots where the SwitchBot reference has no recorded value; the CSV identifies which reference was used. The outdoor value follows the configured outdoor thermometer, with the rear sensor as its default/fallback. The actual rear sensor is also included as a separate field in the CSV.

## Gas measurement and comparison

- **The measured household gas meter is the primary gas metric.** The Heating Study no longer allocates gas to heating, idle, home/away, overnight, boost or window modes.
- The gas meter normally refreshes approximately once per hour. The 15-minute table therefore does not calculate gas per 15-minute slot. Each daily summary uses the cumulative meter reading at or before the local midnight boundaries and shows how old the boundary readings were. The resulting daily value is an approximate calendar-day delta, not a falsely precise 15-minute measurement.
- The daily table separately reports approximate T6 heating hours and the share of those heating slots by active thermostat mode. These are operational context only; no m³ is attributed to them.
- Week/month comparisons report the measured total gas delta, average measured gas per day, mean indoor/outdoor temperatures and measured total gas per HDD. HDD is shown only when every day in the selected period has a valid outdoor mean.
- An optional **background-gas baseline** can be entered in m³/day. Keep it at zero until you have measured a representative low/no-space-heating baseline over several days. When entered, the comparison also shows gas above that baseline. This is a secondary view only; the measured total gas remains the primary result. Do not treat shower/cooking gas as a precise fixed subtraction.
- The Energy package retains its older general heating/idle time-weighted helper sensors for existing Energy-dashboard/history uses. They are estimates and are not used by this Heating Study.

## History and database

The detailed table is limited to the latest seven days of Recorder history. The comparison view uses Home Assistant long-term statistics, so there is no need to increase global Recorder retention. Long-term comparison statistics begin accumulating as eligible sensors report; Home Assistant cannot backfill statistics for the period before a sensor was added or made eligible.

## Recent thermometer additions

Added 2026-11-30:
- Living-room reference: `sensor.meter_4a50_temperature`.
- Rear outdoor thermometer: `sensor.meter_7376_temperature`.
- Glass-extension rear-corner thermometer: `sensor.meter_3826_temperature`.

All three are included in the weekly data and CSV export, and where long-term statistics are available they are included in period comparisons.
