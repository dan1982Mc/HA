# Heating Study

The Heating Study dashboard has four main functions:

- **Weekly detail** — seven days of 15-minute aligned thermometer and thermostat history, daily gas-meter deltas, time-weighted heating gas by active mode, experiment labels, Echo reference readings and CSV exports.
- **History graphs** — Recorder graphs for room thermometers, thermostat and outdoor reference, where available.
- **Period comparison** — compare any two complete calendar weeks or months using Recorder long-term statistics. Includes measured total gas, estimated heating gas by automation mode, average target/room/outdoor temperatures, recorded experiment names and gas per heating-degree-day when every day has outdoor data.
- **Experiment settings / Gas attribution** — edit the test name and recording flag, configure the outdoor thermometer entity, adjust thermostat targets and schedule/boost settings, and inspect estimated gas attribution.

## Installation / update

1. Copy heating-study-history-card.js into Home Assistant's /config/www/ directory.
2. Keep the existing Lovelace resource /local/heating-study-history-card.js as a JavaScript module. Both custom cards are registered by this same file; no second resource is required.
3. Replace the active Heating Study dashboard YAML with heating-study.yaml.
4. Update the Energy package from Energy/slimmelezer_habits.yaml, then restart Home Assistant so the new helpers, template sensors and automations are loaded.
5. Hard-refresh the Home Assistant browser after replacing the JavaScript file.

The legacy heating_study_dashboard.yaml remains in the folder and has its small-bedroom thermometer label and room-balance diagnosis corrected. The recommended active dashboard is heating-study.yaml.

## Start a test

1. In Experiment settings, enter a test name such as Baseline, Test A or Test B.
2. Turn on Record this experiment before the new settings take effect.
3. Change thermostat targets, overnight times, boost times or boost parameters. The configuration log records timestamped snapshots of the relevant settings and actual T6 target.
4. Turn experiment recording off when the test ends. The period-comparison view will show the experiment names present in each selected period. The last 50 setting-change events are retained in the configuration-log sensor and can be exported from the weekly view.

## Outdoor thermometer

When an actual outdoor thermometer is installed, enter its Home Assistant temperature entity ID in Outdoor thermometer entity ID, for example sensor.actual_outdoor_temperature. Use a measured, shaded outdoor sensor rather than a forecast entity. The generated sensor.heating_study_outdoor_temperature becomes available once the selected source reports a numeric reading. Historical outdoor statistics begin accumulating from that point; they are not backfilled.

## Gas attribution and accuracy

- The household gas meter is the measured total.
- Existing time-weighted logic estimates gas used during T6 heating demand versus idle/off time.
- The new mode split further allocates the estimated heating portion between normal home, away, overnight, bedroom boost, window protection, boost-plus-window, manual/disabled and unknown modes.
- Allocation assumes gas flow is uniform between gas-meter updates. It is an estimate, not direct boiler gas-flow measurement. P1 gas updates are less frequent than the 15-minute temperature snapshots, so gas is summarized daily and by week/month rather than presented as false 15-minute readings.
- Shower gas remains an overlapping time-share estimate; do not add it to heating and other gas as a separate exclusive category.
- New mode totals start accumulating after this package update. Earlier data is not backfilled.

## History and database

The detailed table remains limited to the latest seven days of Recorder history. The comparison view uses Home Assistant long-term statistics from eligible sensors, so there is no need to increase global Recorder retention. Long-term comparisons become useful as new statistics accumulate; they cannot reconstruct mode attribution for periods before this upgrade.


## Additional thermometers (added 2026-11-30)

- `sensor.meter_4a50_temperature`: faster-refreshing living-room reference thermometer beside the T6. The T6 reading remains visible; the SwitchBot is the preferred measured room-temperature reference.
- `sensor.meter_7376_temperature`: actual outdoor thermometer on the rear side. It is shown directly in the weekly table and is the default source for outdoor long-term statistics and heating-degree-day comparisons.
- `sensor.meter_3826_temperature`: rear corner of the fully glazed extension, tracked separately to observe that space.

The weekly table and CSV include these sensors. Period comparison includes their mean temperatures and the living-room reference minus T6 difference. The configured outdoor source can still be changed in Experiment settings.
