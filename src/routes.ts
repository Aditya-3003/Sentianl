import { Router } from "express";
import type { Request, Response } from "express";
import {
  getDeltaRuntimeConfig,
  getGeminiRuntimeConfig,
  getSettings,
  getVoiceRuntimeConfig,
} from "./config.ts";
import * as delta from "./delta.ts";
import * as robot from "./robot.ts";
import * as services from "./services.ts";
import { store } from "./store.ts";
import type { BotInstance, Incident, StrategyReturn } from "./store.ts";
import * as tts from "./tts.ts";

export const VERSION = "0.2.0";
const STATUS_OK = "ok";
const STATUS_INSUFFICIENT = "insufficient_data";

function utcNow(): Date {
  return new Date();
}

function utcNowIso(): string {
  return utcNow().toISOString().replace(/\.\d{3}Z$/, "");
}

function botOut(bot: BotInstance) {
  return {
    bot_id: bot.bot_id,
    user_id: bot.user_id,
    strategy_id: bot.strategy_id,
    status: bot.status,
    current_lot_multiplier: bot.current_lot_multiplier,
    max_lots: bot.max_lots,
    started_at: bot.started_at,
    paused_at: bot.paused_at,
    paused_reason: bot.paused_reason,
    last_scored_at: bot.last_scored_at,
  };
}

function incidentOut(incident: Incident) {
  const bot = store.getBot(incident.bot_id);
  return {
    incident_id: incident.incident_id,
    bot_id: incident.bot_id,
    strategy_id: bot ? bot.strategy_id : null,
    passport_id: incident.passport_id,
    opened_at: incident.opened_at,
    trigger_type: incident.trigger_type,
    score_at_trigger: incident.score_at_trigger,
    action_taken: incident.action_taken,
    window_trades: incident.window_trades,
    before_multiplier: incident.before_multiplier,
    after_multiplier: incident.after_multiplier,
    acknowledged_at: incident.acknowledged_at,
    resolved_at: incident.resolved_at,
  };
}

function historicalBlock(rows: readonly StrategyReturn[]) {
  const stats = services.historicalStats(rows.map((r) => r.daily_pnl_pct));
  return {
    source_table: "dbo.StrategyReturns",
    observation_count: stats.observation_count,
    first_date: rows[0].trade_date,
    last_date: rows[rows.length - 1].trade_date,
    total_return_pct: stats.total_return_pct,
    max_drawdown_pct: stats.max_drawdown_pct,
    worst_day_pct: stats.worst_day_pct,
    best_day_pct: stats.best_day_pct,
    positive_days: stats.positive_days,
    negative_days: stats.negative_days,
  };
}

function chartsOut(
  rows: readonly StrategyReturn[],
  opts: {
    allocatedCapitalInr: number;
    lots: number;
    simDetails?: services.PassportChartData | null;
  }
) {
  const obs = rows.map((r) => ({
    trade_date: r.trade_date,
    daily_pnl_pct: r.daily_pnl_pct,
  }));
  const historical_series = services.buildHistoricalSeries(obs, {
    allocatedCapitalInr: opts.allocatedCapitalInr,
    lots: opts.lots,
  });
  if (!opts.simDetails) {
    return { historical_series };
  }
  return {
    historical_series,
    fan_series: opts.simDetails.fan_series,
    sample_paths: opts.simDetails.sample_paths,
    ending_equity_bins: opts.simDetails.ending_equity_bins,
    drawdown_bins: opts.simDetails.drawdown_bins,
  };
}

function driftForBot(bot: BotInstance) {
  const settings = getSettings();
  const fills = store.recentFills(bot.bot_id, settings.guardWindowTrades);
  const realised = fills.map((f) => f.realised_pnl_pct);
  const expected = fills.map((f) => f.expected_pnl_pct);
  const expectedMu = expected.length
    ? expected.reduce((a, b) => a + b, 0) / expected.length
    : 0.0;
  const noise = services.stdev(realised);

  const result = services.computeDrift(realised, {
    expectedPctPerTrade: expectedMu,
    noiseSd: noise,
    window: settings.guardWindowTrades,
    throttleZ: settings.guardThrottleZ,
    pauseZ: settings.guardPauseZ,
  });

  const reasons: string[] = [];
  if (!result.window_complete) {
    reasons.push(
      `Collecting: ${result.observed_trades} of ${settings.guardWindowTrades} fills observed. ` +
        "No drift score is reported until the rolling window is full."
    );
  }
  if (result.window_complete && result.noise_sd <= 0) {
    reasons.push("Fill P&L has zero variance, so a z-score cannot be formed.");
  }

  const insufficient = !result.window_complete || result.noise_sd <= 0;

  return {
    status: insufficient ? STATUS_INSUFFICIENT : STATUS_OK,
    bot_id: bot.bot_id,
    strategy_id: bot.strategy_id,
    score: insufficient ? null : services.roundNum(result.display_score, 2),
    zone: insufficient ? null : result.zone,
    window_complete: result.window_complete,
    window_trades: settings.guardWindowTrades,
    observed_trades: result.observed_trades,
    noise_sd: services.roundNum(result.noise_sd, 4),
    shortfall_pct: services.roundNum(result.shortfall_pct, 4),
    expected_pct_per_trade: services.roundNum(expectedMu, 4),
    as_of: fills.length ? fills[fills.length - 1].filled_at : null,
    bot_state: botOut(bot),
    thresholds: {
      window_trades: settings.guardWindowTrades,
      throttle_z: settings.guardThrottleZ,
      pause_z: settings.guardPauseZ,
    },
    reasons,
  };
}

function parseIntParam(raw: string): number | null {
  if (!/^-?\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

export const apiRouter = Router();

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------
apiRouter.get("/health", (_req: Request, res: Response) => {
  res.json({
    status: STATUS_OK,
    api: "reachable",
    version: VERSION,
    timestamp: utcNowIso(),
    database: {
      connected: true,
      message: "In-memory RegimeLens store is active.",
    },
  });
});

// ---------------------------------------------------------------------------
// Strategies and recorded history
// ---------------------------------------------------------------------------
apiRouter.get("/strategies", (_req: Request, res: Response) => {
  res.json(store.listStrategies());
});

apiRouter.get("/strategies/:strategyId/performance", (req: Request, res: Response) => {
  const settings = getSettings();
  const strategyId = String(req.params.strategyId);
  const strategy = store.getStrategy(strategyId);
  if (!strategy) {
    res.status(404).json({ detail: `Unknown strategy '${strategyId}'` });
    return;
  }

  const rows = store.listReturns(strategyId);
  if (!rows.length) {
    res.status(404).json({
      detail: `Strategy '${strategyId}' has no recorded returns in dbo.StrategyReturns.`,
    });
    return;
  }

  const warnings: string[] = [];
  const quality = services.assessHistory(
    rows.map((r) => r.daily_pnl_pct),
    { minObservations: settings.passportMinObservations }
  );
  warnings.push(...quality.reasons);

  const seriesMinDd = Math.min(...rows.map((r) => r.drawdown_pct));
  const declaredDd = strategy.max_drawdown_pct;
  if (Math.abs(declaredDd - seriesMinDd) > 0.5) {
    warnings.push(
      `Data conflict: Strategies.MaxDrawdownPct is ${declaredDd.toFixed(2)} but the recorded series ` +
        `bottoms at ${seriesMinDd.toFixed(2)}. Calculations use the recorded series.`
    );
  }

  const fit = store.regimeFitFor(strategyId).map((row) => ({
    regime_label: row.RegimeLabel,
    trading_days: row.TradingDays,
    avg_daily_return_pct: row.AvgDailyReturnPct,
    regime_win_rate_pct: row.RegimeWinRatePct,
    regime_fit_score_pct: row.RegimeFitScorePct,
  }));

  res.json({
    strategy_id: strategyId,
    observation_count: rows.length,
    first_date: rows[0].trade_date,
    last_date: rows[rows.length - 1].trade_date,
    points: rows.map((r) => ({
      trade_date: r.trade_date,
      daily_pnl_pct: r.daily_pnl_pct,
      cumulative_equity: r.cumulative_equity,
      drawdown_pct: r.drawdown_pct,
    })),
    warnings,
    regime_fit: fit,
  });
});

// ---------------------------------------------------------------------------
// Fit Passport
// ---------------------------------------------------------------------------
apiRouter.get("/fit-passport", (req: Request, res: Response) => {
  const userId =
    typeof req.query.user_id === "string" && req.query.user_id.trim()
      ? req.query.user_id.trim().slice(0, 20)
      : undefined;
  const strategyId =
    typeof req.query.strategy_id === "string" && req.query.strategy_id.trim()
      ? req.query.strategy_id.trim().slice(0, 20)
      : undefined;
  const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : 10;
  const limit = Number.isInteger(rawLimit)
    ? Math.min(50, Math.max(1, rawLimit))
    : 10;

  const runs = store.listPassportRuns({ userId, strategyId, limit });
  res.json(
    runs.map((run) => ({
      passport_id: run.passport_id,
      user_id: run.user_id,
      strategy_id: run.strategy_id,
      as_of_date: run.as_of_date,
      capital_inr: run.capital_inr,
      allocated_capital_inr: run.allocated_capital_inr,
      lots_evaluated: run.lots_evaluated,
      horizon_days: run.horizon_days,
      n_resamples: run.n_resamples,
      seed: run.seed,
      probability_drawdown_exceeds_threshold: run.pd_drawdown_25_pct,
      median_equity_inr: run.median_equity_inr,
      worst_drawdown_pct: run.worst_drawdown_pct,
      verdict: run.verdict,
      safe_lots: run.safe_lots,
      stop_level_inr: run.stop_level_inr,
      observation_count: run.observation_count,
      created_at: run.created_at,
    }))
  );
});

apiRouter.post("/fit-passport/analyze", (req: Request, res: Response) => {
  const settings = getSettings();
  const body = (req.body ?? {}) as Record<string, unknown>;

  const strategyId = typeof body.strategy_id === "string" ? body.strategy_id.trim() : "";
  if (!strategyId || strategyId.length > 20) {
    res.status(422).json({ detail: "strategy_id must be 1..20 characters." });
    return;
  }
  const userId =
    typeof body.user_id === "string" && body.user_id.trim()
      ? body.user_id.trim()
      : "USR_AARAV";
  if (userId.length > 20) {
    res.status(422).json({ detail: "user_id must be at most 20 characters." });
    return;
  }

  const lots = body.lots !== undefined ? Number(body.lots) : 3;
  if (!Number.isInteger(lots) || lots < 1 || lots > 200) {
    res.status(422).json({ detail: "lots must be an integer between 1 and 200." });
    return;
  }

  const capitalOverride =
    body.capital_inr !== undefined && body.capital_inr !== null
      ? Number(body.capital_inr)
      : null;
  if (
    capitalOverride !== null &&
    (!Number.isFinite(capitalOverride) || capitalOverride <= 0 || capitalOverride > 10_000_000_000)
  ) {
    res.status(422).json({ detail: "capital_inr must be > 0." });
    return;
  }

  const allocatedOverride =
    body.allocated_inr !== undefined && body.allocated_inr !== null
      ? Number(body.allocated_inr)
      : null;
  if (
    allocatedOverride !== null &&
    (!Number.isFinite(allocatedOverride) ||
      allocatedOverride <= 0 ||
      allocatedOverride > 10_000_000_000)
  ) {
    res.status(422).json({ detail: "allocated_inr must be > 0." });
    return;
  }

  const horizon =
    body.horizon_days !== undefined && body.horizon_days !== null
      ? Number(body.horizon_days)
      : settings.passportHorizonDays;
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 1000) {
    res.status(422).json({ detail: "horizon_days must be between 1 and 1000." });
    return;
  }

  const nResamples =
    body.n_resamples !== undefined && body.n_resamples !== null
      ? Number(body.n_resamples)
      : settings.passportNResamples;
  if (!Number.isInteger(nResamples) || nResamples < 100 || nResamples > 20000) {
    res.status(422).json({ detail: "n_resamples must be between 100 and 20000." });
    return;
  }

  const seed =
    body.seed !== undefined && body.seed !== null ? Number(body.seed) : null;
  if (seed !== null && (!Number.isInteger(seed) || seed < 0)) {
    res.status(422).json({ detail: "seed must be a non-negative integer." });
    return;
  }

  const strategy = store.getStrategy(strategyId);
  if (!strategy) {
    res.status(404).json({ detail: `Unknown strategy '${strategyId}'` });
    return;
  }
  const user = store.getUser(userId);
  if (!user) {
    res.status(404).json({ detail: `Unknown user '${userId}'` });
    return;
  }

  const rows = store.listReturns(strategyId);
  const subscription = store.activeSubscription(userId, strategyId);
  const capital = capitalOverride !== null ? capitalOverride : user.total_capital_inr;
  let allocated: number;
  if (allocatedOverride !== null) allocated = allocatedOverride;
  else if (capitalOverride !== null) allocated = capitalOverride;
  else allocated = subscription ? subscription.allocated_capital : capital;

  const assumptions = {
    sizing_model:
      "Equity is allocated_capital and each lot scales that exposure linearly: " +
      "equity_t = allocated * (1 + lots * cumulative_return_pct/100).",
    capital_inr: capital,
    allocated_capital_inr: allocated,
    lots_evaluated: lots,
    per_lot_exposure_inr: allocated,
    drawdown_threshold_pct: services.roundNum(settings.passportDdLimit * 100, 2),
    notes: [
      "Resampling is i.i.d. with replacement over recorded daily returns; path dependence within the sample is not preserved.",
      "Simulated outcomes are not a forecast and imply no guarantee of future performance.",
    ],
  };

  if (!rows.length) {
    res.json({
      status: STATUS_INSUFFICIENT,
      persisted: false,
      passport_id: null,
      strategy_id: strategyId,
      user_id: userId,
      historical: {
        source_table: "dbo.StrategyReturns",
        observation_count: 0,
        first_date: null,
        last_date: null,
        total_return_pct: null,
        max_drawdown_pct: null,
        worst_day_pct: null,
        best_day_pct: null,
        positive_days: null,
        negative_days: null,
      },
      simulation: null,
      assumptions,
      data_quality: {
        sufficient: false,
        status: STATUS_INSUFFICIENT,
        observation_count: 0,
        min_observations: settings.passportMinObservations,
        reasons: [
          `Strategy '${strategyId}' has no rows in dbo.StrategyReturns, so no drawdown distribution can be estimated.`,
        ],
      },
      verdict: null,
      safe_lots: null,
      stop_level_inr: null,
      warning: "No verdict produced: there is no recorded history to analyse.",
      charts: null,
      created_at: null,
    });
    return;
  }

  const returns = rows.map((r) => r.daily_pnl_pct);
  const observations = rows.map((r) => ({
    trade_date: r.trade_date,
    daily_pnl_pct: r.daily_pnl_pct,
  }));
  const historical = historicalBlock(rows);
  const quality = services.validateHistoryRows(observations, {
    minObservations: settings.passportMinObservations,
  });
  const ratio = returns.length / settings.passportMinObservations;

  if (!quality.sufficient) {
    res.json({
      status: STATUS_INSUFFICIENT,
      persisted: false,
      passport_id: null,
      strategy_id: strategyId,
      user_id: userId,
      historical,
      simulation: null,
      assumptions,
      data_quality: {
        sufficient: false,
        status: STATUS_INSUFFICIENT,
        observation_count: quality.observation_count,
        min_observations: settings.passportMinObservations,
        reasons: quality.reasons,
      },
      verdict: null,
      safe_lots: null,
      stop_level_inr: null,
      warning:
        "No verdict produced. Historical figures above are factual; a drawdown " +
        "probability from this sample would describe the sample, not the strategy. " +
        `The record holds ${returns.length} of ${settings.passportMinObservations} ` +
        `required observations (${Math.round(ratio * 100)}%).`,
      charts: chartsOut(rows, { allocatedCapitalInr: allocated, lots }),
      created_at: null,
    });
    return;
  }

  const { metrics, result } = services.evaluatePassport(returns, {
    allocatedCapitalInr: allocated,
    lots,
    nResamples,
    horizonDays: horizon,
    ddLimit: settings.passportDdLimit,
    strongFitMax: settings.passportStrongFitMax,
    mismatchMin: settings.passportMismatchMin,
    maxSafeLots: settings.passportMaxSafeLots,
    minObservations: settings.passportMinObservations,
    seed,
  });
  const percentiles = services.outcomePercentiles(result, {
    allocatedCapitalInr: allocated,
    lots,
  });
  const simDetails = services.simulatePassportDetails(returns, {
    allocatedCapitalInr: allocated,
    lots,
    nResamples,
    horizonDays: horizon,
    seed: metrics.seed,
  });

  const run = store.recordPassport({
    user_id: userId,
    strategy_id: strategyId,
    as_of_date: rows[rows.length - 1].trade_date,
    capital_inr: capital,
    allocated_capital_inr: allocated,
    lots_evaluated: lots,
    horizon_days: horizon,
    n_resamples: nResamples,
    seed: metrics.seed,
    pd_drawdown_25_pct: metrics.probability_dd_breach,
    median_equity_inr: metrics.median_equity_inr,
    worst_drawdown_pct: metrics.worst_drawdown_pct,
    verdict: metrics.verdict,
    safe_lots: metrics.safe_lots,
    stop_level_inr: metrics.stop_level_inr,
    observation_count: metrics.observation_count,
    statistical_warning: metrics.statistical_warning,
    model_version: settings.passportModelVersion,
  });

  store.activateCap({
    passport_id: run.passport_id,
    user_id: userId,
    strategy_id: strategyId,
    max_lots: metrics.safe_lots,
    reason:
      `Passport ${run.passport_id}: verdict '${metrics.verdict}', ` +
      `P(DD>${Math.round(settings.passportDdLimit * 100)}%)=${metrics.probability_dd_breach.toFixed(3)}, ` +
      `${metrics.observation_count} observations`,
  });
  store.syncBotMaxLots(userId, strategyId, metrics.safe_lots);

  res.json({
    status: STATUS_OK,
    persisted: true,
    passport_id: run.passport_id,
    strategy_id: strategyId,
    user_id: userId,
    historical,
    simulation: {
      method: "i.i.d. bootstrap with replacement over recorded daily returns",
      n_resamples: nResamples,
      horizon_days: horizon,
      seed: metrics.seed,
      model_version: settings.passportModelVersion,
      drawdown_threshold_pct: services.roundNum(settings.passportDdLimit * 100, 2),
      probability_drawdown_exceeds_threshold: metrics.probability_dd_breach,
      worst_simulated_drawdown_pct: metrics.worst_drawdown_pct,
      outcomes: percentiles,
      disclaimer:
        "Simulated distribution of this sample's returns, not a prediction. The same seed reproduces the same numbers.",
    },
    assumptions,
    data_quality: {
      sufficient: true,
      status: STATUS_OK,
      observation_count: quality.observation_count,
      min_observations: settings.passportMinObservations,
      reasons: [],
    },
    verdict: metrics.verdict,
    safe_lots: metrics.safe_lots,
    stop_level_inr: metrics.stop_level_inr,
    warning:
      "Verdict is a statistical summary of the recorded sample. It is not advice, and it does not predict future returns.",
    charts: chartsOut(rows, {
      allocatedCapitalInr: allocated,
      lots,
      simDetails,
    }),
    created_at: run.created_at,
  });
});

apiRouter.get("/fit-passport/:passportId", (req: Request, res: Response) => {
  const settings = getSettings();
  const passportId = parseIntParam(String(req.params.passportId));
  if (passportId === null) {
    res.status(422).json({ detail: "Invalid passport_id" });
    return;
  }
  const run = store.getPassportRun(passportId);
  if (!run) {
    res.status(404).json({ detail: `Unknown passport ${passportId}` });
    return;
  }

  const rows = store.listReturnsAsOf(run.strategy_id, run.as_of_date);
  let charts = null;
  let historical;
  let outcomes;
  let disclaimer: string;

  if (rows.length === run.observation_count && rows.length > 0) {
    historical = historicalBlock(rows);
    const returns = rows.map((r) => r.daily_pnl_pct);
    const replayed = services.bootstrapDrawdowns(returns, {
      nResamples: run.n_resamples,
      horizonDays: run.horizon_days,
      seed: run.seed,
    });
    const percentiles = services.outcomePercentiles(replayed, {
      allocatedCapitalInr: run.allocated_capital_inr,
      lots: run.lots_evaluated,
    });
    const simDetails = services.simulatePassportDetails(returns, {
      allocatedCapitalInr: run.allocated_capital_inr,
      lots: run.lots_evaluated,
      nResamples: run.n_resamples,
      horizonDays: run.horizon_days,
      seed: run.seed,
    });
    charts = chartsOut(rows, {
      allocatedCapitalInr: run.allocated_capital_inr,
      lots: run.lots_evaluated,
      simDetails,
    });
    outcomes = {
      p5_inr: percentiles.p5_inr,
      p50_inr: run.median_equity_inr,
      p95_inr: percentiles.p95_inr,
      p5_return_pct: percentiles.p5_return_pct,
      p50_return_pct: percentiles.p50_return_pct,
      p95_return_pct: percentiles.p95_return_pct,
    };
    disclaimer =
      "Simulated distribution re-derived deterministically from persisted seed and recorded daily returns up to as_of_date; not a prediction.";
  } else {
    historical = {
      source_table: "dbo.StrategyReturns",
      observation_count: run.observation_count,
      first_date: null,
      last_date: run.as_of_date,
      total_return_pct: null,
      max_drawdown_pct: null,
      worst_day_pct: null,
      best_day_pct: null,
      positive_days: null,
      negative_days: null,
    };
    outcomes = {
      p5_inr: null,
      p50_inr: run.median_equity_inr,
      p95_inr: null,
      p5_return_pct: null,
      p50_return_pct: services.returnPctFromEquity({
        equityInr: run.median_equity_inr,
        allocatedCapitalInr: run.allocated_capital_inr,
      }),
      p95_return_pct: null,
    };
    disclaimer =
      "Percentile bands are not persisted and the underlying return series has changed since this run; only the persisted median and breach probability are shown.";
  }

  res.json({
    status: STATUS_OK,
    persisted: true,
    passport_id: run.passport_id,
    strategy_id: run.strategy_id,
    user_id: run.user_id,
    historical,
    simulation: {
      method: "i.i.d. bootstrap with replacement over recorded daily returns",
      n_resamples: run.n_resamples,
      horizon_days: run.horizon_days,
      seed: run.seed,
      model_version: run.model_version,
      drawdown_threshold_pct: services.roundNum(settings.passportDdLimit * 100, 2),
      probability_drawdown_exceeds_threshold: run.pd_drawdown_25_pct,
      worst_simulated_drawdown_pct: run.worst_drawdown_pct,
      outcomes,
      disclaimer,
    },
    assumptions: {
      sizing_model:
        "Equity is allocated_capital and each lot scales that exposure linearly: equity_t = allocated * (1 + lots * cumulative_return_pct/100).",
      capital_inr: run.capital_inr,
      allocated_capital_inr: run.allocated_capital_inr,
      lots_evaluated: run.lots_evaluated,
      per_lot_exposure_inr: run.allocated_capital_inr,
      drawdown_threshold_pct: services.roundNum(settings.passportDdLimit * 100, 2),
      notes: ["Reconstructed from dbo.PassportRuns."],
    },
    data_quality: {
      sufficient: true,
      status: STATUS_OK,
      observation_count: run.observation_count,
      min_observations: settings.passportMinObservations,
      reasons: [],
    },
    verdict: run.verdict,
    safe_lots: run.safe_lots,
    stop_level_inr: run.stop_level_inr,
    warning: run.statistical_warning,
    charts,
    created_at: run.created_at,
  });
});

// ---------------------------------------------------------------------------
// Divergence Guard / Bots / Fills
// ---------------------------------------------------------------------------
apiRouter.get("/bots", (req: Request, res: Response) => {
  const userId =
    typeof req.query.user_id === "string" && req.query.user_id.trim()
      ? req.query.user_id.trim().slice(0, 20)
      : undefined;
  res.json(store.listBots(userId).map(botOut));
});

apiRouter.get("/bots/:botId", (req: Request, res: Response) => {
  const botId = String(req.params.botId);
  const bot = store.getBot(botId);
  if (!bot) {
    res.status(404).json({ detail: `Unknown bot '${botId}'` });
    return;
  }
  res.json(botOut(bot));
});

apiRouter.get("/bots/:botId/drift", (req: Request, res: Response) => {
  const botId = String(req.params.botId);
  const bot = store.getBot(botId);
  if (!bot) {
    res.status(404).json({ detail: `Unknown bot '${botId}'` });
    return;
  }
  res.json(driftForBot(bot));
});

apiRouter.post("/bots/:botId/fills", (req: Request, res: Response) => {
  const settings = getSettings();
  const botId = String(req.params.botId);
  const bot = store.getBot(botId);
  if (!bot) {
    res.status(404).json({ detail: `Unknown bot '${botId}'` });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const symbol = typeof body.symbol === "string" ? body.symbol.trim() : "";
  const side = typeof body.side === "string" ? body.side.trim() : "";
  const quantity = Number(body.quantity);
  const lots = Number(body.lots);
  const price = Number(body.price);
  const realisedPnlPct = Number(body.realised_pnl_pct);
  const expectedPnlPct = Number(body.expected_pnl_pct);
  const slippageBps =
    body.slippage_bps !== undefined && body.slippage_bps !== null
      ? Number(body.slippage_bps)
      : null;

  if (!symbol || symbol.length > 20) {
    res.status(422).json({ detail: "symbol must be 1..20 characters." });
    return;
  }
  if (side !== "BUY" && side !== "SELL") {
    res.status(422).json({ detail: "side must be BUY or SELL." });
    return;
  }
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 1_000_000) {
    res.status(422).json({ detail: "quantity must be > 0." });
    return;
  }
  if (!Number.isFinite(lots) || lots <= 0 || lots > 1000) {
    res.status(422).json({ detail: "lots must be > 0." });
    return;
  }
  if (!Number.isFinite(price) || price <= 0 || price > 100_000_000) {
    res.status(422).json({ detail: "price must be > 0." });
    return;
  }
  if (!Number.isFinite(realisedPnlPct) || realisedPnlPct < -100 || realisedPnlPct > 100) {
    res.status(422).json({ detail: "realised_pnl_pct must be between -100 and 100." });
    return;
  }
  if (!Number.isFinite(expectedPnlPct) || expectedPnlPct < -100 || expectedPnlPct > 100) {
    res.status(422).json({ detail: "expected_pnl_pct must be between -100 and 100." });
    return;
  }

  if (!store.getInstrument(symbol)) {
    res.status(422).json({
      detail: `Unknown instrument '${symbol}'; it is not present in dbo.Instruments.`,
    });
    return;
  }

  const filledAtDate = new Date(String(body.filled_at ?? ""));
  if (Number.isNaN(filledAtDate.getTime())) {
    res.status(422).json({ detail: "filled_at must be a valid ISO timestamp." });
    return;
  }

  const now = utcNow();
  if (filledAtDate.getTime() > now.getTime() + 5 * 60_000) {
    res.status(422).json({ detail: "filled_at is in the future." });
    return;
  }
  if (filledAtDate.getTime() < now.getTime() - 365 * 86_400_000) {
    res.status(422).json({ detail: "filled_at is more than a year old." });
    return;
  }

  const filledAtIso = filledAtDate.toISOString().replace(/\.\d{3}Z$/, "");
  const fill = store.createFill({
    bot_id: botId,
    filled_at: filledAtIso,
    symbol,
    side,
    quantity,
    lots,
    price,
    realised_pnl_pct: realisedPnlPct,
    expected_pnl_pct: expectedPnlPct,
    slippage_bps: slippageBps,
  });

  const drift = driftForBot(bot);
  const nowStr = utcNowIso();
  let incidentId: number | null = null;
  let actionTaken: string | null = null;

  if (drift.status === STATUS_OK && drift.zone !== null) {
    const [nextStatus, nextMultiplier, trigger] = services.guardTransition(
      bot.status,
      drift.zone
    );
    if (trigger !== null && nextMultiplier !== null) {
      actionTaken = trigger;
      const before = bot.current_lot_multiplier;
      const strategy = store.getStrategy(bot.strategy_id);
      const facts: services.IncidentFacts = {
        strategy_name: strategy ? strategy.strategy_name : bot.strategy_id,
        bot_id: bot.bot_id,
        trigger_type: trigger,
        score: drift.score ?? 0.0,
        window_trades: drift.window_trades,
        before_multiplier: before,
        after_multiplier: nextMultiplier,
        opened_at: now,
      };
      const incident = store.insertIncident({
        bot_id: bot.bot_id,
        passport_id: null,
        opened_at: nowStr,
        trigger_type: trigger,
        score_at_trigger: drift.score ?? 0.0,
        action_taken: trigger,
        window_trades: drift.window_trades,
        before_multiplier: before,
        after_multiplier: nextMultiplier,
        facts_json: JSON.stringify({ ...facts, opened_at: nowStr }),
        report_text: services.narrateIncident(facts),
        notified_via: null,
        notify_status: "NOT_SENT",
        acknowledged_at: null,
        resolved_at: null,
      });
      incidentId = incident.incident_id;

      bot.status = nextStatus;
      bot.current_lot_multiplier = nextMultiplier;
      bot.last_scored_at = nowStr;
      if (nextStatus === "PAUSED") {
        bot.paused_at = nowStr;
        bot.paused_reason = `Drift score ${drift.score} exceeded pause threshold ${settings.guardPauseZ}`;
      }
      drift.bot_state = botOut(bot);
    } else if (nextMultiplier !== null) {
      bot.status = nextStatus;
      bot.current_lot_multiplier = nextMultiplier;
      bot.last_scored_at = nowStr;
      drift.bot_state = botOut(bot);
    } else {
      bot.last_scored_at = nowStr;
      drift.bot_state = botOut(bot);
    }
  }

  store.recordDrift({
    bot_id: bot.bot_id,
    scored_at: nowStr,
    window_trades: drift.window_trades,
    window_complete: drift.window_complete,
    shortfall_pct: drift.shortfall_pct ?? 0.0,
    noise_sd: drift.noise_sd ?? 0.0,
    z_score: drift.score ?? 0.0,
    zone: drift.zone ?? services.ZONE_COLLECTING,
    action_taken: actionTaken,
  });

  res.json({
    accepted: true,
    fill,
    drift,
    incident_id: incidentId,
  });
});

// ---------------------------------------------------------------------------
// Passport Size Cap
// ---------------------------------------------------------------------------
apiRouter.post("/bots/:botId/size-check", (req: Request, res: Response) => {
  const botId = String(req.params.botId);
  const bot = store.getBot(botId);
  if (!bot) {
    res.status(404).json({ detail: `Unknown bot '${botId}'` });
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const requestedLots = Number(body.requested_lots);
  const allowTrim = body.allow_trim !== undefined ? Boolean(body.allow_trim) : true;
  if (!Number.isInteger(requestedLots) || requestedLots < 0 || requestedLots > 1000) {
    res.status(422).json({ detail: "requested_lots must be an integer between 0 and 1000." });
    return;
  }

  const cap = store.activeCap(bot.user_id, bot.strategy_id);
  if (!cap) {
    res.json({
      status: STATUS_INSUFFICIENT,
      requested_lots: requestedLots,
      max_lots: null,
      effective_lots: null,
      explanation:
        "No active Passport cap exists for this user and strategy, so no ceiling could be applied. Run POST /fit-passport/analyze to establish one.",
      cap_id: null,
      passport_id: null,
      enforced: false,
    });
    return;
  }

  const decision = services.precheckLots({
    requestedLots,
    maxLots: cap.max_lots,
    allowTrim,
  });
  const statusMap: Record<string, string> = {
    [services.ACTION_ALLOW]: "allowed",
    [services.ACTION_TRIM]: "trim_recommended",
    [services.ACTION_BLOCK]: "blocked",
  };
  res.json({
    status: statusMap[decision.action],
    requested_lots: decision.requested_lots,
    max_lots: decision.max_lots,
    effective_lots: decision.effective_lots,
    explanation: decision.reason,
    cap_id: cap.cap_id,
    passport_id: cap.passport_id,
    enforced: true,
  });
});

// ---------------------------------------------------------------------------
// Incidents and reports
// ---------------------------------------------------------------------------
apiRouter.get("/bots/:botId/incidents", (req: Request, res: Response) => {
  const botId = String(req.params.botId);
  if (!store.getBot(botId)) {
    res.status(404).json({ detail: `Unknown bot '${botId}'` });
    return;
  }
  const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : 50;
  const limit = Number.isInteger(rawLimit)
    ? Math.min(200, Math.max(1, rawLimit))
    : 50;
  res.json(store.listIncidents(botId, limit).map(incidentOut));
});

apiRouter.get("/incidents/:incidentId", (req: Request, res: Response) => {
  const incidentId = parseIntParam(String(req.params.incidentId));
  if (incidentId === null) {
    res.status(422).json({ detail: "Invalid incident_id" });
    return;
  }
  const incident = store.getIncident(incidentId);
  if (!incident) {
    res.status(404).json({ detail: `Unknown incident ${incidentId}` });
    return;
  }
  res.json(incidentOut(incident));
});

apiRouter.post("/incidents/:incidentId/ack", (req: Request, res: Response) => {
  const incidentId = parseIntParam(String(req.params.incidentId));
  if (incidentId === null) {
    res.status(422).json({ detail: "Invalid incident_id" });
    return;
  }
  const incident = store.getIncident(incidentId);
  if (!incident) {
    res.status(404).json({ detail: `Unknown incident ${incidentId}` });
    return;
  }
  if (incident.acknowledged_at !== null) {
    res.json({
      incident_id: incident.incident_id,
      acknowledged_at: incident.acknowledged_at,
      already_acknowledged: true,
    });
    return;
  }
  incident.acknowledged_at = utcNowIso();
  res.json({
    incident_id: incident.incident_id,
    acknowledged_at: incident.acknowledged_at,
    already_acknowledged: false,
  });
});

apiRouter.get("/reports/:reportId", (req: Request, res: Response) => {
  const reportId = parseIntParam(String(req.params.reportId));
  if (reportId === null) {
    res.status(422).json({ detail: "Invalid report_id" });
    return;
  }
  const incident = store.getIncident(reportId);
  if (!incident) {
    res.status(404).json({ detail: `Unknown report ${reportId}` });
    return;
  }

  let facts: Record<string, unknown> = {};
  if (incident.facts_json) {
    try {
      facts = JSON.parse(incident.facts_json) as Record<string, unknown>;
    } catch {
      facts = { unparsed_facts: incident.facts_json };
    }
  }

  const bot = store.getBot(incident.bot_id);
  const narrationText = incident.report_text ? incident.report_text.trim() : "";

  res.json({
    report_id: incident.incident_id,
    incident_id: incident.incident_id,
    bot_id: incident.bot_id,
    strategy_id: bot ? bot.strategy_id : null,
    opened_at: incident.opened_at,
    trigger_type: incident.trigger_type,
    score_at_trigger: incident.score_at_trigger,
    action_taken: incident.action_taken,
    before_multiplier: incident.before_multiplier,
    after_multiplier: incident.after_multiplier,
    window_trades: incident.window_trades,
    facts,
    narration: narrationText || null,
    narration_available: Boolean(narrationText),
  });
});

// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------
apiRouter.get("/me", (req: Request, res: Response) => {
  const userId =
    typeof req.query.user_id === "string" && req.query.user_id.trim()
      ? req.query.user_id.trim().slice(0, 20)
      : "USR_AARAV";
  const user = store.getUser(userId);
  if (!user) {
    res.status(404).json({ detail: `Unknown user '${userId}'` });
    return;
  }
  const subs = store.listSubscriptions(userId).map(({ sub, strat }) => ({
    subscription_id: sub.subscription_id,
    strategy_id: sub.strategy_id,
    strategy_name: strat.strategy_name,
    allocated_capital: sub.allocated_capital,
    is_active: sub.is_active,
    subscribed_on: sub.subscribed_on,
  }));
  res.json({
    user_id: user.user_id,
    user_name: user.user_name,
    total_capital_inr: user.total_capital_inr,
    subscriptions: subs,
  });
});

// ---------------------------------------------------------------------------
// Fit Passport AI Robot (/api/v1/robot/*)
// ---------------------------------------------------------------------------
apiRouter.get("/robot/health", async (req: Request, res: Response) => {
  const verify = req.query.verify === "1" || req.query.verify === "true";
  const result = await robot.checkRobotHealth({ verifyUpstream: verify });
  res.json(result);
});

apiRouter.get("/robot/history", (req: Request, res: Response) => {
  const sessionId =
    typeof req.query.session_id === "string" ? req.query.session_id : undefined;
  res.json(robot.getRobotHistory(sessionId));
});

apiRouter.delete("/robot/history", (req: Request, res: Response) => {
  const sessionId =
    typeof req.query.session_id === "string" ? req.query.session_id : undefined;
  res.json(robot.resetRobotHistory(sessionId));
});

apiRouter.post("/robot/chat", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const result = await robot.chatWithRobot({
      message: typeof body.message === "string" ? body.message : "",
      sessionId: typeof body.session_id === "string" ? body.session_id : undefined,
      userId: typeof body.user_id === "string" ? body.user_id : undefined,
      uiContext:
        body.ui_context && typeof body.ui_context === "object"
          ? (body.ui_context as robot.ClientUiContext)
          : undefined,
      rateLimitKey: req.ip || "local",
    });
    res.json(result);
  } catch (err) {
    if (err instanceof robot.RobotServiceError) {
      res.status(err.statusCode).json({
        detail: err.message,
        error_code: err.code,
        retry_after_seconds: err.retryAfterSeconds ?? null,
      });
      return;
    }
    res.status(502).json({
      detail: err instanceof Error ? err.message : "Robot service error.",
      error_code: "UPSTREAM_ERROR",
    });
  }
});

// ---------------------------------------------------------------------------
// Sentinel Voice & Grounded TTS Audio (/api/v1/robot/*, /reports/:id/audio, /bots/:id/drift/audio)
// ---------------------------------------------------------------------------
function sendTtsAudio(
  req: Request,
  res: Response,
  rendered: {
    audio: Buffer;
    etag: string;
    contentType: "audio/wav" | "audio/mpeg";
    engine: "null" | "elevenlabs";
    speed: number;
  },
  spokenText: string
): void {
  const ifNoneMatch = req.headers["if-none-match"];
  if (ifNoneMatch && ifNoneMatch.replace(/"/g, "") === rendered.etag) {
    res.status(304).setHeader("ETag", rendered.etag).end();
    return;
  }
  res
    .status(200)
    .setHeader("Content-Type", rendered.contentType)
    .setHeader("ETag", rendered.etag)
    .setHeader("Cache-Control", "public, max-age=86400")
    .setHeader("X-TTS-Engine", rendered.engine)
    .setHeader("X-TTS-Speed", rendered.speed.toFixed(2))
    .setHeader("X-Spoken-Text", encodeURIComponent(spokenText))
    .send(rendered.audio);
}

apiRouter.get("/robot/voice/status", (_req: Request, res: Response) => {
  const voiceCfg = getVoiceRuntimeConfig();
  const geminiCfg = getGeminiRuntimeConfig();
  const svc = tts.getSpeechService();
  const bots = store.listBots("USR_AARAV");
  const primaryBotId = bots[0]?.bot_id ?? "BOT_DEMO_01";
  const latestIncidents = store.listIncidents(primaryBotId, 1);

  res.json({
    engine: svc.engine.name,
    elevenlabs_configured: Boolean(voiceCfg.elevenLabsApiKey),
    gemini_configured: Boolean(geminiCfg.apiKey),
    grounded_guard: true,
    default_bot_id: primaryBotId,
    default_report_id: latestIncidents[0]?.incident_id ?? null,
    endpoints: [
      "/api/v1/robot/audio",
      `/api/v1/bots/${primaryBotId}/drift/audio`,
      latestIncidents[0]
        ? `/api/v1/reports/${latestIncidents[0].incident_id}/audio`
        : "/api/v1/reports/{report_id}/audio",
    ],
  });
});

apiRouter.post("/robot/audio", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const rawText = typeof body.text === "string" ? body.text.trim() : "";
  if (!rawText || rawText.length > 1500) {
    res.status(422).json({ detail: "text must be between 1 and 1500 characters." });
    return;
  }

  const demo = body.demo === true;
  const text = demo ? `Demo data. ${rawText}` : rawText;
  const guardState =
    typeof body.guard_state === "string" ? body.guard_state : "normal";
  const speed = tts.speedForGuardState(guardState);
  const facts =
    body.facts && typeof body.facts === "object" && !Array.isArray(body.facts)
      ? (body.facts as Record<string, unknown>)
      : null;

  try {
    const rendered = await tts.getSpeechService().render({ text, speed, facts });
    sendTtsAudio(req, res, rendered, text);
  } catch (err) {
    if (err instanceof tts.UngroundedNumberError) {
      res.status(500).json({ detail: err.message });
      return;
    }
    res.status(502).json({
      detail: err instanceof Error ? err.message : "TTS synthesis failed.",
    });
  }
});

apiRouter.get("/reports/:reportId/audio", async (req: Request, res: Response) => {
  const reportId = parseIntParam(String(req.params.reportId));
  if (reportId === null) {
    res.status(422).json({ detail: "Invalid report_id" });
    return;
  }
  const incident = store.getIncident(reportId);
  if (!incident) {
    res.status(404).json({ detail: `Unknown report ${reportId}` });
    return;
  }

  let facts: Record<string, unknown> = {};
  if (incident.facts_json) {
    try {
      facts = JSON.parse(incident.facts_json) as Record<string, unknown>;
    } catch {
      facts = {};
    }
  }
  const demo = req.query.demo === "true" || req.query.demo === "1";
  const narration = incident.report_text ? incident.report_text.trim() : "";
  if (!narration) {
    res.status(404).json({ detail: `Report ${reportId} has no narration.` });
    return;
  }

  const built = tts.incidentNarration({ narration, facts, demo });
  try {
    const rendered = await tts.getSpeechService().render({
      text: built.text,
      facts: built.facts,
    });
    sendTtsAudio(req, res, rendered, built.text);
  } catch (err) {
    if (err instanceof tts.UngroundedNumberError) {
      res.status(500).json({ detail: err.message });
      return;
    }
    res.status(502).json({
      detail: err instanceof Error ? err.message : "Report audio synthesis failed.",
    });
  }
});

apiRouter.get("/bots/:botId/drift/audio", async (req: Request, res: Response) => {
  const botId = String(req.params.botId);
  const bot = store.getBot(botId);
  if (!bot) {
    res.status(404).json({ detail: `Unknown bot '${botId}'` });
    return;
  }

  const drift = driftForBot(bot);
  const zoneLower = (drift.zone || "").toLowerCase();
  const state =
    drift.status === STATUS_INSUFFICIENT || !drift.window_complete
      ? "COLLECTING"
      : zoneLower === "pause" || bot.status === "PAUSED"
      ? "pause"
      : zoneLower === "throttle" || bot.status === "THROTTLED"
      ? "throttle"
      : "normal";

  const demo = req.query.demo === "true" || req.query.demo === "1";
  const built = tts.driftNarration({
    state,
    fills: drift.observed_trades,
    window: drift.window_trades,
    z: drift.score,
    demo,
  });
  const speed = tts.speedForGuardState(state);

  try {
    const rendered = await tts.getSpeechService().render({
      text: built.text,
      speed,
      facts: built.facts,
    });
    sendTtsAudio(req, res, rendered, built.text);
  } catch (err) {
    if (err instanceof tts.UngroundedNumberError) {
      res.status(500).json({ detail: err.message });
      return;
    }
    res.status(502).json({
      detail: err instanceof Error ? err.message : "Drift audio synthesis failed.",
    });
  }
});

// ---------------------------------------------------------------------------
// Delta Exchange Chart Pattern Desk (/api/v1/delta/*)
// ---------------------------------------------------------------------------
apiRouter.get("/delta/status", async (_req: Request, res: Response) => {
  res.json(await delta.getDeltaStatus());
});

apiRouter.get("/delta/desk", async (req: Request, res: Response) => {
  try {
    const payload = await delta.getDeltaDeskData({
      symbol: req.query.symbol,
      resolution: req.query.resolution,
      limit: req.query.limit,
    });
    res.json(payload);
  } catch (err) {
    if (err instanceof delta.DeltaServiceError) {
      res.status(err.statusCode).json({ detail: err.message, code: err.code });
      return;
    }
    res.status(502).json({
      detail: err instanceof Error ? err.message : "Delta Desk query failed.",
    });
  }
});

apiRouter.get("/delta/account", async (_req: Request, res: Response) => {
  const account = await delta.fetchDeltaAccount();
  res.json(account);
});

// ---------------------------------------------------------------------------
// Interactive UI endpoints (/api/*)
// ---------------------------------------------------------------------------
export const uiApiRouter = Router();

uiApiRouter.get("/health", (_req: Request, res: Response) => {
  res.json({
    status: STATUS_OK,
    api: "reachable",
    version: VERSION,
    timestamp: utcNowIso(),
    databases: {
      RegimeLensDB: {
        connected: true,
        message: "In-memory RegimeLens store is active.",
      },
    },
  });
});

uiApiRouter.get("/market/snapshot", async (req: Request, res: Response) => {
  let symbol: string;
  try {
    symbol = delta.validateSymbol(req.query.symbol);
  } catch (err) {
    if (err instanceof delta.DeltaServiceError) {
      res.status(err.statusCode).json({ detail: err.message, code: err.code });
      return;
    }
    res.status(422).json({ detail: "Invalid symbol." });
    return;
  }

  const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : 60;
  const limit = Number.isInteger(rawLimit) ? Math.min(365, Math.max(1, rawLimit)) : 60;
  const fetchedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const { baseUrl } = getDeltaRuntimeConfig();

  let liveError: string | null = null;
  try {
    const candles = await delta.fetchDeltaCandles(baseUrl, symbol, "1d", limit + 25);
    if (candles.length >= 2) {
      const dailyReturns: number[] = candles.map((c, i) => {
        if (i === 0) {
          return c.open > 0 ? ((c.close - c.open) / c.open) * 100 : 0;
        }
        const prev = candles[i - 1].close;
        return prev > 0 ? ((c.close - prev) / prev) * 100 : 0;
      });

      const annualVols: number[] = dailyReturns.map((_, i) => {
        const winStart = Math.max(0, i - 19);
        const win = dailyReturns.slice(winStart, i + 1);
        if (win.length < 2) return 0;
        return services.roundNum(services.stdev(win) * Math.sqrt(365), 2);
      });

      const rows = candles.map((c, i) => {
        const vol = annualVols[i];
        const lookStart = Math.max(1, i - 59);
        const historyVols = annualVols.slice(lookStart, i + 1);
        const leq = historyVols.filter((v) => v <= vol).length;
        const pct =
          historyVols.length > 1
            ? services.roundNum((leq / historyVols.length) * 100, 1)
            : 50;
        return {
          date: c.iso.slice(0, 10),
          close: c.close,
          iv_percentile: pct,
          daily_return_pct: services.roundNum(dailyReturns[i], 3),
          implied_vol_pct: vol,
        };
      });

      const sliced = rows.slice(-limit);
      const latest = sliced[sliced.length - 1];
      const latestPct = latest.iv_percentile;
      const regime =
        latestPct >= 80 ? "High volatility" : latestPct <= 30 ? "Calm" : "Normal";

      res.json({
        symbol,
        regime,
        latest_date: latest.date,
        market: sliced,
        data_source: "delta-live",
        fetched_at: fetchedAt,
      });
      return;
    }
    liveError = `Delta Exchange returned insufficient 1d candles (${candles.length}) for '${symbol}'.`;
  } catch (err) {
    liveError = err instanceof Error ? err.message : String(err);
  }

  const snapshot = store.listMarketSnapshot(symbol, limit);
  if (!snapshot.market.length) {
    res.status(502).json({
      detail: liveError
        ? `Market snapshot unavailable for '${symbol}': ${liveError}`
        : `Market snapshot unavailable from Delta Exchange and offline store for '${symbol}'.`,
    });
    return;
  }

  res.json({
    ...snapshot,
    data_source: "offline-sample",
    fetched_at: fetchedAt,
  });
});

uiApiRouter.post("/passport/simulate", async (req: Request, res: Response) => {
  const settings = getSettings();
  const body = (req.body ?? {}) as Record<string, unknown>;

  let symbol: string;
  try {
    symbol = delta.validateSymbol(body.symbol);
  } catch (err) {
    if (err instanceof delta.DeltaServiceError) {
      res.status(err.statusCode).json({ detail: err.message, code: err.code });
      return;
    }
    res.status(422).json({ detail: "Invalid symbol." });
    return;
  }

  const capital = Number(body.capital);
  if (!Number.isFinite(capital) || capital <= 0 || capital > 10_000_000_000) {
    res.status(422).json({ detail: "capital must be a positive number." });
    return;
  }

  const lots = Number(body.lots);
  if (!Number.isInteger(lots) || lots < 1 || lots > 200) {
    res.status(422).json({ detail: "lots must be an integer between 1 and 200." });
    return;
  }

  const paths = body.paths !== undefined && body.paths !== null ? Number(body.paths) : 70;
  if (!Number.isInteger(paths) || paths < 36 || paths > 500) {
    res.status(422).json({ detail: "paths must be an integer between 36 and 500." });
    return;
  }

  const days = body.days !== undefined && body.days !== null ? Number(body.days) : 120;
  if (!Number.isInteger(days) || days < 1 || days > 1000) {
    res.status(422).json({ detail: "days must be an integer between 1 and 1000." });
    return;
  }

  const strategyId = "STRAT_BTC_STRANGLE";
  const { baseUrl } = getDeltaRuntimeConfig();
  let returns: number[] = [];
  let dataSource: "delta-live" | "offline-sample" = "offline-sample";

  try {
    const candles = await delta.fetchDeltaCandles(baseUrl, symbol, "1d", 365);
    const liveReturns: number[] = [];
    for (let i = 1; i < candles.length; i++) {
      const prevClose = candles[i - 1].close;
      if (prevClose > 0) {
        liveReturns.push(((candles[i].close / prevClose) - 1) * 100);
      }
    }
    if (liveReturns.length >= 60) {
      returns = liveReturns;
      dataSource = "delta-live";
    }
  } catch {
    // Fall back to offline sample returns below
  }

  if (returns.length < 60) {
    const rows = store.listReturns(strategyId);
    if (!rows.length) {
      res.status(404).json({ detail: `No recorded returns found for '${strategyId}'.` });
      return;
    }
    returns = rows.map((r) => r.daily_pnl_pct);
    dataSource = "offline-sample";
  }

  const sim = services.simulateInteractivePassport(returns, {
    capital,
    lots,
    paths,
    days,
    ddLimit: settings.passportDdLimit,
    strongFitMax: settings.passportStrongFitMax,
    mismatchMin: settings.passportMismatchMin,
    maxSafeLots: settings.passportMaxSafeLots,
  });

  const asOfDate = new Date().toISOString().slice(0, 10);
  const run = store.recordPassport({
    user_id: "USR_AARAV",
    strategy_id: strategyId,
    as_of_date: asOfDate,
    capital_inr: capital,
    allocated_capital_inr: capital,
    lots_evaluated: lots,
    horizon_days: days,
    n_resamples: paths,
    seed: sim.seed,
    pd_drawdown_25_pct: sim.chance_drawdown_25,
    median_equity_inr: sim.median_equity,
    worst_drawdown_pct: -services.roundNum(sim.worst_drawdown * 100, 4),
    verdict: sim.verdict,
    safe_lots: sim.safe_lots,
    stop_level_inr: sim.stop_level_inr,
    observation_count: returns.length,
    statistical_warning: null,
    model_version: settings.passportModelVersion,
  });

  res.json({
    id: run.passport_id,
    persisted: true,
    symbol,
    data_source: dataSource,
    observations: returns.length,
    paths: sim.paths,
    chance_drawdown_25: sim.chance_drawdown_25,
    median_equity: sim.median_equity,
    worst_drawdown: sim.worst_drawdown,
    verdict: sim.verdict,
    safe_lots: sim.safe_lots,
    stop_level_inr: sim.stop_level_inr,
  });
});

// ---------------------------------------------------------------------------
// Delta Exchange Chart Pattern Desk UI Endpoints (/api/delta/*)
// ---------------------------------------------------------------------------
uiApiRouter.get("/delta/status", async (_req: Request, res: Response) => {
  res.json(await delta.getDeltaStatus());
});

uiApiRouter.get("/delta/desk", async (req: Request, res: Response) => {
  try {
    const payload = await delta.getDeltaDeskData({
      symbol: req.query.symbol,
      resolution: req.query.resolution,
      limit: req.query.limit,
    });
    res.json(payload);
  } catch (err) {
    if (err instanceof delta.DeltaServiceError) {
      res.status(err.statusCode).json({ detail: err.message, code: err.code });
      return;
    }
    res.status(502).json({
      detail: err instanceof Error ? err.message : "Delta Desk query failed.",
    });
  }
});

uiApiRouter.get("/delta/account", async (_req: Request, res: Response) => {
  const account = await delta.fetchDeltaAccount();
  res.json(account);
});

