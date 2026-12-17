(function () {
  "use strict";

  if (document.getElementById("ld")) return;

  function esc(value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtNum(v, decimals) {
    const n = Number(v);
    if (!Number.isFinite(n)) return "—";
    return n.toLocaleString("en-IN", {
      minimumFractionDigits: decimals ?? 0,
      maximumFractionDigits: decimals ?? 2,
    });
  }

  function fmtInr(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return "—";
    const sign = n < 0 ? "-" : "";
    return sign + "₹" + Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  }

  function fmtUsd(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return "—";
    const sign = n < 0 ? "-" : "";
    return sign + "$" + Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
  }

  function fmtPct(v, decimals) {
    const n = Number(v);
    if (!Number.isFinite(n)) return "—";
    return n.toFixed(decimals ?? 2) + "%";
  }

  const style = document.createElement("style");
  style.id = "ld-styles";
  style.textContent = `
    #ld {
      position: relative;
      z-index: 2;
      padding: 64px 20px;
      color: #eef1f5;
      font-family: "Space Grotesk", system-ui, -apple-system, sans-serif;
      border-top: 1px solid rgba(255, 255, 255, 0.1);
      border-bottom: 1px solid rgba(255, 255, 255, 0.1);
      background: linear-gradient(180deg, rgba(10, 13, 20, 0.96) 0%, rgba(6, 7, 10, 0.98) 100%);
    }
    #ld *, #ld *::before, #ld *::after {
      box-sizing: border-box;
    }
    #ld .ld-wrap {
      max-width: 1200px;
      margin: 0 auto;
    }
    #ld .ld-head {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 24px;
    }
    #ld .ld-kicker {
      font-size: 12px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #8d96a6;
      margin-bottom: 6px;
    }
    #ld .ld-title {
      font-size: clamp(24px, 3vw, 34px);
      line-height: 1.15;
      font-weight: 700;
      color: #eef1f5;
      margin: 0;
    }
    #ld .ld-sub {
      color: #9ba5b5;
      font-size: 14px;
      margin-top: 6px;
      max-width: 680px;
    }
    #ld .ld-badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 8px 14px;
      border-radius: 8px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.03em;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(255, 255, 255, 0.04);
      color: #c5cedb;
      white-space: nowrap;
    }
    #ld .ld-badge.live {
      background: rgba(22, 163, 74, 0.16);
      border-color: rgba(91, 227, 154, 0.45);
      color: #5be39a;
    }
    #ld .ld-badge.offline {
      background: rgba(220, 38, 38, 0.16);
      border-color: rgba(255, 95, 95, 0.5);
      color: #ff8585;
    }
    #ld .ld-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: currentColor;
      flex: 0 0 auto;
    }
    #ld .ld-controls {
      background: rgba(16, 20, 29, 0.9);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 12px;
      padding: 18px;
      margin-bottom: 20px;
    }
    #ld .ld-inputs {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(132px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    #ld .ld-field {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    #ld .ld-field label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: #8d96a6;
      font-weight: 500;
    }
    #ld .ld-field input,
    #ld .ld-field select {
      height: 42px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      background: #090c12;
      color: #eef1f5;
      font-family: inherit;
      font-size: 14px;
      width: 100%;
    }
    #ld .ld-field input:focus-visible,
    #ld .ld-field select:focus-visible,
    #ld .ld-btn:focus-visible {
      outline: 2px solid #4aa3ff;
      outline-offset: 2px;
    }
    #ld .ld-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
    }
    #ld .ld-btn {
      height: 42px;
      padding: 0 20px;
      border-radius: 8px;
      border: 1px solid transparent;
      font-family: inherit;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
    }
    #ld .ld-btn-primary {
      background: #2b7fff;
      color: #ffffff;
    }
    #ld .ld-btn-primary:hover:not(:disabled) {
      background: #1d6ef0;
    }
    #ld .ld-btn-secondary {
      background: rgba(255, 179, 71, 0.12);
      border-color: rgba(255, 179, 71, 0.45);
      color: #ffb347;
    }
    #ld .ld-btn-secondary:hover:not(:disabled) {
      background: rgba(255, 179, 71, 0.22);
    }
    #ld .ld-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    #ld .ld-status-text {
      font-size: 13px;
      color: #8d96a6;
      margin-left: auto;
    }
    #ld .ld-error {
      display: none;
      margin-bottom: 18px;
      padding: 12px 16px;
      border-radius: 8px;
      background: rgba(220, 38, 38, 0.18);
      border: 1px solid rgba(255, 95, 95, 0.65);
      color: #ffb4b4;
      font-size: 14px;
    }
    #ld .ld-error.visible {
      display: block;
    }
    #ld .ld-chart-box {
      background: rgba(16, 20, 29, 0.9);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 12px;
      padding: 18px;
      margin-bottom: 20px;
    }
    #ld .ld-chart-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 12px;
    }
    #ld .ld-chart-title {
      font-size: 15px;
      font-weight: 600;
      color: #eef1f5;
    }
    #ld .ld-legend {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
      font-size: 12px;
      color: #9ba5b5;
    }
    #ld .ld-leg-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    #ld .ld-swatch {
      width: 14px;
      height: 3px;
      display: inline-block;
      border-radius: 2px;
    }
    #ld .ld-swatch.dash {
      border-top: 2px dashed #ffb347;
      height: 0;
    }
    #ld canvas#ld-canvas {
      width: 100%;
      height: 260px;
      display: block;
      background: #080b10;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.08);
    }
    #ld .ld-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(310px, 1fr));
      gap: 16px;
      margin-bottom: 16px;
    }
    #ld .ld-card {
      background: rgba(16, 20, 29, 0.9);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 12px;
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-width: 0;
    }
    #ld .ld-card.full {
      grid-column: 1 / -1;
    }
    #ld .ld-card-step {
      font-size: 11px;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #8d96a6;
    }
    #ld .ld-card h3 {
      font-size: 17px;
      font-weight: 700;
      color: #eef1f5;
      margin: 2px 0 0 0;
    }
    #ld .ld-kv {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px 14px;
    }
    #ld .ld-stat-label {
      font-size: 11px;
      color: #8d96a6;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    #ld .ld-stat-val {
      font-size: 16px;
      font-weight: 600;
      color: #eef1f5;
      font-variant-numeric: tabular-nums;
      word-break: break-word;
    }
    #ld .ld-stat-val.ok { color: #5be39a; }
    #ld .ld-stat-val.warn { color: #ffb347; }
    #ld .ld-stat-val.bad { color: #ff6b6b; }
    #ld .ld-stat-val.blue { color: #4aa3ff; }
    #ld .ld-prose {
      font-size: 14px;
      line-height: 1.55;
      color: #d6dde8;
      margin: 0;
    }
    #ld .ld-meta-line {
      font-size: 12px;
      color: #8d96a6;
    }
    #ld pre.ld-json {
      background: #070a0f;
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 8px;
      padding: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      line-height: 1.45;
      color: #a9d1ff;
      overflow-x: auto;
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
    }
    #ld .ld-dispatch-box {
      padding: 10px 12px;
      border-radius: 8px;
      background: rgba(91, 227, 154, 0.1);
      border: 1px solid rgba(91, 227, 154, 0.35);
      color: #bff5d6;
      font-size: 13px;
    }
    #ld .ld-table-wrap {
      overflow-x: auto;
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 8px;
    }
    #ld table.ld-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
      font-variant-numeric: tabular-nums;
      text-align: left;
    }
    #ld table.ld-table th,
    #ld table.ld-table td {
      padding: 8px 10px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      white-space: nowrap;
    }
    #ld table.ld-table th {
      background: rgba(255, 255, 255, 0.04);
      color: #8d96a6;
      font-weight: 600;
      text-transform: uppercase;
      font-size: 11px;
      letter-spacing: 0.04em;
    }
    #ld table.ld-table tbody tr:last-child td {
      border-bottom: none;
    }
    #ld .ld-code-ok { color: #5be39a; font-weight: 600; }
    #ld .ld-code-err { color: #ff6b6b; font-weight: 600; }
  `;
  document.head.appendChild(style);

  const section = document.createElement("section");
  section.id = "ld";
  section.setAttribute("aria-label", "Sentinel Live Delta Journey");
  section.innerHTML = `
    <div class="ld-wrap">
      <div class="ld-head">
        <div>
          <div class="ld-kicker">End-to-End Live Verification</div>
          <h2 class="ld-title">Live Delta Journey &amp; Guard Desk</h2>
          <p class="ld-sub">Runs Fit Passport sizing, live Delta EMA(8)/EMA(21) Drift Guard replay, Delta Exchange order preparation, and exchange value impact in one real-data sequence.</p>
        </div>
        <div id="ld-source-badge" class="ld-badge">
          <span class="ld-dot"></span>
          <span id="ld-source-text">READY · CLICK RUN LIVE JOURNEY</span>
        </div>
      </div>

      <div class="ld-controls">
        <div class="ld-inputs">
          <div class="ld-field">
            <label for="ld-symbol">Symbol</label>
            <select id="ld-symbol">
              <option value="BTCUSD" selected>BTCUSD</option>
              <option value="ETHUSD">ETHUSD</option>
              <option value="SOLUSD">SOLUSD</option>
              <option value="XRPUSD">XRPUSD</option>
              <option value="BNBUSD">BNBUSD</option>
              <option value="DOGEUSD">DOGEUSD</option>
            </select>
          </div>
          <div class="ld-field">
            <label for="ld-res">Candle size</label>
            <select id="ld-res">
              <option value="15m">15m</option>
              <option value="1h" selected>1h</option>
              <option value="4h">4h</option>
            </select>
          </div>
          <div class="ld-field">
            <label for="ld-capital">Capital (INR)</label>
            <input id="ld-capital" type="number" min="1000" step="10000" value="500000" />
          </div>
          <div class="ld-field">
            <label for="ld-lots">Position lots</label>
            <input id="ld-lots" type="number" min="1" max="200" step="1" value="10" />
          </div>
          <div class="ld-field">
            <label for="ld-shock">Adverse shock %</label>
            <input id="ld-shock" type="number" min="0" max="30" step="0.5" value="12" />
          </div>
          <div class="ld-field">
            <label for="ld-decay">Edge decay %/bar</label>
            <input id="ld-decay" type="number" min="0" max="2" step="0.05" value="0.4" />
          </div>
          <div class="ld-field">
            <label for="ld-side">Order side</label>
            <select id="ld-side">
              <option value="buy" selected>buy</option>
              <option value="sell">sell</option>
            </select>
          </div>
          <div class="ld-field">
            <label for="ld-order-lots">Order size (lots)</label>
            <input id="ld-order-lots" type="number" min="1" max="200" step="1" value="8" />
          </div>
        </div>
        <div class="ld-actions">
          <button id="ld-run-btn" type="button" class="ld-btn ld-btn-primary">Run live journey</button>
          <button id="ld-send-btn" type="button" class="ld-btn ld-btn-secondary" disabled>Send order to Delta (dry-run)</button>
          <span id="ld-step-status" class="ld-status-text">Waiting to run</span>
        </div>
      </div>

      <div id="ld-error" class="ld-error" role="alert"></div>

      <div class="ld-chart-box">
        <div class="ld-chart-head">
          <div class="ld-chart-title" id="ld-chart-title">Equity Replay: With Sentinel vs Without Sentinel</div>
          <div class="ld-legend">
            <span class="ld-leg-item"><span class="ld-swatch" style="background:#4aa3ff"></span>With Sentinel</span>
            <span class="ld-leg-item"><span class="ld-swatch" style="background:#8d96a6"></span>Without Sentinel</span>
            <span class="ld-leg-item"><span class="ld-swatch dash"></span>Shock Bar</span>
          </div>
        </div>
        <canvas id="ld-canvas" width="1140" height="260"></canvas>
      </div>

      <div class="ld-grid">
        <article class="ld-card" id="ld-card-1">
          <div>
            <div class="ld-card-step">01. Pre-Trade Sizing</div>
            <h3>Passport risk</h3>
          </div>
          <div id="ld-c1-body" class="ld-prose">Run the live journey to estimate drawdown risk from live Delta candles.</div>
        </article>

        <article class="ld-card" id="ld-card-2">
          <div>
            <div class="ld-card-step">02. Live Drift Telemetry</div>
            <h3>What Sentinel detected</h3>
          </div>
          <div id="ld-c2-body" class="ld-prose">Run the live journey to evaluate rolling EMA(8)/EMA(21) drift z-scores.</div>
        </article>

        <article class="ld-card" id="ld-card-3">
          <div>
            <div class="ld-card-step">03. Guard State &amp; Protection</div>
            <h3>Decision</h3>
          </div>
          <div id="ld-c3-body" class="ld-prose">Run the live journey to compare drawdown and equity with vs without Sentinel.</div>
        </article>

        <article class="ld-card" id="ld-card-4">
          <div>
            <div class="ld-card-step">04. Risk Brief</div>
            <h3>Why</h3>
          </div>
          <div id="ld-c4-body" class="ld-prose">Run the live journey to generate the plain-English explanation.</div>
        </article>

        <article class="ld-card" id="ld-card-5">
          <div>
            <div class="ld-card-step">05. Execution Gate</div>
            <h3>Action on Delta</h3>
          </div>
          <div id="ld-c5-body" class="ld-prose">Run the live journey to prepare the signed Delta Exchange order payload.</div>
        </article>

        <article class="ld-card" id="ld-card-6">
          <div>
            <div class="ld-card-step">06. Exchange Economics</div>
            <h3>Value for Delta</h3>
          </div>
          <div id="ld-c6-body" class="ld-prose">Run the live journey to compute Monte Carlo trader survival and fee retention.</div>
        </article>

        <article class="ld-card full" id="ld-card-7">
          <div>
            <div class="ld-card-step">07. Live HTTP Ledger</div>
            <h3>Delta API trace</h3>
          </div>
          <div id="ld-c7-body" class="ld-prose">No API trace loaded yet.</div>
        </article>
      </div>
    </div>
  `;

  const versusEl = document.getElementById("versus");
  if (versusEl && versusEl.parentNode) {
    versusEl.parentNode.insertBefore(section, versusEl);
  } else {
    document.body.appendChild(section);
  }

  function $(id) {
    return document.getElementById(id);
  }

  let lastGuardData = null;
  let lastPrepareInputs = null;

  function showError(msg) {
    const box = $("ld-error");
    box.innerHTML = "<strong>Error:</strong> " + esc(msg);
    box.classList.add("visible");
  }

  function clearError() {
    const box = $("ld-error");
    box.textContent = "";
    box.classList.remove("visible");
  }

  function setStatus(text) {
    $("ld-step-status").textContent = text;
  }

  function updateSourceBadge(dataSource, fetchedAt) {
    const badge = $("ld-source-badge");
    const txt = $("ld-source-text");
    badge.classList.remove("live", "offline");
    if (dataSource === "delta-live") {
      badge.classList.add("live");
      txt.textContent = "LIVE · Delta Exchange · " + (fetchedAt || new Date().toISOString());
    } else {
      badge.classList.add("offline");
      txt.textContent = "OFFLINE SAMPLE DATA";
    }
  }

  async function apiJson(url, options) {
    const res = await fetch(url, options);
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const detail =
        (data && (data.detail || data.message || data.error)) ||
        "HTTP " + res.status + " from " + url;
      throw new Error(detail);
    }
    return data;
  }

  function drawEquityChart(guard) {
    const canvas = $("ld-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssWidth = canvas.clientWidth || 1140;
    const cssHeight = 260;
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.clearRect(0, 0, cssWidth, cssHeight);
    ctx.fillStyle = "#080b10";
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    const series = guard && Array.isArray(guard.series) ? guard.series : [];
    if (series.length < 2) {
      ctx.fillStyle = "#8d96a6";
      ctx.font = "13px Space Grotesk, system-ui, sans-serif";
      ctx.fillText("Run live journey to plot equity replay.", 20, 40);
      return;
    }

    const padL = 72;
    const padR = 20;
    const padT = 20;
    const padB = 30;
    const plotW = Math.max(10, cssWidth - padL - padR);
    const plotH = Math.max(10, cssHeight - padT - padB);

    let minEq = Infinity;
    let maxEq = -Infinity;
    for (let i = 0; i < series.length; i++) {
      const w = Number(series[i].equity_with);
      const wo = Number(series[i].equity_without);
      if (Number.isFinite(w)) {
        if (w < minEq) minEq = w;
        if (w > maxEq) maxEq = w;
      }
      if (Number.isFinite(wo)) {
        if (wo < minEq) minEq = wo;
        if (wo > maxEq) maxEq = wo;
      }
    }
    if (!Number.isFinite(minEq) || !Number.isFinite(maxEq)) return;
    if (maxEq === minEq) {
      maxEq += 1000;
      minEq -= 1000;
    }
    const padVal = (maxEq - minEq) * 0.08;
    minEq -= padVal;
    maxEq += padVal;

    const xFor = (i) => padL + (i / (series.length - 1)) * plotW;
    const yFor = (val) => padT + ((maxEq - val) / (maxEq - minEq)) * plotH;

    // Horizontal gridlines & labels
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#8d96a6";
    ctx.font = "11px ui-monospace, SFMono-Regular, monospace";
    for (let g = 0; g <= 4; g++) {
      const frac = g / 4;
      const val = maxEq - frac * (maxEq - minEq);
      const y = padT + frac * plotH;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.fillText(fmtInr(Math.round(val)), 8, y + 4);
    }

    // Dashed vertical shock bar line
    const shockIdx = Number(guard.shock_at_index);
    if (Number.isInteger(shockIdx) && shockIdx >= 0 && shockIdx < series.length) {
      const sx = xFor(shockIdx);
      ctx.save();
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = "#ffb347";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(sx, padT);
      ctx.lineTo(sx, padT + plotH);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = "#ffb347";
      ctx.font = "11px Space Grotesk, system-ui, sans-serif";
      ctx.fillText("Shock #" + shockIdx, Math.min(sx + 6, cssWidth - 76), padT + 12);
    }

    // Line: Without Sentinel (grey)
    ctx.beginPath();
    ctx.strokeStyle = "#8d96a6";
    ctx.lineWidth = 2;
    for (let i = 0; i < series.length; i++) {
      const x = xFor(i);
      const y = yFor(Number(series[i].equity_without));
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Line: With Sentinel (blue)
    ctx.beginPath();
    ctx.strokeStyle = "#4aa3ff";
    ctx.lineWidth = 2.5;
    for (let i = 0; i < series.length; i++) {
      const x = xFor(i);
      const y = yFor(Number(series[i].equity_with));
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // X-axis start/end labels
    ctx.fillStyle = "#8d96a6";
    ctx.font = "11px ui-monospace, SFMono-Regular, monospace";
    const firstT = String(series[0].t || "").slice(5, 16).replace("T", " ");
    const lastT = String(series[series.length - 1].t || "").slice(5, 16).replace("T", " ");
    ctx.fillText(firstT, padL, cssHeight - 8);
    const lastW = ctx.measureText(lastT).width;
    ctx.fillText(lastT, Math.max(padL + 100, cssWidth - padR - lastW), cssHeight - 8);
  }

  function renderPassportCard(p) {
    const verdict = String(p.verdict || "");
    const vClass = /strong/i.test(verdict)
      ? "ok"
      : /oversized/i.test(verdict)
        ? "warn"
        : "bad";
    $("ld-c1-body").innerHTML = `
      <div class="ld-kv">
        <div>
          <div class="ld-stat-label">Verdict</div>
          <div class="ld-stat-val ${vClass}">${esc(verdict)}</div>
        </div>
        <div>
          <div class="ld-stat-label">Safe ceiling</div>
          <div class="ld-stat-val blue">${esc(p.safe_lots)} lots</div>
        </div>
        <div>
          <div class="ld-stat-label">P(Drawdown &ge; 25%)</div>
          <div class="ld-stat-val">${esc(fmtPct(Number(p.chance_drawdown_25) * 100, 2))}</div>
        </div>
        <div>
          <div class="ld-stat-label">Worst drawdown</div>
          <div class="ld-stat-val bad">${esc(fmtPct(-Math.abs(Number(p.worst_drawdown)) * 100, 2))}</div>
        </div>
        <div>
          <div class="ld-stat-label">Median equity</div>
          <div class="ld-stat-val">${esc(fmtInr(p.median_equity))}</div>
        </div>
        <div>
          <div class="ld-stat-label">Stop equity level</div>
          <div class="ld-stat-val">${esc(fmtInr(p.stop_level_inr))}</div>
        </div>
      </div>
      <div class="ld-meta-line">
        Symbol: ${esc(p.symbol)} &middot; Source: ${esc(p.data_source)} &middot; Observations: ${esc(p.observations)} daily returns
      </div>
    `;
  }

  function renderDetectedCard(g) {
    const ft = g.first_trigger;
    const base = g.baseline || {};
    const thr = g.thresholds || {};
    $("ld-c2-body").innerHTML = `
      <div class="ld-kv">
        <div>
          <div class="ld-stat-label">First trigger</div>
          <div class="ld-stat-val ${ft ? (ft.trigger === "PAUSE" ? "bad" : "warn") : "ok"}">
            ${ft ? esc(ft.trigger + " at bar #" + ft.i) : "None detected"}
          </div>
        </div>
        <div>
          <div class="ld-stat-label">Drift z-score</div>
          <div class="ld-stat-val">${ft ? esc(fmtNum(ft.z, 2)) : "Below " + esc(thr.throttle_z)}</div>
        </div>
        <div>
          <div class="ld-stat-label">Baseline expected / bar</div>
          <div class="ld-stat-val">${esc(fmtPct(base.expected_pct_per_bar, 4))}</div>
        </div>
        <div>
          <div class="ld-stat-label">Baseline noise SD</div>
          <div class="ld-stat-val">${esc(fmtNum(base.noise_sd, 4))}</div>
        </div>
      </div>
      <div class="ld-meta-line">
        Strategy: ${esc(g.strategy)} &middot; Window: ${esc(thr.window)} bars &middot; Confirm: ${esc(thr.confirm_bars)} bars &middot; Thresholds: T=${esc(thr.throttle_z)}, P=${esc(thr.pause_z)}
      </div>
    `;
  }

  function renderDecisionCard(g) {
    const s = g.summary || {};
    const zClass =
      s.final_zone === "PAUSE" ? "bad" : s.final_zone === "THROTTLE" ? "warn" : "ok";
    const saved = Number(s.loss_avoided_inr);
    $("ld-c3-body").innerHTML = `
      <div class="ld-kv">
        <div>
          <div class="ld-stat-label">Final guard zone</div>
          <div class="ld-stat-val ${zClass}">${esc(s.final_zone)}</div>
        </div>
        <div>
          <div class="ld-stat-label">Size multiplier</div>
          <div class="ld-stat-val">${esc(s.final_multiplier)}x</div>
        </div>
        <div>
          <div class="ld-stat-label">Max DD (No Sentinel &rarr; With)</div>
          <div class="ld-stat-val">${esc(fmtPct(s.max_drawdown_without_pct, 2))} &rarr; ${esc(fmtPct(s.max_drawdown_with_pct, 2))}</div>
        </div>
        <div>
          <div class="ld-stat-label">Loss avoided</div>
          <div class="ld-stat-val ${saved >= 0 ? "ok" : "warn"}">${esc(fmtInr(saved))}</div>
        </div>
        <div>
          <div class="ld-stat-label">Final equity (With)</div>
          <div class="ld-stat-val blue">${esc(fmtInr(s.final_equity_with))}</div>
        </div>
        <div>
          <div class="ld-stat-label">Final equity (Without)</div>
          <div class="ld-stat-val">${esc(fmtInr(s.final_equity_without))}</div>
        </div>
      </div>
    `;
  }

  function renderWhyCard(g) {
    $("ld-c4-body").innerHTML = `
      <p class="ld-prose">${esc(g.explanation || "No explanation available.")}</p>
      <div class="ld-meta-line">Explained by: <strong>${esc(g.explained_by || "template")}</strong></div>
    `;
  }

  function renderActionCard(o, sendResult) {
    const aClass = o.action === "ALLOW" ? "ok" : o.action === "RESIZE" ? "warn" : "bad";
    const payloadJson = o.payload
      ? JSON.stringify(o.payload, null, 2)
      : "// No order payload generated (order blocked / 0 effective contracts).";
    let dispatchHtml = "";
    if (sendResult) {
      dispatchHtml = `
        <div class="ld-dispatch-box">
          <strong>${sendResult.sent ? "Live order sent" : "Dry-run verified (no live funds moved)"}:</strong>
          ${esc(JSON.stringify(sendResult.result || sendResult.payload))}
        </div>
      `;
    }
    $("ld-c5-body").innerHTML = `
      <div class="ld-kv">
        <div>
          <div class="ld-stat-label">Gate decision</div>
          <div class="ld-stat-val ${aClass}">${esc(o.action)}</div>
        </div>
        <div>
          <div class="ld-stat-label">Lots (Req &rarr; Approved)</div>
          <div class="ld-stat-val">${esc(o.requested_lots)} &rarr; ${esc(o.effective_lots)} lots</div>
        </div>
        <div>
          <div class="ld-stat-label">Delta contracts</div>
          <div class="ld-stat-val blue">${esc(o.contracts)} (${esc(o.side)})</div>
        </div>
        <div>
          <div class="ld-stat-label">Limit price / Spread</div>
          <div class="ld-stat-val">${esc(o.limit_price)} (${esc(o.spread_bps)} bps)</div>
        </div>
      </div>
      <p class="ld-prose">${esc(o.reason)}</p>
      <div class="ld-meta-line">${esc(o.endpoint)} &middot; mode: ${esc(o.mode)} &middot; keys configured: ${o.keys_configured ? "yes" : "no"}</div>
      <pre class="ld-json">${esc(payloadJson)}</pre>
      ${dispatchHtml}
    `;

    const sendBtn = $("ld-send-btn");
    sendBtn.disabled = !o.payload;
    sendBtn.textContent =
      o.mode === "live" ? "Send order to Delta (live)" : "Send order to Delta (dry-run)";
  }

  function renderValueCard(v) {
    $("ld-c6-body").innerHTML = `
      <div class="ld-kv">
        <div>
          <div class="ld-stat-label">Trader survival (No &rarr; With)</div>
          <div class="ld-stat-val ok">${esc(fmtPct(v.survival_without_sentinel_pct, 1))} &rarr; ${esc(fmtPct(v.survival_with_sentinel_pct, 1))}</div>
        </div>
        <div>
          <div class="ld-stat-label">Extra traders retained</div>
          <div class="ld-stat-val blue">${esc(fmtNum(v.extra_traders_retained, 1))} / ${esc(v.assumptions ? v.assumptions.traders : 1000)}</div>
        </div>
        <div>
          <div class="ld-stat-label">Extra daily volume</div>
          <div class="ld-stat-val">${esc(fmtUsd(v.extra_volume_usd_per_day))}</div>
        </div>
        <div>
          <div class="ld-stat-label">Extra fees / year</div>
          <div class="ld-stat-val ok">${esc(fmtUsd(v.extra_fees_usd_per_year))}</div>
        </div>
        <div>
          <div class="ld-stat-label">Avg drawdown avoided</div>
          <div class="ld-stat-val">${esc(fmtPct(v.avg_drawdown_avoided_pct, 2))}</div>
        </div>
        <div>
          <div class="ld-stat-label">Guard interventions</div>
          <div class="ld-stat-val">${esc(fmtPct(v.guard_interventions_pct, 1))} of runs</div>
        </div>
      </div>
      <div class="ld-meta-line">${esc(v.note)}</div>
    `;
  }

  function renderTraceCard(t) {
    const calls = Array.isArray(t.calls) ? t.calls : [];
    const rowsHtml = calls.length
      ? calls
          .map((c) => {
            const ok = typeof c.status === "number" && c.status >= 200 && c.status < 300;
            return `
              <tr>
                <td>${esc(c.at)}</td>
                <td>${esc(c.method)}</td>
                <td>${esc(c.path)}</td>
                <td class="${ok ? "ld-code-ok" : "ld-code-err"}">${esc(c.status)}</td>
                <td>${esc(c.ms)} ms</td>
                <td>${c.signed ? "HMAC-SHA256" : "Public"}</td>
              </tr>
            `;
          })
          .join("")
      : `<tr><td colspan="6">No Delta Exchange API calls recorded yet.</td></tr>`;

    $("ld-c7-body").innerHTML = `
      <div class="ld-meta-line">
        Base URL: ${esc(t.base_url)} &middot; Mode: ${esc(t.mode)} &middot; API keys configured: ${t.keys_configured ? "yes" : "no"} &middot; Showing newest ${esc(calls.length)} calls
      </div>
      <div class="ld-table-wrap">
        <table class="ld-table">
          <thead>
            <tr>
              <th>Time (UTC)</th>
              <th>Method</th>
              <th>Endpoint</th>
              <th>Status</th>
              <th>Latency</th>
              <th>Auth</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `;
  }

  async function runJourney() {
    clearError();
    const runBtn = $("ld-run-btn");
    const sendBtn = $("ld-send-btn");
    runBtn.disabled = true;
    sendBtn.disabled = true;

    const symbol = $("ld-symbol").value;
    const resolution = $("ld-res").value;
    const capital = Number($("ld-capital").value) || 500000;
    const lots = Number($("ld-lots").value) || 10;
    const shockPct = Number($("ld-shock").value);
    const edgeDecayPct = Number($("ld-decay").value);
    const side = $("ld-side").value;
    const requestedLots = Number($("ld-order-lots").value) || 1;

    try {
      setStatus("1/5 Running Fit Passport...");
      const passport = await apiJson("/api/passport/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbol,
          capital,
          lots,
        }),
      });
      renderPassportCard(passport);
      updateSourceBadge(
        passport.data_source,
        new Date().toISOString().replace(/\.\d{3}Z$/, "Z")
      );

      setStatus("2/5 Running Drift Guard on live Delta candles...");
      const guard = await apiJson("/api/live/guard-run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbol,
          resolution,
          lots,
          capital,
          shock_pct: Number.isFinite(shockPct) ? shockPct : 0,
          edge_decay_pct: Number.isFinite(edgeDecayPct) ? edgeDecayPct : 0,
        }),
      });
      lastGuardData = guard;
      updateSourceBadge(guard.data_source, guard.fetched_at);
      drawEquityChart(guard);
      renderDetectedCard(guard);
      renderDecisionCard(guard);
      renderWhyCard(guard);

      setStatus("3/5 Preparing Delta Exchange order...");
      const prepareBody = {
        symbol,
        side,
        requested_lots: requestedLots,
        max_lots: passport.safe_lots,
        zone: guard.summary.final_zone,
      };
      lastPrepareInputs = prepareBody;
      const prepared = await apiJson("/api/live/prepare-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(prepareBody),
      });
      renderActionCard(prepared, null);

      setStatus("4/5 Calculating Delta Exchange value case...");
      const value = await apiJson("/api/live/value", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbol,
          resolution,
          lots,
          capital,
        }),
      });
      renderValueCard(value);

      setStatus("5/5 Fetching Delta API trace...");
      const trace = await apiJson("/api/live/trace");
      renderTraceCard(trace);

      setStatus("Journey complete (" + symbol + " " + resolution + ")");
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
      setStatus("Failed");
    } finally {
      runBtn.disabled = false;
    }
  }

  async function sendOrder() {
    if (!lastPrepareInputs) return;
    clearError();
    const sendBtn = $("ld-send-btn");
    sendBtn.disabled = true;
    setStatus("Dispatching order to Delta...");

    try {
      const sendRes = await apiJson("/api/live/send-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...lastPrepareInputs,
          confirm: true,
        }),
      });
      if (sendRes.prepared) {
        renderActionCard(sendRes.prepared, sendRes);
      }
      const trace = await apiJson("/api/live/trace");
      renderTraceCard(trace);
      setStatus(sendRes.sent ? "Live order sent to Delta" : "Dry-run order verified");
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
      setStatus("Order dispatch failed");
      sendBtn.disabled = false;
    }
  }

  $("ld-run-btn").addEventListener("click", runJourney);
  $("ld-send-btn").addEventListener("click", sendOrder);
  window.addEventListener("resize", function () {
    if (lastGuardData) drawEquityChart(lastGuardData);
  });
})();
