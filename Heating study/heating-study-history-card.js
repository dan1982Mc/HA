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


/* Comparison card backed by the dedicated 400-day Heating Study archive. */
class HeatingStudyComparisonCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._config = { title: "Heating Study · Comparison", heatingDegreeDayBase: 18 };
    this._loading = false;
    this._lastFetch = 0;
    this._controlsReady = false;
    this._lastMetrics = [];
  }

  setConfig(config) {
    this._config = {
      title: config.title || "Heating Study · Comparison",
      heatingDegreeDayBase: Number(config.heating_degree_day_base || 18),
    };
    this._render();
    if (this._hass) this._compare();
  }

  set hass(hass) {
    const previousArchive = this._archiveFingerprint();
    this._hass = hass;
    const archiveChanged = previousArchive !== this._archiveFingerprint();

    if (!this._controlsReady || !this.shadowRoot.innerHTML) {
      this._render();
      this._compare();
    } else if (archiveChanged) {
      // The archive sensor can update independently of other entities. Do not
      // let the general five-minute refresh throttle hide new archive data.
      this._updateArchiveStatus();
      this._refreshOptions();
      if (!this._loading) this._compare();
      else this._archiveRefreshPending = true;
    } else if (!this._loading && (!this._lastFetch || Date.now() - this._lastFetch > 300000)) {
      this._refreshOptions();
      this._compare();
    }
  }

  getCardSize() { return 12; }

  _dateKey(date) {
    return date.getFullYear() + "-" + String(date.getMonth()+1).padStart(2,"0") +
      "-" + String(date.getDate()).padStart(2,"0");
  }

  _parseDate(value) {
    const parts = String(value || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some(v => !v)) return null;
    const date = new Date(parts[0],parts[1]-1,parts[2]);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  _normaliseStart(date, grain) {
    const start = new Date(date.getFullYear(),date.getMonth(),date.getDate());
    if (grain === "week") start.setDate(start.getDate()-((start.getDay()+6)%7));
    else start.setDate(1);
    return start;
  }

  _periodEnd(start, grain) {
    const end = new Date(start);
    if (grain === "week") end.setDate(end.getDate()+7);
    else end.setMonth(end.getMonth()+1);
    return end;
  }

  _previousStart(start, grain) {
    const previous = new Date(start);
    if (grain === "week") previous.setDate(previous.getDate()-7);
    else previous.setMonth(previous.getMonth()-1);
    return previous;
  }

  _label(start, grain) {
    const end = new Date(this._periodEnd(start,grain).getTime()-86400000);
    if (grain === "month") return new Intl.DateTimeFormat(undefined,{month:"long",year:"numeric"}).format(start);
    return start.toLocaleDateString() + " – " + end.toLocaleDateString();
  }

  _escape(value) {
    return String(value ?? "").replace(/[&<>"']/g,char=>({
      "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
    })[char]);
  }

  _profile() {
    const attrs = this._hass?.states?.["sensor.heating_study_archive"]?.attributes || {};
    return Array.isArray(attrs.daily_profile) ? attrs.daily_profile : [];
  }

  _archiveInfo() {
    const state = this._hass?.states?.["sensor.heating_study_archive"];
    return {
      days:Number(state?.state || 0),
      first:state?.attributes?.archive_first_date || "",
      last:state?.attributes?.archive_last_date || "",
      samples:Number(state?.attributes?.sample_count || 0),
      gaps:Number(state?.attributes?.gap_intervals || 0),
    };
  }

  _archiveFingerprint() {
    const state = this._hass?.states?.["sensor.heating_study_archive"];
    if (!state) return "";
    const attrs = state.attributes || {};
    return [
      state.state, state.last_updated, state.last_changed,
      attrs.archive_first_date, attrs.archive_last_date,
      attrs.sample_count, attrs.gap_intervals,
      Array.isArray(attrs.daily_profile) ? attrs.daily_profile.length : 0,
    ].join("|");
  }

  _updateArchiveStatus() {
    const status = this.shadowRoot.getElementById("archive-status");
    if (!status) return;
    const archive = this._archiveInfo();
    status.innerHTML =
      '<strong>' + archive.days + ' archived days</strong>' +
      '<span>' + this._escape(archive.first || "Waiting for first sample") + ' → ' + this._escape(archive.last || "—") + '</span>' +
      '<span>' + archive.samples.toLocaleString() + ' samples · ' + archive.gaps.toLocaleString() + ' gap intervals</span>';
  }

  _experimentOptions() {
    const found = new Map();
    for (const row of this._profile()) {
      const runId=row.experiment_run_id || row.experiment_id;
      if (!runId || !row.experiment) continue;
      if (!found.has(runId)) {
        found.set(runId,{
          id:runId,
          name:visibleExperimentLabel(row.experiment) || row.experiment,
          runStart:runId.split("|").slice(1).join("|"),
        });
      }
    }
    return [...found.values()].sort((a,b)=>b.runStart.localeCompare(a.runStart));
  }

  _modeOptions() {
    const modes = new Set();
    for (const row of this._profile()) {
      Object.keys(row.modes || {}).forEach(mode=>modes.add(mode));
    }
    const order=["normal_home","normal_away","normal_night","boost","window","boost_window","manual","unknown"];
    return order.filter(mode=>modes.has(mode)).concat([...modes].filter(mode=>!order.includes(mode)).sort());
  }

  _modeLabel(mode) {
    const labels={
      normal_home:"Normal home",normal_away:"Normal away",normal_night:"Normal night",
      boost:"Bedroom boost",window:"Window protection",boost_window:"Boost + window protection",
      manual:"Manual",unknown:"Unknown",
    };
    return labels[mode] || String(mode || "Unknown").replace(/_/g," ");
  }

  _options(items, valueFn, labelFn, selected) {
    return items.map(item=>{
      const value=valueFn(item);
      return '<option value="' + this._escape(value) + '"' +
        (value===selected ? " selected" : "") + '>' +
        this._escape(labelFn(item)) + '</option>';
    }).join("");
  }

  _render() {
    const now=new Date();
    const currentWeek=this._normaliseStart(now,"week");
    const latest=this._previousStart(currentWeek,"week");
    const prior=this._previousStart(latest,"week");
    const archive=this._archiveInfo();
    const latestDate=this._parseDate(archive.last) || now;
    const rangeStart=new Date(latestDate);
    rangeStart.setDate(rangeStart.getDate()-29);
    const experiments=this._experimentOptions();
    const modes=this._modeOptions();
    const expA=experiments[0]?.id || "";
    const expB=experiments[1]?.id || expA;
    const modeA=modes[0] || "";
    const modeB=modes[1] || modeA;

    this.shadowRoot.innerHTML=this._styles() +
      '<ha-card><div class="card">' +
      '<div class="eyebrow">DEDICATED ARCHIVE · 15-MINUTE SAMPLES · 400-DAY RETENTION</div>' +
      '<h2>' + this._escape(this._config.title) + '</h2>' +
      '<div id="archive-status" class="archive-status"><strong>' + archive.days + ' archived days</strong>' +
      '<span>' + this._escape(archive.first || "Waiting for first sample") + ' → ' + this._escape(archive.last || "—") + '</span>' +
      '<span>' + archive.samples.toLocaleString() + ' samples · ' + archive.gaps.toLocaleString() + ' gap intervals</span></div>' +
      '<div class="controls">' +
        '<label class="type-control">Comparison type<select id="comparison-type">' +
          '<option value="calendar">Calendar periods</option><option value="experiment">Experiments</option><option value="mode">Heating modes</option>' +
        '</select></label>' +
        '<div id="calendar-controls" class="control-group">' +
          '<label>Period type<select id="grain"><option value="week">Week</option><option value="month">Month</option></select></label>' +
          '<label>Period A<input id="period-a" type="date" value="' + this._dateKey(prior) + '"></label>' +
          '<label>Period B<input id="period-b" type="date" value="' + this._dateKey(latest) + '"></label>' +
        '</div>' +
        '<div id="experiment-controls" class="control-group" hidden>' +
          '<label>Date from<input id="experiment-from" type="date" value="' + this._escape(archive.first || this._dateKey(rangeStart)) + '"></label>' +
          '<label>Date to<input id="experiment-to" type="date" value="' + this._dateKey(latestDate) + '"></label>' +
          '<label>Experiment A<select id="experiment-a">' + this._options(experiments,x=>x.id,x=>x.name+" · "+x.runStart,expA) + '</select></label>' +
          '<label>Experiment B<select id="experiment-b">' + this._options(experiments,x=>x.id,x=>x.name+" · "+x.runStart,expB) + '</select></label>' +
        '</div>' +
        '<div id="mode-controls" class="control-group" hidden>' +
          '<label>Date from<input id="mode-from" type="date" value="' + this._dateKey(rangeStart) + '"></label>' +
          '<label>Date to<input id="mode-to" type="date" value="' + this._dateKey(latestDate) + '"></label>' +
          '<label>Heating mode A<select id="mode-a">' + this._options(modes,x=>x,x=>this._modeLabel(x),modeA) + '</select></label>' +
          '<label>Heating mode B<select id="mode-b">' + this._options(modes,x=>x,x=>this._modeLabel(x),modeB) + '</select></label>' +
        '</div>' +
        '<button id="compare" class="primary" type="button">Compare</button>' +
        '<button id="export" type="button">↓ CSV</button>' +
      '</div>' +
      '<div id="status" class="status">Choose a comparison and analyse the archived data.</div>' +
      '<div id="results"></div><div id="room-details"></div>' +
      '<p class="note">Gas is the measured whole-house meter total, including hot water and cooking. It is never apportioned to heating modes. Daily gas values use meter snapshots around local midnight; the gas meter updates approximately hourly, so boundary values are approximate. A period gas total is shown only when every expected day has complete samples and valid gas boundaries; otherwise it is shown as — rather than summing a partial period. Average gas per valid day and the valid-day counts remain visible. Weather normalization uses HDD with an 18°C base. Gas/HDD is a household intensity indicator, not pure space-heating efficiency. An absolute weather-adjusted saving estimate uses the manual background override when set, otherwise the learned baseline after at least seven qualifying no-heating days; a provisional fallback is not used for this estimate.</p>' +
      '</div></ha-card>';

    this._controlsReady=true;
    this.shadowRoot.getElementById("comparison-type").addEventListener("change",()=>this._showControls());
    this.shadowRoot.getElementById("grain").addEventListener("change",()=>{
      const grain=this.shadowRoot.getElementById("grain").value;
      const current=this._normaliseStart(new Date(),grain);
      const latestStart=this._previousStart(current,grain);
      const priorStart=this._previousStart(latestStart,grain);
      this.shadowRoot.getElementById("period-a").value=this._dateKey(priorStart);
      this.shadowRoot.getElementById("period-b").value=this._dateKey(latestStart);
    });
    this.shadowRoot.getElementById("compare").addEventListener("click",()=>this._compare());
    this.shadowRoot.getElementById("export").addEventListener("click",()=>this._downloadCsv());
    this._showControls();
  }

  _showControls() {
    const type=this.shadowRoot.getElementById("comparison-type")?.value || "calendar";
    for (const name of ["calendar","experiment","mode"]) {
      const node=this.shadowRoot.getElementById(name+"-controls");
      if (node) node.hidden=name!==type;
    }
  }

  _refreshOptions() {
    const experiments=this._experimentOptions(), modes=this._modeOptions();
    const update=(id,items,valueFn,labelFn)=>{
      const select=this.shadowRoot.getElementById(id);
      if (!select) return;
      const current=select.value;
      const values=items.map(valueFn);
      const chosen=values.includes(current)?current:(values[0] || "");
      select.innerHTML=this._options(items,valueFn,labelFn,chosen);
    };
    update("experiment-a",experiments,x=>x.id,x=>x.name+" · "+x.runStart);
    update("experiment-b",experiments,x=>x.id,x=>x.name+" · "+x.runStart);
    update("mode-a",modes,x=>x,x=>this._modeLabel(x));
    update("mode-b",modes,x=>x,x=>this._modeLabel(x));
  }

  _dayCount(startDate,endDate) {
    const start=this._parseDate(startDate),end=this._parseDate(endDate);
    if (!start || !end || end<=start) return 0;
    let count=0;
    for (const cursor=new Date(start); cursor<end; cursor.setDate(cursor.getDate()+1)) count++;
    return count;
  }

  _aggregate(records,startDate,endDate,requiredDays) {
    const selected=records.filter(row=>row.complete===true && row.date>=startDate && row.date<endDate);
    const gasRows=selected.filter(row=>row.gas_valid===true && Number.isFinite(Number(row.gas_m3)));
    const gasSum=gasRows.length?gasRows.reduce((sum,row)=>sum+Number(row.gas_m3),0):null;
    // Do not present a partial collection of daily deltas as the total for a
    // calendar period or experiment. The full-period total requires every
    // selected complete day to have both valid meter boundaries.
    const expectedDays=requiredDays===undefined?selected.length:requiredDays;
    const gas=expectedDays>0 && selected.length===expectedDays && gasRows.length===expectedDays?gasSum:null;
    const hddRows=gasRows.filter(row=>row.hdd18!==null && row.hdd18!==undefined && Number.isFinite(Number(row.hdd18)));
    const hdd=hddRows.length?hddRows.reduce((sum,row)=>sum+Number(row.hdd18),0):null;
    const mean=key=>{
      let total=0,weight=0;
      for (const row of selected) {
        const value=Number(row[key]),hours=Number(row.covered_hours || 0);
        if (row[key]!==null && row[key]!==undefined && Number.isFinite(value) && hours>0) {
          total+=value*hours; weight+=hours;
        }
      }
      return weight?total/weight:null;
    };
    const average=values=>values.length?values.reduce((sum,v)=>sum+v,0)/values.length:null;
    const days=selected.length,gasDays=gasRows.length;
    return {
      room:{
        big:mean("bedroom_big_mean_c"),eva:mean("bedroom_eva_mean_c"),
        small:mean("bedroom_small_mean_c"),glass:mean("glass_mean_c"),
      },
      days:days,gasDays:gasDays,gas:gas,
      gasPerDay:gasSum!==null && gasDays?gasSum/gasDays:null,
      hdd:hdd,hddGasDays:hddRows.length,
      gasPerHdd:gasSum!==null && hdd!==null && hddRows.length===gasDays && hdd>0?gasSum/hdd:null,
      coverage:average(selected.map(row=>Number(row.coverage_percent)).filter(Number.isFinite)),
      heatingHoursPerDay:days?selected.reduce((sum,row)=>sum+Number(row.heating_hours || 0),0)/days:null,
      target:mean("target_mean_c"),living:mean("living_mean_c"),
      bedroom:mean("bedroom_mean_c"),outdoor:mean("outdoor_mean_c"),
    };
  }

  _aggregateMode(records,mode,startDate,endDate) {
    const days=records.filter(row=>row.complete===true && row.date>=startDate && row.date<endDate);
    let modeHours=0,heatingHours=0,modeDays=0;
    const weighted={target:[0,0],living:[0,0],bedroom:[0,0],outdoor:[0,0]};
    for (const row of days) {
      const value=row.modes?.[mode];
      if (!value) continue;
      const hours=Number(value.hours || 0);
      if (hours<=0) continue;
      modeDays++; modeHours+=hours; heatingHours+=Number(value.heating_hours || 0);
      for (const [name,key] of [
        ["target","target_mean_c"],["living","living_mean_c"],
        ["bedroom","bedroom_mean_c"],["outdoor","outdoor_mean_c"],
      ]) {
        const number=Number(value[key]);
        if (value[key]!==null && value[key]!==undefined && Number.isFinite(number)) {
          weighted[name][0]+=number*hours; weighted[name][1]+=hours;
        }
      }
    }
    const mean=pair=>pair[1]?pair[0]/pair[1]:null;
    const totalHeating=days.reduce((sum,row)=>sum+Number(row.heating_hours || 0),0);
    return {
      completeDays:days.length,modeDays:modeDays,modeHours:modeHours,
      modeHoursPerDay:days.length?modeHours/days.length:null,
      heatingHoursPerDay:days.length?heatingHours/days.length:null,
      heatingShare:modeHours?heatingHours/modeHours*100:null,
      totalHeatingShare:totalHeating?heatingHours/totalHeating*100:null,
      target:mean(weighted.target),living:mean(weighted.living),
      bedroom:mean(weighted.bedroom),outdoor:mean(weighted.outdoor),
    };
  }

  _fmt(value,unit,digits) {
    if (value===null || value===undefined || !Number.isFinite(Number(value))) return "—";
    return Number(value).toFixed(digits===undefined?2:digits)+(unit?" "+unit:"");
  }

  _metric(label,a,b,unit,digits) {
    const valid=value=>value!==null && value!==undefined && Number.isFinite(Number(value));
    const diff=valid(a) && valid(b)?Number(b)-Number(a):null;
    return {
      label:label,a:this._fmt(a,unit,digits),b:this._fmt(b,unit,digits),diff:this._fmt(diff,unit,digits),
      rawA:a,rawB:b,rawDiff:diff,
    };
  }

  _textMetric(label,a,b,diff) {
    return {label:label,a:String(a??"—"),b:String(b??"—"),diff:String(diff??"—"),rawA:a,rawB:b,rawDiff:diff};
  }

  _energyMetrics(a,b) {
    const metrics=[
      this._metric("Measured household gas",a.gas,b.gas,"m³",3),
      this._metric("Average gas per valid day",a.gasPerDay,b.gasPerDay,"m³/day",3),
      this._metric("Measured gas per HDD",a.gasPerHdd,b.gasPerHdd,"m³/HDD",4),
      this._metric("Heating degree days · 18°C base",a.hdd,b.hdd,"HDD",1),
      this._metric("Days with valid gas boundaries",a.gasDays,b.gasDays,"days",0),
      this._metric("Days with both gas and HDD",a.hddGasDays,b.hddGasDays,"days",0),
      this._metric("Complete data days",a.days,b.days,"days",0),
    ];
    if (a.gasPerHdd!==null && b.gasPerHdd!==null && a.gasPerHdd>0) {
      const pct=(1-b.gasPerHdd/a.gasPerHdd)*100;
      const change=pct>=0?pct.toFixed(1)+"% lower":Math.abs(pct).toFixed(1)+"% higher";
      metrics.push(this._textMetric("Change in household gas/HDD vs A","Reference",change,"—"));
    }
    const configuredBackground=Number(this._hass?.states?.["input_number.heating_study_background_gas_m3_per_day"]?.state || 0);
    const archive=this._hass?.states?.["sensor.heating_study_archive"];
    const archiveAttrs=archive?.attributes || {};
    const learnedBackground=Number(archiveAttrs.gas_split_baseline_m3_per_day);
    const baselineSource=String(archiveAttrs.gas_split_baseline_source || "");
    const background=configuredBackground>0 ? configuredBackground :
      (baselineSource === "learned from complete no-heating days" && Number.isFinite(learnedBackground) ? learnedBackground : 0);
    if (background>0 && a.gas!==null && b.gas!==null && a.gasDays>0 && b.gasDays>0 &&
        a.hdd!==null && b.hdd!==null && a.hddGasDays===a.gasDays && b.hddGasDays===b.gasDays &&
        a.hdd>0 && b.hdd>0) {
      const aboveA=Math.max(0,a.gas-background*a.gasDays);
      const aboveB=Math.max(0,b.gas-background*b.gasDays);
      const expectedB=(aboveA/a.hdd)*b.hdd;
      const saving=expectedB-aboveB;
      metrics.push(this._metric("Gas above observed background · A",aboveA,null,"m³",3));
      metrics.push(this._metric("Gas above observed background · B",null,aboveB,"m³",3));
      metrics.push(this._textMetric(
        "Weather-adjusted saving during B","Reference A intensity",
        (saving>=0?saving.toFixed(2)+" m³ saved":Math.abs(saving).toFixed(2)+" m³ extra"),"—"
      ));
      metrics.push(this._textMetric("Expected B gas at A's weather-normalised intensity","—",expectedB.toFixed(2)+" m³","—"));
    }
    return metrics;
  }

  _performanceMetrics(a,b) {
    return [
      this._metric("Heating runtime per complete day",a.heatingHoursPerDay,b.heatingHoursPerDay,"h/day",2),
      this._metric("Average thermostat target",a.target,b.target,"°C",1),
      this._metric("Average outdoor temperature",a.outdoor,b.outdoor,"°C",1),
      this._metric("Average living-room temperature",a.living,b.living,"°C",1),
      this._metric("Average bedroom temperature · combined",a.bedroom,b.bedroom,"°C",1),
      this._metric("Average data coverage",a.coverage,b.coverage,"%",1),
    ];
  }

  _roomDetailMetrics(a,b) {
    return [
      this._metric("Big bedroom",a.room.big,b.room.big,"°C",1),
      this._metric("Eva bedroom",a.room.eva,b.room.eva,"°C",1),
      this._metric("Small bedroom",a.room.small,b.room.small,"°C",1),
      this._metric("Glass extension",a.room.glass,b.room.glass,"°C",1),
    ];
  }

  _metricTable(metrics) {
    let rows="";
    for (const item of metrics) {
      rows+="<tr><td>"+this._escape(item.label)+"</td><td>"+this._escape(item.a)+
        "</td><td>"+this._escape(item.b)+"</td><td>"+this._escape(item.diff)+"</td></tr>";
    }
    return '<div class="table-wrap"><table><thead><tr><th>Metric</th><th>Period A</th><th>Period B</th><th>Difference (B − A)</th></tr></thead><tbody>'+
      rows+'</tbody></table></div>';
  }

  _renderResults(title,subtitle,metrics,roomMetrics) {
    this._lastMetrics=metrics;
    const energyLabels=[
      "Measured household gas","Average gas per valid day","Measured gas per HDD",
      "Heating degree days · 18°C base","Days with valid gas boundaries","Days with both gas and HDD","Complete data days",
      "Change in household gas/HDD vs A","Gas above observed background · A",
      "Gas above observed background · B","Weather-adjusted saving during B",
      "Expected B gas at A's weather-normalised intensity",
    ];
    const energy=metrics.filter(item=>energyLabels.includes(item.label));
    const performance=metrics.filter(item=>!energyLabels.includes(item.label));
    this.shadowRoot.getElementById("results").innerHTML=
      '<div class="section-heading"><h3>'+this._escape(title)+'</h3><span>'+this._escape(subtitle)+'</span></div>'+
      (energy.length?'<h4>1 · Energy outcome</h4>'+this._metricTable(energy):"")+
      '<h4>'+(energy.length?"2":"1")+' · Heating performance and comfort</h4>'+this._metricTable(performance);
    this.shadowRoot.getElementById("room-details").innerHTML=roomMetrics?.length?
      '<details class="room-details"><summary>Room-by-room temperature diagnostics</summary>'+this._metricTable(roomMetrics)+'</details>':"";
    this.shadowRoot.getElementById("status").textContent=subtitle;
  }

  _compare() {
    if (!this._hass || this._loading || !this._controlsReady) return;
    this._loading=true;
    const type=this.shadowRoot.getElementById("comparison-type").value;
    const profile=this._profile();
    if (!profile.length) {
      this.shadowRoot.getElementById("status").textContent=
        "The archive is empty. Install the logger and let it collect samples; historical data will not be backfilled.";
      this.shadowRoot.getElementById("results").innerHTML="";
      this._loading=false; this._lastFetch=Date.now(); return;
    }

    try {
      if (type==="mode") {
        const start=this._parseDate(this.shadowRoot.getElementById("mode-from").value);
        const endInput=this._parseDate(this.shadowRoot.getElementById("mode-to").value);
        const modeA=this.shadowRoot.getElementById("mode-a").value;
        const modeB=this.shadowRoot.getElementById("mode-b").value;
        if (!start || !endInput || endInput<start || !modeA || !modeB || modeA===modeB)
          throw new Error("Select a date range and two different heating modes.");
        const end=new Date(endInput); end.setDate(end.getDate()+1);
        const from=this._dateKey(start),to=this._dateKey(end);
        const a=this._aggregateMode(profile,modeA,from,to),b=this._aggregateMode(profile,modeB,from,to);
        const metrics=[
          this._metric("Mode duration per complete day",a.modeHoursPerDay,b.modeHoursPerDay,"h/day",2),
          this._metric("T6 heating runtime in mode per day",a.heatingHoursPerDay,b.heatingHoursPerDay,"h/day",2),
          this._metric("Heating runtime / mode duration",a.heatingShare,b.heatingShare,"%",1),
          this._metric("Share of total heating runtime",a.totalHeatingShare,b.totalHeatingShare,"%",1),
          this._metric("Complete days in range",a.completeDays,b.completeDays,"days",0),
          this._metric("Days with mode observed",a.modeDays,b.modeDays,"days",0),
          this._metric("Average thermostat target while active",a.target,b.target,"°C",1),
          this._metric("Average living-room temperature while active",a.living,b.living,"°C",1),
          this._metric("Average bedroom temperature while active",a.bedroom,b.bedroom,"°C",1),
          this._metric("Average outdoor temperature while active",a.outdoor,b.outdoor,"°C",1),
        ];
        this._renderResults(
          "Heating mode comparison",
          this._modeLabel(modeA)+" vs "+this._modeLabel(modeB)+" · "+from+" to "+this._dateKey(endInput)+
          ". Mode comparisons show runtime and temperatures only; household gas cannot be accurately assigned to an individual mode.",
          metrics
        );
      } else if (type==="experiment") {
        const start=this._parseDate(this.shadowRoot.getElementById("experiment-from").value);
        const endInput=this._parseDate(this.shadowRoot.getElementById("experiment-to").value);
        const expA=this.shadowRoot.getElementById("experiment-a").value;
        const expB=this.shadowRoot.getElementById("experiment-b").value;
        if (!start || !endInput || endInput<start || !expA || !expB || expA===expB)
          throw new Error("Select a date range and two different experiment runs.");
        const end=new Date(endInput); end.setDate(end.getDate()+1);
        const from=this._dateKey(start),to=this._dateKey(end);
        const observedRowsA=profile.filter(row=>(row.experiment_run_id || row.experiment_id)===expA && row.date>=from && row.date<to);
        const observedRowsB=profile.filter(row=>(row.experiment_run_id || row.experiment_id)===expB && row.date>=from && row.date<to);
        // Use only full days that are stably inside the selected experiment.
        // Transition/incomplete days still count against full-period gas
        // coverage, preventing a mixed day from being credited to one test.
        const stableRowsA=observedRowsA.filter(row=>row.experiment_id===expA);
        const stableRowsB=observedRowsB.filter(row=>row.experiment_id===expB);
        const a=this._aggregate(stableRowsA,from,to,observedRowsA.length);
        const b=this._aggregate(stableRowsB,from,to,observedRowsB.length);
        const metrics=this._energyMetrics(a,b).concat(this._performanceMetrics(a,b));
        this._renderResults(
          "Experiment comparison",
          this._experimentLabel(expA)+" vs "+this._experimentLabel(expB)+" · "+this._dateKey(start)+" to "+
          this._dateKey(endInput)+". Only days with at least 95% coverage and a stable experiment label are included.",
          metrics,this._roomDetailMetrics(a,b)
        );
      } else {
        const grain=this.shadowRoot.getElementById("grain").value;
        const inputA=this.shadowRoot.getElementById("period-a"),inputB=this.shadowRoot.getElementById("period-b");
        const dateA=this._parseDate(inputA.value),dateB=this._parseDate(inputB.value);
        if (!dateA || !dateB) throw new Error("Select two different calendar periods.");
        const startA=this._normaliseStart(dateA,grain),startB=this._normaliseStart(dateB,grain);
        if (startA.getTime()===startB.getTime()) throw new Error("Select two different calendar periods.");
        inputA.value=this._dateKey(startA); inputB.value=this._dateKey(startB);
        const endA=this._periodEnd(startA,grain),endB=this._periodEnd(startB,grain);
        const fromA=this._dateKey(startA),toA=this._dateKey(endA);
        const fromB=this._dateKey(startB),toB=this._dateKey(endB);
        const a=this._aggregate(profile,fromA,toA,this._dayCount(fromA,toA));
        const b=this._aggregate(profile,fromB,toB,this._dayCount(fromB,toB));
        const metrics=this._energyMetrics(a,b).concat(this._performanceMetrics(a,b));
        this._renderResults(
          "Calendar period comparison",
          this._label(startA,grain)+" vs "+this._label(startB,grain)+
          ". Daily archive data is used; only complete days are included.",
          metrics,this._roomDetailMetrics(a,b)
        );
      }
    } catch (error) {
      this.shadowRoot.getElementById("status").textContent=error?.message || String(error);
      this.shadowRoot.getElementById("results").innerHTML="";
      this.shadowRoot.getElementById("room-details").innerHTML="";
      this._lastMetrics=[];
    } finally {
      this._loading=false; this._lastFetch=Date.now();
      if (this._archiveRefreshPending) {
        this._archiveRefreshPending=false;
        this._updateArchiveStatus();
        this._refreshOptions();
        this._compare();
      }
    }
  }

  _experimentLabel(id) {
    const item=this._experimentOptions().find(option=>option.id===id);
    return item?item.name+" · "+item.runStart:id;
  }

  _downloadCsv() {
    const rows=this._lastMetrics || [];
    const quote=value=>'"'+String(value ?? "").replace(/"/g,'""')+'"';
    const lines=["metric,period_a,period_b,difference_b_minus_a"];
    for (const row of rows) lines.push([row.label,row.a,row.b,row.diff].map(quote).join(","));
    const blob=new Blob(["\uFEFF"+lines.join("\r\n")],{type:"text/csv;charset=utf-8"});
    const url=URL.createObjectURL(blob);
    const link=document.createElement("a");
    link.href=url; link.download="heating-study-comparison.csv";
    document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
  }

  _styles() {
    return '<style>'+
      ':host{display:block;color:var(--primary-text-color)}'+
      '.card{padding:18px}.eyebrow{font-size:10px;letter-spacing:.09em;color:var(--secondary-text-color);font-weight:750}'+
      'h2{font-size:22px;margin:6px 0 12px}h3{font-size:17px;margin:0}h4{font-size:13px;margin:18px 0 8px}'+
      '.archive-status{display:flex;flex-wrap:wrap;gap:8px 18px;font-size:11px;color:var(--secondary-text-color);padding:9px 11px;background:var(--secondary-background-color);border-radius:7px;margin-bottom:12px}'+
      '.archive-status strong{color:var(--primary-text-color)}'+
      '.controls{display:flex;flex-wrap:wrap;align-items:end;gap:10px;padding:12px 0}'+
      '.control-group{display:flex;flex-wrap:wrap;align-items:end;gap:9px}'+
      '.controls label{display:flex;flex-direction:column;gap:5px;font-size:11px;color:var(--secondary-text-color);min-width:120px}'+
      '.controls input,.controls select{font:inherit;color:var(--primary-text-color);background:var(--card-background-color);border:1px solid var(--divider-color);border-radius:6px;padding:8px;min-height:36px;max-width:210px}'+
      '.controls button{font:inherit;border:1px solid var(--divider-color);border-radius:6px;padding:9px 13px;min-height:36px;background:var(--secondary-background-color);color:var(--primary-text-color);cursor:pointer}'+
      '.controls button.primary{background:var(--primary-color);color:var(--text-primary-color);border-color:var(--primary-color);font-weight:700}'+
      '.status{font-size:12px;color:var(--secondary-text-color);padding:9px 0 13px;line-height:1.5}'+
      '.section-heading{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:7px;margin-top:8px}'+
      '.section-heading span{font-size:11px;color:var(--secondary-text-color)}'+
      '.table-wrap{overflow-x:auto;border:1px solid var(--divider-color);border-radius:7px}'+
      'table{border-collapse:collapse;width:100%;font-size:12px;font-variant-numeric:tabular-nums}'+
      'th,td{padding:9px 10px;text-align:right;border-bottom:1px solid var(--divider-color);white-space:nowrap}'+
      'th:first-child,td:first-child{text-align:left;white-space:normal;min-width:220px}'+
      'th{background:var(--secondary-background-color);font-size:10px;color:var(--secondary-text-color);font-weight:700}'+
      'tr:last-child td{border-bottom:0}td:last-child{font-weight:650}'+
      '.note{font-size:11px;line-height:1.55;color:var(--secondary-text-color);margin:16px 0 2px}'+
      '.room-details{margin-top:14px;border:1px solid var(--divider-color);border-radius:7px;overflow:hidden}'+
      '.room-details summary{cursor:pointer;padding:11px 13px;background:var(--secondary-background-color);font-size:12px;font-weight:700}'+
      '@media(max-width:700px){.card{padding:12px}h2{font-size:19px}.controls label{min-width:135px}.section-heading{display:block}}'+
      '</style>';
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

/*
 * Hourly household gas attribution card.
 * Each stacked column represents one interval between consecutive cumulative
 * gas-meter increases, normally about one hour. The measured interval delta is
 * split using Heating Study's time-weighted mode estimate.
 */
class HeatingStudyHourlyGasModesCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._config = null;
  }

  setConfig(config) {
    this._config = {
      title: config.title || "Household gas by heating mode",
      entity: config.entity || "sensor.heating_study_archive",
      windows: Math.min(48, Math.max(6, Number(config.windows || 24))),
    };
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  getCardSize() {
    return 7;
  }

  _escape(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[char]));
  }

  _render() {
    if (!this._config || !this._hass) return;
    const entity = this._hass.states?.[this._config.entity];
    const attributes = entity?.attributes || {};
    const source = Array.isArray(attributes.gas_split_hourly_mode_profile)
      ? attributes.gas_split_hourly_mode_profile : [];
    const rows = source.filter((item) =>
      item && item.complete === true &&
      ["gas_delta_m3", "away_m3", "home_m3", "night_m3"].every((key) =>
        Number.isFinite(Number(item[key]))
      )
    ).slice(-this._config.windows);

    const styles = `
      <style>
        :host{display:block;color:var(--primary-text-color)}
        ha-card{height:100%}
        .card{padding:16px}
        h2{font-size:16px;font-weight:600;line-height:1.35;margin:0 0 5px}
        .sub{font-size:11px;line-height:1.45;color:var(--secondary-text-color);margin-bottom:12px}
        .chart-wrap{width:100%;overflow-x:auto}
        svg{display:block;width:100%;min-width:420px;height:auto;overflow:visible}
        .legend{display:flex;flex-wrap:wrap;gap:8px 16px;margin:10px 0 0;font-size:11px}
        .legend-item{display:flex;align-items:center;gap:6px;white-space:nowrap}
        .dot{width:9px;height:9px;border-radius:2px;display:inline-block}
        .note{font-size:10px;line-height:1.5;color:var(--secondary-text-color);margin:12px 0 0}
        .empty{font-size:12px;line-height:1.5;color:var(--secondary-text-color);padding:16px 0}
        .metric{font-variant-numeric:tabular-nums;font-weight:600}
      </style>`;

    if (!rows.length) {
      this.shadowRoot.innerHTML = styles +
        '<ha-card><div class="card"><h2>' + this._escape(this._config.title) +
        '</h2><div class="empty">No complete hourly meter-report windows are available yet. The chart will populate as new meter increments are archived.</div></div></ha-card>';
      return;
    }

    const series = [
      { key: "away_m3", label: "Away", color: "#4F86C6" },
      { key: "home_m3", label: "Home", color: "#2F9D72" },
      { key: "night_m3", label: "Night", color: "#8B69B5" },
    ];
    const totals = Object.fromEntries(series.map((item) => [
      item.key, rows.reduce((sum, row) => sum + Math.max(0, Number(row[item.key]) || 0), 0),
    ]));
    const totalGas = rows.reduce((sum, row) => sum + (Number(row.gas_delta_m3) || 0), 0);

    const width = 960;
    const height = 292;
    const left = 54;
    const right = 18;
    const top = 18;
    const bottom = 54;
    const plotWidth = width - left - right;
    const plotHeight = height - top - bottom;
    const maxValue = Math.max(0.001, ...rows.map((row) => Number(row.gas_delta_m3) || 0));
    const roughStep = maxValue / 4;
    const power = Math.pow(10, Math.floor(Math.log10(roughStep)));
    const normalised = roughStep / power;
    const step = (normalised <= 1 ? 1 : normalised <= 2 ? 2 : normalised <= 5 ? 5 : 10) * power;
    const yMax = step * 4;
    const slot = plotWidth / rows.length;
    const barWidth = Math.max(3, Math.min(30, slot * 0.66));
    const parts = [];

    for (let tick = 0; tick <= 4; tick++) {
      const value = step * tick;
      const y = top + plotHeight - (value / yMax) * plotHeight;
      const label = yMax < 0.1 ? value.toFixed(3) : value.toFixed(2);
      parts.push('<line x1="' + left + '" y1="' + y.toFixed(2) + '" x2="' + (width-right) +
        '" y2="' + y.toFixed(2) + '" stroke="var(--divider-color)" stroke-width="1"/>' +
        '<text x="' + (left-8) + '" y="' + (y+4).toFixed(2) +
        '" text-anchor="end" fill="var(--secondary-text-color)" font-size="11">' + label + '</text>');
    }

    const labelEvery = Math.max(1, Math.ceil(rows.length / 8));
    rows.forEach((row, index) => {
      const x = left + index * slot + (slot - barWidth) / 2;
      let y = top + plotHeight;
      const date = new Date(row.reported_at);
      const timeLabel = Number.isFinite(date.getTime())
        ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
      const dateLabel = Number.isFinite(date.getTime())
        ? date.toLocaleDateString([], { day: "2-digit", month: "short" }) : "";
      const tooltip = [
        dateLabel + " " + timeLabel,
        "Meter increment: " + Number(row.gas_delta_m3).toFixed(3) + " m³",
        "Window: " + Number(row.duration_minutes).toFixed(0) + " min",
        "Heating: " + Number(row.estimated_heating_m3).toFixed(3) + " m³ estimated",
        ...series.map((item) => item.label + ": " + Number(row[item.key]).toFixed(3) + " m³"),
        "Mode coverage: " + Number(row.mode_coverage_percent).toFixed(0) + "%",
      ].join("\n");
      for (const item of series) {
        const value = Math.max(0, Number(row[item.key]) || 0);
        const segmentHeight = (value / yMax) * plotHeight;
        y -= segmentHeight;
        parts.push(
          '<rect x="' + x.toFixed(2) + '" y="' + y.toFixed(2) +
          '" width="' + barWidth.toFixed(2) + '" height="' + Math.max(0, segmentHeight).toFixed(2) +
          '" rx="1.5" fill="' + item.color + '"><title>' +
          this._escape(tooltip) + '</title></rect>'
        );
      }
      if (index % labelEvery === 0 || index === rows.length - 1) {
        const center = x + barWidth / 2;
        parts.push('<text x="' + center.toFixed(2) + '" y="' + (height-31) +
          '" text-anchor="middle" fill="var(--primary-text-color)" font-size="10">' +
          this._escape(timeLabel) + '</text><text x="' + center.toFixed(2) +
          '" y="' + (height-16) + '" text-anchor="middle" fill="var(--secondary-text-color)" font-size="9">' +
          this._escape(dateLabel) + '</text>');
      }
    });

    const legend = series.map((item) =>
      '<span class="legend-item"><i class="dot" style="background:' + item.color +
      '"></i>' + item.label + ' <span class="metric">' + totals[item.key].toFixed(3) + ' m³</span></span>'
    ).join("");
    const startDate = new Date(rows[0].window_start);
    const endDate = new Date(rows[rows.length-1].reported_at);
    const dateRange = Number.isFinite(startDate.getTime()) && Number.isFinite(endDate.getTime())
      ? startDate.toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) +
        " – " + endDate.toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
      : rows.length + " meter reports";
    this.shadowRoot.innerHTML = styles +
      '<ha-card><div class="card"><h2>' + this._escape(this._config.title) + '</h2>' +
      '<div class="sub">Last ' + rows.length + ' meter-report intervals · ' +
      this._escape(dateRange) + ' · ' + totalGas.toFixed(3) + ' m³ measured</div>' +
      '<div class="chart-wrap"><svg viewBox="0 0 ' + width + ' ' + height +
      '" role="img" aria-label="Stacked column chart of household gas attributed to away, home and night modes">' +
      parts.join("") + '</svg></div>' +
      '<div class="legend">' + legend + '</div>' +
      '<p class="note">Each column covers the interval between successive cumulative meter readings (normally about one hour). Total column height is the measured meter increment. The estimated heating portion is weighted by actual heating minutes in each mode; the remaining household gas is weighted by time spent in each mode. Hot water and cooking are included in that estimated remainder, not separately metered. Boost intervals are grouped with Night; temporary window/manual states inherit the nearest stable mode where available.</p>' +
      '</div></ha-card>';
  }
}

if (!customElements.get("heating-study-hourly-gas-modes-card")) {
  customElements.define("heating-study-hourly-gas-modes-card", HeatingStudyHourlyGasModesCard);
}
if (!window.customCards) window.customCards = [];
if (!window.customCards.some((item) => item.type === "heating-study-hourly-gas-modes-card")) {
  window.customCards.push({
    type: "heating-study-hourly-gas-modes-card",
    name: "Heating Study Hourly Gas by Mode",
    description: "Stacked hourly meter-report gas increments estimated across Away, Home and Night heating modes.",
  });
}
