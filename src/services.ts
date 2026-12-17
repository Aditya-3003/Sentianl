import crypto from "node:crypto";

export const ZONE_NORMAL = "NORMAL";
export const ZONE_THROTTLE = "THROTTLE";
export const ZONE_PAUSE = "PAUSE";
export const ZONE_COLLECTING = "COLLECTING";

export const ACTION_ALLOW = "ALLOW";
export const ACTION_TRIM = "TRIM";
export const ACTION_BLOCK = "BLOCK";

export function roundNum(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussFromRng(rng: () => number): number {
  let u1 = rng();
  while (u1 <= 0) u1 = rng();
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

export interface BootstrapResult {
  n_resamples: number;
  horizon_days: number;
  observation_count: number;
  seed: number;
  dd_sorted: number[];
  total_sorted: number[];
}

export interface PassportMetrics {
  probability_dd_breach: number;
  median_equity_inr: number;
  worst_drawdown_pct: number;
  verdict: string;
  safe_lots: number;
  stop_level_inr: number;
  observation_count: number;
  statistical_warning: string | null;
  seed: number;
  n_resamples: number;
  horizon_days: number;
}

export function bootstrapDrawdowns(
  returnsPct: readonly number[],
  opts: { nResamples: number; horizonDays: number; seed: number }
): BootstrapResult {
  if (!returnsPct.length) {
    throw new Error("cannot bootstrap an empty return series");
  }
  if (opts.nResamples <= 0) {
    throw new Error("n_resamples must be positive");
  }
  if (opts.horizonDays <= 0) {
    throw new Error("horizon_days must be positive");
  }

  const pool = returnsPct.map((r) => Number(r));
  const n = pool.length;
  const rng = createSeededRng(opts.seed);

  const drawdowns: number[] = [];
  const totals: number[] = [];

  for (let i = 0; i < opts.nResamples; i++) {
    let equity = 1.0;
    let peak = 1.0;
    let worst = 0.0;
    for (let d = 0; d < opts.horizonDays; d++) {
      const idx = Math.min(n - 1, Math.floor(rng() * n));
      equity *= 1.0 + pool[idx] / 100.0;
      if (equity <= 0.0) {
        equity = 0.0;
        worst = 1.0;
        break;
      }
      if (equity > peak) peak = equity;
      const current = (peak - equity) / peak;
      if (current > worst) worst = current;
    }
    drawdowns.push(worst);
    totals.push(equity - 1.0);
  }

  drawdowns.sort((a, b) => a - b);
  totals.sort((a, b) => a - b);

  return {
    n_resamples: opts.nResamples,
    horizon_days: opts.horizonDays,
    observation_count: n,
    seed: opts.seed,
    dd_sorted: drawdowns,
    total_sorted: totals,
  };
}

function bisectLeft(arr: readonly number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function probabilityOfDrawdown(
  result: BootstrapResult,
  opts: { lots: number; limit?: number }
): number {
  const limit = opts.limit ?? 0.25;
  if (opts.lots <= 0) return 0.0;
  if (limit <= 0) throw new Error("limit must be positive");
  const threshold = limit / opts.lots;
  const total = result.n_resamples;
  return (total - bisectLeft(result.dd_sorted, threshold)) / total;
}

export function medianTotalReturn(result: BootstrapResult): number {
  return result.total_sorted[Math.floor(result.total_sorted.length / 2)];
}

export function verdictFor(
  probability: number,
  opts: { strongFitMax: number; mismatchMin: number }
): string {
  if (probability < opts.strongFitMax) return "Strong fit";
  if (probability < opts.mismatchMin) return "Oversized: cut lots";
  return "Mismatch: do not subscribe";
}

export function safeLotsFor(
  result: BootstrapResult,
  opts: { targetProbability: number; limit: number; maxLots: number }
): number {
  let best = 0;
  for (let lots = 1; lots <= opts.maxLots; lots++) {
    if (probabilityOfDrawdown(result, { lots, limit: opts.limit }) <= opts.targetProbability) {
      best = lots;
    } else {
      break;
    }
  }
  return best;
}

export function evaluatePassport(
  returnsPct: readonly number[],
  opts: {
    allocatedCapitalInr: number;
    lots: number;
    nResamples: number;
    horizonDays: number;
    ddLimit: number;
    strongFitMax: number;
    mismatchMin: number;
    maxSafeLots: number;
    minObservations: number;
    seed?: number | null;
  }
): { metrics: PassportMetrics; result: BootstrapResult } {
  if (opts.allocatedCapitalInr <= 0) throw new Error("allocated capital must be positive");
  if (opts.lots <= 0) throw new Error("lots must be positive");

  const resolvedSeed =
    opts.seed != null ? opts.seed : crypto.randomInt(0, 2 ** 31);

  const result = bootstrapDrawdowns(returnsPct, {
    nResamples: opts.nResamples,
    horizonDays: opts.horizonDays,
    seed: resolvedSeed,
  });

  const probability = probabilityOfDrawdown(result, {
    lots: opts.lots,
    limit: opts.ddLimit,
  });
  const medianEquity =
    opts.allocatedCapitalInr * (1.0 + opts.lots * medianTotalReturn(result));
  const worstDd = Math.min(result.dd_sorted[result.dd_sorted.length - 1] * opts.lots, 1.0);

  let warning: string | null = null;
  if (result.observation_count < opts.minObservations) {
    warning =
      `Verdict rests on ${result.observation_count} observations; at least ` +
      `${opts.minObservations} are needed for a reliable drawdown estimate. ` +
      "Treat this as indicative, not as a sizing recommendation.";
  }

  const metrics: PassportMetrics = {
    probability_dd_breach: roundNum(probability, 4),
    median_equity_inr: roundNum(medianEquity, 2),
    worst_drawdown_pct: roundNum(-worstDd * 100.0, 4),
    verdict: verdictFor(probability, {
      strongFitMax: opts.strongFitMax,
      mismatchMin: opts.mismatchMin,
    }),
    safe_lots: safeLotsFor(result, {
      targetProbability: opts.strongFitMax,
      limit: opts.ddLimit,
      maxLots: opts.maxSafeLots,
    }),
    stop_level_inr: roundNum(opts.allocatedCapitalInr * (1.0 - opts.ddLimit), 2),
    observation_count: result.observation_count,
    statistical_warning: warning,
    seed: resolvedSeed,
    n_resamples: opts.nResamples,
    horizon_days: opts.horizonDays,
  };

  return { metrics, result };
}

export interface DriftResult {
  z: number;
  display_score: number;
  zone: string;
  window_complete: boolean;
  window_trades: number;
  observed_trades: number;
  shortfall_pct: number;
  expected_total_pct: number;
  realised_total_pct: number;
  noise_sd: number;
}

export function computeDrift(
  realisedPct: readonly number[],
  opts: {
    expectedPctPerTrade: number;
    noiseSd: number;
    window?: number;
    throttleZ?: number;
    pauseZ?: number;
  }
): DriftResult {
  const window = opts.window ?? 20;
  const throttleZ = opts.throttleZ ?? 1.8;
  const pauseZ = opts.pauseZ ?? 2.8;

  if (window <= 0) throw new Error("window must be positive");
  if (!realisedPct.length) {
    return {
      z: 0.0,
      display_score: 0.0,
      zone: ZONE_COLLECTING,
      window_complete: false,
      window_trades: window,
      observed_trades: 0,
      shortfall_pct: 0.0,
      expected_total_pct: 0.0,
      realised_total_pct: 0.0,
      noise_sd: opts.noiseSd,
    };
  }

  const recent = realisedPct.slice(-window).map((r) => Number(r));
  const realisedTotal = recent.reduce((acc, v) => acc + v, 0);
  const expectedTotal = opts.expectedPctPerTrade * window;
  const shortfall = expectedTotal - realisedTotal;

  if (recent.length < window) {
    return {
      z: 0.0,
      display_score: 0.0,
      zone: ZONE_COLLECTING,
      window_complete: false,
      window_trades: window,
      observed_trades: recent.length,
      shortfall_pct: shortfall,
      expected_total_pct: expectedTotal,
      realised_total_pct: realisedTotal,
      noise_sd: opts.noiseSd,
    };
  }

  const denominator = opts.noiseSd * Math.sqrt(window);
  const z = denominator > 0 ? shortfall / denominator : 0.0;

  let zone = ZONE_NORMAL;
  if (z >= pauseZ) zone = ZONE_PAUSE;
  else if (z >= throttleZ) zone = ZONE_THROTTLE;

  return {
    z,
    display_score: Math.max(z, 0.0),
    zone,
    window_complete: true,
    window_trades: window,
    observed_trades: recent.length,
    shortfall_pct: shortfall,
    expected_total_pct: expectedTotal,
    realised_total_pct: realisedTotal,
    noise_sd: opts.noiseSd,
  };
}

export function stdev(values: readonly number[]): number {
  if (values.length < 2) return 0.0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance =
    values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

export function zoneToBotStatus(zone: string): string {
  switch (zone) {
    case ZONE_NORMAL:
    case ZONE_COLLECTING:
      return "RUNNING";
    case ZONE_THROTTLE:
      return "THROTTLED";
    case ZONE_PAUSE:
      return "PAUSED";
    default:
      return "RUNNING";
  }
}

export function multiplierForZone(zone: string): number {
  if (zone === ZONE_PAUSE) return 0.0;
  if (zone === ZONE_THROTTLE) return 0.5;
  return 1.0;
}

export function guardTransition(
  currentStatus: string,
  newZone: string
): [string, number | null, string | null] {
  if (currentStatus === "PAUSED" || currentStatus === "STOPPED") {
    return [currentStatus, null, null];
  }
  const targetStatus = zoneToBotStatus(newZone);
  if (targetStatus === currentStatus) {
    return [currentStatus, null, null];
  }
  if (targetStatus === "PAUSED") {
    return ["PAUSED", multiplierForZone(ZONE_PAUSE), "PAUSE"];
  }
  if (targetStatus === "THROTTLED") {
    return ["THROTTLED", multiplierForZone(ZONE_THROTTLE), "THROTTLE"];
  }
  if (currentStatus === "THROTTLED" && targetStatus === "RUNNING") {
    return ["RUNNING", multiplierForZone(ZONE_NORMAL), null];
  }
  return [currentStatus, null, null];
}

export interface CapDecision {
  action: string;
  requested_lots: number;
  max_lots: number;
  effective_lots: number;
  reason: string;
}

export function precheckLots(opts: {
  requestedLots: number;
  maxLots: number;
  allowTrim?: boolean;
}): CapDecision {
  const allowTrim = opts.allowTrim ?? true;
  if (opts.requestedLots < 0) throw new Error("requested_lots cannot be negative");
  if (opts.maxLots < 0) throw new Error("max_lots cannot be negative");

  if (opts.requestedLots === 0) {
    return {
      action: ACTION_ALLOW,
      requested_lots: 0,
      max_lots: opts.maxLots,
      effective_lots: 0,
      reason: "No size requested.",
    };
  }
  if (opts.requestedLots <= opts.maxLots) {
    return {
      action: ACTION_ALLOW,
      requested_lots: opts.requestedLots,
      max_lots: opts.maxLots,
      effective_lots: opts.requestedLots,
      reason: `Within the Passport ceiling of ${opts.maxLots} lots.`,
    };
  }
  if (allowTrim) {
    return {
      action: ACTION_TRIM,
      requested_lots: opts.requestedLots,
      max_lots: opts.maxLots,
      effective_lots: opts.maxLots,
      reason: `Trimmed from ${opts.requestedLots} to ${opts.maxLots} lots, the ceiling this Passport allows.`,
    };
  }
  return {
    action: ACTION_BLOCK,
    requested_lots: opts.requestedLots,
    max_lots: opts.maxLots,
    effective_lots: 0,
    reason: `Blocked: ${opts.requestedLots} lots exceeds the Passport ceiling of ${opts.maxLots} lots.`,
  };
}

export interface IncidentFacts {
  strategy_name: string;
  bot_id: string;
  trigger_type: string;
  score: number;
  window_trades: number;
  before_multiplier: number;
  after_multiplier: number;
  opened_at: Date;
}

function formatDateTimeMinute(d: Date): string {
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export function narrateIncident(facts: IncidentFacts): string {
  const when = formatDateTimeMinute(facts.opened_at);
  const score = facts.score.toFixed(1);

  let action: string;
  let consequence: string;
  let nextStep: string;

  if (facts.trigger_type === "PAUSE") {
    action =
      `Sentinel paused ${facts.bot_id} after its drift score reached ${score} ` +
      `across the last ${facts.window_trades} trades.`;
    consequence =
      `Position size went from ${facts.before_multiplier.toFixed(1)}x to ` +
      `${facts.after_multiplier.toFixed(1)}x, so the bot is no longer placing trades.`;
    nextStep = "Review the strategy before restarting it at a smaller size.";
  } else if (facts.trigger_type === "THROTTLE") {
    action =
      `Sentinel cut ${facts.bot_id} to half size at ${when} after its drift score ` +
      `reached ${score} across the last ${facts.window_trades} trades.`;
    consequence =
      `Position size went from ${facts.before_multiplier.toFixed(1)}x to ` +
      `${facts.after_multiplier.toFixed(1)}x; the bot keeps trading, at reduced exposure.`;
    nextStep = "If the score falls back to normal, size returns to the Passport ceiling.";
  } else {
    action = `${facts.strategy_name} recorded a ${facts.trigger_type.toLowerCase()} event at ${when}.`;
    consequence = `The drift score at the time was ${score} over the last ${facts.window_trades} trades.`;
    nextStep = "No automatic size change was made.";
  }

  return [
    `This is about ${facts.strategy_name}.`,
    action,
    consequence,
    "Nothing was invented here: these are the numbers the guard recorded.",
    nextStep,
  ].join(" ");
}

export interface HistoricalStats {
  observation_count: number;
  total_return_pct: number;
  max_drawdown_pct: number;
  worst_day_pct: number;
  best_day_pct: number;
  positive_days: number;
  negative_days: number;
}

export function historicalStats(returnsPct: readonly number[]): HistoricalStats {
  if (!returnsPct.length) throw new Error("cannot summarise an empty series");

  let equity = 1.0;
  let peak = 1.0;
  let worstDd = 0.0;

  for (const r of returnsPct) {
    equity *= 1.0 + Number(r) / 100.0;
    if (equity <= 0) {
      equity = 0.0;
      worstDd = 1.0;
      break;
    }
    peak = Math.max(peak, equity);
    worstDd = Math.max(worstDd, (peak - equity) / peak);
  }

  const values = returnsPct.map((r) => Number(r));
  return {
    observation_count: values.length,
    total_return_pct: roundNum((equity - 1.0) * 100.0, 4),
    max_drawdown_pct: roundNum(-worstDd * 100.0, 4),
    worst_day_pct: roundNum(Math.min(...values), 4),
    best_day_pct: roundNum(Math.max(...values), 4),
    positive_days: values.filter((v) => v > 0).length,
    negative_days: values.filter((v) => v < 0).length,
  };
}

export interface DataQuality {
  sufficient: boolean;
  observation_count: number;
  min_observations: number;
  reasons: string[];
}

export function assessHistory(
  returnsPct: readonly number[],
  opts: { minObservations: number; minDistinctValues?: number }
): DataQuality {
  const minDistinct = opts.minDistinctValues ?? 3;
  const values = returnsPct.map((r) => Number(r));
  const reasons: string[] = [];

  if (values.length < opts.minObservations) {
    reasons.push(
      `Only ${values.length} historical observations; at least ${opts.minObservations} are required ` +
        "before a simulated drawdown distribution is meaningful."
    );
  }
  const distinctCount = new Set(values).size;
  if (distinctCount < minDistinct) {
    reasons.push(
      `Only ${distinctCount} distinct daily returns in the series; there is too little ` +
        "variation to resample."
    );
  }
  if (values.length > 0 && values.every((v) => Math.abs(v) < 1e-9)) {
    reasons.push(
      "The return series is flat (every day is zero), so no drawdown can be estimated."
    );
  }

  return {
    sufficient: reasons.length === 0,
    observation_count: values.length,
    min_observations: opts.minObservations,
    reasons,
  };
}

export interface OutcomePercentiles {
  p5_inr: number;
  p50_inr: number;
  p95_inr: number;
  p5_return_pct: number;
  p50_return_pct: number;
  p95_return_pct: number;
}

export function outcomePercentiles(
  result: BootstrapResult,
  opts: { allocatedCapitalInr: number; lots: number }
): OutcomePercentiles {
  const totals = result.total_sorted;
  const n = totals.length;
  const pick = (q: number): number => {
    const idx = Math.min(n - 1, Math.max(0, Math.round(q * (n - 1))));
    return totals[idx];
  };

  const p5Ret = pick(0.05) * opts.lots;
  const p50Ret = pick(0.5) * opts.lots;
  const p95Ret = pick(0.95) * opts.lots;

  return {
    p5_inr: roundNum(opts.allocatedCapitalInr * (1.0 + p5Ret), 2),
    p50_inr: roundNum(opts.allocatedCapitalInr * (1.0 + p50Ret), 2),
    p95_inr: roundNum(opts.allocatedCapitalInr * (1.0 + p95Ret), 2),
    p5_return_pct: roundNum(p5Ret * 100.0, 4),
    p50_return_pct: roundNum(p50Ret * 100.0, 4),
    p95_return_pct: roundNum(p95Ret * 100.0, 4),
  };
}

export function returnPctFromEquity(opts: {
  equityInr: number;
  allocatedCapitalInr: number;
}): number | null {
  if (opts.allocatedCapitalInr <= 0) return null;
  return roundNum(((opts.equityInr / opts.allocatedCapitalInr) - 1.0) * 100.0, 4);
}

export interface HistoricalObservation {
  trade_date: string;
  daily_pnl_pct: number;
}

export interface HistoricalSeriesPoint {
  trade_date: string;
  daily_pnl_pct: number;
  strategy_equity: number;
  scaled_equity_inr: number;
  peak_equity_inr: number;
  strategy_drawdown_pct: number;
  scaled_drawdown_pct: number;
}

export interface FanBandPoint {
  step: number;
  p5_inr: number;
  p25_inr: number;
  p50_inr: number;
  p75_inr: number;
  p95_inr: number;
  dd_p50_pct: number;
  dd_p95_pct: number;
}

export interface HistogramBin {
  bin_start: number;
  bin_end: number;
  count: number;
  share: number;
}

export interface PassportChartData {
  fan_series: FanBandPoint[];
  sample_paths: number[][];
  ending_equity_bins: HistogramBin[];
  drawdown_bins: HistogramBin[];
}

export function validateHistoryRows(
  observations: readonly HistoricalObservation[],
  opts: { minObservations: number; minDistinctValues?: number }
): DataQuality {
  const reasons: string[] = [];
  if (!observations.length) {
    return {
      sufficient: false,
      observation_count: 0,
      min_observations: opts.minObservations,
      reasons: ["No historical observations found in dbo.StrategyReturns."],
    };
  }

  const seenDates = new Set<string>();
  let duplicates = 0;
  let outOfOrder = false;
  let prevDate: string | null = null;
  let missingDates = 0;

  for (const obs of observations) {
    if (!obs.trade_date) {
      missingDates++;
      continue;
    }
    if (seenDates.has(obs.trade_date)) duplicates++;
    seenDates.add(obs.trade_date);
    if (prevDate !== null && obs.trade_date < prevDate) outOfOrder = true;
    prevDate = obs.trade_date;
  }

  if (missingDates) reasons.push("One or more observations are missing a TradeDate.");
  if (duplicates) {
    reasons.push(`Found ${duplicates} duplicate TradeDate observation(s) in dbo.StrategyReturns.`);
  }
  if (outOfOrder) {
    reasons.push("Historical observations are not ordered chronologically by TradeDate.");
  }

  const returns: number[] = [];
  let nonFinite = 0;
  for (const obs of observations) {
    const val = Number(obs.daily_pnl_pct);
    if (!Number.isFinite(val)) nonFinite++;
    else returns.push(val);
  }
  if (nonFinite) {
    reasons.push(`Found ${nonFinite} non-finite DailyPnLPct value(s).`);
  }

  const base = assessHistory(returns, {
    minObservations: opts.minObservations,
    minDistinctValues: opts.minDistinctValues,
  });
  reasons.push(...base.reasons);

  return {
    sufficient: reasons.length === 0,
    observation_count: observations.length,
    min_observations: opts.minObservations,
    reasons,
  };
}

export function buildHistoricalSeries(
  observations: readonly HistoricalObservation[],
  opts: { allocatedCapitalInr: number; lots: number }
): HistoricalSeriesPoint[] {
  if (!observations.length) return [];

  let stratEq = 100.0;
  let stratPeak = 100.0;
  let scaledPeak = Math.max(0.0, opts.allocatedCapitalInr);
  const points: HistoricalSeriesPoint[] = [];

  for (const obs of observations) {
    const r = Number(obs.daily_pnl_pct);
    stratEq = Math.max(0.0, stratEq * (1.0 + r / 100.0));
    stratPeak = Math.max(stratPeak, stratEq);
    const stratDd =
      stratPeak > 0 ? -((stratPeak - stratEq) / stratPeak * 100.0) : -100.0;

    const cumRet = stratEq / 100.0 - 1.0;
    const scaledEq = Math.max(0.0, opts.allocatedCapitalInr * (1.0 + opts.lots * cumRet));
    scaledPeak = Math.max(scaledPeak, scaledEq);
    const scaledDd =
      scaledPeak > 0 ? -((scaledPeak - scaledEq) / scaledPeak * 100.0) : -100.0;

    points.push({
      trade_date: obs.trade_date,
      daily_pnl_pct: roundNum(r, 4),
      strategy_equity: roundNum(stratEq, 4),
      scaled_equity_inr: roundNum(scaledEq, 2),
      peak_equity_inr: roundNum(scaledPeak, 2),
      strategy_drawdown_pct: roundNum(stratDd, 4),
      scaled_drawdown_pct: roundNum(scaledDd, 4),
    });
  }

  return points;
}

function nearestQuantile(sortedVals: readonly number[], q: number): number {
  const n = sortedVals.length;
  const idx = Math.min(n - 1, Math.max(0, Math.round(q * (n - 1))));
  return sortedVals[idx];
}

function buildHistogram(values: readonly number[], bins: number): HistogramBin[] {
  if (!values.length) return [];
  const lo = Math.min(...values);
  let hi = Math.max(...values);
  if (hi <= lo) hi = lo + 1.0;
  const width = (hi - lo) / bins;
  const counts = new Array<number>(bins).fill(0);
  for (const v of values) {
    const pos = Math.floor((v - lo) / width);
    const idx = Math.min(bins - 1, Math.max(0, pos));
    counts[idx]++;
  }
  const total = values.length;
  const out: HistogramBin[] = [];
  for (let i = 0; i < bins; i++) {
    out.push({
      bin_start: roundNum(lo + i * width, 2),
      bin_end: roundNum(lo + (i + 1) * width, 2),
      count: counts[i],
      share: roundNum(counts[i] / total, 4),
    });
  }
  return out;
}

export function simulatePassportDetails(
  returnsPct: readonly number[],
  opts: {
    allocatedCapitalInr: number;
    lots: number;
    nResamples: number;
    horizonDays: number;
    seed: number;
    maxCheckpoints?: number;
    eqBins?: number;
    ddBins?: number;
  }
): PassportChartData {
  if (!returnsPct.length) throw new Error("cannot simulate an empty return series");

  const maxCheckpoints = opts.maxCheckpoints ?? 61;
  const eqBins = opts.eqBins ?? 20;
  const ddBins = opts.ddBins ?? 16;
  const pool = returnsPct.map((r) => Number(r));
  const n = pool.length;
  const rng = createSeededRng(opts.seed);

  let checkpoints: number[];
  if (opts.horizonDays <= maxCheckpoints - 1) {
    checkpoints = Array.from({ length: opts.horizonDays + 1 }, (_, i) => i);
  } else {
    const stride = Math.max(1, Math.ceil(opts.horizonDays / (maxCheckpoints - 1)));
    checkpoints = [];
    for (let d = 0; d < opts.horizonDays; d += stride) checkpoints.push(d);
    if (checkpoints[checkpoints.length - 1] !== opts.horizonDays) {
      checkpoints.push(opts.horizonDays);
    }
  }

  const checkpointSet = new Set(checkpoints);
  const eqAtStep = new Map<number, number[]>();
  const ddAtStep = new Map<number, number[]>();
  for (const s of checkpoints) {
    eqAtStep.set(s, []);
    ddAtStep.set(s, []);
  }

  const capturedPaths: number[][] = [];
  const endingEquities: number[] = [];
  const worstDdsPct: number[] = [];

  for (let i = 0; i < opts.nResamples; i++) {
    let equity = 1.0;
    let peak = 1.0;
    let worst = 0.0;
    const pathPoints: number[] = [];

    if (checkpointSet.has(0)) {
      eqAtStep.get(0)!.push(opts.allocatedCapitalInr);
      ddAtStep.get(0)!.push(0.0);
      pathPoints.push(roundNum(opts.allocatedCapitalInr, 2));
    }

    for (let day = 1; day <= opts.horizonDays; day++) {
      if (equity > 0.0) {
        const idx = Math.min(n - 1, Math.floor(rng() * n));
        equity *= 1.0 + pool[idx] / 100.0;
        if (equity <= 0.0) {
          equity = 0.0;
          worst = 1.0;
        } else {
          if (equity > peak) peak = equity;
          const current = (peak - equity) / peak;
          if (current > worst) worst = current;
        }
      }

      if (checkpointSet.has(day)) {
        const scaledEq = Math.max(0.0, opts.allocatedCapitalInr * (1.0 + opts.lots * (equity - 1.0)));
        const scaledDd = Math.min(worst * opts.lots, 1.0) * 100.0;
        eqAtStep.get(day)!.push(scaledEq);
        ddAtStep.get(day)!.push(scaledDd);
        pathPoints.push(roundNum(scaledEq, 2));
      }
    }

    capturedPaths.push(pathPoints);
    endingEquities.push(
      Math.max(0.0, opts.allocatedCapitalInr * (1.0 + opts.lots * (equity - 1.0)))
    );
    worstDdsPct.push(-roundNum(Math.min(worst * opts.lots, 1.0) * 100.0, 2));
  }

  const fan: FanBandPoint[] = [];
  for (const step of checkpoints) {
    const eqs = [...eqAtStep.get(step)!].sort((a, b) => a - b);
    const dds = [...ddAtStep.get(step)!].sort((a, b) => a - b);
    fan.push({
      step,
      p5_inr: roundNum(nearestQuantile(eqs, 0.05), 2),
      p25_inr: roundNum(nearestQuantile(eqs, 0.25), 2),
      p50_inr: roundNum(nearestQuantile(eqs, 0.5), 2),
      p75_inr: roundNum(nearestQuantile(eqs, 0.75), 2),
      p95_inr: roundNum(nearestQuantile(eqs, 0.95), 2),
      dd_p50_pct: -roundNum(nearestQuantile(dds, 0.5), 2),
      dd_p95_pct: -roundNum(nearestQuantile(dds, 0.95), 2),
    });
  }

  const rankedIndices = Array.from({ length: opts.nResamples }, (_, idx) => idx).sort(
    (a, b) => endingEquities[a] - endingEquities[b]
  );
  const sampleQs = [0.05, 0.25, 0.5, 0.75, 0.95];
  const samplePaths = sampleQs.map((q) => {
    const rankPos = Math.min(
      opts.nResamples - 1,
      Math.max(0, Math.round(q * (opts.nResamples - 1)))
    );
    return capturedPaths[rankedIndices[rankPos]];
  });

  return {
    fan_series: fan,
    sample_paths: samplePaths,
    ending_equity_bins: buildHistogram(endingEquities, eqBins),
    drawdown_bins: buildHistogram(worstDdsPct, ddBins),
  };
}

export interface InteractivePassportPath {
  values: number[];
  max_drawdown: number;
}

export interface InteractivePassportResult {
  seed: number;
  paths: InteractivePassportPath[];
  chance_drawdown_25: number;
  median_equity: number;
  worst_drawdown: number;
  verdict: string;
  safe_lots: number;
  stop_level_inr: number;
}

export function simulateInteractivePassport(
  returnsPct: readonly number[],
  opts: {
    capital: number;
    lots: number;
    paths: number;
    days: number;
    ddLimit: number;
    strongFitMax: number;
    mismatchMin: number;
    maxSafeLots: number;
    seed?: number | null;
  }
): InteractivePassportResult {
  if (!returnsPct.length) {
    throw new Error("cannot simulate an empty return series");
  }
  const seed = opts.seed != null ? opts.seed : crypto.randomInt(1, 2 ** 31);
  const rng = createSeededRng(seed);

  const positivePool = returnsPct.filter((r) => r >= 0);
  const negativePool = returnsPct.filter((r) => r < 0);
  const calmPool = positivePool.length ? positivePool : returnsPct;
  const gapPool = negativePool.length ? negativePool : returnsPct;

  // One lot represents ₹1,00,000 of notional exposure; leverage scales risk relative to trader capital.
  const leverage = (opts.lots * 100_000) / opts.capital;
  const simulatedPaths: InteractivePassportPath[] = [];
  const endings: number[] = [];
  let ddBreaches = 0;
  let worstOverall = 0;

  for (let p = 0; p < opts.paths; p++) {
    let equity = opts.capital;
    let peak = opts.capital;
    let maxDd = 0;
    const values: number[] = [roundNum(equity, 2)];

    for (let d = 0; d < opts.days; d++) {
      let basePct: number;
      if (rng() < 0.06) {
        const idx = Math.min(gapPool.length - 1, Math.floor(rng() * gapPool.length));
        basePct = gapPool[idx] * 0.85 + 0.25 * gaussFromRng(rng);
      } else {
        const idx = Math.min(calmPool.length - 1, Math.floor(rng() * calmPool.length));
        basePct = calmPool[idx] * 0.34 + 0.35 * gaussFromRng(rng);
      }
      const scaledReturn = (basePct / 100.0) * leverage;
      equity = Math.max(0, equity * (1 + scaledReturn));
      if (equity > peak) peak = equity;
      const dd = peak > 0 ? Math.min(1, (peak - equity) / peak) : 1;
      if (dd > maxDd) maxDd = dd;
      values.push(roundNum(equity, 2));
    }

    if (maxDd > opts.ddLimit) ddBreaches++;
    if (maxDd > worstOverall) worstOverall = maxDd;
    endings.push(equity);
    simulatedPaths.push({
      values,
      max_drawdown: roundNum(maxDd, 4),
    });
  }

  const sortedEndings = [...endings].sort((a, b) => a - b);
  const medianEquity = sortedEndings[Math.floor(sortedEndings.length / 2)];
  const chanceDd25 = roundNum(ddBreaches / opts.paths, 4);
  const verdict = verdictFor(chanceDd25, {
    strongFitMax: opts.strongFitMax,
    mismatchMin: opts.mismatchMin,
  });

  const targetProb = opts.strongFitMax;
  const maxSafeByCapital = Math.max(
    1,
    Math.min(opts.maxSafeLots, Math.floor(opts.capital / 100_000) || 1)
  );
  const safeLots =
    chanceDd25 <= targetProb ? Math.max(1, opts.lots) : maxSafeByCapital;

  return {
    seed,
    paths: simulatedPaths,
    chance_drawdown_25: chanceDd25,
    median_equity: roundNum(medianEquity, 2),
    worst_drawdown: roundNum(worstOverall, 4),
    verdict,
    safe_lots: safeLots,
    stop_level_inr: roundNum(opts.capital * (1 - opts.ddLimit), 2),
  };
}

