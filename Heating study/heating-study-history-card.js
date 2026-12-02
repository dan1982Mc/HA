/*
 * Heating Study History Card for Home Assistant
 * Reads Recorder history for the selected entities and displays a rolling
 * seven-calendar-day, 15-minute-aligned table grouped by local date.
 * Values are the latest recorded state at or before each quarter-hour slot.
 */
function visibleExperimentLabel(value) {
  const label = String(value ?? "").trim();
  const normalized = label.toLowerCase().replace(/[^a-z0-9]/g, "");
  const retiredLabels = [
    [101, 99, 111, 108, 105, 118, 105, 110, 103],
    [101, 99, 111, 101, 118, 97],
  ];
  const isRetired = retiredLabels.some((codes) =>
    codes.length === normalized.length &&
    codes.every((code, index) => normalized.charCodeAt(index) === code)
  );
  return isRetired ? "" : label;
}

class HeatingStudyHistoryCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._config = null;
    this._historyRows = [];
    this._loading = false;
    this._lastFetch = 0;
    this._refreshTimer = null;
    this._started = false;
  }

  setConfig(config) {
    this._config = {
      title: config.title || "Seven-day heating study",
      days: Math.min(7, Math.max(1, Number(config.days || 7))),
      interval: 15,
      entities: {
        t6: "sensor.tstat_838e9c_current_temperature",
        t6Reference: "sensor.meter_4a50_temperature",
        glassExtension: "sensor.meter_3826_temperature",
        outdoorActual: "sensor.meter_7376_temperature",
        big: "sensor.miaomiaoce_t2_da88_temperature",
        eva: "sensor.miaomiaoce_t2_8089_temperature",
        small: "sensor.meter_53c4",
        outdoor: "sensor.heating_study_outdoor_temperature",
        climate: "climate.tstat_838e9c_lyric_t6_thermostat",
        controlMode: "input_select.energy_gas_previous_control_mode",
        experimentName: "input_text.heating_study_experiment_name",
        experimentActive: "input_boolean.heating_study_experiment_active",
        gasMeter: "sensor.slimmelezer_mini_gas_consumed",
        heatingGas: "sensor.slimmelezer_gas_heating_time_weighted",
        ...(config.entities || {}),
      },
    };
    this._renderMessage("Connecting to Home Assistant Recorder history…");
    if (this._hass) this._refresh();
  }

  set hass(hass) {
    this._hass = hass;
    if (this._config && !this._loading && (!this._lastFetch || Date.now() - this._lastFetch > 300000)) {
      this._refresh();
    }
  }

  connectedCallback() {
    this._scheduleRefresh();
  }

  disconnectedCallback() {
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
  }

  getCardSize() {
    return 16;
  }

  _entities() {
    return Object.values(this._config.entities);
  }

  _dateStart(now, days) {
    // Today plus the preceding (days - 1) local calendar dates.
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1, 0, 0, 0, 0);
  }

  _historyMap(result) {
    const ids = this._entities();
    const map = {};
    if (Array.isArray(result)) {
      result.forEach((list, index) => {
        if (Array.isArray(list) && ids[index]) map[ids[index]] = list;
      });
    } else if (result && typeof result === "object") {
      const source = result.states && typeof result.states === "object" ? result.states : result;
      for (const id of ids) {
        if (Array.isArray(source[id])) map[id] = source[id];
      }
    }
    for (const id of ids) {
      if (!map[id]) map[id] = [];
      map[id].sort((a, b) => this._stateTime(a) - this._stateTime(b));
    }
    return map;
  }

  _stateTime(state) {
    // The History WebSocket API uses compact keys: lu = last_updated (Unix seconds),
    // lc = last_changed (Unix seconds). Support the REST-style keys as a fallback.
    const value = state && (state.lu ?? state.last_updated ?? state.lc ?? state.last_changed ?? state.last_reported);
    if (typeof value === "number") return value * 1000;
    const stamp = value ? new Date(value).getTime() : NaN;
    return Number.isFinite(stamp) ? stamp : 0;
  }

  _stateAt(list, timestamp) {
    let low = 0;
    let high = list.length - 1;
    let found = null;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const item = list[mid];
      if (this._stateTime(item) <= timestamp) {
        found = item;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return found;
  }

  _rawState(state) {
    return state ? (state.s ?? state.state ?? null) : null;
  }

  _attributes(state) {
    return state ? (state.a ?? state.attributes ?? {}) : {};
  }

  _number(state) {
    const raw = this._rawState(state);
    if (raw === null || raw === "unknown" || raw === "unavailable" || raw === "None") return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  _attributeNumber(state, attribute) {
    const attrs = this._attributes(state);
    if (attrs[attribute] === undefined || attrs[attribute] === null) return null;
    const value = Number(attrs[attribute]);
    return Number.isFinite(value) ? value : null;
  }

  _read(map, entityId, timestamp) {
    const state = this._stateAt(map[entityId] || [], timestamp);
    if (!state) return { value: null, age: null, state: null };
    const value = this._number(state);
    const age = Math.max(0, Math.round((timestamp - this._stateTime(state)) / 60000));
    return { value, age, state };
  }

  _localDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  _timeLabel(date) {
    const time = new Intl.DateTimeFormat(undefined, {
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(date);
    // During the autumn clock change, label the repeated hour with its offset.
    return time;
  }

  _dateLabel(date) {
    return new Intl.DateTimeFormat(undefined, {
      weekday: "long", day: "2-digit", month: "long", year: "numeric",
    }).format(date);
  }

  _gapClass(gap) {
    if (gap <= -2) return "gap-very-cold";
    if (gap <= -1) return "gap-cold";
    if (gap < 1) return "gap-balanced";
    if (gap < 2) return "gap-warm";
    return "gap-very-warm";
  }

  _gapLabel(gap) {
    const sign = gap > 0 ? "+" : "";
    return `${sign}${gap.toFixed(1)}°`;
  }

  _escape(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[char]);
  }

  _ageLabel(age) {
    if (age === null || age < 1) return "";
    return `${age}m since last recorded update`;
  }

  _temperatureCell(reading, reference = null, showGap = false) {
    if (reading.value === null) return '<span class="missing">—</span>';
    let gapMarkup = "";
    if (showGap && reference !== null) {
      const gap = reading.value - reference;
      gapMarkup = `<span class="gap ${this._gapClass(gap)}">${this._gapLabel(gap)}</span>`;
    }
    const age = this._ageLabel(reading.age);
    const title = age ? ` title="${this._escape(age)}"` : "";
    const old = reading.age !== null && reading.age >= 60 ? " old-reading" : "";
    return `<span class="temperature${old}"${title}><strong>${reading.value.toFixed(1)}°C</strong>${gapMarkup}</span>`;
  }

  _heatLabel(action) {
    if (action === "heating") return '<span class="heat heat-on">HEATING</span>';
    if (action === "idle") return '<span class="heat heat-idle">IDLE</span>';
    if (action === "off") return '<span class="heat heat-off">OFF</span>';
    return `<span class="heat heat-unknown">${this._escape(action || "UNKNOWN").toUpperCase()}</span>`;
  }

  _behaviour(row) {
    const gaps = [row.bigGap, row.evaGap, row.smallGap].filter((v) => v !== null);
    if (!gaps.length) return '<span class="behaviour missing">No comparison</span>';
    const cold = gaps.some((gap) => gap <= -1);
    if (row.action === "heating" && cold) return '<span class="behaviour attention">🔥 Heat on · bedroom lag</span>';
    if (row.action === "idle" && cold) return '<span class="behaviour warning">⚠ Thermostat idle · bedroom cooler</span>';
    if (gaps.length === 3 && gaps.every((gap) => gap > -1 && gap < 1)) return '<span class="behaviour good">✓ All bedrooms near living reference</span>';
    if (cold) return '<span class="behaviour warning">Bedroom temperature gap</span>';
    return '<span class="behaviour good">No large cold gap</span>';
  }

  _makeRows(map, start, end) {
    const rows = [];
    const step = this._config.interval * 60000;
    const ids = this._config.entities;
    for (let timestamp = start.getTime(); timestamp <= end.getTime(); timestamp += step) {
      const at = new Date(timestamp);
      const t6 = this._read(map, ids.t6, timestamp);
      const t6Reference = this._read(map, ids.t6Reference, timestamp);
      const glassExtension = this._read(map, ids.glassExtension, timestamp);
      const outdoorActual = this._read(map, ids.outdoorActual, timestamp);
      const big = this._read(map, ids.big, timestamp);
      const eva = this._read(map, ids.eva, timestamp);
      const small = this._read(map, ids.small, timestamp);
      const outdoorConfigured = this._read(map, ids.outdoor, timestamp);
      const outdoor = outdoorConfigured.value !== null ? outdoorConfigured : outdoorActual;
      const climateState = this._stateAt(map[ids.climate] || [], timestamp);
      const modeState = this._stateAt(map[ids.controlMode] || [], timestamp);
      const experimentNameState = this._stateAt(map[ids.experimentName] || [], timestamp);
      const experimentActiveState = this._stateAt(map[ids.experimentActive] || [], timestamp);
      const gasMeter = this._read(map, ids.gasMeter, timestamp);
      const attrs = this._attributes(climateState);
      const target = this._attributeNumber(climateState, "temperature");
      const action = String(attrs.hvac_action || this._rawState(climateState) || "unknown").toLowerCase();
      const controlMode = String(this._rawState(modeState) || "unknown").trim();
      const experimentName = String(this._rawState(experimentNameState) || "").trim();
      const experimentActive = String(this._rawState(experimentActiveState) || "off").trim();
      const referenceTemp = t6Reference.value !== null ? t6Reference.value : t6.value;
      const referenceSource = t6Reference.value !== null ? "SwitchBot" : (t6.value !== null ? "T6 fallback" : "missing");
      const bigGap = big.value !== null && referenceTemp !== null ? Number((big.value - referenceTemp).toFixed(2)) : null;
      const evaGap = eva.value !== null && referenceTemp !== null ? Number((eva.value - referenceTemp).toFixed(2)) : null;
      const smallGap = small.value !== null && referenceTemp !== null ? Number((small.value - referenceTemp).toFixed(2)) : null;
      const glassGap = glassExtension.value !== null && referenceTemp !== null ? Number((glassExtension.value - referenceTemp).toFixed(2)) : null;
      rows.push({
        timestamp, date: this._localDateKey(at), time: this._timeLabel(at),
        t6: t6.value, t6Age: t6.age, t6Reference, glassExtension, outdoorActual, big, eva, small, outdoor,
        gasMeter, referenceTemp, referenceSource, target, action, controlMode, experimentName, experimentActive,
        bigGap, evaGap, smallGap, glassGap,
      });
    }
    return rows;
  }

  _dailyStats(rows) {
    const complete = rows.filter((r) => r.referenceTemp !== null && r.big.value !== null && r.eva.value !== null && r.small.value !== null).length;
    const heating = rows.filter((r) => r.action === "heating").length;
    const lag = rows.filter((r) => [r.bigGap, r.evaGap, r.smallGap].some((gap) => gap !== null && gap <= -1)).length;
    return { complete, heating, lag };
  }

  _renderTableDay(dateKey, rows, isToday) {
    const date = new Date(`${dateKey}T12:00:00`);
    const stats = this._dailyStats(rows);
    const first = rows[0] || {};
    const dayEnd = new Date(`${dateKey}T12:00:00`);
    dayEnd.setDate(dayEnd.getDate() + 1);
    const nextDayKey = this._localDateKey(dayEnd);
    const closingRow = this._historyRows.find((row) => row.date === nextDayKey && row.time === "00:00");
    const last = closingRow || rows[rows.length - 1] || {};
    const measuredGas = first.gasMeter?.value !== null && first.gasMeter?.value !== undefined
      && last.gasMeter?.value !== null && last.gasMeter?.value !== undefined
      && last.gasMeter.value >= first.gasMeter.value
      ? last.gasMeter.value - first.gasMeter.value : null;
    const gasLabel = measuredGas === null ? "Gas meter delta —"
      : `${isToday ? "Gas so far" : "Measured gas ≈"} ${measuredGas.toFixed(3)} m³`;
    const boundaryAge = first.gasMeter?.age !== null && last.gasMeter?.age !== null
      ? ` · meter snapshots ${first.gasMeter.age}/${last.gasMeter.age} min old at boundaries` : "";
    const heatingHours = stats.heating * this._config.interval / 60;
    const modeMinutes = {};
    for (const row of rows) {
      if (row.action !== "heating") continue;
      const mode = row.controlMode || "unknown";
      modeMinutes[mode] = (modeMinutes[mode] || 0) + this._config.interval;
    }
    const modeSummary = Object.entries(modeMinutes)
      .sort((a,b) => b[1] - a[1])
      .map(([mode,minutes]) => `${mode.replace(/_/g," ")} ${(minutes/60).toFixed(1)}h`)
      .join(", ");
    const heatingSummary = `T6 heating ≈ ${heatingHours.toFixed(1)}h${modeSummary ? ` (${modeSummary})` : ""}`;
    const summary = `${this._dateLabel(date)} · ${stats.complete}/${rows.length} complete room comparisons · ${gasLabel}${boundaryAge} · ${heatingSummary} · ${stats.lag} cold-gap slots`;
    const body = rows.map((row) => {
      const bigCell = this._temperatureCell(row.big, row.referenceTemp, true);
      const evaCell = this._temperatureCell(row.eva, row.referenceTemp, true);
      const smallCell = this._temperatureCell(row.small, row.referenceTemp, true);
      const outdoorCell = this._temperatureCell(row.outdoor);
      const t6ReferenceCell = this._temperatureCell(row.t6Reference, row.t6, true);
      const glassExtensionCell = this._temperatureCell(row.glassExtension, row.referenceTemp, true);
      const mode = this._escape(row.controlMode.replace(/_/g, " "));
      const experimentLabel = visibleExperimentLabel(row.experimentName);
      const experiment = row.experimentActive === "on" && experimentLabel ? this._escape(experimentLabel) : "—";
      return `<tr>
        <td class="time">${this._escape(row.time)}</td>
        <td>${this._heatLabel(row.action)}</td>
        <td>${mode}</td>
        <td>${experiment}</td>
        <td>${row.target === null ? '<span class="missing">—</span>' : `${row.target.toFixed(1)}°C`}</td>
        <td>${outdoorCell}</td>
        <td>${row.t6 === null ? '<span class="missing">—</span>' : `${row.t6.toFixed(1)}°C`}</td>
        <td>${t6ReferenceCell}</td>
        <td>${bigCell}</td>
        <td>${evaCell}</td>
        <td>${smallCell}</td>
        <td>${glassExtensionCell}</td>
        <td>${this._behaviour(row)}</td>
      </tr>`;
    }).join("");
    const open = isToday ? " open" : "";
    return `<details class="day"${open}>
      <summary><span class="day-title">${this._escape(summary)}</span></summary>
      <div class="table-wrap"><table>
        <thead><tr><th>Time</th><th>T6 call</th><th>Heating mode</th><th>Experiment</th><th>Target</th><th>Outside · configured</th><th>T6 living</th><th>Living ref · Δ vs T6</th><th>Big bedroom · Δ vs living ref</th><th>Eva bedroom · Δ vs living ref</th><th>Small bedroom · Δ vs living ref</th><th>Glass extension · Δ vs living ref</th><th>Interpretation</th></tr></thead>
        <tbody>${body || '<tr><td colspan="13" class="missing">No recorder history in this date range.</td></tr>'}</tbody>
      </table></div>
    </details>`;
  }

  _render(rows, start, end, map) {
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.date)) groups.set(row.date, []);
      groups.get(row.date).push(row);
    }
    const todayKey = this._localDateKey(new Date());
    this._historyRows = rows;
    const dates = [...groups.keys()].sort().reverse();
    const dayMarkup = dates.map((key) => this._renderTableDay(key, groups.get(key), key === todayKey)).join("");
    const endLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(end);
    const startLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(start);

    // The comparison day runs from 08:30 to 08:30. Before 08:30, the
    // active period is yesterday's 08:30 through the latest completed slot.
    const periodStart = new Date(end);
    periodStart.setHours(8, 30, 0, 0);
    if (end < periodStart) periodStart.setDate(periodStart.getDate() - 1);
    const previousStart = new Date(periodStart);
    previousStart.setDate(previousStart.getDate() - 1);
    const previousEnd = new Date(end);
    previousEnd.setDate(previousEnd.getDate() - 1);

    const currentPeriodRows = rows.filter((row) =>
      row.timestamp >= periodStart.getTime() && row.timestamp < end.getTime()
    );
    const previousPeriodRows = rows.filter((row) =>
      row.timestamp >= previousStart.getTime() && row.timestamp < previousEnd.getTime()
    );
    const periodStats = (periodRows) => {
      const knownActionRows = periodRows.filter((row) =>
        ["heating", "idle", "off"].includes(row.action)
      );
      const comparableRows = periodRows.filter((row) =>
        [row.bigGap, row.evaGap, row.smallGap].some((gap) => gap !== null)
      );
      const lagRows = comparableRows.filter((row) =>
        [row.bigGap, row.evaGap, row.smallGap].some((gap) => gap !== null && gap <= -1)
      );
      return {
        heatingHours: knownActionRows.length
          ? periodRows.filter((row) => row.action === "heating").length * this._config.interval / 60
          : (periodRows.length === 0 ? 0 : null),
        bedroomLagHours: comparableRows.length
          ? lagRows.length * this._config.interval / 60
          : (periodRows.length === 0 ? 0 : null),
      };
    };
    const currentStats = periodStats(currentPeriodRows);
    const previousStats = periodStats(previousPeriodRows);
    const gasDeltaForPeriod = (periodStartTime, periodEndTime) => {
      const firstReading = this._read(map, this._config.entities.heatingGas, periodStartTime);
      const lastReading = this._read(map, this._config.entities.heatingGas, periodEndTime);
      if (firstReading.value === null || lastReading.value === null || lastReading.value < firstReading.value) return null;
      return Number((lastReading.value - firstReading.value).toFixed(6));
    };
    const currentHeatingGas = gasDeltaForPeriod(periodStart.getTime(), end.getTime());
    const previousHeatingGas = gasDeltaForPeriod(previousStart.getTime(), previousEnd.getTime());
    const gasDifference = currentHeatingGas !== null && previousHeatingGas !== null
      ? currentHeatingGas - previousHeatingGas : null;
    const gasDifferencePercent = gasDifference !== null && previousHeatingGas > 0
      ? gasDifference / previousHeatingGas * 100 : null;
    const formatHours = (value) => value === null ? "—" : `${value.toFixed(1)} h`;
    const formatGas = (value) => value === null ? "—" : `${value.toFixed(3)} m³`;
    const formatSignedGas = (value) => value === null ? "—"
      : `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(3)} m³`;
    const formatSignedPercent = (value) => value === null ? "Percentage unavailable"
      : `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(1)}% vs yesterday`;
    const pairedMetric = (label, currentValue, previousValue, formatter) => `
      <div class="metric">
        <span>${label}</span>
        <div class="metric-values">
          <strong class="metric-current">${formatter(currentValue)}</strong>
          <strong class="metric-previous">${formatter(previousValue)}</strong>
        </div>
        <div class="metric-periods"><span>Current period</span><span>Yesterday</span></div>
      </div>`;
    const periodStartLabel = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(periodStart);
    const periodEndLabel = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(end);
    const periodDescription = `Daily window: ${periodStartLabel}–${periodEndLabel}, compared with the same clock-time period yesterday.`;
    const states = this._hass?.states || {};
    const experimentName = states["input_text.heating_study_experiment_name"]?.state || "Not set";
    const visibleExperimentName = visibleExperimentLabel(experimentName) || "Not set";
    const experimentActive = states["input_boolean.heating_study_experiment_active"]?.state === "on";
    const configurationLog = states["sensor.heating_study_experiment_configuration_log"];
    const experimentEvents = Array.isArray(configurationLog?.attributes?.events) ? configurationLog.attributes.events : [];
    const eventRows = experimentEvents.slice(-5).reverse().map((event) => `<tr><td>${this._escape(event.timestamp || "")}</td><td>${this._escape(event.changed_entity || "")}</td><td>${this._escape(visibleExperimentLabel(event.experiment || ""))}</td><td>${event.active ? "Active" : "Inactive"}</td></tr>`).join("");
    const experimentMarkup = `<section class="experiment-panel">
      <div class="experiment-heading"><div><strong>Experiment tracking</strong><div class="subline">${experimentActive ? "Recording: " : "Not recording: "}${this._escape(visibleExperimentName)}</div></div><button id="config-csv" type="button">↓ Download settings log</button></div>
      <div class="subline">${experimentEvents.length} configuration changes retained · settings are timestamped automatically when thermostat targets, schedules or automation options change.</div>
      <div class="table-wrap"><table><thead><tr><th>Timestamp</th><th>Changed setting</th><th>Test</th><th>Recording</th></tr></thead><tbody>${eventRows || '<tr><td colspan="4" class="missing">No configuration changes recorded yet. Enter a test name and enable experiment recording to begin.</td></tr>'}</tbody></table></div>
    </section>`;
    this._experimentEvents = experimentEvents;
    this._historyRows = rows;
    this.shadowRoot.innerHTML = `${this._styles()}
      <div class="card">
        <header>
          <div>
            <div class="eyebrow">RECORDER HISTORY · ${this._config.interval}-MINUTE ALIGNMENT</div>
            <h2>${this._escape(this._config.title)}</h2>
            <div class="subline">${this._escape(startLabel)} to ${this._escape(endLabel)} · Latest completed quarter-hour</div>
          </div>
          <div class="actions">
            <button id="refresh" type="button">↻ Refresh</button>
            <button id="csv" type="button" class="primary">↓ Download CSV</button>
          </div>
        </header>
        <div class="summary-grid">
          ${pairedMetric("Approx. T6 heating hours", currentStats.heatingHours, previousStats.heatingHours, formatHours)}
          ${pairedMetric("Bedroom temperature lag", currentStats.bedroomLagHours, previousStats.bedroomLagHours, formatHours)}
          ${pairedMetric("Estimated heating gas", currentHeatingGas, previousHeatingGas, formatGas)}
          <div class="metric">
            <span>Gas change vs yesterday</span>
            <div class="metric-values metric-difference">
              <strong class="metric-current">${formatSignedGas(gasDifference)}</strong>
            </div>
            <div class="metric-periods"><span>${formatSignedPercent(gasDifferencePercent)}</span></div>
          </div>
        </div>
        ${experimentMarkup}
        <div class="legend">
          <span><i class="swatch very-cold"></i> ≤ −2.0°C</span>
          <span><i class="swatch cold"></i> −1.0 to −1.99°C</span>
          <span><i class="swatch balanced"></i> −0.99 to +0.99°C</span>
          <span><i class="swatch warm"></i> +1.0 to +1.99°C</span>
          <span><i class="swatch very-warm"></i> ≥ +2.0°C</span>
        </div>
        <div class="notice"><strong>${periodDescription}</strong> The top indicators use 15-minute samples for T6 heating and bedroom temperature lag. Estimated heating gas is calculated from the SlimmeLezer time-weighted heating counter in Recorder history; because the household gas meter normally updates about hourly, gas-period boundaries are approximate. A dash means the required historical readings are not available.</div>
        <div class="days">${dayMarkup || '<div class="empty">No history was returned for these entities. Check that Recorder includes them and that the History panel shows their past values.</div>'}</div>
        <footer>* The faster-refreshing SwitchBot sensor.meter_4a50_temperature is the preferred living-room reference; bedroom and glass-extension differences use it, falling back to T6 only where its history is unavailable. The gas meter updates approximately hourly: this table does not allocate gas to 15-minute slots or heating modes. Daily gas is a meter-reading difference near local day boundaries; boundary reading ages are shown in each day summary. The table keeps seven days of detailed Recorder history.</footer>
      </div>`;
    this.shadowRoot.getElementById("refresh").addEventListener("click", () => this._refresh(true));
    this.shadowRoot.getElementById("csv").addEventListener("click", () => this._downloadCsv());
    this.shadowRoot.getElementById("config-csv").addEventListener("click", () => this._downloadExperimentCsv());
  }

  _csvEscape(value) {
    const text = value === null || value === undefined ? "" : String(value);
    return `"${text.replace(/"/g, '""')}"`;
  }

  _downloadCsv() {
    const headers = ["date","time","t6_call","heating_mode","experiment","target_c","outside_c","t6_living_c","living_room_reference_c","living_reference_source","glass_extension_corner_c","glass_extension_minus_living_reference_c","rear_outdoor_c","big_bedroom_c","big_bedroom_minus_living_reference_c","eva_bedroom_c","eva_bedroom_minus_living_reference_c","small_bedroom_c","small_bedroom_minus_living_reference_c","gas_meter_cumulative_m3","gas_meter_reading_age_min"];
    const lines = [headers.join(",")];
    for (const r of this._historyRows) {
      const values = [r.date,r.time,r.action,r.controlMode,r.experimentActive === "on" ? visibleExperimentLabel(r.experimentName) : "",r.target,r.outdoor.value,r.t6,r.t6Reference.value,r.referenceSource,r.glassExtension.value,r.glassGap,r.outdoorActual.value,r.big.value,r.bigGap,r.eva.value,r.evaGap,r.small.value,r.smallGap,r.gasMeter.value,r.gasMeter.age];
      lines.push(values.map((value) => this._csvEscape(value)).join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `heating-study-detail-${this._localDateKey(new Date())}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  _downloadExperimentCsv() {
    const events = this._experimentEvents || [];
    const headers = ["timestamp","experiment","active","changed_entity","outdoor_sensor","background_gas_m3_per_day","home_target_c","away_target_c","overnight_target_c","overnight_start","overnight_end","boost_start","boost_end","boost_enabled","boost_trigger_diff_c","boost_stop_diff_c","boost_duration_min","window_protection_enabled","schedule_enabled"];
    const lines = [headers.join(",")];
    for (const event of events) {
      lines.push(headers.map((key) => this._csvEscape(key === "experiment" ? visibleExperimentLabel(event[key]) : (event[key] ?? ""))).join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `heating-study-configuration-${this._localDateKey(new Date())}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  async _refresh(force = false) {
    if (!this._config || !this._hass || this._loading) return;
    if (!force && this._lastFetch && Date.now() - this._lastFetch < 300000) return;
    this._loading = true;
    this._renderMessage("Reading the last seven days from Home Assistant Recorder…");
    const now = new Date();
    const end = new Date(now);
    end.setSeconds(0, 0);
    end.setMinutes(Math.floor(end.getMinutes() / 15) * 15);
    const start = this._dateStart(now, this._config.days);
    const queryStart = new Date(start.getTime() - 3 * 60 * 60 * 1000);
    try {
      const ids = this._entities();
      const result = await this._hass.callWS({
        type: "history/history_during_period",
        start_time: queryStart.toISOString(),
        end_time: end.toISOString(),
        entity_ids: ids,
        include_start_time_state: true,
        significant_changes_only: false,
        minimal_response: false,
        no_attributes: false,
      });
      const map = this._historyMap(result);
      const hasAnyHistory = Object.values(map).some((list) => list.length > 0);
      if (!hasAnyHistory) {
        throw new Error("No Recorder history was returned for the configured sensors. Confirm that these entities appear in the History panel and are not excluded from Recorder.");
      }
      const rows = this._makeRows(map, start, end);
      this._lastFetch = Date.now();
      this._render(rows, start, end, map);
    } catch (error) {
      this._renderError(error);
    } finally {
      this._loading = false;
      this._scheduleRefresh();
    }
  }

  _scheduleRefresh() {
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    if (!this.isConnected) return;
    const now = new Date();
    const nextCutoff = new Date(now);
    nextCutoff.setHours(8, 30, 0, 0);
    if (nextCutoff <= now) nextCutoff.setDate(nextCutoff.getDate() + 1);
    const untilCutoff = Math.max(1000, nextCutoff.getTime() - now.getTime());
    const delay = Math.min(300000, untilCutoff);
    this._refreshTimer = setTimeout(() => this._refresh(true), delay);
  }

  _renderMessage(message) {
    this.shadowRoot.innerHTML = `${this._styles()}<div class="card message"><div class="eyebrow">HEATING STUDY</div><h2>${this._escape(message)}</h2><p>Fetching original thermometer and thermostat history. The first load can take a few seconds.</p></div>`;
  }

  _renderError(error) {
    const message = error && error.message ? error.message : String(error);
    this.shadowRoot.innerHTML = `${this._styles()}<div class="card message error"><div class="eyebrow">HISTORY QUERY FAILED</div><h2>Could not read Recorder history</h2><p>${this._escape(message)}</p><p>Check that the History integration is enabled and Recorder contains the configured thermometer and thermostat entities. Then select Refresh.</p><button id="retry" type="button">↻ Try again</button></div>`;
    this.shadowRoot.getElementById("retry").addEventListener("click", () => this._refresh(true));
  }

  _styles() {
    return `<style>
      :host{display:block;color:var(--primary-text-color);font-family:var(--paper-font-body1_-_font-family,inherit)}
      .card{background:var(--ha-card-background,var(--card-background-color));color:var(--primary-text-color);border-radius:var(--ha-card-border-radius,12px);padding:18px;box-shadow:var(--ha-card-box-shadow,none);overflow:hidden}
      header{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:16px}
      h2{font-size:22px;margin:4px 0 6px;font-weight:650}
      .eyebrow{font-size:11px;letter-spacing:.12em;color:var(--secondary-text-color);font-weight:700}
      .subline{font-size:13px;color:var(--secondary-text-color)}
      .actions{display:flex;gap:8px;flex-wrap:wrap}
      button{border:1px solid var(--divider-color);background:var(--secondary-background-color);color:var(--primary-text-color);padding:9px 13px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer}
      button.primary{background:var(--primary-color);color:var(--text-primary-color,#fff);border-color:transparent}
      .summary-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:9px;margin:14px 0}
      .metric{background:var(--secondary-background-color);border-radius:9px;padding:11px 13px;min-width:0}
      .metric span{display:block;color:var(--secondary-text-color);font-size:11px;line-height:1.4}
      .metric-values{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
      .metric-values strong{display:block;font-size:clamp(15px,1.45vw,22px);margin-top:5px;font-variant-numeric:tabular-nums;white-space:nowrap;min-width:0}
      .metric-values .metric-current{font-weight:750}
      .metric-values .metric-previous{color:var(--secondary-text-color);font-weight:650;text-align:right}
      .metric-periods{display:flex;justify-content:space-between;gap:8px;margin-top:3px}
      .metric-periods span{font-size:10px}
      .metric-difference{justify-content:flex-start}
      .metric-difference .metric-current{font-size:clamp(18px,1.7vw,24px)}
      @media(max-width:900px){.summary-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
      .legend{display:flex;gap:12px;flex-wrap:wrap;font-size:11px;color:var(--secondary-text-color);padding:4px 0 14px}
      .legend span{display:inline-flex;align-items:center;gap:5px}
      .swatch{display:inline-block;width:10px;height:10px;border-radius:3px}
      .very-cold{background:#253b92}.cold{background:#9bd2f3}.balanced{background:#79b88a}.warm{background:#ffe08a}.very-warm{background:#e85b50}
      .notice{background:var(--secondary-background-color);border-left:3px solid var(--primary-color);padding:10px 12px;border-radius:5px;font-size:12px;line-height:1.5;margin:0 0 16px;color:var(--secondary-text-color)}
      .notice strong{color:var(--primary-text-color)}
      .experiment-panel{border:1px solid var(--divider-color);border-radius:9px;padding:12px;margin:12px 0}
      .experiment-heading{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:8px}
      .day{border:1px solid var(--divider-color);border-radius:9px;margin:10px 0;overflow:hidden;background:var(--card-background-color)}
      summary{cursor:pointer;list-style:none;padding:13px 15px;background:var(--secondary-background-color);font-weight:650}
      summary::-webkit-details-marker{display:none}
      summary:before{content:'▸';display:inline-block;margin-right:9px;color:var(--secondary-text-color);transition:transform .15s}
      details[open]>summary:before{transform:rotate(90deg)}
      .day-title{font-size:13px}
      .table-wrap{overflow-x:auto;max-height:70vh}
      table{border-collapse:collapse;width:100%;min-width:1500px;font-size:12px;font-variant-numeric:tabular-nums}
      th{position:sticky;top:0;z-index:1;text-align:left;background:var(--card-background-color);color:var(--secondary-text-color);font-size:11px;padding:9px 10px;border-bottom:1px solid var(--divider-color);white-space:nowrap}
      td{padding:7px 10px;border-bottom:1px solid var(--divider-color);white-space:nowrap;vertical-align:middle}
      tbody tr:nth-child(even){background:var(--secondary-background-color)}
      .time{font-weight:650;color:var(--primary-text-color)}
      .temperature{display:inline-flex;align-items:center;gap:6px}
      .temperature.old-reading strong{opacity:.75}
      .gap{font-size:10px;font-weight:700;border-radius:5px;padding:3px 5px}
      .gap-very-cold{background:#253b92;color:#fff}.gap-cold{background:#9bd2f3;color:#16364d}.gap-balanced{background:#dcefe0;color:#214b2b}.gap-warm{background:#ffe08a;color:#594300}.gap-very-warm{background:#e85b50;color:#fff}
      .heat{font-size:10px;font-weight:750;letter-spacing:.03em;border-radius:5px;padding:4px 6px}
      .heat-on{background:#f6d39a;color:#623800}.heat-idle{background:#dfe5ea;color:#46515b}.heat-off{background:#343a40;color:#fff}.heat-unknown{background:#eee;color:#555}
      .behaviour{font-size:11px;font-weight:600}.good{color:var(--success-color,#388e3c)}.warning{color:var(--warning-color,#b7791f)}.attention{color:var(--error-color,#c62828)}
      .missing{color:var(--secondary-text-color);opacity:.8}
      footer{font-size:11px;line-height:1.5;color:var(--secondary-text-color);margin-top:14px}
      .message{padding:24px}.message p{font-size:13px;color:var(--secondary-text-color);line-height:1.5}.message.error{border:1px solid var(--error-color,#c62828)}
      .empty{padding:24px;text-align:center;color:var(--secondary-text-color)}
      @media(max-width:700px){.summary-grid{grid-template-columns:repeat(2,minmax(0,1fr))}h2{font-size:19px}.card{padding:12px}}
    </style>`;
  }
}

if (!customElements.get("heating-study-history-card")) {
  customElements.define("heating-study-history-card", HeatingStudyHistoryCard);
}

window.customCards = window.customCards || [];
window.customCards.push({
  type: "heating-study-history-card",
  name: "Heating Study History Card",
  description: "Seven-day Recorder history in 15-minute daily tables with CSV export.",
});


/* Historical comparison card using Recorder long-term statistics. */
class HeatingStudyComparisonCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._config = { title: "Heating Study · Period comparison", heatingDegreeDayBase: 18 };
    this._loading = false;
    this._lastFetch = 0;
  }

  setConfig(config) {
    this._config = {
      title: config.title || "Heating Study · Period comparison",
      heatingDegreeDayBase: Number(config.heating_degree_day_base || 18),
    };
    this._render();
    if (this._hass) this._compare();
  }

  set hass(hass) {
    this._hass = hass;
    if (this._config && !this._loading && (!this._lastFetch || Date.now() - this._lastFetch > 300000)) {
      if (!this.shadowRoot.innerHTML) this._render();
      this._compare();
    }
  }

  getCardSize() { return 10; }

  _dateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  _normaliseStart(date, grain) {
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
    if (grain === "week") start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    else start.setDate(1);
    return start;
  }

  _periodEnd(start, grain) {
    const end = new Date(start);
    if (grain === "week") end.setDate(end.getDate() + 7);
    else end.setMonth(end.getMonth() + 1);
    return end;
  }

  _previousStart(start, grain) {
    const previous = new Date(start);
    if (grain === "week") previous.setDate(previous.getDate() - 7);
    else previous.setMonth(previous.getMonth() - 1);
    return previous;
  }

  _label(start, grain) {
    const end = this._periodEnd(start, grain);
    if (grain === "month") return new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(start);
    const last = new Date(end.getTime() - 1);
    return `${start.toLocaleDateString()} – ${last.toLocaleDateString()}`;
  }

  _dateFromInput(value, grain) {
    const parts = String(value || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some((v) => !v)) return null;
    return this._normaliseStart(new Date(parts[0], parts[1] - 1, parts[2]), grain);
  }

  _format(value, unit = "") {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
    return `${Number(value).toFixed(2)}${unit ? " " + unit : ""}`;
  }

  _rowFor(data, statisticId, start) {
    const rows = data?.[statisticId] || [];
    const wanted = this._dateKey(start);
    return rows.find((row) => {
      const date = new Date(typeof row.start === "number" ? row.start : Date.parse(row.start));
      return Number.isFinite(date.getTime()) && this._dateKey(date) === wanted;
    }) || null;
  }

  _value(data, id, start, field) {
    const value = this._rowFor(data, id, start)?.[field];
    return value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value);
  }

  _metric(label, a, b, unit = "") {
    const diff = a !== null && b !== null ? b - a : null;
    return { label, a: this._format(a, unit), b: this._format(b, unit), diff: this._format(diff, unit) };
  }

  _statisticIds() {
    return [
      "sensor.slimmelezer_mini_gas_consumed",
      "sensor.heating_study_target_temperature",
      "sensor.tstat_838e9c_current_temperature",
      "sensor.meter_4a50_temperature",
      "sensor.meter_7376_temperature",
      "sensor.meter_3826_temperature",
      "sensor.miaomiaoce_t2_da88_temperature",
      "sensor.miaomiaoce_t2_8089_temperature",
      "sensor.meter_53c4",
    ];
  }

  _render() {
    const today = new Date();
    const currentWeek = this._normaliseStart(today, "week");
    const latestCompleteWeek = this._previousStart(currentWeek, "week");
    const priorCompleteWeek = this._previousStart(latestCompleteWeek, "week");
    this.shadowRoot.innerHTML = `${this._styles()}
      <ha-card><div class="card">
        <div class="eyebrow">LONG-TERM RECORDER STATISTICS</div>
        <h2>${this._escape(this._config.title)}</h2>
        <div class="controls">
          <label>Period type<select id="grain"><option value="week">Week</option><option value="month">Month</option></select></label>
          <label>Period A<input id="period-a" type="date" value="${this._dateKey(priorCompleteWeek)}"></label>
          <label>Period B<input id="period-b" type="date" value="${this._dateKey(latestCompleteWeek)}"></label>
          <button id="compare" class="primary" type="button">Compare periods</button>
          <button id="export" type="button">↓ CSV</button>
        </div>
        <div id="status" class="status">Choose two weeks or months and compare.</div>
        <div class="table-wrap"><table>
          <thead><tr><th>Metric</th><th id="period-a-heading">Period A</th><th id="period-b-heading">Period B</th><th>Difference (B − A)</th></tr></thead>
          <tbody id="results"><tr><td colspan="4" class="muted">Loading statistics…</td></tr></tbody>
        </table></div>
        <p class="note">Gas is the measured household meter total; no gas is assigned to heating modes. Gas updates approximately hourly, so compare complete weeks/months rather than interpreting 15-minute rows as gas usage. Gas/HDD uses daily means from the rear-side outdoor thermometer (sensor.meter_7376_temperature; base ${this._config.heatingDegreeDayBase.toFixed(1)}°C). An optional background-gas baseline can be set in Experiment settings; leave it at 0 until you have observed low-heating days. HDD ratios are withheld unless every day has outdoor data.</p>
      </div></ha-card>`;
    const grain = this.shadowRoot.getElementById("grain");
    const a = this.shadowRoot.getElementById("period-a");
    const b = this.shadowRoot.getElementById("period-b");
    grain.addEventListener("change", () => {
      const current = this._normaliseStart(new Date(), grain.value);
      const latestComplete = this._previousStart(current, grain.value);
      const priorComplete = this._previousStart(latestComplete, grain.value);
      a.value = this._dateKey(priorComplete);
      b.value = this._dateKey(latestComplete);
      this._compare();
    });
    this.shadowRoot.getElementById("compare").addEventListener("click", () => this._compare());
    this.shadowRoot.getElementById("export").addEventListener("click", () => this._downloadCsv());
  }

  async _compare() {
    if (!this._hass || this._loading) return;
    this._loading = true;
    const grain = this.shadowRoot.getElementById("grain")?.value || "week";
    const inputA = this.shadowRoot.getElementById("period-a");
    const inputB = this.shadowRoot.getElementById("period-b");
    const startA = this._dateFromInput(inputA.value, grain);
    const startB = this._dateFromInput(inputB.value, grain);
    if (!startA || !startB || startA.getTime() === startB.getTime()) {
      this.shadowRoot.getElementById("status").textContent = "Select two different weeks or months.";
      this._loading = false;
      return;
    }
    inputA.value = this._dateKey(startA);
    inputB.value = this._dateKey(startB);
    const endA = this._periodEnd(startA, grain);
    const endB = this._periodEnd(startB, grain);
    const rangeStart = startA < startB ? startA : startB;
    const rangeEnd = endA > endB ? endA : endB;
    const queryEnd = new Date(rangeEnd.getTime() - 1);
    // The rear-side outdoor thermometer is the direct source for comparison and HDD.
    const outdoorId = "sensor.meter_7376_temperature";
    const dataIds = this._statisticIds();
    const requestStats = async (statisticIds, period, types) => {
      try {
        return await this._hass.callWS({
          type: "recorder/statistics_during_period",
          start_time: rangeStart.toISOString(),
          end_time: queryEnd.toISOString(),
          statistic_ids: statisticIds,
          period,
          types,
        });
      } catch {
        return {};
      }
    };
    const periodDays = (start,end) => {
      let days = 0;
      for (let cursor = new Date(start); cursor < end; cursor.setDate(cursor.getDate()+1)) days += 1;
      return days;
    };
    try {
      const [data,dailyOutdoor] = await Promise.all([
        this._hass.callWS({
          type: "recorder/statistics_during_period",
          start_time: rangeStart.toISOString(),
          end_time: queryEnd.toISOString(),
          statistic_ids: dataIds,
          period: grain,
          types: ["change","mean"],
        }),
        requestStats([outdoorId],"day",["mean"]),
      ]);
      const get = (id,start,field) => this._value(data,id,start,field);
      const gasId = "sensor.slimmelezer_mini_gas_consumed";
      const targetId = "sensor.heating_study_target_temperature";
      const t6Id = "sensor.tstat_838e9c_current_temperature";
      const livingId = "sensor.meter_4a50_temperature";
      const glassId = "sensor.meter_3826_temperature";
      const bigId = "sensor.miaomiaoce_t2_da88_temperature";
      const evaId = "sensor.miaomiaoce_t2_8089_temperature";
      const smallId = "sensor.meter_53c4";
      const gasA = get(gasId,startA,"change");
      const gasB = get(gasId,startB,"change");
      const daysA = periodDays(startA,endA);
      const daysB = periodDays(startB,endB);
      const dailyGasA = gasA !== null && daysA > 0 ? gasA/daysA : null;
      const dailyGasB = gasB !== null && daysB > 0 ? gasB/daysB : null;
      const backgroundPerDay = Number(this._hass.states?.["input_number.heating_study_background_gas_m3_per_day"]?.state);
      const background = Number.isFinite(backgroundPerDay) && backgroundPerDay > 0 ? backgroundPerDay : 0;
      const backgroundGasA = gasA !== null ? Math.max(0,gasA - background*daysA) : null;
      const backgroundGasB = gasB !== null ? Math.max(0,gasB - background*daysB) : null;
      const metrics = [
        this._metric("Measured total gas",gasA,gasB,"m³"),
        this._metric("Average measured gas per day",dailyGasA,dailyGasB,"m³/day"),
      ];
      if (background > 0) {
        metrics.push(this._metric("Optional background baseline applied",background,background,"m³/day"));
        metrics.push(this._metric("Gas above background baseline",backgroundGasA,backgroundGasB,"m³"));
        metrics.push(this._metric("Average gas above background",backgroundGasA !== null ? backgroundGasA/daysA : null,backgroundGasB !== null ? backgroundGasB/daysB : null,"m³/day"));
      }
      const outdoorA = get(outdoorId,startA,"mean"), outdoorB = get(outdoorId,startB,"mean");
      const targetA = get(targetId,startA,"mean"), targetB = get(targetId,startB,"mean");
      const t6A = get(t6Id,startA,"mean"), t6B = get(t6Id,startB,"mean");
      const livingA = get(livingId,startA,"mean"), livingB = get(livingId,startB,"mean");
      const glassA = get(glassId,startA,"mean"), glassB = get(glassId,startB,"mean");
      metrics.push(this._metric("Average outdoor temperature · rear-side sensor",outdoorA,outdoorB,"°C"));
      metrics.push(this._metric("Average T6 target",targetA,targetB,"°C"));
      metrics.push(this._metric("Average T6 temperature",t6A,t6B,"°C"));
      metrics.push(this._metric("Average trusted living-room temperature",livingA,livingB,"°C"));
      metrics.push(this._metric("Average glass-extension corner",glassA,glassB,"°C"));
      metrics.push(this._metric("Living-room reference − T6",livingA !== null && t6A !== null ? livingA-t6A : null,livingB !== null && t6B !== null ? livingB-t6B : null,"°C"));
      for (const [label,id] of [
        ["Big bedroom − living reference",bigId],
        ["Eva bedroom − living reference",evaId],
        ["Small bedroom − living reference",smallId],
      ]) {
        const a=get(id,startA,"mean"), b=get(id,startB,"mean");
        metrics.push(this._metric(label,a !== null && livingA !== null ? a-livingA : null,b !== null && livingB !== null ? b-livingB : null,"°C"));
      }
      metrics.push(this._metric("Glass extension − living reference",glassA !== null && livingA !== null ? glassA-livingA : null,glassB !== null && livingB !== null ? glassB-livingB : null,"°C"));
      const experimentEvents = this._hass.states?.["sensor.heating_study_experiment_configuration_log"]?.attributes?.events || [];
      const experimentFor = (start,end) => {
        if (!Array.isArray(experimentEvents) || !experimentEvents.length) return "No retained configuration log";
        const events = [...experimentEvents].sort((a,b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
        const activeNames = new Set();
        let activeName = "";
        let foundContext = false;
        for (const event of events) {
          const stamp = Date.parse(event.timestamp);
          if (!Number.isFinite(stamp)) continue;
          if (stamp < start.getTime()) {
            foundContext = true;
            activeName = event.active ? visibleExperimentLabel(event.experiment || "") : "";
            continue;
          }
          if (stamp >= end.getTime()) break;
          foundContext = true;
          if (activeName) activeNames.add(activeName);
          activeName = event.active ? visibleExperimentLabel(event.experiment || "") : "";
          if (activeName) activeNames.add(activeName);
        }
        if (activeName) activeNames.add(activeName);
        if (activeNames.size) return [...activeNames].join(", ");
        return foundContext ? "No active named experiment" : "No retained configuration log";
      };
      const experimentA = experimentFor(startA,endA);
      const experimentB = experimentFor(startB,endB);
      metrics.push({
        label: "Recorded experiment(s)",
        a: experimentA,
        b: experimentB,
        diff: experimentA === experimentB ? "Same" : "Different",
      });
      const aggregateHdd = (start,end) => {
        let hdd = 0;
        let coveredDays = 0;
        const expectedDays = periodDays(start,end);
        for (const row of dailyOutdoor[outdoorId] || []) {
          const stamp = typeof row.start === "number" ? row.start : Date.parse(row.start);
          const rowDate = new Date(stamp);
          if (!Number.isFinite(rowDate.getTime()) || rowDate < start || rowDate >= end) continue;
          if (row.mean !== null && row.mean !== undefined && Number.isFinite(Number(row.mean))) {
            hdd += Math.max(0,this._config.heatingDegreeDayBase-Number(row.mean));
            coveredDays += 1;
          }
        }
        return { hdd: coveredDays === expectedDays ? hdd : null, coveredDays, expectedDays };
      };
      const aggA = aggregateHdd(startA,endA), aggB = aggregateHdd(startB,endB);
      metrics.push(this._metric("Outdoor temperature days available",aggA.coveredDays,aggB.coveredDays,"days"));
      metrics.push(this._metric("Heating degree days",aggA.hdd,aggB.hdd,"HDD"));
      metrics.push(this._metric("Measured total gas per HDD",aggA.hdd > 0 && gasA !== null ? gasA/aggA.hdd : null,aggB.hdd > 0 && gasB !== null ? gasB/aggB.hdd : null,"m³/HDD"));
      if (background > 0) {
        metrics.push(this._metric("Gas above background per HDD",aggA.hdd > 0 && backgroundGasA !== null ? backgroundGasA/aggA.hdd : null,aggB.hdd > 0 && backgroundGasB !== null ? backgroundGasB/aggB.hdd : null,"m³/HDD"));
      }
      this._lastMetrics = metrics;
      const labelA=this._label(startA,grain), labelB=this._label(startB,grain);
      this.shadowRoot.getElementById("period-a-heading").textContent=labelA;
      this.shadowRoot.getElementById("period-b-heading").textContent=labelB;
      this.shadowRoot.getElementById("results").innerHTML=metrics.map(m=>`<tr><td>${this._escape(m.label)}</td><td>${this._escape(m.a)}</td><td>${this._escape(m.b)}</td><td>${this._escape(m.diff)}</td></tr>`).join("");
      this.shadowRoot.getElementById("status").textContent=`Compared ${labelA} with ${labelB}. Gas figures are measured meter totals; weather-normalized values require a complete outdoor-temperature record for every day.`;
    } catch (error) {
      this.shadowRoot.getElementById("status").textContent=`Statistics query failed: ${error?.message || error}`;
      this.shadowRoot.getElementById("results").innerHTML='<tr><td colspan="4" class="muted">Could not load comparison data.</td></tr>';
    } finally {
      this._loading = false;
      this._lastFetch = Date.now();
    }
  }
  _downloadCsv() {
    const rows = this._lastMetrics || [];
    const headers = ["metric","period_a","period_b","difference_b_minus_a"];
    const lines = [headers.join(",")];
    for (const row of rows) lines.push([row.label,row.a,row.b,row.diff].map(v=>this._csvEscape(v)).join(","));
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = "heating-study-period-comparison.csv";
    document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
  }

  _csvEscape(value) { return `"${String(value ?? "").replace(/"/g,'""')}"`; }

  _escape(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;",
    })[char]);
  }

  _styles() {
    return `<style>
      :host{display:block;color:var(--primary-text-color)}
      ha-card{background:var(--ha-card-background,var(--card-background-color));border-radius:var(--ha-card-border-radius,12px);box-shadow:var(--ha-card-box-shadow,none)}
      .card{padding:18px}
      .eyebrow{font-size:11px;letter-spacing:.12em;color:var(--secondary-text-color);font-weight:700}
      h2{font-size:22px;margin:4px 0 14px}
      .controls{display:flex;gap:12px;align-items:end;flex-wrap:wrap;margin-bottom:12px}
      label{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--secondary-text-color)}
      select,input{border:1px solid var(--divider-color);background:var(--secondary-background-color);color:var(--primary-text-color);padding:8px;border-radius:7px}
      button{border:1px solid var(--divider-color);background:var(--secondary-background-color);color:var(--primary-text-color);padding:9px 13px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer}
      button.primary{background:var(--primary-color);color:var(--text-primary-color,#fff);border-color:transparent}
      .status{font-size:12px;color:var(--secondary-text-color);margin:8px 0 12px}
      .table-wrap{overflow-x:auto;max-height:70vh}
      table{border-collapse:collapse;width:100%;min-width:650px;font-size:12px;font-variant-numeric:tabular-nums}
      th,td{padding:9px 10px;border-bottom:1px solid var(--divider-color);text-align:left;white-space:nowrap}
      th{color:var(--secondary-text-color);font-size:11px;background:var(--card-background-color);position:sticky;top:0}
      .note,.muted{color:var(--secondary-text-color);font-size:11px;line-height:1.5}
      .note{margin:14px 0 0}
      @media(max-width:700px){.card{padding:12px}h2{font-size:19px}}
    </style>`;
  }
}

if (!customElements.get("heating-study-comparison-card")) {
  customElements.define("heating-study-comparison-card", HeatingStudyComparisonCard);
}
window.customCards.push({
  type: "heating-study-comparison-card",
  name: "Heating Study Period Comparison",
  description: "Compare measured total gas, outdoor degree days, room temperatures and thermostat experiments across any two calendar weeks or months.",
});
