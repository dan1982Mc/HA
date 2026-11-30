/*
 * Heating Study History Card for Home Assistant
 * Reads Recorder history for the selected entities and displays a rolling
 * seven-calendar-day, 15-minute-aligned table grouped by local date.
 * Values are the latest recorded state at or before each quarter-hour slot.
 */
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
        big: "sensor.miaomiaoce_t2_da88_temperature",
        eva: "sensor.miaomiaoce_t2_8089_temperature",
        dining: "sensor.meter_53c4",
        climate: "climate.tstat_838e9c_lyric_t6_thermostat",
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
    const gaps = [row.bigGap, row.evaGap].filter((v) => v !== null);
    if (!gaps.length) return '<span class="behaviour missing">No comparison</span>';
    const cold = gaps.some((gap) => gap <= -1);
    if (row.action === "heating" && cold) return '<span class="behaviour attention">🔥 Heat on · bedroom lag</span>';
    if (row.action === "idle" && cold) return '<span class="behaviour warning">⚠ Thermostat idle · bedroom cooler</span>';
    if (gaps.length === 2 && gaps.every((gap) => gap > -1 && gap < 1)) return '<span class="behaviour good">✓ Both near T6</span>';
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
      const big = this._read(map, ids.big, timestamp);
      const eva = this._read(map, ids.eva, timestamp);
      const dining = this._read(map, ids.dining, timestamp);
      const climateState = this._stateAt(map[ids.climate] || [], timestamp);
      const attrs = this._attributes(climateState);
      const target = this._attributeNumber(climateState, "temperature");
      const action = String(attrs.hvac_action || this._rawState(climateState) || "unknown").toLowerCase();
      const bigGap = big.value !== null && t6.value !== null ? Number((big.value - t6.value).toFixed(2)) : null;
      const evaGap = eva.value !== null && t6.value !== null ? Number((eva.value - t6.value).toFixed(2)) : null;
      rows.push({
        timestamp,
        date: this._localDateKey(at),
        time: this._timeLabel(at),
        t6: t6.value,
        t6Age: t6.age,
        big,
        eva,
        dining,
        target,
        action,
        bigGap,
        evaGap,
      });
    }
    return rows;
  }

  _dailyStats(rows) {
    const complete = rows.filter((r) => r.t6 !== null && r.big.value !== null && r.eva.value !== null).length;
    const heating = rows.filter((r) => r.action === "heating").length;
    const lag = rows.filter((r) => (r.bigGap !== null && r.bigGap <= -1) || (r.evaGap !== null && r.evaGap <= -1)).length;
    return { complete, heating, lag };
  }

  _renderTableDay(dateKey, rows, isToday) {
    const date = new Date(`${dateKey}T12:00:00`);
    const stats = this._dailyStats(rows);
    const summary = `${this._dateLabel(date)} · ${stats.complete}/${rows.length} complete room comparisons · ${stats.heating} heat-call slots · ${stats.lag} cold-gap slots`;
    const body = rows.map((row) => {
      const bigCell = this._temperatureCell(row.big, row.t6, true);
      const evaCell = this._temperatureCell(row.eva, row.t6, true);
      const diningCell = this._temperatureCell(row.dining);
      return `<tr>
        <td class="time">${this._escape(row.time)}</td>
        <td>${this._heatLabel(row.action)}</td>
        <td>${row.target === null ? '<span class="missing">—</span>' : `${row.target.toFixed(1)}°C`}</td>
        <td>${row.t6 === null ? '<span class="missing">—</span>' : `${row.t6.toFixed(1)}°C`}</td>
        <td>${bigCell}</td>
        <td>${evaCell}</td>
        <td>${diningCell}</td>
        <td>${this._behaviour(row)}</td>
      </tr>`;
    }).join("");
    const open = isToday ? " open" : "";
    return `<details class="day"${open}>
      <summary><span class="day-title">${this._escape(summary)}</span></summary>
      <div class="table-wrap"><table>
        <thead><tr><th>Time</th><th>T6 call</th><th>Target</th><th>T6 living</th><th>Big bedroom · Δ</th><th>Eva bedroom · Δ</th><th>Dining*</th><th>Interpretation</th></tr></thead>
        <tbody>${body || '<tr><td colspan="8" class="missing">No recorder history in this date range.</td></tr>'}</tbody>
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
    const dates = [...groups.keys()].sort().reverse();
    const dayMarkup = dates.map((key, index) => this._renderTableDay(key, groups.get(key), key === todayKey)).join("");
    const endLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(end);
    const startLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(start);
    const allStats = this._dailyStats(rows);
    const coverage = rows.length ? Math.round((allStats.complete / rows.length) * 100) : 0;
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
          <div class="metric"><span>Quarter-hour slots</span><strong>${rows.length}</strong></div>
          <div class="metric"><span>Full room comparisons</span><strong>${coverage}%</strong></div>
          <div class="metric"><span>Heating call slots</span><strong>${allStats.heating}</strong></div>
          <div class="metric"><span>Bedroom cold-gap slots</span><strong>${allStats.lag}</strong></div>
        </div>
        <div class="legend">
          <span><i class="swatch very-cold"></i> ≤ −2.0°C</span>
          <span><i class="swatch cold"></i> −1.0 to −1.99°C</span>
          <span><i class="swatch balanced"></i> −0.99 to +0.99°C</span>
          <span><i class="swatch warm"></i> +1.0 to +1.99°C</span>
          <span><i class="swatch very-warm"></i> ≥ +2.0°C</span>
        </div>
        <div class="notice"><strong>How the 15-minute rows are made:</strong> for each time slot the card reads the most recent Recorder value at or before that time. It does not invent or interpolate temperatures. The timestamp age is available by hovering over a value. A repeated value means the sensor had not recorded a different state before the next slot.</div>
        <div class="days">${dayMarkup || '<div class="empty">No history was returned for these entities. Check that Recorder includes them and that the History panel shows their past values.</div>'}</div>
        <footer>* Dining is contextual only: the SwitchBot thermometer is beside the radiator and a large window, so it is not used to classify bedroom comfort. History is limited by Recorder retention and exclusions.</footer>
      </div>`;
    this.shadowRoot.getElementById("refresh").addEventListener("click", () => this._refresh(true));
    this.shadowRoot.getElementById("csv").addEventListener("click", () => this._downloadCsv());
  }

  _csvEscape(value) {
    const text = value === null || value === undefined ? "" : String(value);
    return `"${text.replace(/"/g, '""')}"`;
  }

  _downloadCsv() {
    const headers = ["date", "time", "t6_call", "target_c", "t6_living_c", "big_bedroom_c", "big_bedroom_minus_t6_c", "eva_bedroom_c", "eva_bedroom_minus_t6_c", "dining_c"];
    const lines = [headers.join(",")];
    for (const r of this._historyRows) {
      const values = [r.date, r.time, r.action, r.target, r.t6, r.big.value, r.bigGap, r.eva.value, r.evaGap, r.dining.value];
      lines.push(values.map((value) => this._csvEscape(value)).join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `heating-study-${this._localDateKey(new Date())}.csv`;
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
    this._refreshTimer = setTimeout(() => this._refresh(true), 300000);
  }

  _renderMessage(message) {
    this.shadowRoot.innerHTML = `${this._styles()}<div class="card message"><div class="eyebrow">HEATING STUDY</div><h2>${this._escape(message)}</h2><p>Fetching original thermometer and thermostat history. The first load can take a few seconds.</p></div>`;
  }

  _renderError(error) {
    const message = error && error.message ? error.message : String(error);
    this.shadowRoot.innerHTML = `${this._styles()}<div class="card message error"><div class="eyebrow">HISTORY QUERY FAILED</div><h2>Could not read Recorder history</h2><p>${this._escape(message)}</p><p>Check that the History integration is enabled and that Recorder contains the five source entities. Then select Refresh.</p><button id="retry" type="button">↻ Try again</button></div>`;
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
      .metric strong{display:block;font-size:22px;margin-top:4px;font-variant-numeric:tabular-nums}
      .legend{display:flex;gap:12px;flex-wrap:wrap;font-size:11px;color:var(--secondary-text-color);padding:4px 0 14px}
      .legend span{display:inline-flex;align-items:center;gap:5px}
      .swatch{display:inline-block;width:10px;height:10px;border-radius:3px}
      .very-cold{background:#253b92}.cold{background:#9bd2f3}.balanced{background:#79b88a}.warm{background:#ffe08a}.very-warm{background:#e85b50}
      .notice{background:var(--secondary-background-color);border-left:3px solid var(--primary-color);padding:10px 12px;border-radius:5px;font-size:12px;line-height:1.5;margin:0 0 16px;color:var(--secondary-text-color)}
      .notice strong{color:var(--primary-text-color)}
      .day{border:1px solid var(--divider-color);border-radius:9px;margin:10px 0;overflow:hidden;background:var(--card-background-color)}
      summary{cursor:pointer;list-style:none;padding:13px 15px;background:var(--secondary-background-color);font-weight:650}
      summary::-webkit-details-marker{display:none}
      summary:before{content:'▸';display:inline-block;margin-right:9px;color:var(--secondary-text-color);transition:transform .15s}
      details[open]>summary:before{transform:rotate(90deg)}
      .day-title{font-size:13px}
      .table-wrap{overflow-x:auto;max-height:70vh}
      table{border-collapse:collapse;width:100%;min-width:1050px;font-size:12px;font-variant-numeric:tabular-nums}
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
