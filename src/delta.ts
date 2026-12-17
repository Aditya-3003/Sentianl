import crypto from "node:crypto";
import { getDeltaRuntimeConfig } from "./config.ts";

export const FEATURED_SYMBOLS = [
  "BTCUSD",
  "ETHUSD",
  "SOLUSD",
  "XRPUSD",
  "BNBUSD",
  "DOGEUSD",
] as const;

export const RESOLUTION_SECONDS: Record<string, number> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
  "1d": 86400,
};

export interface DeltaCandle {
  time: number;
  iso: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface DeltaTicker {
  symbol: string;
  description: string | null;
  contract_type: string | null;
  close: number;
  open: number;
  high: number;
  low: number;
  mark_price: number | null;
  spot_price: number | null;
  change_24h_pct: number | null;
  volume: number | null;
  turnover_usd: number | null;
  open_interest: number | null;
  open_interest_usd: number | null;
  funding_rate: number | null;
  best_bid: number | null;
  best_ask: number | null;
  bid_size: number | null;
  ask_size: number | null;
  timestamp_iso: string;
}

export interface DeltaOrderbookLevel {
  price: number;
  size: number;
}

export interface DeltaOrderbook {
  symbol: string;
  best_bid: number | null;
  best_ask: number | null;
  spread: number | null;
  spread_bps: number | null;
  bids: DeltaOrderbookLevel[];
  asks: DeltaOrderbookLevel[];
  last_updated_at: string | null;
}

export interface ChartPatternMatch {
  id: string;
  name: string;
  category: "candlestick" | "structure" | "momentum";
  bias: "bullish" | "bearish" | "neutral";
  confidence: number;
  bar_index: number;
  time: number;
  iso: string;
  price_level: number;
  summary: string;
  sentinel_fit_note: string;
}

export interface ChartAnalysis {
  indicators: {
    ema9: Array<number | null>;
    ema20: Array<number | null>;
    ema50: Array<number | null>;
    bb_upper: Array<number | null>;
    bb_mid: Array<number | null>;
    bb_lower: Array<number | null>;
    rsi14: Array<number | null>;
    latest_rsi14: number | null;
    atr14: number | null;
    atr_pct: number | null;
    bb_bandwidth_pct: number | null;
    avg_volume_20: number | null;
    volume_ratio: number | null;
  };
  levels: {
    supports: number[];
    resistances: number[];
    period_high: number | null;
    period_low: number | null;
  };
  market_regime: {
    label: string;
    trend: "bullish" | "bearish" | "sideways";
    volatility: "compressed" | "normal" | "expanded";
    guard_posture: string;
  };
  patterns: ChartPatternMatch[];
}

export interface DeltaAccountSnapshot {
  configured: boolean;
  authenticated: boolean;
  status: "connected" | "unconfigured" | "auth_error" | "upstream_error";
  message: string;
  base_url: string;
  balances: Array<{
    asset_symbol: string;
    balance: number;
    available_balance: number;
    order_margin: number;
    position_margin: number;
    unrealized_pnl: number;
  }>;
  positions: Array<{
    product_id: number;
    product_symbol: string;
    size: number;
    entry_price: number | null;
    mark_price: number | null;
    liquidation_price: number | null;
    margin: number | null;
    unrealized_pnl: number | null;
    realized_pnl: number | null;
  }>;
  open_orders: Array<{
    id: number | string;
    product_symbol: string;
    side: string;
    order_type: string;
    size: number;
    unfilled_size: number;
    limit_price: number | null;
    state: string;
    created_at: string | null;
  }>;
  fetched_at: string;
}

export interface DeltaDeskPayload {
  symbol: string;
  resolution: string;
  limit: number;
  base_url: string;
  fetched_at: string;
  latency_ms: number;
  source_status: "live" | "partial" | "error";
  ticker: DeltaTicker | null;
  orderbook: DeltaOrderbook | null;
  candles: DeltaCandle[];
  analysis: ChartAnalysis;
  account: {
    configured: boolean;
    authenticated: boolean;
    status: string;
    message: string;
    balances_count: number;
    positions_count: number;
    open_orders_count: number;
  };
  pipeline: {
    stages: Array<{
      id: string;
      stage: string;
      location: string;
      responsibility: string;
      status: "live" | "ready" | "standby" | "error";
      metric: string;
    }>;
  };
  warnings: string[];
}

export class DeltaServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode = 502, code = "DELTA_UPSTREAM_ERROR") {
    super(message);
    this.name = "DeltaServiceError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function validateSymbol(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (!s) return "BTCUSD";
  if (!/^[A-Z0-9]{3,16}$/.test(s)) {
    throw new DeltaServiceError(
      "symbol must be 3-16 uppercase alphanumeric characters (e.g. BTCUSD).",
      422,
      "INVALID_SYMBOL"
    );
  }
  return s;
}

export function validateResolution(raw: unknown): string {
  const r = typeof raw === "string" ? raw.trim() : "";
  if (!r) return "15m";
  if (!Object.prototype.hasOwnProperty.call(RESOLUTION_SECONDS, r)) {
    throw new DeltaServiceError(
      `resolution must be one of: ${Object.keys(RESOLUTION_SECONDS).join(", ")}`,
      422,
      "INVALID_RESOLUTION"
    );
  }
  return r;
}

export function validateLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 80;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 20 || n > 200) {
    throw new DeltaServiceError(
      "limit must be an integer between 20 and 200.",
      422,
      "INVALID_LIMIT"
    );
  }
  return n;
}

function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round(v: number, digits = 2): number {
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

export function signDeltaRequest(opts: {
  secret: string;
  method: string;
  timestamp: string;
  path: string;
  queryString?: string;
  body?: string;
}): string {
  const payload =
    opts.method.toUpperCase() +
    opts.timestamp +
    opts.path +
    (opts.queryString ?? "") +
    (opts.body ?? "");
  return crypto
    .createHmac("sha256", opts.secret)
    .update(payload)
    .digest("hex");
}

export interface DeltaTraceEntry {
  at: string;
  method: string;
  path: string;
  status: number | "ERR";
  ms: number;
  signed: boolean;
}

const DELTA_TRACE_LIMIT = 100;
const deltaTrace: DeltaTraceEntry[] = [];

function recordDeltaTrace(entry: DeltaTraceEntry): void {
  if (deltaTrace.length >= DELTA_TRACE_LIMIT) {
    deltaTrace.shift();
  }
  deltaTrace.push(entry);
}

export function getDeltaTrace(): DeltaTraceEntry[] {
  return deltaTrace.slice(-25).reverse();
}

async function deltaFetchJson<T>(
  baseUrl: string,
  endpointPath: string,
  opts?: {
    method?: "GET" | "POST";
    queryString?: string;
    body?: string;
    auth?: { apiKey: string; apiSecret: string };
    timeoutMs?: number;
  }
): Promise<T> {
  const method = opts?.method ?? "GET";
  const qs = opts?.queryString ?? "";
  const reqBody = opts?.body ?? "";
  const signed = Boolean(opts?.auth);
  const url = `${baseUrl}${endpointPath}${qs}`;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "sentinel-delta-desk/1.0",
  };
  if (reqBody) {
    headers["Content-Type"] = "application/json";
  }

  if (opts?.auth) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = signDeltaRequest({
      secret: opts.auth.apiSecret,
      method,
      timestamp,
      path: endpointPath,
      queryString: qs,
      body: reqBody,
    });
    headers["api-key"] = opts.auth.apiKey;
    headers["timestamp"] = timestamp;
    headers["signature"] = signature;
  }

  const startedAt = Date.now();
  const tracePath = `${endpointPath}${qs}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      ...(reqBody ? { body: reqBody } : {}),
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 8000),
    });
  } catch (err) {
    recordDeltaTrace({
      at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      method,
      path: tracePath,
      status: "ERR",
      ms: Date.now() - startedAt,
      signed,
    });
    const msg = err instanceof Error ? err.message : String(err);
    throw new DeltaServiceError(
      `Failed to reach Delta Exchange (${endpointPath}): ${msg}`,
      504,
      "DELTA_NETWORK_ERROR"
    );
  }

  recordDeltaTrace({
    at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    method,
    path: tracePath,
    status: res.status,
    ms: Date.now() - startedAt,
    signed,
  });

  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (!res.ok) {
    const errObj = body as {
      error?: { code?: string; message?: string };
      message?: string;
    } | null;
    const detail =
      errObj?.error?.message ||
      errObj?.error?.code ||
      errObj?.message ||
      `HTTP ${res.status}`;
    if (res.status === 401 || res.status === 403) {
      throw new DeltaServiceError(
        `Delta Exchange rejected credentials (${detail}). Verify DELTA_API_KEY, DELTA_API_SECRET, DELTA_API_BASE_URL, and ensure the server IP is whitelisted on the API key.`,
        res.status,
        "DELTA_AUTH_ERROR"
      );
    }
    throw new DeltaServiceError(
      `Delta Exchange returned HTTP ${res.status} on ${endpointPath}: ${detail}`,
      res.status >= 500 ? 502 : res.status,
      "DELTA_UPSTREAM_ERROR"
    );
  }

  return body as T;
}

export async function fetchDeltaCandles(
  baseUrl: string,
  symbol: string,
  resolution: string,
  limit: number
): Promise<DeltaCandle[]> {
  const secPerBar = RESOLUTION_SECONDS[resolution] ?? 900;
  const end = Math.floor(Date.now() / 1000);
  const start = end - secPerBar * (limit + 5);
  const qs = `?resolution=${encodeURIComponent(resolution)}&symbol=${encodeURIComponent(
    symbol
  )}&start=${start}&end=${end}`;

  const raw = await deltaFetchJson<{
    success?: boolean;
    result?: Array<{
      time?: number | string;
      open?: number | string;
      high?: number | string;
      low?: number | string;
      close?: number | string;
      volume?: number | string;
    }>;
  }>(baseUrl, "/v2/history/candles", { queryString: qs });

  const rows = Array.isArray(raw?.result) ? raw.result : [];
  const candles: DeltaCandle[] = [];
  for (const row of rows) {
    const time = toNum(row.time);
    const open = toNum(row.open);
    const high = toNum(row.high);
    const low = toNum(row.low);
    const close = toNum(row.close);
    const volume = toNum(row.volume) ?? 0;
    if (
      time === null ||
      open === null ||
      high === null ||
      low === null ||
      close === null
    ) {
      continue;
    }
    const timeSec = time > 1e12 ? Math.floor(time / 1000) : Math.floor(time);
    candles.push({
      time: timeSec,
      iso: new Date(timeSec * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      open,
      high,
      low,
      close,
      volume,
    });
  }

  candles.sort((a, b) => a.time - b.time);
  return candles.slice(-limit);
}

export async function fetchDeltaTicker(
  baseUrl: string,
  symbol: string
): Promise<DeltaTicker | null> {
  const raw = await deltaFetchJson<{
    success?: boolean;
    result?: Record<string, unknown>;
  }>(baseUrl, `/v2/tickers/${encodeURIComponent(symbol)}`);

  const r = raw?.result;
  if (!r || typeof r !== "object") return null;
  const quotes = (r.quotes ?? {}) as Record<string, unknown>;
  const close = toNum(r.close);
  const open = toNum(r.open);
  const high = toNum(r.high);
  const low = toNum(r.low);
  if (close === null || open === null || high === null || low === null) {
    return null;
  }

  return {
    symbol: typeof r.symbol === "string" ? r.symbol : symbol,
    description: typeof r.description === "string" ? r.description : null,
    contract_type: typeof r.contract_type === "string" ? r.contract_type : null,
    close,
    open,
    high,
    low,
    mark_price: toNum(r.mark_price),
    spot_price: toNum(r.spot_price),
    change_24h_pct: toNum(r.ltp_change_24h) ?? toNum(r.mark_change_24h),
    volume: toNum(r.volume),
    turnover_usd: toNum(r.turnover_usd),
    open_interest: toNum(r.oi),
    open_interest_usd: toNum(r.oi_value_usd),
    funding_rate: toNum(r.funding_rate),
    best_bid: toNum(quotes.best_bid),
    best_ask: toNum(quotes.best_ask),
    bid_size: toNum(quotes.bid_size),
    ask_size: toNum(quotes.ask_size),
    timestamp_iso:
      typeof r.time === "string"
        ? r.time
        : new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

export async function fetchDeltaOrderbook(
  baseUrl: string,
  symbol: string
): Promise<DeltaOrderbook | null> {
  const raw = await deltaFetchJson<{
    success?: boolean;
    result?: {
      symbol?: string;
      buy?: Array<{ price?: string | number; size?: string | number }>;
      sell?: Array<{ price?: string | number; size?: string | number }>;
      last_updated_at?: number | string;
    };
  }>(baseUrl, `/v2/l2orderbook/${encodeURIComponent(symbol)}`);

  const r = raw?.result;
  if (!r) return null;

  const parseLevels = (
    list: Array<{ price?: string | number; size?: string | number }> | undefined
  ): DeltaOrderbookLevel[] =>
    (Array.isArray(list) ? list : [])
      .slice(0, 8)
      .map((item) => ({
        price: toNum(item.price) ?? 0,
        size: toNum(item.size) ?? 0,
      }))
      .filter((l) => l.price > 0 && l.size >= 0);

  const bids = parseLevels(r.buy);
  const asks = parseLevels(r.sell);
  const bestBid = bids.length ? bids[0].price : null;
  const bestAsk = asks.length ? asks[0].price : null;
  const spread =
    bestBid !== null && bestAsk !== null ? round(bestAsk - bestBid, 4) : null;
  const spreadBps =
    spread !== null && bestBid !== null && bestBid > 0
      ? round((spread / bestBid) * 10000, 2)
      : null;

  let lastUpdatedAt: string | null = null;
  if (r.last_updated_at !== undefined && r.last_updated_at !== null) {
    const n = Number(r.last_updated_at);
    if (Number.isFinite(n)) {
      const ms = n > 1e14 ? Math.floor(n / 1000) : n > 1e11 ? n : n * 1000;
      lastUpdatedAt = new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    } else if (typeof r.last_updated_at === "string") {
      lastUpdatedAt = r.last_updated_at;
    }
  }

  return {
    symbol: r.symbol || symbol,
    best_bid: bestBid,
    best_ask: bestAsk,
    spread,
    spread_bps: spreadBps,
    bids,
    asks,
    last_updated_at: lastUpdatedAt,
  };
}

export interface DeltaProduct {
  id: number;
  symbol: string;
  description: string | null;
  contract_type: string | null;
  contract_value: number;
  tick_size: number;
}

export async function fetchDeltaProduct(
  baseUrl: string,
  symbol: string
): Promise<DeltaProduct | null> {
  try {
    const raw = await deltaFetchJson<{
      success?: boolean;
      result?: Record<string, unknown>;
    }>(baseUrl, `/v2/products/${encodeURIComponent(symbol)}`);

    const r = raw?.result;
    if (!r || typeof r !== "object") return null;
    const id = toNum(r.id);
    if (id === null) return null;

    return {
      id,
      symbol: typeof r.symbol === "string" ? r.symbol : symbol,
      description: typeof r.description === "string" ? r.description : null,
      contract_type: typeof r.contract_type === "string" ? r.contract_type : null,
      contract_value: toNum(r.contract_value) ?? 0,
      tick_size: toNum(r.tick_size) ?? 0,
    };
  } catch (err) {
    if (err instanceof DeltaServiceError && err.statusCode === 404) {
      return null;
    }
    throw err;
  }
}

export async function placeDeltaOrder(
  baseUrl: string,
  auth: { apiKey: string; apiSecret: string },
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const raw = await deltaFetchJson<{
    success?: boolean;
    result?: Record<string, unknown>;
  }>(baseUrl, "/v2/orders", {
    method: "POST",
    body: JSON.stringify(payload),
    auth,
  });

  if (raw?.result && typeof raw.result === "object") {
    return raw.result;
  }
  return (raw as unknown as Record<string, unknown>) ?? {};
}

function calcEma(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let ema = sum / period;
  out[period - 1] = round(ema, 2);
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = round(ema, 2);
  }
  return out;
}

function calcBollinger(
  values: number[],
  period = 20,
  mult = 2
): {
  upper: Array<number | null>;
  mid: Array<number | null>;
  lower: Array<number | null>;
  latestBandwidthPct: number | null;
  bandwidthSeries: Array<number | null>;
} {
  const n = values.length;
  const upper: Array<number | null> = new Array(n).fill(null);
  const mid: Array<number | null> = new Array(n).fill(null);
  const lower: Array<number | null> = new Array(n).fill(null);
  const bandwidthSeries: Array<number | null> = new Array(n).fill(null);

  for (let i = period - 1; i < n; i++) {
    const win = values.slice(i - period + 1, i + 1);
    const mean = win.reduce((a, b) => a + b, 0) / period;
    const variance =
      win.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
    const sd = Math.sqrt(variance);
    const u = mean + mult * sd;
    const l = mean - mult * sd;
    mid[i] = round(mean, 2);
    upper[i] = round(u, 2);
    lower[i] = round(l, 2);
    bandwidthSeries[i] = mean > 0 ? round(((u - l) / mean) * 100, 3) : null;
  }

  return {
    upper,
    mid,
    lower,
    latestBandwidthPct: n > 0 ? bandwidthSeries[n - 1] : null,
    bandwidthSeries,
  };
}

function calcRsi(values: number[], period = 14): Array<number | null> {
  const n = values.length;
  const out: Array<number | null> = new Array(n).fill(null);
  if (n <= period) return out;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += -diff;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  out[period] =
    avgLoss === 0 ? 100 : round(100 - 100 / (1 + avgGain / avgLoss), 2);

  for (let i = period + 1; i < n; i++) {
    const diff = values[i] - values[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] =
      avgLoss === 0 ? 100 : round(100 - 100 / (1 + avgGain / avgLoss), 2);
  }
  return out;
}

function calcAtr14(candles: DeltaCandle[]): number | null {
  if (candles.length < 15) return null;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
    trs.push(tr);
  }
  const recent = trs.slice(-14);
  return round(recent.reduce((a, b) => a + b, 0) / recent.length, 2);
}

function clusterLevels(values: number[], tolerancePct = 0.0045): number[] {
  if (!values.length) return [];
  const sorted = [...values].sort((a, b) => a - b);
  const clusters: number[][] = [];
  for (const val of sorted) {
    const last = clusters[clusters.length - 1];
    if (!last) {
      clusters.push([val]);
      continue;
    }
    const avg = last.reduce((a, b) => a + b, 0) / last.length;
    if (Math.abs(val - avg) / avg <= tolerancePct) {
      last.push(val);
    } else {
      clusters.push([val]);
    }
  }
  return clusters
    .sort((a, b) => b.length - a.length)
    .slice(0, 3)
    .map((c) => round(c.reduce((a, b) => a + b, 0) / c.length, 2))
    .sort((a, b) => a - b);
}

export function analyzeChartPatterns(candles: DeltaCandle[]): ChartAnalysis {
  const closes = candles.map((c) => c.close);
  const ema9 = calcEma(closes, 9);
  const ema20 = calcEma(closes, 20);
  const ema50 = calcEma(closes, 50);
  const bb = calcBollinger(closes, 20, 2);
  const rsi14 = calcRsi(closes, 14);
  const atr14 = calcAtr14(candles);

  const n = candles.length;
  const lastCandle = n ? candles[n - 1] : null;
  const latestClose = lastCandle?.close ?? null;
  const atrPct =
    atr14 !== null && latestClose && latestClose > 0
      ? round((atr14 / latestClose) * 100, 3)
      : null;

  const volSlice = candles.slice(Math.max(0, n - 21), Math.max(0, n - 1));
  const avgVol20 = volSlice.length
    ? round(
        volSlice.reduce((a, c) => a + c.volume, 0) / volSlice.length,
        2
      )
    : null;
  const volRatio =
    lastCandle && avgVol20 && avgVol20 > 0
      ? round(lastCandle.volume / avgVol20, 2)
      : null;

  const swingHighs: Array<{ idx: number; price: number }> = [];
  const swingLows: Array<{ idx: number; price: number }> = [];
  for (let i = 2; i < n - 2; i++) {
    const h = candles[i].high;
    const l = candles[i].low;
    if (
      h >= candles[i - 1].high &&
      h >= candles[i - 2].high &&
      h >= candles[i + 1].high &&
      h >= candles[i + 2].high
    ) {
      swingHighs.push({ idx: i, price: h });
    }
    if (
      l <= candles[i - 1].low &&
      l <= candles[i - 2].low &&
      l <= candles[i + 1].low &&
      l <= candles[i + 2].low
    ) {
      swingLows.push({ idx: i, price: l });
    }
  }

  const supports = clusterLevels(swingLows.map((s) => s.price));
  const resistances = clusterLevels(swingHighs.map((s) => s.price));
  const periodHigh = n ? Math.max(...candles.map((c) => c.high)) : null;
  const periodLow = n ? Math.min(...candles.map((c) => c.low)) : null;

  const patterns: ChartPatternMatch[] = [];
  const pushPattern = (p: ChartPatternMatch) => {
    if (!patterns.some((existing) => existing.id === p.id)) {
      patterns.push(p);
    }
  };

  // Scan recent 14 candles for crisp candlestick patterns
  const scanStart = Math.max(2, n - 14);
  for (let i = scanStart; i < n; i++) {
    const c = candles[i];
    const prev = candles[i - 1];
    const body = Math.abs(c.close - c.open);
    const range = Math.max(1e-9, c.high - c.low);
    const upperWick = c.high - Math.max(c.open, c.close);
    const lowerWick = Math.min(c.open, c.close) - c.low;
    const bodyRatio = body / range;
    const prevBody = Math.abs(prev.close - prev.open);

    // Bullish / Bearish Engulfing
    if (
      prev.close < prev.open &&
      c.close > c.open &&
      c.open <= prev.close &&
      c.close >= prev.open &&
      body > prevBody * 1.05
    ) {
      pushPattern({
        id: `bull_engulf_${i}`,
        name: "Bullish Engulfing",
        category: "candlestick",
        bias: "bullish",
        confidence: 78,
        bar_index: i,
        time: c.time,
        iso: c.iso,
        price_level: c.close,
        summary: `Green candle body engulfed prior red bar from ${prev.close} to ${c.close}.`,
        sentinel_fit_note:
          "Short-put / covered bullish bots gain tailwind; avoid adding short calls into momentum.",
      });
    } else if (
      prev.close > prev.open &&
      c.close < c.open &&
      c.open >= prev.close &&
      c.close <= prev.open &&
      body > prevBody * 1.05
    ) {
      pushPattern({
        id: `bear_engulf_${i}`,
        name: "Bearish Engulfing",
        category: "candlestick",
        bias: "bearish",
        confidence: 78,
        bar_index: i,
        time: c.time,
        iso: c.iso,
        price_level: c.close,
        summary: `Red candle body engulfed prior green bar from ${prev.open} down to ${c.close}.`,
        sentinel_fit_note:
          "Put-selling algos face delta-gamma expansion; verify Divergence Guard z-score.",
      });
    }

    // Hammer / Shooting Star
    if (bodyRatio < 0.35 && lowerWick > body * 2.1 && upperWick < body * 0.8) {
      pushPattern({
        id: `hammer_${i}`,
        name: "Hammer Reversal Wick",
        category: "candlestick",
        bias: "bullish",
        confidence: 71,
        bar_index: i,
        time: c.time,
        iso: c.iso,
        price_level: c.low,
        summary: `Long lower rejection wick (${round(lowerWick, 1)}) reclaimed support near ${c.low}.`,
        sentinel_fit_note:
          "Lower tail absorbed selling pressure; supportive for neutral strangles above swing low.",
      });
    } else if (
      bodyRatio < 0.35 &&
      upperWick > body * 2.1 &&
      lowerWick < body * 0.8
    ) {
      pushPattern({
        id: `shooting_star_${i}`,
        name: "Shooting Star Rejection",
        category: "candlestick",
        bias: "bearish",
        confidence: 71,
        bar_index: i,
        time: c.time,
        iso: c.iso,
        price_level: c.high,
        summary: `Long upper rejection wick (${round(upperWick, 1)}) rejected rally near ${c.high}.`,
        sentinel_fit_note:
          "Upper supply ceiling detected; watch call-side breakevens on trend-following bots.",
      });
    }

    // Inside Bar Compression
    if (c.high <= prev.high && c.low >= prev.low && i >= n - 4) {
      pushPattern({
        id: `inside_bar_${i}`,
        name: "Inside Bar Compression",
        category: "candlestick",
        bias: "neutral",
        confidence: 68,
        bar_index: i,
        time: c.time,
        iso: c.iso,
        price_level: c.close,
        summary: `Bar range (${c.low}–${c.high}) coiled completely inside prior bar (${prev.low}–${prev.high}).`,
        sentinel_fit_note:
          "Pre-expansion coil; short-volatility algos should prepare for breakout direction.",
      });
    }

    // Doji at latest 2 bars
    if (bodyRatio <= 0.12 && i >= n - 2) {
      pushPattern({
        id: `doji_${i}`,
        name: "Doji Equilibrium",
        category: "candlestick",
        bias: "neutral",
        confidence: 64,
        bar_index: i,
        time: c.time,
        iso: c.iso,
        price_level: c.close,
        summary: `Open (${c.open}) and close (${c.close}) locked near equilibrium across a ${round(range, 1)} range.`,
        sentinel_fit_note:
          "Two-way auction balance; ideal window to evaluate Fit Passport safe-lot limits.",
      });
    }
  }

  // Structural patterns on latest state
  if (n >= 20 && lastCandle) {
    // 1. EMA 9/20 Crossover within last 5 bars
    for (let i = Math.max(20, n - 5); i < n; i++) {
      const e9 = ema9[i];
      const e20 = ema20[i];
      const pe9 = ema9[i - 1];
      const pe20 = ema20[i - 1];
      if (e9 !== null && e20 !== null && pe9 !== null && pe20 !== null) {
        if (pe9 <= pe20 && e9 > e20) {
          pushPattern({
            id: `ema_bull_cross_${i}`,
            name: "EMA 9/20 Bullish Cross",
            category: "momentum",
            bias: "bullish",
            confidence: 80,
            bar_index: i,
            time: candles[i].time,
            iso: candles[i].iso,
            price_level: candles[i].close,
            summary: `Fast EMA(9) at ${e9} crossed above EMA(20) at ${e20}.`,
            sentinel_fit_note:
              "Momentum regime shifting upward; momentum-long strategies gain fit alignment.",
          });
        } else if (pe9 >= pe20 && e9 < e20) {
          pushPattern({
            id: `ema_bear_cross_${i}`,
            name: "EMA 9/20 Bearish Cross",
            category: "momentum",
            bias: "bearish",
            confidence: 80,
            bar_index: i,
            time: candles[i].time,
            iso: candles[i].iso,
            price_level: candles[i].close,
            summary: `Fast EMA(9) at ${e9} crossed below EMA(20) at ${e20}.`,
            sentinel_fit_note:
              "Downward momentum cross; mean-reversion long bots should run under tight guardrails.",
          });
        }
      }
    }

    // 2. Bollinger Squeeze
    const recentBw = bb.bandwidthSeries
      .slice(-30)
      .filter((v): v is number => v !== null);
    if (recentBw.length >= 10 && bb.latestBandwidthPct !== null) {
      const minBw = Math.min(...recentBw);
      if (bb.latestBandwidthPct <= minBw * 1.18 || bb.latestBandwidthPct < 1.2) {
        pushPattern({
          id: "bb_squeeze",
          name: "Bollinger Volatility Squeeze",
          category: "structure",
          bias: "neutral",
          confidence: 76,
          bar_index: n - 1,
          time: lastCandle.time,
          iso: lastCandle.iso,
          price_level: lastCandle.close,
          summary: `Band width compressed to ${bb.latestBandwidthPct}% around mid-band ${bb.mid[n - 1]}.`,
          sentinel_fit_note:
            "Theta-harvest strangles benefit temporarily, but keep Guard active for post-squeeze expansion.",
        });
      }
    }

    // 3. Resistance Breakout / Support Breakdown
    const priorWindow = candles.slice(-21, -1);
    const priorHigh = Math.max(...priorWindow.map((c) => c.high));
    const priorLow = Math.min(...priorWindow.map((c) => c.low));
    if (lastCandle.close > priorHigh) {
      pushPattern({
        id: "range_breakout_up",
        name: "20-Bar Resistance Breakout",
        category: "structure",
        bias: "bullish",
        confidence: volRatio && volRatio >= 1.2 ? 85 : 74,
        bar_index: n - 1,
        time: lastCandle.time,
        iso: lastCandle.iso,
        price_level: priorHigh,
        summary: `Price (${lastCandle.close}) broke above 20-bar ceiling (${priorHigh})${
          volRatio ? ` on ${volRatio}× avg volume` : ""
        }.`,
        sentinel_fit_note:
          "Range-bound short-strangle bots may see delta stress; directional momentum favored.",
      });
    } else if (lastCandle.close < priorLow) {
      pushPattern({
        id: "range_breakdown_down",
        name: "20-Bar Support Breakdown",
        category: "structure",
        bias: "bearish",
        confidence: volRatio && volRatio >= 1.2 ? 85 : 74,
        bar_index: n - 1,
        time: lastCandle.time,
        iso: lastCandle.iso,
        price_level: priorLow,
        summary: `Price (${lastCandle.close}) broke below 20-bar floor (${priorLow})${
          volRatio ? ` on ${volRatio}× avg volume` : ""
        }.`,
        sentinel_fit_note:
          "Breakdown risk elevated; check Fit Passport worst-month drawdown before increasing lots.",
      });
    }
  }

  // 4. Double Top / Double Bottom across swing pivots
  if (swingHighs.length >= 2) {
    const a = swingHighs[swingHighs.length - 2];
    const b = swingHighs[swingHighs.length - 1];
    if (
      b.idx - a.idx >= 4 &&
      Math.abs(a.price - b.price) / a.price <= 0.006 &&
      latestClose !== null &&
      latestClose < b.price
    ) {
      pushPattern({
        id: `double_top_${b.idx}`,
        name: "Double Top Supply Zone",
        category: "structure",
        bias: "bearish",
        confidence: 73,
        bar_index: b.idx,
        time: candles[b.idx].time,
        iso: candles[b.idx].iso,
        price_level: round((a.price + b.price) / 2, 2),
        summary: `Twin peaks near ${round(a.price, 1)} and ${round(b.price, 1)} capped upside momentum.`,
        sentinel_fit_note:
          "Overhead resistance tested twice; call-side risk bounded unless breakout clears zone.",
      });
    }
  }

  if (swingLows.length >= 2) {
    const a = swingLows[swingLows.length - 2];
    const b = swingLows[swingLows.length - 1];
    if (
      b.idx - a.idx >= 4 &&
      Math.abs(a.price - b.price) / a.price <= 0.006 &&
      latestClose !== null &&
      latestClose > b.price
    ) {
      pushPattern({
        id: `double_bottom_${b.idx}`,
        name: "Double Bottom Demand Base",
        category: "structure",
        bias: "bullish",
        confidence: 73,
        bar_index: b.idx,
        time: candles[b.idx].time,
        iso: candles[b.idx].iso,
        price_level: round((a.price + b.price) / 2, 2),
        summary: `Twin troughs near ${round(a.price, 1)} and ${round(b.price, 1)} absorbed sell pressure.`,
        sentinel_fit_note:
          "Demand base established; helps bound downside tail risk on conservative lots.",
      });
    }
  }

  // Sort most recent / highest confidence first
  patterns.sort((a, b) => b.bar_index - a.bar_index || b.confidence - a.confidence);

  // Determine overall regime summary
  const e9Last = n ? ema9[n - 1] : null;
  const e20Last = n ? ema20[n - 1] : null;
  const e50Last = n ? ema50[n - 1] : null;
  const rsiLast = n ? rsi14[n - 1] : null;

  let trend: "bullish" | "bearish" | "sideways" = "sideways";
  if (
    latestClose !== null &&
    e9Last !== null &&
    e20Last !== null &&
    e9Last > e20Last * 1.001 &&
    latestClose >= e20Last
  ) {
    trend = "bullish";
  } else if (
    latestClose !== null &&
    e9Last !== null &&
    e20Last !== null &&
    e9Last < e20Last * 0.999 &&
    latestClose <= e20Last
  ) {
    trend = "bearish";
  }

  let volatility: "compressed" | "normal" | "expanded" = "normal";
  if (bb.latestBandwidthPct !== null && bb.latestBandwidthPct < 1.35) {
    volatility = "compressed";
  } else if (
    (bb.latestBandwidthPct !== null && bb.latestBandwidthPct > 4.0) ||
    (atrPct !== null && atrPct > 1.4)
  ) {
    volatility = "expanded";
  }

  const label =
    trend === "bullish"
      ? volatility === "expanded"
        ? "Bullish Momentum Expansion"
        : e50Last !== null && e20Last !== null && e20Last > e50Last
        ? "Structured Uptrend"
        : "Short-Term Rebound"
      : trend === "bearish"
      ? volatility === "expanded"
        ? "Bearish Volatility Expansion"
        : "Controlled Downtrend"
      : volatility === "compressed"
      ? "Tight Range Compression"
      : "Mean-Reverting Range";

  const guardPosture =
    volatility === "expanded"
      ? "Elevated realized range — verify Divergence Guard thresholds and keep Fit Passport lot ceiling conservative."
      : trend === "sideways"
      ? "Balanced range structure — favorable for capped delta-neutral option selling with Guard monitoring."
      : "Directional drift active — trend algos aligned; counter-trend bots should stay throttled.";

  return {
    indicators: {
      ema9,
      ema20,
      ema50,
      bb_upper: bb.upper,
      bb_mid: bb.mid,
      bb_lower: bb.lower,
      rsi14,
      latest_rsi14: rsiLast,
      atr14,
      atr_pct: atrPct,
      bb_bandwidth_pct: bb.latestBandwidthPct,
      avg_volume_20: avgVol20,
      volume_ratio: volRatio,
    },
    levels: {
      supports,
      resistances,
      period_high: periodHigh !== null ? round(periodHigh, 2) : null,
      period_low: periodLow !== null ? round(periodLow, 2) : null,
    },
    market_regime: {
      label,
      trend,
      volatility,
      guard_posture: guardPosture,
    },
    patterns: patterns.slice(0, 12),
  };
}

export async function fetchDeltaAccount(): Promise<DeltaAccountSnapshot> {
  const { apiKey, apiSecret, baseUrl } = getDeltaRuntimeConfig();
  const fetchedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  if (!apiKey || !apiSecret) {
    return {
      configured: false,
      authenticated: false,
      status: "unconfigured",
      message:
        "DELTA_API_KEY and DELTA_API_SECRET are not set in Settings > Secrets. Public market candles, ticker, orderbook, and chart patterns are live; add both secrets to enable signed Delta account balances, positions, and orders.",
      base_url: baseUrl,
      balances: [],
      positions: [],
      open_orders: [],
      fetched_at: fetchedAt,
    };
  }

  try {
    const auth = { apiKey, apiSecret };
    const [balRes, posRes, ordRes] = await Promise.all([
      deltaFetchJson<{ result?: Array<Record<string, unknown>> }>(
        baseUrl,
        "/v2/wallet/balances",
        { auth }
      ),
      deltaFetchJson<{ result?: Array<Record<string, unknown>> }>(
        baseUrl,
        "/v2/positions/margined",
        { auth }
      ),
      deltaFetchJson<{ result?: Array<Record<string, unknown>> }>(
        baseUrl,
        "/v2/orders",
        { queryString: "?state=open", auth }
      ),
    ]);

    const balances = (Array.isArray(balRes?.result) ? balRes.result : [])
      .map((b) => ({
        asset_symbol: String(b.asset_symbol ?? "UNKNOWN"),
        balance: toNum(b.balance) ?? 0,
        available_balance: toNum(b.available_balance) ?? 0,
        order_margin: toNum(b.order_margin) ?? 0,
        position_margin: toNum(b.position_margin) ?? 0,
        unrealized_pnl: toNum(b.unrealized_pnl) ?? 0,
      }))
      .filter(
        (b) =>
          Math.abs(b.balance) > 0 ||
          Math.abs(b.available_balance) > 0 ||
          Math.abs(b.position_margin) > 0
      );

    const positions = (Array.isArray(posRes?.result) ? posRes.result : []).map(
      (p) => ({
        product_id: Number(p.product_id ?? 0),
        product_symbol: String(p.product_symbol ?? "UNKNOWN"),
        size: toNum(p.size) ?? 0,
        entry_price: toNum(p.entry_price),
        mark_price: toNum(p.mark_price),
        liquidation_price: toNum(p.liquidation_price),
        margin: toNum(p.margin),
        unrealized_pnl: toNum(p.unrealized_pnl),
        realized_pnl: toNum(p.realized_pnl),
      })
    );

    const open_orders = (Array.isArray(ordRes?.result) ? ordRes.result : []).map(
      (o) => ({
        id: (o.id as number | string) ?? "",
        product_symbol: String(o.product_symbol ?? "UNKNOWN"),
        side: String(o.side ?? ""),
        order_type: String(o.order_type ?? ""),
        size: toNum(o.size) ?? 0,
        unfilled_size: toNum(o.unfilled_size) ?? 0,
        limit_price: toNum(o.limit_price),
        state: String(o.state ?? "open"),
        created_at: typeof o.created_at === "string" ? o.created_at : null,
      })
    );

    return {
      configured: true,
      authenticated: true,
      status: "connected",
      message: `Signed HMAC-SHA256 connection active against ${baseUrl}.`,
      base_url: baseUrl,
      balances,
      positions,
      open_orders,
      fetched_at: fetchedAt,
    };
  } catch (err) {
    const isAuth =
      err instanceof DeltaServiceError && err.code === "DELTA_AUTH_ERROR";
    return {
      configured: true,
      authenticated: false,
      status: isAuth ? "auth_error" : "upstream_error",
      message: err instanceof Error ? err.message : String(err),
      base_url: baseUrl,
      balances: [],
      positions: [],
      open_orders: [],
      fetched_at: fetchedAt,
    };
  }
}

export async function getDeltaStatus(): Promise<{
  configured: boolean;
  has_api_key: boolean;
  has_api_secret: boolean;
  base_url: string;
  featured_symbols: readonly string[];
  supported_resolutions: string[];
  auth_scheme: string;
  backend_routes: string[];
  timestamp: string;
}> {
  const { apiKey, apiSecret, baseUrl } = getDeltaRuntimeConfig();
  return {
    configured: Boolean(apiKey && apiSecret),
    has_api_key: Boolean(apiKey),
    has_api_secret: Boolean(apiSecret),
    base_url: baseUrl,
    featured_symbols: FEATURED_SYMBOLS,
    supported_resolutions: Object.keys(RESOLUTION_SECONDS),
    auth_scheme: "HMAC-SHA256 (api-key + timestamp + signature headers)",
    backend_routes: [
      "/api/delta/status",
      "/api/delta/desk",
      "/api/delta/account",
      "/api/v1/delta/desk",
      "/api/v1/delta/account",
    ],
    timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

export async function getDeltaDeskData(opts: {
  symbol?: unknown;
  resolution?: unknown;
  limit?: unknown;
}): Promise<DeltaDeskPayload> {
  const symbol = validateSymbol(opts.symbol);
  const resolution = validateResolution(opts.resolution);
  const limit = validateLimit(opts.limit);
  const { apiKey, apiSecret, baseUrl } = getDeltaRuntimeConfig();

  const t0 = Date.now();
  const warnings: string[] = [];

  const [candlesRes, tickerRes, orderbookRes, accountRes] =
    await Promise.allSettled([
      fetchDeltaCandles(baseUrl, symbol, resolution, limit),
      fetchDeltaTicker(baseUrl, symbol),
      fetchDeltaOrderbook(baseUrl, symbol),
      apiKey && apiSecret ? fetchDeltaAccount() : Promise.resolve(null),
    ]);

  const candles =
    candlesRes.status === "fulfilled" ? candlesRes.value : ([] as DeltaCandle[]);
  if (candlesRes.status === "rejected") {
    warnings.push(
      candlesRes.reason instanceof Error
        ? candlesRes.reason.message
        : String(candlesRes.reason)
    );
  } else if (!candles.length) {
    warnings.push(`Delta Exchange returned 0 candles for ${symbol} (${resolution}).`);
  }

  const ticker = tickerRes.status === "fulfilled" ? tickerRes.value : null;
  if (tickerRes.status === "rejected") {
    warnings.push(
      tickerRes.reason instanceof Error
        ? tickerRes.reason.message
        : String(tickerRes.reason)
    );
  }

  const orderbook =
    orderbookRes.status === "fulfilled" ? orderbookRes.value : null;
  if (orderbookRes.status === "rejected") {
    warnings.push(
      orderbookRes.reason instanceof Error
        ? orderbookRes.reason.message
        : String(orderbookRes.reason)
    );
  }

  let accountSummary: DeltaDeskPayload["account"];
  if (accountRes.status === "fulfilled" && accountRes.value) {
    const acc = accountRes.value;
    accountSummary = {
      configured: acc.configured,
      authenticated: acc.authenticated,
      status: acc.status,
      message: acc.message,
      balances_count: acc.balances.length,
      positions_count: acc.positions.length,
      open_orders_count: acc.open_orders.length,
    };
  } else {
    accountSummary = {
      configured: Boolean(apiKey && apiSecret),
      authenticated: false,
      status: apiKey && apiSecret ? "upstream_error" : "unconfigured",
      message:
        apiKey && apiSecret
          ? "Signed account query failed."
          : "Public market feed is live. Add DELTA_API_KEY and DELTA_API_SECRET in Settings > Secrets to load balances, positions, and open orders.",
      balances_count: 0,
      positions_count: 0,
      open_orders_count: 0,
    };
  }

  const analysis = analyzeChartPatterns(candles);
  const latencyMs = Date.now() - t0;
  const sourceStatus: DeltaDeskPayload["source_status"] =
    candles.length > 0 && ticker
      ? "live"
      : candles.length > 0 || ticker
      ? "partial"
      : "error";

  return {
    symbol,
    resolution,
    limit,
    base_url: baseUrl,
    fetched_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    latency_ms: latencyMs,
    source_status: sourceStatus,
    ticker,
    orderbook,
    candles,
    analysis,
    account: accountSummary,
    pipeline: {
      stages: [
        {
          id: "exchange",
          stage: "1. Delta Exchange v2 Feed",
          location: `${baseUrl}/v2/history/candles & /tickers/${symbol}`,
          responsibility:
            "Streams live OHLCV bars, mark/spot price, funding rate, open interest, and L2 top-of-book depth.",
          status: sourceStatus === "error" ? "error" : "live",
          metric: `${candles.length} candles · ${latencyMs} ms`,
        },
        {
          id: "backend",
          stage: "2. Backend Proxy & Signer",
          location: "src/delta.ts → GET /api/delta/desk & /api/delta/account",
          responsibility:
            "Validates symbols/timeframes, signs private requests with HMAC-SHA256 using server-side env secrets, and never exposes keys to the browser.",
          status: accountSummary.authenticated
            ? "live"
            : accountSummary.configured
            ? "error"
            : "ready",
          metric: accountSummary.authenticated
            ? "Signed auth active"
            : "Public stream active (keys in Secrets)",
        },
        {
          id: "pattern_engine",
          stage: "3. Pattern & Regime Engine",
          location: "analyzeChartPatterns() in src/delta.ts",
          responsibility:
            "Computes EMA(9/20/50), Bollinger Bands, RSI(14), ATR(14), S/R pivots, and detects candlestick/breakout/squeeze patterns.",
          status: candles.length >= 20 ? "live" : "standby",
          metric: `${analysis.patterns.length} active patterns · ${analysis.market_regime.label}`,
        },
        {
          id: "frontend_desk",
          stage: "4. Delta Chart Pattern Desk UI",
          location: "#delta-desk · Candlestick Canvas + Orderbook + Account Desk",
          responsibility:
            "Renders interactive OHLC candles with pattern pins, technical overlays, live orderbook spread, and signed wallet/positions view.",
          status: sourceStatus === "error" ? "error" : "live",
          metric: ticker
            ? `${symbol} @ ${ticker.close.toLocaleString("en-US")}`
            : `${symbol} awaiting tick`,
        },
      ],
    },
    warnings,
  };
}
