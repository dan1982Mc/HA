# Unused Room Lights – Automation Lab

This folder contains a development package and a separate YAML dashboard for the **Unused Room Lights** automation.

## Files

- `unused_room_lights_package.yaml`: eight adjustable timeout helpers, master and dry-run controls, per-zone readiness/countdown template sensors, and the shared action script.
- `Automation Lab dashboard.yaml`: independent Lovelace dashboard with room timeout controls, explicit per-room diagnostic reasons, readiness history, live target states, action counters, last outcome, and a 7-day attempt Logbook.
- The master automation is also included in the repository root `automations (curent_261204).yaml` snapshot, keeping the existing automation ID. Use this dated snapshot as the current full-automation reference; the separate root `automations.yaml` is older and should not be used to replace your live automation file.

## Installation

1. Ensure Home Assistant loads packages from a packages directory. The configuration commonly contains:

   ```yaml
   homeassistant:
     packages: !include_dir_named packages
   ```

   Do not add a second `homeassistant:` key if one already exists; add the `packages:` line under the existing key.

2. Copy `unused_room_lights_package.yaml` into the configured packages directory, for example `/config/packages/unused_room_lights_package.yaml`.

3. In `automations (curent_261204).yaml`, copy the complete `Unused Room Lights - Master` block (ID `1791468031017`) into your live `/config/automations.yaml`, replacing the existing block with the same ID. Do not replace the live file with the separate root `automations.yaml`, because that copy is older. **Install the package first**, because the revised automation depends on its helpers, template sensors, and script.

4. Restart Home Assistant (or reload the relevant helpers/template entities and automations). A full restart is the safest first installation because this package introduces new helper and template entities.

5. Copy `Automation Lab dashboard.yaml` into `/config/automation_lab_dashboard.yaml` and register it as a YAML dashboard. For example:

   ```yaml
   lovelace:
     dashboards:
       automation-lab:
         mode: yaml
         title: Automation Lab
         icon: mdi:flask
         show_in_sidebar: true
         filename: automation_lab_dashboard.yaml
   ```

   Merge this under any existing `lovelace:` key rather than creating a duplicate key. Alternatively, create a dashboard through **Settings → Dashboards** and select the YAML dashboard option, where available.

## Initial settings and safe testing

- Master enable: OFF on first installation (enable it manually after checking the sensors)
- Dry-run: OFF by default; it resets to OFF after every Home Assistant restart.
- Dry-run writes a Logbook entry describing what would be switched off; it does not switch the lights off.
- Keep Dry-run OFF for normal operation. Turn it ON temporarily to test decisions without sending light commands.
- The one-time initializer sets the original timeout values on first installation: Kitchen 15 min; Small bedroom 20 min; Bathroom 20 min; Big bedroom 20 min; Dining 15 min; Hallway/Eva evening lights 3 min; Living area 30 min; Eva bedroom 20 min.
- Each timeout can be adjusted from 1 to 60 minutes. The dashboard sliders are the single source of truth used by both the countdown/readiness sensors and the master automation.
- The initializer runs after Home Assistant startup or within one minute after a YAML quick reload. It records completion in `input_boolean.unused_room_lights_timeouts_initialized`. This helper has no fixed initial value, so it restores its state across restarts. Once ON, the initializer will not overwrite manually adjusted timeout values.
- The input_number helpers have no fixed `initial:` values, so Home Assistant can restore the last saved slider values. The readiness/countdown template sensors recalculate on helper changes and refresh at least once per minute.
- Unknown/unavailable assigned sensors prevent a zone from becoming ready.

## Preserved assumptions to review

- Room-to-sensor assignments are unchanged from the previous automation. Some assignments have names suggesting another room; verify their actual physical coverage before enabling real switch-off.
- Dining still uses `binary_sensor.contactsensor_front_door` as its sole occupancy proxy. The OFF state is treated as the no-activity/closed condition, matching the prior automation; a contact sensor is not motion detection.
- The combined Hallway + Eva evening-light condition is preserved as 23:00–20:00, meaning it is paused from 20:00 to 23:00. Change this only after confirming the intended schedule.
- The shared Hallway/Eva evening zone turns off both `light.eva_light` and `light.hal_lights_all` together, as before.

## Diagnostics and action outcomes

The Diagnostics view no longer repeats eight room cards. Its live exception table lists only rooms that have a target light ON (or unavailable) while readiness is OFF, shows the exact status-sensor reason, and reports the state of every target light in that room. Active/unavailable activity inputs are named in the reason; timeout countdowns and the Hallway/Eva pause are shown there too. Rooms with all target lights OFF are omitted because no switch-off is needed.

The four room action counters (`counter.unused_room_lights_action_success`, `counter.unused_room_lights_action_failed`, `counter.unused_room_lights_action_dry_run` and `counter.unused_room_lights_action_blocked`) are defined in this package with `restore: true`. Counter YAML helpers do not support the normal YAML reload; after adding or changing these counter definitions, perform a full Home Assistant restart. The Diagnostics view displays a setup warning instead of missing-entity rows when any counter has not loaded.

The shared room handler records each eligible execution:
- **DRY RUN:** records the simulated switch-off without sending a light command.
- **BLOCKED:** the master permission or readiness condition changed before execution.
- **SUCCESS:** all target light entities reported OFF within 10 seconds of the OFF command.
- **FAILURE:** one or more target lights did not confirm OFF within 10 seconds.

Each handler execution updates the last-action timestamp, room and outcome, increments its persistent result counter, and creates a Logbook event. The Diagnostics page shows the latest result, cumulative counters, a 12-hour readiness history and a 7-day Logbook audit of attempts plus target-light state changes. The counters restore across restarts; the Logbook's actual historical retention depends on Home Assistant Recorder settings.

## Important behaviour

The timer age is calculated from the latest state change among the assigned sensors and any target light that is currently ON. This prevents a target light being switched ON after a long inactive period from being immediately switched OFF. For grouped lights, the group entity's own state changes are what the automation can observe; switching another member ON while the group is already ON may not change the group's `last_changed` timestamp.

### Toilet diagnostics dependencies

The package creates the toilet status/eligibility sensors, tuning controls, retry button, timer, last-result fields and statistics counters. If these appear as **Entity not found**, confirm that this file is installed in the active packages directory (for example `/config/packages/unused_room_lights_package.yaml`), that `configuration.yaml` includes that directory under `homeassistant: packages:`, and restart Home Assistant.

The following dependencies are intentionally external to this package and must already exist with these exact entity IDs:

- `counter.toilet_door_cycles`: existing Counter helper. If missing, create a Counter helper with initial value 0, step 1, minimum 0, maximum 2, and restore enabled.
- `binary_sensor.toilet_door_contact`: physical toilet door contact.
- `sensor.toilet_light_sensor_illuminance`: physical illuminance sensor.
- `switch.bot_3061_toilet_2`: physical toilet light switch.

The package defines `input_boolean.toilet_controls_initialized`, which is the persistent one-time initialization marker used by the `Toilet - Initialize Tuning Controls` automation. That automation loads 35-minute door-cycle reset, 10-minute stable-closed delay, 50 lx threshold and 10-second switch confirmation defaults only once, then enables dry-run and marks initialization complete. It retries once per minute as well as on Home Assistant startup, so it can also run after a YAML quick reload. Do not set an `initial:` value on the marker: its restored ON state prevents defaults from overwriting future adjustments.

The four Toilet numeric helpers use box mode in the dashboard so their currently stored values are visible and editable. The displayed values are the active settings used by the automation.

### Hallway and Eva template entity IDs

An earlier install registered the Hallway/Eva entities with the repeated wording `Hallway Hallway Eva`. Home Assistant retains registered entity IDs when a template's `default_entity_id` changes, so the package, master automation and dashboard now consistently use the existing registry IDs:

- `binary_sensor.unused_room_lights_hallway_hallway_eva_ready`
- `sensor.unused_room_lights_hallway_hallway_eva_status`

Do not rename these entities unless you also update all package, automation and dashboard references. This avoids **Entity not found** errors on an existing installation.

## Exact Home Assistant dashboard file path

The YAML dashboard entry in `configuration.yaml` uses `filename: automation_lab_dashboard.yaml`. Home Assistant resolves this relative to the main `/config` directory. Therefore the live file must be exactly:

`/config/automation_lab_dashboard.yaml`

Do not leave it only in `/config/packages/` or `/config/Unused Room Lights/`. Copy the contents of this repository file into that root-level file. After saving, open Automation Lab and use the dashboard three-dot menu → **Refresh**. A browser hard refresh alone does not reload YAML dashboard configuration.

The dashboard YAML itself starts with `views:` (the title is already supplied by the dashboard registration) and contains three explicit masonry views: Room timers, Diagnostics and Toilet diagnostics.
