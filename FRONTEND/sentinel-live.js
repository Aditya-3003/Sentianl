/* Sentinel live-data bridge.
 *
 * Scope: additive bridge over the existing prototype. Preserves the visual
 * design and keeps all calculations in the Python backend. When the API or DB
 * is unavailable, falls back to the page's demo mode and badges it DEMO DATA.
 *
 * Honesty rules:
 *   - A verdict is only displayed when the API returns status "ok".
 *   - "Insufficient data" is displayed as such, never as a zero.
 *   - No Monte Carlo or resampling calculations are performed in JavaScript.
 *   - When inputs change, prior results are flagged outdated until re-run.
 */
(function () {
  "use strict";

  var API = (window.SENTINEL_API_BASE || "").replace(/\/$/, "") + "/api/v1";
  var POLL_MS = 5000;
  var state = {
    live: false,
    user: "USR_AARAV",
    strategies: [],
    strategyId: "",
    botId: null,
    passport: null,
    passportBusy: false,
    passportOutdated: false,
    lastRunKey: null,
    recentPassports: [],
    guard: null,
    incidents: [],
    note: "",
    hoverMeta: {}
  };

  // ---------------------------------------------------------------- helpers
  function $(sel) { return document.querySelector(sel); }
  function setText(sel, value) {
    var el = $(sel);
    if (el) el.textContent = value;
  }
  function inr(value) {
    return "\u20b9" + Math.round(value).toLocaleString("en-IN");
  }
  function compactInr(value) {
    var abs = Math.abs(value);
    if (abs >= 100000) return "\u20b9" + (value / 100000).toFixed(1) + "L";
    if (abs >= 1000) return "\u20b9" + (value / 1000).toFixed(0) + "k";
    return "\u20b9" + Math.round(value);
  }
  function currentInputKey() {
    var cap = ($("#cap") && $("#cap").value) || "3";
    var lots = ($("#lots") && $("#lots").value) || "3";
    return (state.strategyId || "") + "|" + cap + "|" + lots;
  }
  function syncSliderReadouts() {
    var cap = Number(($("#cap") && $("#cap").value) || 3);
    var lots = Number(($("#lots") && $("#lots").value) || 3);
    setText("#capo", "\u20b9" + cap + "L");
    setText("#lotso", String(lots));
  }
  function badge(text, tone) {
    var el = document.getElementById("sv-badge");
    if (!el) {
      el = document.createElement("div");
      el.id = "sv-badge";
      el.style.cssText = [
        "position:fixed", "left:14px", "bottom:14px", "z-index:9999",
        "font:600 11px/1.5 ui-monospace,monospace", "letter-spacing:.06em",
        "padding:8px 12px", "border-radius:999px", "color:#0b0d0f",
        "background:#8dff3a", "box-shadow:0 6px 24px rgba(0,0,0,.45)",
        "max-width:70vw", "pointer-events:none"
      ].join(";");
      document.body.appendChild(el);
    }
    var tones = { live: "#8dff3a", demo: "#ffb347", error: "#ff5f5f", busy: "#5fb4ff" };
    el.style.background = tones[tone] || tones.demo;
    el.textContent = text;
  }
  function getJSON(path, options) {
    return fetch(API + path, options).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return {}; }).then(function (body) {
          var err = new Error(body.detail || ("HTTP " + res.status));
          err.status = res.status;
          throw err;
        });
      }
      return res.json();
    });
  }
  function postJSON(path, body) {
    return getJSON(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {})
    });
  }

  // ------------------------------------------------------------- tooltips
  function bindTooltip(canvasId, tipId, formatFn) {
    var canvas = document.getElementById(canvasId);
    var tip = document.getElementById(tipId);
    if (!canvas || !tip || canvas.dataset.tipBound) return;
    canvas.dataset.tipBound = "1";
    canvas.addEventListener("mousemove", function (e) {
      var meta = state.hoverMeta[canvasId];
      if (!state.live || !meta || !meta.items || !meta.items.length) {
        tip.style.display = "none";
        return;
      }
      var rect = canvas.getBoundingClientRect();
      var mx = e.clientX - rect.left;
      var my = e.clientY - rect.top;
      var best = null;
      var bestDist = Infinity;
      for (var i = 0; i < meta.items.length; i++) {
        var it = meta.items[i];
        var d = Math.abs(it.x - mx);
        if (d < bestDist) { bestDist = d; best = it; }
      }
      if (!best || bestDist > 42) {
        tip.style.display = "none";
        return;
      }
      tip.innerHTML = formatFn(best, meta);
      tip.style.display = "block";
      var tx = Math.min(rect.width - tip.offsetWidth - 8, Math.max(8, best.x + 12));
      var ty = Math.min(rect.height - tip.offsetHeight - 8, Math.max(8, my - tip.offsetHeight - 10));
      tip.style.left = tx + "px";
      tip.style.top = ty + "px";
    });
    canvas.addEventListener("mouseleave", function () {
      tip.style.display = "none";
    });
  }

  // --------------------------------------------------------- chart helpers
  function drawMessage(canvas, pageCv, title, detail, color) {
    if (!canvas || !pageCv) return;
    var view = pageCv(canvas);
    var x = view.x, w = view.w, h = view.h;
    x.clearRect(0, 0, w, h);
    x.fillStyle = "rgba(255,255,255,.03)";
    x.fillRect(0, 0, w, h);
    x.fillStyle = color || "rgba(238,241,245,.88)";
    x.font = '500 14px "Space Grotesk", sans-serif';
    x.fillText(title, 22, Math.round(h * 0.45));
    if (detail) {
      x.fillStyle = "rgba(141,150,166,.92)";
      x.font = '12px "Space Grotesk", sans-serif';
      x.fillText(detail, 22, Math.round(h * 0.45) + 22);
    }
  }

  function drawGridAndYAxis(x, w, h, mL, mR, mT, mB, lo, hi, fmtFn) {
    var plotH = h - mT - mB;
    x.strokeStyle = "rgba(255,255,255,.08)";
    x.lineWidth = 1;
    x.fillStyle = "rgba(141,150,166,.88)";
    x.font = '11px "Space Grotesk", sans-serif';
    for (var i = 0; i <= 4; i++) {
      var frac = i / 4;
      var y = mT + frac * plotH;
      var val = hi - frac * (hi - lo);
      x.beginPath();
      x.moveTo(mL, y);
      x.lineTo(w - mR, y);
      x.stroke();
      x.fillText(fmtFn(val), 6, y + 4);
    }
  }

  // ---------------------------------------------------- Chart A: Fan Chart
  function drawFanChart(canvas, pageCv) {
    if (!canvas || !pageCv) return;
    state.hoverMeta.mc = null;
    if (state.passportBusy) {
      drawMessage(canvas, pageCv, "Running Fit Passport simulation\u2026", "Resampling recorded strategy returns on server.", "#5fb4ff");
      return;
    }
    var p = state.passport;
    if (!p) {
      drawMessage(canvas, pageCv, "Select a strategy and run Fit Passport.", "Real historical returns are resampled by the backend.", "#8d96a6");
      return;
    }
    if (p.status !== "ok" || !p.charts || !p.charts.fan_series || !p.charts.fan_series.length) {
      var obs = p.data_quality ? p.data_quality.observation_count : 0;
      var req = p.data_quality ? p.data_quality.min_observations : 250;
      drawMessage(
        canvas,
        pageCv,
        "Insufficient data \u2014 no simulated fan chart produced",
        "Recorded series has " + obs + " of " + req + " required observations. See Historical Equity & Drawdown below.",
        "#ffb347"
      );
      return;
    }

    var view = pageCv(canvas);
    var x = view.x, w = view.w, h = view.h;
    var fan = p.charts.fan_series;
    var paths = p.charts.sample_paths || [];
    var cap = p.assumptions.allocated_capital_inr;
    var stop = p.stop_level_inr;
    var mL = 62, mR = 18, mT = 30, mB = 28;
    var vals = [cap, stop || cap * 0.75];
    for (var i = 0; i < fan.length; i++) {
      vals.push(fan[i].p5_inr, fan[i].p95_inr);
    }
    for (var j = 0; j < paths.length; j++) {
      for (var k = 0; k < paths[j].length; k++) vals.push(paths[j][k]);
    }
    var lo = Math.min.apply(null, vals);
    var hi = Math.max.apply(null, vals);
    var pad = Math.max((hi - lo) * 0.08, cap * 0.05);
    lo = Math.max(0, lo - pad);
    hi = hi + pad;

    var X = function (idx) { return mL + (idx / Math.max(1, fan.length - 1)) * (w - mL - mR); };
    var Y = function (v) { return h - mB - ((v - lo) / (hi - lo || 1)) * (h - mT - mB); };

    x.clearRect(0, 0, w, h);
    drawGridAndYAxis(x, w, h, mL, mR, mT, mB, lo, hi, compactInr);

    // 5th-95th band
    x.beginPath();
    for (i = 0; i < fan.length; i++) {
      if (i === 0) x.moveTo(X(i), Y(fan[i].p95_inr));
      else x.lineTo(X(i), Y(fan[i].p95_inr));
    }
    for (i = fan.length - 1; i >= 0; i--) x.lineTo(X(i), Y(fan[i].p5_inr));
    x.closePath();
    x.fillStyle = "rgba(95,180,255,.12)";
    x.fill();

    // 25th-75th band
    x.beginPath();
    for (i = 0; i < fan.length; i++) {
      if (i === 0) x.moveTo(X(i), Y(fan[i].p75_inr));
      else x.lineTo(X(i), Y(fan[i].p75_inr));
    }
    for (i = fan.length - 1; i >= 0; i--) x.lineTo(X(i), Y(fan[i].p25_inr));
    x.closePath();
    x.fillStyle = "rgba(95,180,255,.20)";
    x.fill();

    // Selected backend sample paths
    for (j = 0; j < paths.length; j++) {
      var sp = paths[j];
      x.beginPath();
      for (k = 0; k < sp.length; k++) {
        var sx = mL + (k / Math.max(1, sp.length - 1)) * (w - mL - mR);
        if (k === 0) x.moveTo(sx, Y(sp[k]));
        else x.lineTo(sx, Y(sp[k]));
      }
      x.strokeStyle = "rgba(190,210,235,.26)";
      x.lineWidth = 1;
      x.stroke();
    }

    // Starting capital & -25% drawdown line
    x.setLineDash([5, 5]);
    x.strokeStyle = "rgba(255,179,71,.7)";
    x.beginPath(); x.moveTo(mL, Y(cap)); x.lineTo(w - mR, Y(cap)); x.stroke();
    if (stop != null) {
      x.strokeStyle = "rgba(255,95,95,.7)";
      x.beginPath(); x.moveTo(mL, Y(stop)); x.lineTo(w - mR, Y(stop)); x.stroke();
    }
    x.setLineDash([]);

    // Median simulated equity path (p50)
    x.beginPath();
    for (i = 0; i < fan.length; i++) {
      if (i === 0) x.moveTo(X(i), Y(fan[i].p50_inr));
      else x.lineTo(X(i), Y(fan[i].p50_inr));
    }
    x.strokeStyle = "#5be39a";
    x.lineWidth = 2.2;
    x.stroke();

    // X-axis ticks & legend
    x.fillStyle = "rgba(141,150,166,.88)";
    x.font = '11px "Space Grotesk", sans-serif';
    var tickCount = Math.min(4, fan.length - 1);
    for (i = 0; i <= tickCount; i++) {
      var idx = Math.round((i / Math.max(1, tickCount)) * (fan.length - 1));
      x.fillText("Day " + fan[idx].step, X(idx) - 14, h - 8);
    }
    x.fillStyle = "#5be39a";
    x.fillText("Median (p50)", mL, 16);
    x.fillStyle = "#5fb4ff";
    x.fillText("p25\u2013p75 / p5\u2013p95 simulated bands", mL + 92, 16);
    x.fillStyle = "rgba(255,95,95,.9)";
    x.fillText("-25% stop", w - 68, 16);

    state.hoverMeta.mc = {
      items: fan.map(function (pt, idx2) {
        return { x: X(idx2), pt: pt };
      })
    };
  }

  // --------------------------------------------- Chart B: Historical Equity
  function drawHistoricalEquity(canvas, pageCv) {
    if (!canvas || !pageCv) return;
    state.hoverMeta["fp-hist"] = null;
    var p = state.passport;
    var pts = p && p.charts && p.charts.historical_series;
    if (!pts || !pts.length) {
      drawMessage(canvas, pageCv, "No historical observations", "dbo.StrategyReturns returned 0 rows.", "#8d96a6");
      return;
    }

    var view = pageCv(canvas);
    var x = view.x, w = view.w, h = view.h;
    var mL = 58, mR = 14, mT = 26, mB = 26;
    var cap = p.assumptions.allocated_capital_inr;
    var vals = [cap];
    for (var i = 0; i < pts.length; i++) {
      vals.push(pts[i].scaled_equity_inr, pts[i].peak_equity_inr);
    }
    var lo = Math.min.apply(null, vals);
    var hi = Math.max.apply(null, vals);
    var pad = Math.max((hi - lo) * 0.14, cap * 0.02);
    lo = Math.max(0, lo - pad);
    hi += pad;

    var X = function (idx) { return mL + (idx / Math.max(1, pts.length - 1)) * (w - mL - mR); };
    var Y = function (v) { return h - mB - ((v - lo) / (hi - lo || 1)) * (h - mT - mB); };

    x.clearRect(0, 0, w, h);
    drawGridAndYAxis(x, w, h, mL, mR, mT, mB, lo, hi, compactInr);

    // Starting capital
    x.setLineDash([4, 4]);
    x.strokeStyle = "rgba(255,179,71,.6)";
    x.beginPath(); x.moveTo(mL, Y(cap)); x.lineTo(w - mR, Y(cap)); x.stroke();

    // Peak equity
    x.strokeStyle = "rgba(190,210,235,.55)";
    x.beginPath();
    for (i = 0; i < pts.length; i++) {
      if (i === 0) x.moveTo(X(i), Y(pts[i].peak_equity_inr));
      else x.lineTo(X(i), Y(pts[i].peak_equity_inr));
    }
    x.stroke();
    x.setLineDash([]);

    // Scaled historical equity
    x.beginPath();
    for (i = 0; i < pts.length; i++) {
      if (i === 0) x.moveTo(X(i), Y(pts[i].scaled_equity_inr));
      else x.lineTo(X(i), Y(pts[i].scaled_equity_inr));
    }
    x.strokeStyle = "#5fb4ff";
    x.lineWidth = 2;
    x.stroke();

    x.fillStyle = "rgba(141,150,166,.9)";
    x.font = '11px "Space Grotesk", sans-serif';
    x.fillText(pts[0].trade_date, mL, h - 7);
    if (pts.length > 1) x.fillText(pts[pts.length - 1].trade_date, w - 76, h - 7);
    x.fillStyle = "#5fb4ff";
    x.fillText("Scaled equity (" + pts.length + " obs)", mL, 14);
    x.fillStyle = "rgba(190,210,235,.8)";
    x.fillText("Peak", w - 42, 14);

    state.hoverMeta["fp-hist"] = {
      items: pts.map(function (pt, idx2) {
        return { x: X(idx2), pt: pt };
      })
    };
  }

  // ------------------------------------------------ Chart C: Drawdown Chart
  function drawDrawdownChart(canvas, pageCv) {
    if (!canvas || !pageCv) return;
    state.hoverMeta["fp-dd"] = null;
    var p = state.passport;
    var hist = p && p.charts && p.charts.historical_series;
    var fan = p && p.charts && p.charts.fan_series;
    if (!hist || !hist.length) {
      drawMessage(canvas, pageCv, "No drawdown series available", "Waiting for historical records.", "#8d96a6");
      return;
    }

    var view = pageCv(canvas);
    var x = view.x, w = view.w, h = view.h;
    var mL = 48, mR = 14, mT = 26, mB = 26;
    var threshold = -(p.assumptions ? p.assumptions.drawdown_threshold_pct : 25);
    var vals = [0, threshold];
    for (var i = 0; i < hist.length; i++) vals.push(hist[i].scaled_drawdown_pct);
    if (fan && fan.length) {
      for (i = 0; i < fan.length; i++) vals.push(fan[i].dd_p95_pct);
    }
    var lo = Math.min(-30, Math.min.apply(null, vals) - 3);
    lo = Math.max(-100, lo);
    var hi = 0;

    var nPts = Math.max(hist.length, fan ? fan.length : 0);
    var Xhist = function (idx) { return mL + (idx / Math.max(1, hist.length - 1)) * (w - mL - mR); };
    var Xfan = function (idx) { return mL + (idx / Math.max(1, fan.length - 1)) * (w - mL - mR); };
    var Y = function (v) { return h - mB - ((v - lo) / (hi - lo || 1)) * (h - mT - mB); };

    x.clearRect(0, 0, w, h);
    drawGridAndYAxis(x, w, h, mL, mR, mT, mB, lo, hi, function (v) { return Math.round(v) + "%"; });

    // Simulated drawdown band (median -> 95th percentile worst) when sufficient
    if (fan && fan.length) {
      x.beginPath();
      for (i = 0; i < fan.length; i++) {
        if (i === 0) x.moveTo(Xfan(i), Y(fan[i].dd_p50_pct));
        else x.lineTo(Xfan(i), Y(fan[i].dd_p50_pct));
      }
      for (i = fan.length - 1; i >= 0; i--) x.lineTo(Xfan(i), Y(fan[i].dd_p95_pct));
      x.closePath();
      x.fillStyle = "rgba(255,179,71,.16)";
      x.fill();

      x.beginPath();
      for (i = 0; i < fan.length; i++) {
        if (i === 0) x.moveTo(Xfan(i), Y(fan[i].dd_p95_pct));
        else x.lineTo(Xfan(i), Y(fan[i].dd_p95_pct));
      }
      x.strokeStyle = "rgba(255,179,71,.75)";
      x.lineWidth = 1.3;
      x.stroke();
    }

    // -25% reference line & max historical drawdown line
    x.setLineDash([5, 5]);
    x.strokeStyle = "rgba(255,95,95,.85)";
    x.beginPath(); x.moveTo(mL, Y(threshold)); x.lineTo(w - mR, Y(threshold)); x.stroke();
    if (p.historical && p.historical.max_drawdown_pct != null) {
      x.strokeStyle = "rgba(95,180,255,.55)";
      x.beginPath();
      x.moveTo(mL, Y(p.historical.max_drawdown_pct));
      x.lineTo(w - mR, Y(p.historical.max_drawdown_pct));
      x.stroke();
    }
    x.setLineDash([]);

    // Historical peak-to-trough drawdown curve
    x.beginPath();
    for (i = 0; i < hist.length; i++) {
      if (i === 0) x.moveTo(Xhist(i), Y(hist[i].scaled_drawdown_pct));
      else x.lineTo(Xhist(i), Y(hist[i].scaled_drawdown_pct));
    }
    x.strokeStyle = "#5fb4ff";
    x.lineWidth = 2;
    x.stroke();

    x.fillStyle = "#5fb4ff";
    x.font = '11px "Space Grotesk", sans-serif';
    x.fillText("Historical DD", mL, 14);
    if (fan && fan.length) {
      x.fillStyle = "var(--acc)";
      x.fillText("Sim p50\u2013p95 DD", mL + 84, 14);
    }
    x.fillStyle = "rgba(255,95,95,.95)";
    x.fillText(Math.round(threshold) + "% limit", w - 62, 14);

    x.fillStyle = "rgba(141,150,166,.9)";
    x.fillText(hist[0].trade_date, mL, h - 7);
    if (nPts > 1) x.fillText(hist[hist.length - 1].trade_date, w - 76, h - 7);

    state.hoverMeta["fp-dd"] = {
      items: hist.map(function (pt, idx2) {
        return { x: Xhist(idx2), pt: pt };
      })
    };
  }

  // ------------------------------------- Chart D: Ending Equity Histogram
  function drawEndingDistribution(canvas, pageCv) {
    if (!canvas || !pageCv) return;
    state.hoverMeta["fp-dist"] = null;
    var p = state.passport;
    var bins = p && p.charts && p.charts.ending_equity_bins;
    if (!p || p.status !== "ok" || !bins || !bins.length) {
      var obs = p && p.data_quality ? p.data_quality.observation_count : 0;
      var req = p && p.data_quality ? p.data_quality.min_observations : 250;
      drawMessage(
        canvas,
        pageCv,
        "Simulated ending equity histogram unavailable",
        obs ? ("Insufficient data (" + obs + "/" + req + " observations required).") : "Run analysis with sufficient history.",
        "#ffb347"
      );
      return;
    }

    var view = pageCv(canvas);
    var x = view.x, w = view.w, h = view.h;
    var mL = 44, mR = 16, mT = 26, mB = 28;
    var maxShare = Math.max.apply(null, bins.map(function (b) { return b.share; }).concat([0.05]));
    var loX = bins[0].bin_start;
    var hiX = bins[bins.length - 1].bin_end;
    var cap = p.assumptions.allocated_capital_inr;
    var out = p.simulation.outcomes;

    var X = function (v) { return mL + ((v - loX) / (hiX - loX || 1)) * (w - mL - mR); };
    var Y = function (sh) { return h - mB - (sh / maxShare) * (h - mT - mB); };

    x.clearRect(0, 0, w, h);
    drawGridAndYAxis(x, w, h, mL, mR, mT, mB, 0, maxShare * 100, function (v) { return Math.round(v) + "%"; });

    var items = [];
    for (var i = 0; i < bins.length; i++) {
      var b = bins[i];
      var x0 = X(b.bin_start);
      var x1 = X(b.bin_end);
      var bw = Math.max(2, x1 - x0 - 2);
      var mid = (b.bin_start + b.bin_end) / 2;
      x.fillStyle = mid < cap ? "rgba(255,95,95,.55)" : "rgba(91,227,154,.58)";
      var top = Y(b.share);
      x.fillRect(x0 + 1, top, bw, (h - mB) - top);
      items.push({ x: (x0 + x1) / 2, bin: b });
    }

    var refs = [
      { v: cap, label: "Start", col: "#ffb347" },
      { v: out.p5_inr, label: "p5", col: "#ff5f5f" },
      { v: out.p50_inr, label: "p50", col: "#5be39a" },
      { v: out.p95_inr, label: "p95", col: "#5fb4ff" }
    ];
    x.font = '11px "Space Grotesk", sans-serif';
    for (i = 0; i < refs.length; i++) {
      if (refs[i].v == null) continue;
      var rx = Math.max(mL, Math.min(w - mR, X(refs[i].v)));
      x.setLineDash([4, 3]);
      x.strokeStyle = refs[i].col;
      x.beginPath(); x.moveTo(rx, mT); x.lineTo(rx, h - mB); x.stroke();
      x.setLineDash([]);
      x.fillStyle = refs[i].col;
      x.fillText(refs[i].label, Math.min(w - 28, rx + 3), mT + 10 + (i % 2) * 12);
    }

    x.fillStyle = "rgba(141,150,166,.9)";
    x.fillText(compactInr(loX), mL, h - 8);
    x.fillText(compactInr((loX + hiX) / 2), (mL + w - mR) / 2 - 18, h - 8);
    x.fillText(compactInr(hiX), w - 58, h - 8);

    state.hoverMeta["fp-dist"] = { items: items };
  }

  function redrawAllPassportCharts() {
    var pageCv = typeof window.cv === "function" ? window.cv : null;
    if (!pageCv || !state.live) return;
    drawFanChart(document.getElementById("mc"), pageCv);
    drawHistoricalEquity(document.getElementById("fp-hist"), pageCv);
    drawDrawdownChart(document.getElementById("fp-dd"), pageCv);
    drawEndingDistribution(document.getElementById("fp-dist"), pageCv);
  }

  // --------------------------------------------------- live chart overrides
  function installChartOverrides() {
    var pageCv = typeof window.cv === "function" ? window.cv : null;
    if (!pageCv) return;

    var originalDrawMC = window.drawMC;
    window.drawMC = function () {
      if (!state.live) {
        return typeof originalDrawMC === "function" ? originalDrawMC.apply(null, arguments) : undefined;
      }
      drawFanChart(document.getElementById("mc"), pageCv);
    };

    var originalDrawG = window.drawG;
    window.drawG = function () {
      if (!state.live) {
        return typeof originalDrawG === "function" ? originalDrawG.apply(null, arguments) : undefined;
      }
      drawGuard(document.getElementById("gd"), pageCv, state.guard);
    };

    var originalGStep = window.gStep;
    window.gStep = function () {
      if (state.live) return;
      return typeof originalGStep === "function" ? originalGStep.apply(null, arguments) : undefined;
    };

    var originalGReset = window.gReset;
    window.gReset = function () {
      if (state.live) return refreshGuard();
      return typeof originalGReset === "function" ? originalGReset.apply(null, arguments) : undefined;
    };

    var originalShiftNow = window.shiftNow;
    window.shiftNow = function () {
      if (state.live) return;
      return typeof originalShiftNow === "function" ? originalShiftNow.apply(null, arguments) : undefined;
    };

    var originalRunMC = window.runMC;
    window.runMC = function () {
      if (!state.live) {
        return typeof originalRunMC === "function" ? originalRunMC.apply(null, arguments) : undefined;
      }
    };
  }

  function drawGuard(canvas, pageCv, guard) {
    if (!canvas) return;
    var view = pageCv(canvas);
    var x = view.x, w = view.w, h = view.h;
    x.clearRect(0, 0, w, h);
    x.fillStyle = "rgba(238,241,245,.9)";
    x.font = '13px "Space Grotesk", sans-serif';

    if (!guard) {
      x.fillText("No live bot connected. Guard is idle.", 20, 30);
      return;
    }
    if (guard.status !== "ok") {
      x.fillText(
        "Live bot " + guard.bot_id + " \u2014 collecting " + guard.observed_trades + "/" +
        guard.window_trades + " fills. No drift score yet.",
        20, 30
      );
      return;
    }
    x.fillText(
      "Live bot " + guard.bot_id + " \u2014 drift " + guard.score.toFixed(1) +
      " (" + guard.zone + ")",
      20, 30
    );
    x.fillStyle = "rgba(190,210,235,.75)";
    x.fillText(
      "window " + guard.window_trades + " trades \u00b7 shortfall " +
      guard.shortfall_pct.toFixed(1) + " \u00b7 noise sd " + guard.noise_sd.toFixed(1),
      20, 54
    );
  }

  // ------------------------------------------------------------- live loads
  function loadStrategies() {
    var sel = $("#strat");
    if (sel) {
      sel.disabled = true;
      sel.innerHTML = '<option value="">Loading strategies\u2026</option>';
    }
    return Promise.all([
      getJSON("/strategies").catch(function () { return []; }),
      getJSON("/me?user_id=" + encodeURIComponent(state.user)).catch(function () { return null; })
    ]).then(function (pair) {
      var list = pair[0] || [];
      var me = pair[1];
      state.strategies = list;
      if (!sel) return null;
      sel.innerHTML = "";
      if (!list.length) {
        sel.innerHTML = '<option value="">No strategies available</option>';
        sel.disabled = true;
        state.strategyId = "";
        updateRunButtonState();
        return null;
      }
      var preferred = null;
      if (me && me.subscriptions) {
        for (var i = 0; i < me.subscriptions.length; i++) {
          if (me.subscriptions[i].is_active) { preferred = me.subscriptions[i].strategy_id; break; }
        }
      }
      list.forEach(function (s) {
        var opt = document.createElement("option");
        opt.value = s.strategy_id;
        opt.textContent = s.strategy_name + " (" + s.strategy_id + ")";
        sel.appendChild(opt);
      });
      sel.disabled = false;
      state.strategyId = preferred || list[0].strategy_id;
      sel.value = state.strategyId;
      updateRunButtonState();
      return state.strategyId;
    });
  }

  function updateRunButtonState() {
    var btn = $("#rerun");
    if (!btn || !state.live) return;
    btn.disabled = state.passportBusy || !state.strategyId;
    btn.textContent = state.passportBusy ? "Analysing\u2026" : "Run analysis";
  }

  function setStatus(text, isError) {
    var el = $("#fp-status");
    if (el) {
      el.textContent = text || "";
      el.style.color = isError ? "var(--bad)" : "var(--acc)";
    }
    var retry = $("#fp-retry");
    if (retry) retry.style.display = isError ? "inline-block" : "none";
  }

  function setPassportLoading() {
    setText("#pd", "\u2026");
    setText("#pm", "\u2026");
    setText("#pw", "\u2026");
    setText("#pv", "Analysing\u2026");
    setStatus("Running backend simulation\u2026", false);
  }

  function markPassportOutdated() {
    if (!state.passport || state.passportBusy) return;
    if (currentInputKey() === state.lastRunKey) {
      state.passportOutdated = false;
      var sum = $("#fp-summary");
      if (sum) sum.classList.remove("fp-outdated");
      setStatus("", false);
      return;
    }
    state.passportOutdated = true;
    var sum2 = $("#fp-summary");
    if (sum2) sum2.classList.add("fp-outdated");
    setStatus("Inputs changed \u2014 click Run analysis to update.", false);
  }

  function validateInputs() {
    var capL = Number($("#cap") && $("#cap").value);
    var lots = Number($("#lots") && $("#lots").value);
    if (!state.strategyId) return "Select a strategy before running analysis.";
    if (!Number.isFinite(capL) || capL < 1 || capL > 10) return "Capital must be between \u20b91L and \u20b910L.";
    if (!Number.isInteger(lots) || lots < 1 || lots > 10) return "Lots must be an integer between 1 and 10.";
    return null;
  }

  function loadPassport() {
    if (state.passportBusy) return Promise.resolve();
    var validationError = validateInputs();
    if (validationError) {
      setStatus(validationError, true);
      updateRunButtonState();
      return Promise.resolve();
    }
    var lots = Number($("#lots").value);
    var capital = Number($("#cap").value) * 100000;
    state.passportBusy = true;
    state.passportOutdated = false;
    var sum = $("#fp-summary");
    if (sum) sum.classList.remove("fp-outdated");
    updateRunButtonState();
    setPassportLoading();
    redrawAllPassportCharts();

    return postJSON("/fit-passport/analyze", {
      strategy_id: state.strategyId,
      user_id: state.user,
      capital_inr: capital,
      lots: lots
    })
      .then(function (body) {
        state.lastRunKey = currentInputKey();
        applyPassport(body);
        return Promise.all([loadRecentPassports(), loadStrategyContext()]);
      })
      .catch(function (err) {
        setText("#pd", "\u2014");
        setText("#pm", "\u2014");
        setText("#pw", "\u2014");
        setText("#pv", "API error");
        setStatus(err && err.message ? err.message : "Fit Passport API failed.", true);
        setNote("Could not load Fit Passport analysis from the API.");
      })
      .finally(function () {
        state.passportBusy = false;
        updateRunButtonState();
        redrawAllPassportCharts();
      });
  }

  function applyPassport(body) {
    state.passport = body;
    state.passportOutdated = false;
    var sum = $("#fp-summary");
    if (sum) sum.classList.remove("fp-outdated");

    var dq = body.data_quality;
    var hist = body.historical;
    setText("#fp-hist-dd", hist && hist.max_drawdown_pct != null ? hist.max_drawdown_pct.toFixed(1) + "%" : "\u2014");
    setText("#fp-dq", dq ? (dq.observation_count + "/" + dq.min_observations + (dq.sufficient ? " (OK)" : " (Short)")) : "\u2014");

    if (body.status !== "ok") {
      setText("#pd", "\u2014");
      setText("#pm", "\u2014");
      setText("#pw", "\u2014");
      setText("#pv", "Insufficient data");
      setText("#fp-safe-lots", "\u2014");
      var pill = $("#pv");
      if (pill) pill.style.color = "#ffb347";
      var reason = (dq && dq.reasons && dq.reasons[0]) || "Insufficient historical observations.";
      setText("#fp-explain", reason + " No simulated verdict is generated.");
      setText("#fp-meta", hist && hist.observation_count ? ("Historical source: " + hist.source_table + " (" + hist.first_date + " to " + hist.last_date + ").") : "");
      setStatus("Insufficient historical data (" + (dq ? dq.observation_count : 0) + "/" + (dq ? dq.min_observations : 250) + ").", false);
      setNote(body.warning || reason);
      redrawAllPassportCharts();
      return;
    }

    var sim = body.simulation;
    var out = sim.outcomes;
    setText("#pd", Math.round(sim.probability_drawdown_exceeds_threshold * 100) + "%");
    setText("#pm", inr(out.p50_inr));
    setText("#pw", Math.round(sim.worst_simulated_drawdown_pct) + "%");
    setText("#pv", body.verdict);
    setText("#fp-safe-lots", body.safe_lots != null ? (body.safe_lots + " lots") : "\u2014");
    var pv = $("#pv");
    if (pv) {
      pv.style.color = body.verdict === "Strong fit" ? "var(--ok)"
        : body.verdict === "Mismatch: do not subscribe" ? "var(--bad)" : "var(--acc)";
    }
    setText(
      "#fp-explain",
      "Based on " + dq.observation_count + " recorded daily observations and " + sim.n_resamples +
      " simulated " + sim.horizon_days + "-day paths. Stop level: " + inr(body.stop_level_inr) +
      ". Not a guarantee of future performance."
    );
    setText(
      "#fp-meta",
      "Passport #" + (body.passport_id || "\u2014") + " \u00b7 Seed " + sim.seed +
      " \u00b7 p5\u2013p95: " + (out.p5_inr != null ? inr(out.p5_inr) : "\u2014") +
      " \u2013 " + (out.p95_inr != null ? inr(out.p95_inr) : "\u2014")
    );
    setStatus(body.passport_id ? ("Passport #" + body.passport_id + " ready.") : "Analysis ready.", false);
    setNote(sim.disclaimer);
    redrawAllPassportCharts();
  }

  function loadPassportById(passportId) {
    if (!passportId || state.passportBusy) return Promise.resolve();
    state.passportBusy = true;
    updateRunButtonState();
    setStatus("Loading Passport #" + passportId + "\u2026", false);
    return getJSON("/fit-passport/" + encodeURIComponent(passportId))
      .then(function (body) {
        if (body.strategy_id && $("#strat")) {
          state.strategyId = body.strategy_id;
          $("#strat").value = body.strategy_id;
        }
        if (body.assumptions) {
          var capL = Math.round(body.assumptions.allocated_capital_inr / 100000);
          if ($("#cap") && capL >= 1 && capL <= 10) $("#cap").value = String(capL);
          if ($("#lots") && body.assumptions.lots_evaluated >= 1 && body.assumptions.lots_evaluated <= 10) {
            $("#lots").value = String(body.assumptions.lots_evaluated);
          }
          syncSliderReadouts();
        }
        state.lastRunKey = currentInputKey();
        applyPassport(body);
      })
      .catch(function (err) {
        setStatus(err && err.message ? err.message : ("Passport #" + passportId + " not found."), true);
      })
      .finally(function () {
        state.passportBusy = false;
        updateRunButtonState();
      });
  }

  function loadStrategyContext() {
    if (!state.strategyId) return Promise.resolve();
    return getJSON("/strategies/" + encodeURIComponent(state.strategyId) + "/performance")
      .then(function (perf) {
        if (perf && perf.warnings && perf.warnings.length) {
          var noteEl = $("#sv-note");
          if (noteEl && noteEl.textContent.indexOf("Data conflict") === -1) {
            for (var i = 0; i < perf.warnings.length; i++) {
              if (perf.warnings[i].indexOf("Data conflict") !== -1) {
                noteEl.textContent += " " + perf.warnings[i];
                break;
              }
            }
          }
        }
      })
      .catch(function () {});
  }

  function loadRecentPassports() {
    var box = $("#fp-recent");
    if (!box) return Promise.resolve();
    return getJSON("/fit-passport?user_id=" + encodeURIComponent(state.user) + "&limit=6")
      .then(function (runs) {
        state.recentPassports = runs || [];
        box.innerHTML = "";
        if (!runs.length) {
          box.textContent = "No saved Passports yet.";
          return;
        }
        runs.forEach(function (r) {
          var btn = document.createElement("button");
          btn.type = "button";
          btn.className = "fp-chip";
          btn.textContent = "#" + r.passport_id + " \u00b7 " + r.strategy_id + " \u00b7 " + r.lots_evaluated + "L";
          btn.addEventListener("click", function () { loadPassportById(r.passport_id); });
          box.appendChild(btn);
        });
      })
      .catch(function () {
        box.textContent = "Could not load recent Passports.";
      });
  }

  // ------------------------------------------------------- Divergence Guard
  function loadBots() {
    return getJSON("/bots").then(function (bots) {
      state.botId = bots.length ? bots[0].bot_id : null;
      return state.botId;
    }).catch(function () { state.botId = null; return null; });
  }

  function loadGuard() {
    if (!state.botId) {
      setText("#gz", "\u2014");
      setText("#gs", "No bot deployed");
      state.guard = null;
      return Promise.resolve();
    }
    return getJSON("/bots/" + encodeURIComponent(state.botId) + "/drift")
      .then(function (drift) {
        state.guard = drift;
        if (drift.status === "ok") {
          setText("#gz", drift.score.toFixed(1));
          var labels = { NORMAL: "Running at full size", THROTTLE: "Throttled to half size", PAUSE: "Paused by Guard" };
          setText("#gs", labels[drift.zone] || drift.zone);
          var gs = $("#gs");
          if (gs) gs.style.color = drift.zone === "PAUSE" ? "var(--bad)"
            : drift.zone === "THROTTLE" ? "var(--acc)" : "var(--ok)";
        } else {
          setText("#gz", "\u2014");
          setText("#gs", "Collecting " + drift.observed_trades + "/" + drift.window_trades);
        }
      })
      .catch(function () {
        setText("#gz", "API error");
        setText("#gs", "Unavailable");
      });
  }

  function setGuardLogMessage(text) {
    var log = $("#glog");
    if (!log) return;
    log.innerHTML = "";
    var p = document.createElement("p");
    p.dataset.live = "1";
    p.textContent = text;
    log.appendChild(p);
  }

  function loadIncidents() {
    if (!state.botId) {
      setGuardLogMessage("No live bot deployed yet.");
      return Promise.resolve();
    }
    return getJSON("/bots/" + encodeURIComponent(state.botId) + "/incidents?limit=10")
      .then(function (incidents) {
        state.incidents = incidents;
        var log = $("#glog");
        if (!log) return;
        log.innerHTML = "";
        if (!incidents.length) {
          setGuardLogMessage("No guard incidents recorded.");
          return;
        }
        incidents.forEach(function (incident) {
          var p = document.createElement("p");
          p.dataset.live = "1";
          p.textContent = "Incident #" + incident.incident_id + " \u00b7 " +
            incident.trigger_type + " at score " + incident.score_at_trigger.toFixed(1) +
            " \u00b7 " + incident.action_taken;
          log.appendChild(p);
        });
      })
      .catch(function () { setGuardLogMessage("Unable to load incidents from API."); });
  }

  function setNote(text) {
    state.note = text || "";
    var side = document.querySelector("#passport .side");
    if (!side) return;
    var el = document.getElementById("sv-note");
    if (!el) {
      el = document.createElement("small");
      el.id = "sv-note";
      el.style.cssText = "display:block;margin-top:6px;opacity:.75;line-height:1.45";
      side.appendChild(el);
    }
    el.textContent = state.note;
  }

  // ------------------------------------------------------------- lifecycle
  function refreshGuard() {
    return loadBots().then(loadGuard).then(loadIncidents);
  }

  function wireControls() {
    syncSliderReadouts();
    var strat = $("#strat");
    if (strat) {
      strat.addEventListener("change", function () {
        state.strategyId = strat.value;
        updateRunButtonState();
        markPassportOutdated();
      });
    }
    ["#cap", "#lots"].forEach(function (sel) {
      var el = $(sel);
      if (!el) return;
      el.addEventListener("input", function () {
        syncSliderReadouts();
        markPassportOutdated();
      });
    });
    var rerun = $("#rerun");
    if (rerun) {
      rerun.onclick = null;
      rerun.addEventListener("click", function () {
        loadPassport();
      });
    }
    var retry = $("#fp-retry");
    if (retry) {
      retry.addEventListener("click", function () {
        loadPassport();
      });
    }
    var loadBtn = $("#fp-load-id");
    if (loadBtn) {
      loadBtn.addEventListener("click", function () {
        var inp = $("#fp-lookup-id");
        if (inp && inp.value) loadPassportById(Number(inp.value));
      });
    }

    bindTooltip("mc", "fp-tip-mc", function (item) {
      var pt = item.pt;
      return "<b>Day " + pt.step + " (Simulated)</b><br>" +
        "p95: " + inr(pt.p95_inr) + "<br>" +
        "Median: " + inr(pt.p50_inr) + "<br>" +
        "p5: " + inr(pt.p5_inr);
    });
    bindTooltip("fp-hist", "fp-tip-hist", function (item) {
      var pt = item.pt;
      return "<b>" + pt.trade_date + " (Historical)</b><br>" +
        "Daily PnL: " + pt.daily_pnl_pct.toFixed(2) + "%<br>" +
        "Equity: " + inr(pt.scaled_equity_inr) + "<br>" +
        "Peak: " + inr(pt.peak_equity_inr);
    });
    bindTooltip("fp-dd", "fp-tip-dd", function (item) {
      var pt = item.pt;
      return "<b>" + pt.trade_date + "</b><br>" +
        "Historical DD: " + pt.scaled_drawdown_pct.toFixed(2) + "%";
    });
    bindTooltip("fp-dist", "fp-tip-dist", function (item) {
      var b = item.bin;
      return "<b>" + compactInr(b.bin_start) + " \u2013 " + compactInr(b.bin_end) + "</b><br>" +
        "Paths: " + b.count + " (" + (b.share * 100).toFixed(1) + "%)";
    });

    if (typeof ResizeObserver === "function") {
      var lab = document.querySelector("#passport .lab");
      if (lab) new ResizeObserver(redrawAllPassportCharts).observe(lab);
    }
  }

  function boot() {
    badge("CONNECTING\u2026", "busy");
    getJSON("/health")
      .then(function (health) {
        if (!health.database || !health.database.connected) {
          state.live = false;
          document.body.classList.remove("fp-live");
          badge("DEMO DATA \u2014 API up, database offline", "demo");
          return;
        }
        state.live = true;
        document.body.classList.add("fp-live");
        badge("LIVE \u2014 API " + health.version, "live");
        installChartOverrides();
        wireControls();
        return loadStrategies()
          .then(loadPassport)
          .then(refreshGuard)
          .then(function () {
            setInterval(refreshGuard, POLL_MS);
          });
      })
      .catch(function () {
        state.live = false;
        document.body.classList.remove("fp-live");
        badge("DEMO DATA \u2014 API offline", "demo");
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
