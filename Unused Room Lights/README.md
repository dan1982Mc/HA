# Unused Room Lights – Automation Lab

This folder contains a development package and a separate YAML dashboard for the **Unused Room Lights** automation.

## Files

- `unused_room_lights_package.yaml`: eight adjustable timeout helpers, master and dry-run controls, per-zone readiness/countdown template sensors, and the shared action script.
- `Automation Lab dashboard.yaml`: independent Lovelace dashboard with timeout sliders, sensor/light states, countdown status, readiness history, and Logbook diagnostics.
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
- Dry-run: ON by default
- Dry-run writes a Logbook entry describing what would be switched off; it does not switch the lights off.
- Turn Dry-run OFF only after verifying the room sensor assignments and timeout behaviour.
- The initial timeout values are preserved from the previous automation: Kitchen 15 min; Small bedroom 20 min; Bathroom 20 min; Big bedroom 20 min; Dining 15 min; Hallway/Eva evening lights 3 min; Living area 30 min; Eva bedroom 20 min.
- Each timeout can be adjusted from 1 to 60 minutes. Timeout values restore from their last saved states across Home Assistant restarts. On first installation, set the sliders to the recommended values listed above. The readiness/countdown template sensors recalculate on helper changes and refresh at least once per minute.
- Unknown/unavailable assigned sensors prevent a zone from becoming ready.

## Preserved assumptions to review

- Room-to-sensor assignments are unchanged from the previous automation. Some assignments have names suggesting another room; verify their actual physical coverage before enabling real switch-off.
- Dining still uses `binary_sensor.contactsensor_front_door` as its sole occupancy proxy. The OFF state is treated as the no-activity/closed condition, matching the prior automation; a contact sensor is not motion detection.
- The combined Hallway + Eva evening-light condition is preserved as 23:00–20:00, meaning it is paused from 20:00 to 23:00. Change this only after confirming the intended schedule.
- The shared Hallway/Eva evening zone turns off both `light.eva_light` and `light.hal_lights_all` together, as before.

## Important behaviour

The timer age is calculated from the latest state change among the assigned sensors and any target light that is currently ON. This prevents a target light being switched ON after a long inactive period from being immediately switched OFF. For grouped lights, the group entity's own state changes are what the automation can observe; switching another member ON while the group is already ON may not change the group's `last_changed` timestamp.

### Existing toilet door-cycle counter dependency

The toilet automations continue to use `counter.toilet_door_cycles`, which was already referenced by the previous toilet automations. It is intentionally not redefined in this package to avoid creating a duplicate if it is already a UI helper. Before enabling the package, confirm that this existing counter entity is present in **Settings → Devices & services → Helpers**. If it is missing, create a Counter helper with entity ID `counter.toilet_door_cycles`, initial value 0, step 1, minimum 0, maximum 2, and restore enabled.

### Hallway template entity ID after an earlier package install

An earlier version named the hallway template entities with the repeated wording `Hallway Hallway Eva`. If that earlier package was already loaded, Home Assistant may have kept these entity IDs in its entity registry because changing `default_entity_id` does not rename an entity that already has a `unique_id`. Check **Settings → Devices & services → Entities** for `binary_sensor.unused_room_lights_hallway_hallway_eva_ready` and `sensor.unused_room_lights_hallway_hallway_eva_status`. If present, rename them to `binary_sensor.unused_room_lights_hallway_eva_ready` and `sensor.unused_room_lights_hallway_eva_status` respectively, or update the dashboard and automation references to match the entity IDs retained in your registry.

## Exact Home Assistant dashboard file path

The YAML dashboard entry in `configuration.yaml` uses `filename: automation_lab_dashboard.yaml`. Home Assistant resolves this relative to the main `/config` directory. Therefore the live file must be exactly:

`/config/automation_lab_dashboard.yaml`

Do not leave it only in `/config/packages/` or `/config/Unused Room Lights/`. Copy the contents of this repository file into that root-level file. After saving, open Automation Lab and use the dashboard three-dot menu → **Refresh**. A browser hard refresh alone does not reload YAML dashboard configuration.

The dashboard YAML itself starts with `views:` (the title is already supplied by the dashboard registration) and contains three explicit masonry views: Room timers, Diagnostics and Toilet diagnostics.
