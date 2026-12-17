import crypto from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import express from "express";
import type { Request, Response } from "express";
import { getDeltaRuntimeConfig, getGeminiRuntimeConfig, getSettings } from "./config.ts";
import type { Settings } from "./config.ts";
import * as delta from "./delta.ts";
import * as services from "./services.ts";

export interface GuardRunParams {
  symbol: string;
  resolution: string;
  lots: number;
  capital: number;
  shockPct: number;
  edgeDecayPct: number;
}

export interface GuardTrigger {
  i: number;
  trigger: string;
  z: number;
  before: number;
  after: number;
}

export interface GuardSeriesPoint {
  t: string;
  close: number;
  pnl_pct: number;
  z: number;
  zone: string;
  multiplier: number;
  equity_with: number;
  equity_without: number;
}

export interface GuardRunResult {
  symbol: string;
  resolution: string;
  data_source: "delta-live";
  fetched_at: string;
  strategy: string;
  baseline: {
    bars: number;
    expected_pct_per_bar: number;
    noise_sd: number;
  };
  thresholds: {
    window: number;
    throttle_z: number;
    pause_z: number;
    confirm_bars: number;
  };
  shock_at_index: number;
  series: GuardSeriesPoint[];
  first_trigger: GuardTrigger | null;
  triggers: GuardTrigger[];
  summary: {
    final_zone: string;
    final_multiplier: number;
    final_equity_with: number;
    final_equity_without: number;
    loss_avoided_inr: number;
    max_drawdown_with_pct: number;
    max_drawdown_without_pct: number;
  };
  explanation: string;
  explained_by: string;
}

function computeEmaSeries(values: readonly number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (values.length < period) return out;

  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += values[i];
  }
  let ema = sum / period;
  out[period - 1] = ema;

  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function parseClampedNumber(
  raw: unknown,
  opts: {
    name: string;
    fallback: number;
    min: number;
    max: number;
    integer?: boolean;
    mustBePositive?: boolean;
  }
): number {
  if (raw === undefined || raw === null || raw === "") {
    return opts.fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || (opts.mustBePositive && n <= 0)) {
    throw new delta.DeltaServiceError(
      `${opts.name} must be a finite number between ${opts.min} and ${opts.max}.`,
      422,
      `INVALID_${opts.name.toUpperCase()}`
    );
  }
  const clamped = Math.min(opts.max, Math.max(opts.min, n));
  return opts.integer ? Math.round(clamped) : clamped;
}

interface StrategyBar {
  t: string;
  close: number;
  pnlPct: number;
}

interface EmaStrategyData {
  fetchedAt: string;
  strategyBars: StrategyBar[];
  baselineBars: StrategyBar[];
  replayBars: StrategyBar[];
  expected: number;
  noiseSd: number;
}

async function loadEmaStrategySeries(
  symbol: string,
  resolution: string
): Promise<EmaStrategyData> {
  const { baseUrl } = getDeltaRuntimeConfig();
  const fetchedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const candles = await delta.fetchDeltaCandles(baseUrl, symbol, resolution, 200);
  if (candles.length < 60) {
    throw new delta.DeltaServiceError(
      `Insufficient live candles for ${symbol} (${resolution}): received ${candles.length}, need at least 60.`,
      502,
      "INSUFFICIENT_CANDLES"
    );
  }

  const closes = candles.map((c) => c.close);
  const fastEma = computeEmaSeries(closes, 8);
  const slowEma = computeEmaSeries(closes, 21);

  const strategyBars: StrategyBar[] = [];
  for (let i = 21; i < candles.length; i++) {
    const prevFast = fastEma[i - 1];
    const prevSlow = slowEma[i - 1];
    const prevClose = candles[i - 1].close;
    if (prevFast === null || prevSlow === null || prevClose <= 0) {
      continue;
    }
    const position = Math.sign(prevFast - prevSlow);
    const barReturnPct = ((candles[i].close - prevClose) / prevClose) * 100;
    strategyBars.push({
      t: candles[i].iso,
      close: candles[i].close,
      pnlPct: position * barReturnPct,
    });
  }

  if (strategyBars.length < 20) {
    throw new delta.DeltaServiceError(
      `Insufficient strategy bars for ${symbol} (${resolution}).`,
      502,
      "INSUFFICIENT_CANDLES"
    );
  }

  const splitIdx = Math.floor(strategyBars.length / 2);
  const baselineBars = strategyBars.slice(0, splitIdx);
  const replayBars = strategyBars.slice(splitIdx);

  const baselinePnls = baselineBars.map((b) => b.pnlPct);
  const expected =
    baselinePnls.reduce((acc, v) => acc + v, 0) / Math.max(1, baselinePnls.length);
  const noiseSd = Math.max(services.stdev(baselinePnls), 1e-6);

  return {
    fetchedAt,
    strategyBars,
    baselineBars,
    replayBars,
    expected,
    noiseSd,
  };
}

interface GuardLoopInput {
  bars: Array<{ t: string; close: number; pnlPct: number }>;
  expected: number;
  noiseSd: number;
  lots: number;
  capital: number;
  settings: Settings;
  confirmBars?: number;
}

interface GuardLoopOutput {
  series: GuardSeriesPoint[];
  triggers: GuardTrigger[];
  firstTrigger: GuardTrigger | null;
  finalZone: string;
  finalMultiplier: number;
  equityWith: number;
  equityWithout: number;
  maxDdWith: number;
  maxDdWithout: number;
}

export function executeGuardLoop(input: GuardLoopInput): GuardLoopOutput {
  const confirmBars = input.confirmBars ?? 3;
  const exposure = input.lots * 100_000;

  let equityWith = input.capital;
  let equityWithout = input.capital;
  let peakWith = input.capital;
  let peakWithout = input.capital;
  let maxDdWith = 0;
  let maxDdWithout = 0;

  let status = "RUNNING";
  let multiplier = 1.0;
  let alarmStreak = 0;
  let normalStreak = 0;

  const replayPnls: number[] = [];
  const triggers: GuardTrigger[] = [];
  const series: GuardSeriesPoint[] = [];

  for (let i = 0; i < input.bars.length; i++) {
    const bar = input.bars[i];
    const pnlPct = bar.pnlPct;

    equityWithout += exposure * 1.0 * (pnlPct / 100);
    equityWith += exposure * multiplier * (pnlPct / 100);

    peakWithout = Math.max(peakWithout, equityWithout);
    peakWith = Math.max(peakWith, equityWith);

    if (peakWithout > 0) {
      const ddWithout = Math.min(1, Math.max(0, (peakWithout - equityWithout) / peakWithout));
      maxDdWithout = Math.max(maxDdWithout, ddWithout);
    }
    if (peakWith > 0) {
      const ddWith = Math.min(1, Math.max(0, (peakWith - equityWith) / peakWith));
      maxDdWith = Math.max(maxDdWith, ddWith);
    }

    replayPnls.push(pnlPct);
    const drift = services.computeDrift(replayPnls, {
      expectedPctPerTrade: input.expected,
      noiseSd: input.noiseSd,
      window: input.settings.guardWindowTrades,
      throttleZ: input.settings.guardThrottleZ,
      pauseZ: input.settings.guardPauseZ,
    });

    if (drift.zone === services.ZONE_THROTTLE || drift.zone === services.ZONE_PAUSE) {
      alarmStreak += 1;
      normalStreak = 0;
      if (alarmStreak >= confirmBars) {
        const [nextStatus, nextMult, trigger] = services.guardTransition(status, drift.zone);
        if (nextMult !== null) {
          const before = multiplier;
          status = nextStatus;
          multiplier = nextMult;
          if (trigger) {
            triggers.push({
              i,
              trigger,
              z: services.roundNum(drift.z, 4),
              before,
              after: multiplier,
            });
          }
        }
      }
    } else if (drift.zone === services.ZONE_NORMAL) {
      alarmStreak = 0;
      normalStreak += 1;
      if (normalStreak >= confirmBars && status === "THROTTLED") {
        const [nextStatus, nextMult] = services.guardTransition(status, services.ZONE_NORMAL);
        if (nextMult !== null) {
          status = nextStatus;
          multiplier = nextMult;
        }
      }
    } else {
      alarmStreak = 0;
      normalStreak = 0;
    }

    const barZone =
      multiplier === 0
        ? services.ZONE_PAUSE
        : multiplier < 1
          ? services.ZONE_THROTTLE
          : services.ZONE_NORMAL;

    series.push({
      t: bar.t,
      close: bar.close,
      pnl_pct: services.roundNum(pnlPct, 4),
      z: services.roundNum(drift.z, 4),
      zone: barZone,
      multiplier,
      equity_with: services.roundNum(equityWith, 2),
      equity_without: services.roundNum(equityWithout, 2),
    });
  }

  const firstTrigger = triggers.length ? triggers[0] : null;
  const finalZone =
    multiplier === 0
      ? services.ZONE_PAUSE
      : multiplier < 1
        ? services.ZONE_THROTTLE
        : services.ZONE_NORMAL;

  return {
    series,
    triggers,
    firstTrigger,
    finalZone,
    finalMultiplier: multiplier,
    equityWith,
    equityWithout,
    maxDdWith,
    maxDdWithout,
  };
}

export async function explain(
  facts: Record<string, unknown>,
  fallbackText: string
): Promise<{ text: string; by: "gemini" | "template" }> {
  const { apiKey, model } = getGeminiRuntimeConfig();
  if (!apiKey) {
    return { text: fallbackText, by: "template" };
  }

  const prompt =
    "You are Sentinel's risk explainer for an F&O trader. In at most 4 short sentences, plain English, no hype: what was detected, the decision, why, and what happens next. Use ONLY these facts and do not invent numbers:" +
    JSON.stringify(facts);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } },
    });
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Gemini explainer timed out")), 9000);
    });
    const response = await Promise.race([
      ai.models.generateContent({
        model,
        contents: prompt,
      }),
      timeoutPromise,
    ]);
    const text = (response?.text ?? "").trim();
    if (!text) {
      return { text: fallbackText, by: "template" };
    }
    return { text, by: "gemini" };
  } catch {
    return { text: fallbackText, by: "template" };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function runGuard(params: GuardRunParams): Promise<GuardRunResult> {
  const settings = getSettings();
  const data = await loadEmaStrategySeries(params.symbol, params.resolution);
  const shockAtIndex = Math.floor(data.replayBars.length / 2);
  const confirmBars = 3;

  const shockedReplayBars = data.replayBars.map((bar, i) => {
    let pnlPct = bar.pnlPct;
    if (i === shockAtIndex) {
      pnlPct -= params.shockPct;
    }
    if (i >= shockAtIndex) {
      pnlPct -= params.edgeDecayPct;
    }
    return {
      t: bar.t,
      close: bar.close,
      pnlPct,
    };
  });

  const loop = executeGuardLoop({
    bars: shockedReplayBars,
    expected: data.expected,
    noiseSd: data.noiseSd,
    lots: params.lots,
    capital: params.capital,
    settings,
    confirmBars,
  });

  const strategyName = `EMA(8)/EMA(21) Trend Follower (${params.symbol} ${params.resolution})`;
  const baseline = {
    bars: data.baselineBars.length,
    expected_pct_per_bar: services.roundNum(data.expected, 4),
    noise_sd: services.roundNum(data.noiseSd, 4),
  };
  const thresholds = {
    window: settings.guardWindowTrades,
    throttle_z: settings.guardThrottleZ,
    pause_z: settings.guardPauseZ,
    confirm_bars: confirmBars,
  };
  const lossAvoidedInr = services.roundNum(loop.equityWith - loop.equityWithout, 2);

  const fallbackText = loop.firstTrigger
    ? services.narrateIncident({
        strategy_name: strategyName,
        bot_id: `BOT_${params.symbol}_${params.resolution.toUpperCase()}`,
        trigger_type: loop.firstTrigger.trigger,
        score: loop.firstTrigger.z,
        window_trades: settings.guardWindowTrades,
        before_multiplier: loop.firstTrigger.before,
        after_multiplier: loop.firstTrigger.after,
        opened_at: new Date(),
      })
    : `No drift detected on ${strategyName}: the rolling ${settings.guardWindowTrades}-bar z-score remained below the ${settings.guardThrottleZ} throttle threshold across ${data.replayBars.length} replay bars.`;

  const explained = await explain(
    {
      symbol: params.symbol,
      resolution: params.resolution,
      strategy: strategyName,
      lots: params.lots,
      baseline: {
        expected_pct_per_bar: baseline.expected_pct_per_bar,
        noise_sd: baseline.noise_sd,
      },
      shock_pct: params.shockPct,
      edge_decay: params.edgeDecayPct,
      first_trigger: loop.firstTrigger
        ? {
            action: loop.firstTrigger.trigger,
            z: loop.firstTrigger.z,
            size_before: loop.firstTrigger.before,
            size_after: loop.firstTrigger.after,
          }
        : null,
      final_zone: loop.finalZone,
      final_size_multiplier: loop.finalMultiplier,
      loss_avoided_inr: lossAvoidedInr,
      thresholds,
    },
    fallbackText
  );

  return {
    symbol: params.symbol,
    resolution: params.resolution,
    data_source: "delta-live",
    fetched_at: data.fetchedAt,
    strategy: strategyName,
    baseline,
    thresholds,
    shock_at_index: shockAtIndex,
    series: loop.series,
    first_trigger: loop.firstTrigger,
    triggers: loop.triggers,
    summary: {
      final_zone: loop.finalZone,
      final_multiplier: loop.finalMultiplier,
      final_equity_with: services.roundNum(loop.equityWith, 2),
      final_equity_without: services.roundNum(loop.equityWithout, 2),
      loss_avoided_inr: lossAvoidedInr,
      max_drawdown_with_pct: services.roundNum(loop.maxDdWith * 100, 2),
      max_drawdown_without_pct: services.roundNum(loop.maxDdWithout * 100, 2),
    },
    explanation: explained.text,
    explained_by: explained.by,
  };
}

export const liveRouter = express.Router();

liveRouter.post("/guard-run", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const symbol = delta.validateSymbol(body.symbol);
    const rawRes =
      body.resolution === undefined || body.resolution === null || body.resolution === ""
        ? "1h"
        : body.resolution;
    const resolution = delta.validateResolution(rawRes);
    const lots = parseClampedNumber(body.lots, {
      name: "lots",
      fallback: 10,
      min: 1,
      max: 200,
      integer: true,
    });
    const capital = parseClampedNumber(body.capital, {
      name: "capital",
      fallback: 500_000,
      min: 1,
      max: 10_000_000_000,
      mustBePositive: true,
    });
    const shockPct = parseClampedNumber(body.shock_pct, {
      name: "shock_pct",
      fallback: 0,
      min: 0,
      max: 30,
    });
    const edgeDecayPct = parseClampedNumber(body.edge_decay_pct, {
      name: "edge_decay_pct",
      fallback: 0,
      min: 0,
      max: 2,
    });

    const result = await runGuard({
      symbol,
      resolution,
      lots,
      capital,
      shockPct,
      edgeDecayPct,
    });

    res.json(result);
  } catch (err) {
    if (err instanceof delta.DeltaServiceError) {
      res.status(err.statusCode).json({ detail: err.message, code: err.code });
      return;
    }
    const msg = err instanceof Error ? err.message : "Failed to run live Drift Guard.";
    res.status(502).json({ detail: msg });
  }
});

type OrderSide = "buy" | "sell";
type GuardZone = "NORMAL" | "THROTTLE" | "PAUSE";

interface PreparedOrderPayload {
  product_id: number;
  product_symbol: string;
  size: number;
  side: OrderSide;
  order_type: "limit_order";
  limit_price: string;
  time_in_force: "gtc";
  client_order_id: string;
}

interface PreparedOrderResult {
  symbol: string;
  side: OrderSide;
  requested_lots: number;
  max_lots: number;
  zone: GuardZone;
  multiplier: number;
  allow_trim: boolean;
  usd_inr: number;
  action: "ALLOW" | "RESIZE" | "BLOCK";
  effective_lots: number;
  contracts: number;
  reason: string;
  passport_check: services.CapDecision;
  product: {
    id: number;
    symbol: string;
    description: string | null;
    contract_type: string | null;
    contract_value: number;
    tick_size: number;
  };
  market: {
    mark_price: number;
    best_bid: number | null;
    best_ask: number | null;
    spread_bps: number | null;
  };
  limit_price: string;
  spread_bps: number | null;
  payload: PreparedOrderPayload | null;
  endpoint: "POST /v2/orders";
  mode: "dry-run" | "live";
  keys_configured: boolean;
  fetched_at: string;
}

function getExecutionMode(): { mode: "dry-run" | "live"; isDryRun: boolean } {
  const isDryRun = (process.env.DRY_RUN ?? "").trim().toLowerCase() !== "false";
  return { mode: isDryRun ? "dry-run" : "live", isDryRun };
}

function parseOrderSide(raw: unknown): OrderSide {
  if (raw === undefined || raw === null || raw === "") return "buy";
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s !== "buy" && s !== "sell") {
    throw new delta.DeltaServiceError(
      "side must be 'buy' or 'sell'.",
      422,
      "INVALID_SIDE"
    );
  }
  return s;
}

function parseOrderZone(raw: unknown): GuardZone {
  if (raw === undefined || raw === null || raw === "") return "NORMAL";
  const z = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (z !== "NORMAL" && z !== "THROTTLE" && z !== "PAUSE") {
    throw new delta.DeltaServiceError(
      "zone must be 'NORMAL', 'THROTTLE', or 'PAUSE'.",
      422,
      "INVALID_ZONE"
    );
  }
  return z;
}

function parseAllowTrim(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === "") return true;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v === "false" || v === "0" || v === "no") return false;
    if (v === "true" || v === "1" || v === "yes") return true;
  }
  return Boolean(raw);
}

function decimalsForTick(tickSize: number): number {
  if (!Number.isFinite(tickSize) || tickSize <= 0) return 2;
  const s = tickSize.toString().toLowerCase();
  if (s.includes("e-")) {
    const exp = Number(s.split("e-")[1]);
    return Number.isFinite(exp) ? Math.min(8, Math.max(0, exp)) : 2;
  }
  const parts = s.split(".");
  return parts[1] ? Math.min(8, parts[1].length) : 0;
}

function roundToTick(price: number, tickSize: number): string {
  const decimals = decimalsForTick(tickSize);
  const rounded = tickSize > 0 ? Math.round(price / tickSize) * tickSize : price;
  return rounded.toFixed(decimals);
}

async function fetchProductOrNull(
  baseUrl: string,
  symbol: string
): Promise<delta.DeltaProduct | null> {
  try {
    return await delta.fetchDeltaProduct(baseUrl, symbol);
  } catch (err) {
    if (
      err instanceof delta.DeltaServiceError &&
      (err.statusCode === 404 ||
        err.message.includes("invalid_contract") ||
        err.message.includes("not_found"))
    ) {
      return null;
    }
    throw err;
  }
}

async function fetchTickerOrNull(
  baseUrl: string,
  symbol: string
): Promise<delta.DeltaTicker | null> {
  try {
    return await delta.fetchDeltaTicker(baseUrl, symbol);
  } catch (err) {
    if (
      err instanceof delta.DeltaServiceError &&
      (err.statusCode === 404 ||
        err.message.includes("invalid_contract") ||
        err.message.includes("not_found"))
    ) {
      return null;
    }
    throw err;
  }
}

async function buildPreparedOrder(body: Record<string, unknown>): Promise<PreparedOrderResult> {
  const settings = getSettings();
  const deltaCfg = getDeltaRuntimeConfig();
  const { mode } = getExecutionMode();
  const keysConfigured = Boolean(deltaCfg.apiKey && deltaCfg.apiSecret);
  const fetchedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const symbol = delta.validateSymbol(body.symbol);
  const side = parseOrderSide(body.side);
  const requestedLots = parseClampedNumber(body.requested_lots, {
    name: "requested_lots",
    fallback: 1,
    min: 0,
    max: 200,
    integer: true,
  });
  const maxLots = parseClampedNumber(body.max_lots, {
    name: "max_lots",
    fallback: settings.passportMaxSafeLots,
    min: 0,
    max: 500,
    integer: true,
  });
  const zone = parseOrderZone(body.zone);
  const usdInr = parseClampedNumber(body.usd_inr, {
    name: "usd_inr",
    fallback: 88,
    min: 50,
    max: 200,
  });
  const allowTrim = parseAllowTrim(body.allow_trim);

  const [product, ticker] = await Promise.all([
    fetchProductOrNull(deltaCfg.baseUrl, symbol),
    fetchTickerOrNull(deltaCfg.baseUrl, symbol),
  ]);

  if (!product || !ticker) {
    throw new delta.DeltaServiceError(
      `Delta Exchange product or ticker not found for '${symbol}'.`,
      404,
      "DELTA_SYMBOL_NOT_FOUND"
    );
  }

  const cap = services.precheckLots({
    requestedLots,
    maxLots,
    allowTrim,
  });
  const mult = services.multiplierForZone(zone);
  const effectiveLots = Math.floor(cap.effective_lots * mult);

  let action: "ALLOW" | "RESIZE" | "BLOCK";
  if (requestedLots > 0 && effectiveLots === 0) {
    action = "BLOCK";
  } else if (effectiveLots < requestedLots) {
    action = "RESIZE";
  } else {
    action = "ALLOW";
  }

  const reasonParts: string[] = [cap.reason];
  if (zone === "PAUSE") {
    reasonParts.push("Drift Guard is in PAUSE (0.0x multiplier), blocking order placement.");
  } else if (zone === "THROTTLE") {
    if (effectiveLots === 0 && cap.effective_lots > 0) {
      reasonParts.push(
        `Drift Guard is in THROTTLE (0.5x multiplier), flooring ${cap.effective_lots} lot(s) to 0 and blocking the order.`
      );
    } else {
      reasonParts.push(
        `Drift Guard is in THROTTLE (0.5x multiplier), scaling size to ${effectiveLots} lot(s).`
      );
    }
  }
  const reason = reasonParts.join(" ");

  const markPrice = ticker.mark_price ?? ticker.spot_price ?? ticker.close;
  if (!Number.isFinite(markPrice) || markPrice <= 0 || product.contract_value <= 0) {
    throw new delta.DeltaServiceError(
      `Invalid contract valuation for '${symbol}' (mark_price=${markPrice}, contract_value=${product.contract_value}).`,
      502,
      "INVALID_CONTRACT_SPEC"
    );
  }

  const contracts =
    effectiveLots === 0
      ? 0
      : Math.max(
          1,
          Math.floor((effectiveLots * (100_000 / usdInr)) / (markPrice * product.contract_value))
        );

  const rawLimitPrice =
    side === "buy" ? (ticker.best_bid ?? ticker.close) : (ticker.best_ask ?? ticker.close);
  const limitPrice = roundToTick(rawLimitPrice, product.tick_size);

  let spreadBps: number | null = null;
  if (
    ticker.best_bid !== null &&
    ticker.best_ask !== null &&
    ticker.best_bid > 0 &&
    ticker.best_ask > 0
  ) {
    const mid = (ticker.best_bid + ticker.best_ask) / 2;
    if (mid > 0) {
      spreadBps = services.roundNum(((ticker.best_ask - ticker.best_bid) / mid) * 10_000, 2);
    }
  }

  const clientOrderId = `snt_${product.symbol}_${Date.now().toString(36)}`.slice(0, 32);
  const payload: PreparedOrderPayload | null =
    contracts === 0
      ? null
      : {
          product_id: product.id,
          product_symbol: product.symbol,
          size: contracts,
          side,
          order_type: "limit_order",
          limit_price: limitPrice,
          time_in_force: "gtc",
          client_order_id: clientOrderId,
        };

  return {
    symbol: product.symbol,
    side,
    requested_lots: requestedLots,
    max_lots: maxLots,
    zone,
    multiplier: mult,
    allow_trim: allowTrim,
    usd_inr: usdInr,
    action,
    effective_lots: effectiveLots,
    contracts,
    reason,
    passport_check: cap,
    product: {
      id: product.id,
      symbol: product.symbol,
      description: product.description,
      contract_type: product.contract_type,
      contract_value: product.contract_value,
      tick_size: product.tick_size,
    },
    market: {
      mark_price: markPrice,
      best_bid: ticker.best_bid,
      best_ask: ticker.best_ask,
      spread_bps: spreadBps,
    },
    limit_price: limitPrice,
    spread_bps: spreadBps,
    payload,
    endpoint: "POST /v2/orders",
    mode,
    keys_configured: keysConfigured,
    fetched_at: fetchedAt,
  };
}

liveRouter.post("/prepare-order", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const prepared = await buildPreparedOrder(body);
    res.json(prepared);
  } catch (err) {
    if (err instanceof delta.DeltaServiceError) {
      res.status(err.statusCode).json({ detail: err.message, code: err.code });
      return;
    }
    const msg = err instanceof Error ? err.message : "Failed to prepare Delta order.";
    res.status(502).json({ detail: msg });
  }
});

liveRouter.post("/send-order", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.confirm !== true) {
    res.status(400).json({ detail: "Order dispatch requires body.confirm === true." });
    return;
  }

  try {
    const prepared = await buildPreparedOrder(body);
    if (prepared.payload === null) {
      res.status(409).json({
        detail: prepared.reason || "Order has 0 effective contracts and cannot be dispatched.",
        action: prepared.action,
        prepared,
      });
      return;
    }

    const { isDryRun } = getExecutionMode();
    if (isDryRun) {
      res.json({
        sent: false,
        dry_run: true,
        payload: prepared.payload,
        prepared,
      });
      return;
    }

    const deltaCfg = getDeltaRuntimeConfig();
    if (!deltaCfg.apiKey || !deltaCfg.apiSecret) {
      res.status(400).json({
        detail:
          "DELTA_API_KEY and DELTA_API_SECRET must be configured before sending live orders (DRY_RUN=false).",
        code: "MISSING_DELTA_KEYS",
      });
      return;
    }

    const result = await delta.placeDeltaOrder(
      deltaCfg.baseUrl,
      { apiKey: deltaCfg.apiKey, apiSecret: deltaCfg.apiSecret },
      prepared.payload as unknown as Record<string, unknown>
    );

    res.json({
      sent: true,
      dry_run: false,
      result,
      payload: prepared.payload,
      prepared,
    });
  } catch (err) {
    if (err instanceof delta.DeltaServiceError) {
      res.status(err.statusCode).json({ detail: err.message, code: err.code });
      return;
    }
    const msg = err instanceof Error ? err.message : "Failed to dispatch Delta order.";
    res.status(502).json({ detail: msg });
  }
});

liveRouter.get("/trace", (_req: Request, res: Response) => {
  const deltaCfg = getDeltaRuntimeConfig();
  const { mode } = getExecutionMode();
  res.json({
    base_url: deltaCfg.baseUrl,
    keys_configured: Boolean(deltaCfg.apiKey && deltaCfg.apiSecret),
    mode,
    calls: delta.getDeltaTrace(),
  });
});

liveRouter.post("/value", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const settings = getSettings();
    const symbol = delta.validateSymbol(body.symbol);
    const rawRes =
      body.resolution === undefined || body.resolution === null || body.resolution === ""
        ? "1h"
        : body.resolution;
    const resolution = delta.validateResolution(rawRes);
    const lots = parseClampedNumber(body.lots, {
      name: "lots",
      fallback: 10,
      min: 1,
      max: 200,
      integer: true,
    });
    const capital = parseClampedNumber(body.capital, {
      name: "capital",
      fallback: 500_000,
      min: 1,
      max: 10_000_000_000,
      mustBePositive: true,
    });
    const scenarios = parseClampedNumber(body.scenarios, {
      name: "scenarios",
      fallback: 200,
      min: 50,
      max: 500,
      integer: true,
    });
    const traders = parseClampedNumber(body.traders, {
      name: "traders",
      fallback: 1000,
      min: 1,
      max: 1_000_000,
      integer: true,
    });
    const avgDailyNotionalUsd = parseClampedNumber(body.avg_daily_notional_usd, {
      name: "avg_daily_notional_usd",
      fallback: 20_000,
      min: 100,
      max: 100_000_000,
    });
    const takerFeePct = parseClampedNumber(body.taker_fee_pct, {
      name: "taker_fee_pct",
      fallback: 0.05,
      min: 0,
      max: 5,
    });
    const shockProbability = parseClampedNumber(body.shock_probability, {
      name: "shock_probability",
      fallback: 0.5,
      min: 0,
      max: 1,
    });

    let seed: number;
    if (body.seed === undefined || body.seed === null || body.seed === "") {
      seed = crypto.randomInt(1, 2 ** 31);
    } else {
      const parsedSeed = Number(body.seed);
      if (!Number.isFinite(parsedSeed)) {
        throw new delta.DeltaServiceError("seed must be a finite integer.", 422, "INVALID_SEED");
      }
      seed = (Math.trunc(parsedSeed) >>> 0) || 1;
    }

    const data = await loadEmaStrategySeries(symbol, resolution);
    const pool = data.strategyBars.map((b) => b.pnlPct);
    const poolLen = pool.length;
    const rng = services.createSeededRng(seed);
    const horizonBars = 120;
    const confirmBars = 3;

    let survivedWithoutCount = 0;
    let survivedWithCount = 0;
    let drawdownAvoidedPctSum = 0;
    let interventionsCount = 0;

    for (let s = 0; s < scenarios; s++) {
      const bars: Array<{ t: string; close: number; pnlPct: number }> = new Array(horizonBars);
      for (let i = 0; i < horizonBars; i++) {
        const idx = Math.min(poolLen - 1, Math.floor(rng() * poolLen));
        bars[i] = {
          t: `bar_${i}`,
          close: 0,
          pnlPct: pool[idx],
        };
      }

      if (rng() < shockProbability) {
        const shockBar = Math.floor(rng() * (horizonBars - 10));
        const shockMag = 3 + rng() * 7;
        const decay = 0.05 + rng() * 0.1;
        bars[shockBar].pnlPct -= shockMag;
        for (let i = shockBar + 1; i < horizonBars; i++) {
          bars[i].pnlPct -= decay;
        }
      }

      const sim = executeGuardLoop({
        bars,
        expected: data.expected,
        noiseSd: data.noiseSd,
        lots,
        capital,
        settings,
        confirmBars,
      });

      if (sim.maxDdWithout < settings.passportDdLimit) {
        survivedWithoutCount += 1;
      }
      if (sim.maxDdWith < settings.passportDdLimit) {
        survivedWithCount += 1;
      }
      drawdownAvoidedPctSum += (sim.maxDdWithout - sim.maxDdWith) * 100;
      if (sim.triggers.length > 0) {
        interventionsCount += 1;
      }
    }

    const survivalWithoutRate = survivedWithoutCount / scenarios;
    const survivalWithRate = survivedWithCount / scenarios;
    const survivalWithoutPct = services.roundNum(survivalWithoutRate * 100, 2);
    const survivalWithPct = services.roundNum(survivalWithRate * 100, 2);
    const avgDrawdownAvoidedPct = services.roundNum(drawdownAvoidedPctSum / scenarios, 2);
    const guardInterventionsPct = services.roundNum((interventionsCount / scenarios) * 100, 2);

    const extraTradersRetained = services.roundNum(
      traders * Math.max(0, survivalWithRate - survivalWithoutRate),
      1
    );
    const extraVolumeUsdPerDay = services.roundNum(
      extraTradersRetained * avgDailyNotionalUsd,
      2
    );
    const extraFeesUsdPerDay = services.roundNum(
      extraVolumeUsdPerDay * (takerFeePct / 100),
      2
    );
    const extraFeesUsdPerYear = services.roundNum(extraFeesUsdPerDay * 365, 2);

    res.json({
      symbol,
      resolution,
      data_source: "delta-live",
      fetched_at: data.fetchedAt,
      survival_without_sentinel_pct: survivalWithoutPct,
      survival_with_sentinel_pct: survivalWithPct,
      avg_drawdown_avoided_pct: avgDrawdownAvoidedPct,
      guard_interventions_pct: guardInterventionsPct,
      extra_traders_retained: extraTradersRetained,
      extra_volume_usd_per_day: extraVolumeUsdPerDay,
      extra_fees_usd_per_day: extraFeesUsdPerDay,
      extra_fees_usd_per_year: extraFeesUsdPerYear,
      assumptions: {
        symbol,
        resolution,
        lots,
        capital_inr: capital,
        scenarios,
        bars_per_scenario: horizonBars,
        dd_limit_pct: services.roundNum(settings.passportDdLimit * 100, 2),
        confirm_bars: confirmBars,
        shock_probability: shockProbability,
        shock_range_pct: [3, 10],
        edge_decay_range_pct: [0.05, 0.15],
        traders,
        avg_daily_notional_usd: avgDailyNotionalUsd,
        taker_fee_pct: takerFeePct,
        annual_trading_days: 365,
        seed,
        baseline_expected_pct_per_bar: services.roundNum(data.expected, 4),
        baseline_noise_sd: services.roundNum(data.noiseSd, 4),
      },
      note: "These figures are illustrative scenario estimates combining live Delta Exchange EMA(8)/EMA(21) return dynamics with simulated market-shock and retention assumptions; they are not guaranteed exchange volume or fee forecasts.",
    });
  } catch (err) {
    if (err instanceof delta.DeltaServiceError) {
      res.status(err.statusCode).json({ detail: err.message, code: err.code });
      return;
    }
    const msg = err instanceof Error ? err.message : "Failed to compute Delta value case.";
    res.status(502).json({ detail: msg });
  }
});

