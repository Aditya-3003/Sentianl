import { getSettings } from "./config.ts";
import {
  computeDrift,
  createSeededRng,
  gaussFromRng,
  guardTransition,
  narrateIncident,
  roundNum,
  STATUS_COLLECTING_FALLBACK,
  stdev,
} from "./store_helpers.ts";

export interface Strategy {
  strategy_id: string;
  strategy_name: string;
  strategy_type: string;
  primary_asset: string;
  ideal_regime: string;
  headline_return_pct: number;
  sharpe_ratio: number;
  max_drawdown_pct: number;
}

export interface StrategyReturn {
  return_id: number;
  strategy_id: string;
  trade_date: string;
  daily_pnl_pct: number;
  cumulative_equity: number;
  drawdown_pct: number;
}

export interface MarketDataRow {
  market_data_id: number;
  trade_date: string;
  symbol: string;
  close_price: number;
  daily_return_pct: number;
  implied_vol_pct: number;
  iv_percentile: number;
  funding_rate_pct: number;
  open_interest_usd: number;
}

export interface MarketRegime {
  regime_id: number;
  trade_date: string;
  regime_label: string;
  volatility_score: number;
  trend_strength: number;
}

export interface RegimeFitRow {
  StrategyID: string;
  StrategyName: string;
  StrategyType: string;
  PrimaryAsset: string;
  HeadlineReturnPct: number;
  SharpeRatio: number;
  MaxDrawdownPct: number;
  RegimeLabel: string;
  TradingDays: number;
  AvgDailyReturnPct: number;
  RegimeWinRatePct: number;
  RegimeFitScorePct: number;
}

export interface User {
  user_id: string;
  user_name: string;
  total_capital_inr: number;
}

export interface UserSubscription {
  subscription_id: number;
  user_id: string;
  strategy_id: string;
  allocated_capital: number;
  is_active: boolean;
  subscribed_on: string;
}

export interface Instrument {
  symbol: string;
  display_name: string;
  segment: string;
  contract_size: number;
  contract_unit: string;
  tick_size: number;
  margin_pct: number;
  is_placeholder: boolean;
  source: string;
  updated_at: string;
}

export interface BotInstance {
  bot_id: string;
  user_id: string;
  strategy_id: string;
  subscription_id: number | null;
  status: string;
  current_lot_multiplier: number;
  max_lots: number | null;
  started_at: string;
  paused_at: string | null;
  paused_reason: string | null;
  last_scored_at: string | null;
}

export interface BotFill {
  fill_id: number;
  bot_id: string;
  filled_at: string;
  symbol: string;
  side: string;
  quantity: number;
  lots: number;
  price: number;
  realised_pnl_pct: number;
  expected_pnl_pct: number;
  slippage_bps: number | null;
}

export interface DriftScore {
  score_id: number;
  bot_id: string;
  scored_at: string;
  window_trades: number;
  window_complete: boolean;
  shortfall_pct: number;
  noise_sd: number;
  z_score: number;
  zone: string;
  action_taken: string | null;
}

export interface PassportRun {
  passport_id: number;
  user_id: string;
  strategy_id: string;
  as_of_date: string;
  capital_inr: number;
  allocated_capital_inr: number;
  lots_evaluated: number;
  horizon_days: number;
  n_resamples: number;
  seed: number;
  pd_drawdown_25_pct: number;
  median_equity_inr: number;
  worst_drawdown_pct: number;
  verdict: string;
  safe_lots: number;
  stop_level_inr: number;
  observation_count: number;
  statistical_warning: string | null;
  model_version: string;
  created_at: string;
}

export interface PassportCap {
  cap_id: number;
  passport_id: number;
  user_id: string;
  strategy_id: string;
  max_lots: number;
  max_alloc_pct: number | null;
  effective_from: string;
  reason: string;
  is_active: boolean;
  created_at: string;
}

export interface Incident {
  incident_id: number;
  bot_id: string;
  passport_id: number | null;
  opened_at: string;
  trigger_type: string;
  score_at_trigger: number;
  action_taken: string;
  window_trades: number | null;
  before_multiplier: number;
  after_multiplier: number;
  facts_json: string;
  report_text: string;
  notified_via: string | null;
  notify_status: string | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
}

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "");
}

function todayDateStr(): string {
  return new Date().toISOString().slice(0, 10);
}

class SentinelStore {
  readonly strategies = new Map<string, Strategy>();
  readonly strategyReturns: StrategyReturn[] = [];
  readonly marketData: MarketDataRow[] = [];
  readonly marketRegimes: MarketRegime[] = [];
  readonly users = new Map<string, User>();
  readonly userSubscriptions: UserSubscription[] = [];
  readonly instruments = new Map<string, Instrument>();
  readonly botInstances = new Map<string, BotInstance>();
  readonly botFills: BotFill[] = [];
  readonly driftScores: DriftScore[] = [];
  readonly passportRuns = new Map<number, PassportRun>();
  readonly passportCaps: PassportCap[] = [];
  readonly incidents = new Map<number, Incident>();

  private nextFillId = 1;
  private nextScoreId = 1;
  private nextPassportId = 1;
  private nextCapId = 1;
  private nextIncidentId = 1;

  constructor() {
    this.seedBaseData();
    this.seedDemoStream();
  }

  private seedBaseData(): void {
    const strategies: Strategy[] = [
      {
        strategy_id: "STRAT_BTC_STRANGLE",
        strategy_name: "BTC Short Strangle Pro",
        strategy_type: "Option Selling",
        primary_asset: "BTCUSD",
        ideal_regime: "Low-Vol Range",
        headline_return_pct: 118.4,
        sharpe_ratio: 2.35,
        max_drawdown_pct: -14.2,
      },
      {
        strategy_id: "STRAT_ETH_PUTSELL",
        strategy_name: "ETH Momentum Put-Seller",
        strategy_type: "Option Selling",
        primary_asset: "ETHUSD",
        ideal_regime: "Low-Vol Range",
        headline_return_pct: 124.8,
        sharpe_ratio: 2.41,
        max_drawdown_pct: -16.5,
      },
      {
        strategy_id: "STRAT_TREND_FUT",
        strategy_name: "Trend-Following Futures",
        strategy_type: "Trend Futures",
        primary_asset: "BTCUSD",
        ideal_regime: "Sharp Crash / Trend",
        headline_return_pct: 89.2,
        sharpe_ratio: 1.98,
        max_drawdown_pct: -9.8,
      },
      {
        strategy_id: "STRAT_VOL_HEDGE",
        strategy_name: "Gamma Breakout Scalper",
        strategy_type: "Breakout",
        primary_asset: "BTCUSD",
        ideal_regime: "High-Vol Expansion",
        headline_return_pct: 76.5,
        sharpe_ratio: 1.85,
        max_drawdown_pct: -11.1,
      },
    ];
    for (const s of strategies) this.strategies.set(s.strategy_id, s);

    this.users.set("USR_AARAV", {
      user_id: "USR_AARAV",
      user_name: "Aarav",
      total_capital_inr: 200000.0,
    });

    this.userSubscriptions.push({
      subscription_id: 1,
      user_id: "USR_AARAV",
      strategy_id: "STRAT_BTC_STRANGLE",
      allocated_capital: 100000.0,
      is_active: true,
      subscribed_on: "2026-11-15",
    });

    const marketSeed: Array<Omit<MarketDataRow, "market_data_id">> = [
      { trade_date: "2026-11-24", symbol: "BTCUSD", close_price: 91200.0, daily_return_pct: 0.35, implied_vol_pct: 42.0, iv_percentile: 32.0, funding_rate_pct: 0.01, open_interest_usd: 1850000000 },
      { trade_date: "2026-11-25", symbol: "BTCUSD", close_price: 91450.0, daily_return_pct: 0.27, implied_vol_pct: 41.5, iv_percentile: 30.0, funding_rate_pct: 0.0105, open_interest_usd: 1860000000 },
      { trade_date: "2026-11-26", symbol: "BTCUSD", close_price: 91100.0, daily_return_pct: -0.38, implied_vol_pct: 43.0, iv_percentile: 35.0, funding_rate_pct: 0.0095, open_interest_usd: 1845000000 },
      { trade_date: "2026-11-27", symbol: "BTCUSD", close_price: 91600.0, daily_return_pct: 0.55, implied_vol_pct: 40.8, iv_percentile: 28.0, funding_rate_pct: 0.011, open_interest_usd: 1880000000 },
      { trade_date: "2026-11-28", symbol: "BTCUSD", close_price: 91850.0, daily_return_pct: 0.27, implied_vol_pct: 40.2, iv_percentile: 26.0, funding_rate_pct: 0.0112, open_interest_usd: 1895000000 },
      { trade_date: "2026-11-29", symbol: "BTCUSD", close_price: 90100.0, daily_return_pct: -1.91, implied_vol_pct: 58.0, iv_percentile: 64.0, funding_rate_pct: 0.004, open_interest_usd: 1950000000 },
      { trade_date: "2026-11-30", symbol: "BTCUSD", close_price: 84690.0, daily_return_pct: -6.0, implied_vol_pct: 84.5, iv_percentile: 92.0, funding_rate_pct: -0.025, open_interest_usd: 2240000000 },
      { trade_date: "2026-12-01", symbol: "BTCUSD", close_price: 82900.0, daily_return_pct: -2.11, implied_vol_pct: 86.0, iv_percentile: 94.0, funding_rate_pct: -0.031, open_interest_usd: 2310000000 },
      { trade_date: "2026-12-02", symbol: "BTCUSD", close_price: 84100.0, daily_return_pct: 1.45, implied_vol_pct: 72.0, iv_percentile: 78.0, funding_rate_pct: -0.008, open_interest_usd: 2120000000 },
      { trade_date: "2026-12-03", symbol: "BTCUSD", close_price: 84500.0, daily_return_pct: 0.48, implied_vol_pct: 48.0, iv_percentile: 44.0, funding_rate_pct: 0.0085, open_interest_usd: 1980000000 },
      { trade_date: "2026-12-04", symbol: "BTCUSD", close_price: 84850.0, daily_return_pct: 0.41, implied_vol_pct: 44.5, iv_percentile: 38.0, funding_rate_pct: 0.0098, open_interest_usd: 1960000000 },
      { trade_date: "2026-12-05", symbol: "BTCUSD", close_price: 85100.0, daily_return_pct: 0.29, implied_vol_pct: 43.0, iv_percentile: 34.0, funding_rate_pct: 0.0102, open_interest_usd: 1975000000 },
      { trade_date: "2026-12-06", symbol: "BTCUSD", close_price: 84900.0, daily_return_pct: -0.24, implied_vol_pct: 42.5, iv_percentile: 33.0, funding_rate_pct: 0.01, open_interest_usd: 1970000000 },
      { trade_date: "2026-12-07", symbol: "BTCUSD", close_price: 86800.0, daily_return_pct: 2.24, implied_vol_pct: 68.5, iv_percentile: 76.0, funding_rate_pct: 0.0185, open_interest_usd: 2150000000 },
      { trade_date: "2026-12-08", symbol: "BTCUSD", close_price: 87400.0, daily_return_pct: 0.69, implied_vol_pct: 79.0, iv_percentile: 88.0, funding_rate_pct: 0.021, open_interest_usd: 2210000000 },
    ];
    marketSeed.forEach((m, idx) => {
      this.marketData.push({ market_data_id: idx + 1, ...m });
      const regimeLabel =
        m.daily_return_pct <= -3.0 || Math.abs(m.daily_return_pct) >= 2.5
          ? "Sharp Crash / Trend"
          : m.iv_percentile >= 70.0
            ? "High-Vol Expansion"
            : "Low-Vol Range";
      this.marketRegimes.push({
        regime_id: idx + 1,
        trade_date: m.trade_date,
        regime_label: regimeLabel,
        volatility_score: m.implied_vol_pct,
        trend_strength: roundNum(Math.abs(m.daily_return_pct) * 15.0, 2),
      });
    });

    const rawReturns: Array<[string, string, number, number, number]> = [
      ["STRAT_BTC_STRANGLE", "2026-11-24", 0.85, 100.85, 0.0],
      ["STRAT_BTC_STRANGLE", "2026-11-25", 0.9, 101.76, 0.0],
      ["STRAT_BTC_STRANGLE", "2026-11-26", 0.75, 102.52, 0.0],
      ["STRAT_BTC_STRANGLE", "2026-11-27", 0.95, 103.49, 0.0],
      ["STRAT_BTC_STRANGLE", "2026-11-28", 0.88, 104.4, 0.0],
      ["STRAT_BTC_STRANGLE", "2026-11-29", -2.4, 101.9, -2.4],
      ["STRAT_BTC_STRANGLE", "2026-11-30", -9.8, 91.91, -11.96],
      ["STRAT_BTC_STRANGLE", "2026-12-01", -3.5, 88.7, -15.04],
      ["STRAT_BTC_STRANGLE", "2026-12-02", -1.2, 87.63, -16.06],
      ["STRAT_BTC_STRANGLE", "2026-12-03", 1.1, 88.6, -15.14],
      ["STRAT_BTC_STRANGLE", "2026-12-04", 0.95, 89.44, -14.33],
      ["STRAT_BTC_STRANGLE", "2026-12-05", 0.92, 90.26, -13.55],
      ["STRAT_BTC_STRANGLE", "2026-12-06", 0.85, 91.03, -12.81],
      ["STRAT_BTC_STRANGLE", "2026-12-07", -2.8, 88.48, -15.25],
      ["STRAT_BTC_STRANGLE", "2026-12-08", -1.9, 86.8, -16.86],

      ["STRAT_ETH_PUTSELL", "2026-11-24", 0.92, 100.92, 0.0],
      ["STRAT_ETH_PUTSELL", "2026-11-25", 1.05, 101.98, 0.0],
      ["STRAT_ETH_PUTSELL", "2026-11-26", 0.65, 102.64, 0.0],
      ["STRAT_ETH_PUTSELL", "2026-11-27", 1.1, 103.77, 0.0],
      ["STRAT_ETH_PUTSELL", "2026-11-28", 0.95, 104.76, 0.0],
      ["STRAT_ETH_PUTSELL", "2026-11-29", -2.9, 101.72, -2.9],
      ["STRAT_ETH_PUTSELL", "2026-11-30", -11.4, 90.12, -13.97],
      ["STRAT_ETH_PUTSELL", "2026-12-01", -4.2, 86.34, -17.58],
      ["STRAT_ETH_PUTSELL", "2026-12-02", -0.9, 85.56, -18.33],
      ["STRAT_ETH_PUTSELL", "2026-12-03", 1.25, 86.63, -17.31],
      ["STRAT_ETH_PUTSELL", "2026-12-04", 1.02, 87.51, -16.46],
      ["STRAT_ETH_PUTSELL", "2026-12-05", 0.98, 88.37, -15.64],
      ["STRAT_ETH_PUTSELL", "2026-12-06", 0.8, 89.08, -14.97],
      ["STRAT_ETH_PUTSELL", "2026-12-07", -3.1, 86.32, -17.6],
      ["STRAT_ETH_PUTSELL", "2026-12-08", -2.2, 84.42, -19.42],

      ["STRAT_TREND_FUT", "2026-11-24", -0.25, 99.75, -0.25],
      ["STRAT_TREND_FUT", "2026-11-25", -0.2, 99.55, -0.45],
      ["STRAT_TREND_FUT", "2026-11-26", -0.3, 99.25, -0.75],
      ["STRAT_TREND_FUT", "2026-11-27", 0.15, 99.4, -0.6],
      ["STRAT_TREND_FUT", "2026-11-28", -0.15, 99.25, -0.75],
      ["STRAT_TREND_FUT", "2026-11-29", 1.8, 101.04, 0.0],
      ["STRAT_TREND_FUT", "2026-11-30", 6.4, 107.5, 0.0],
      ["STRAT_TREND_FUT", "2026-12-01", 2.9, 110.62, 0.0],
      ["STRAT_TREND_FUT", "2026-12-02", 0.8, 111.51, 0.0],
      ["STRAT_TREND_FUT", "2026-12-03", -0.35, 111.12, -0.35],
      ["STRAT_TREND_FUT", "2026-12-04", -0.2, 110.89, -0.55],
      ["STRAT_TREND_FUT", "2026-12-05", -0.18, 110.69, -0.73],
      ["STRAT_TREND_FUT", "2026-12-06", -0.22, 110.45, -0.95],
      ["STRAT_TREND_FUT", "2026-12-07", 2.35, 113.05, 0.0],
      ["STRAT_TREND_FUT", "2026-12-08", 1.45, 114.69, 0.0],

      ["STRAT_VOL_HEDGE", "2026-11-24", -0.3, 99.7, -0.3],
      ["STRAT_VOL_HEDGE", "2026-11-25", -0.25, 99.45, -0.55],
      ["STRAT_VOL_HEDGE", "2026-11-26", -0.2, 99.25, -0.75],
      ["STRAT_VOL_HEDGE", "2026-11-27", -0.15, 99.1, -0.9],
      ["STRAT_VOL_HEDGE", "2026-11-28", -0.2, 98.9, -1.1],
      ["STRAT_VOL_HEDGE", "2026-11-29", 1.4, 100.29, 0.0],
      ["STRAT_VOL_HEDGE", "2026-11-30", 4.8, 105.1, 0.0],
      ["STRAT_VOL_HEDGE", "2026-12-01", 2.1, 107.31, 0.0],
      ["STRAT_VOL_HEDGE", "2026-12-02", 1.5, 108.92, 0.0],
      ["STRAT_VOL_HEDGE", "2026-12-03", -0.3, 108.59, -0.3],
      ["STRAT_VOL_HEDGE", "2026-12-04", -0.25, 108.32, -0.55],
      ["STRAT_VOL_HEDGE", "2026-12-05", -0.2, 108.1, -0.75],
      ["STRAT_VOL_HEDGE", "2026-12-06", -0.15, 107.94, -0.9],
      ["STRAT_VOL_HEDGE", "2026-12-07", 2.6, 110.75, 0.0],
      ["STRAT_VOL_HEDGE", "2026-12-08", 2.15, 113.13, 0.0],
    ];
    rawReturns.forEach(([strategy_id, trade_date, daily_pnl_pct, cumulative_equity, drawdown_pct], idx) => {
      this.strategyReturns.push({
        return_id: idx + 1,
        strategy_id,
        trade_date,
        daily_pnl_pct,
        cumulative_equity,
        drawdown_pct,
      });
    });

    const updatedAt = "2026-12-08T00:00:00";
    this.instruments.set("BTCUSD", {
      symbol: "BTCUSD",
      display_name: "Bitcoin Perpetual",
      segment: "PERP",
      contract_size: 1.0,
      contract_unit: "USD",
      tick_size: 0.5,
      margin_pct: 10.0,
      is_placeholder: true,
      source: "PLACEHOLDER - not verified against a Delta Exchange contract file. Replace before live sizing.",
      updated_at: updatedAt,
    });
    this.instruments.set("ETHUSD", {
      symbol: "ETHUSD",
      display_name: "Ether Perpetual",
      segment: "PERP",
      contract_size: 1.0,
      contract_unit: "USD",
      tick_size: 0.01,
      margin_pct: 10.0,
      is_placeholder: true,
      source: "PLACEHOLDER - not verified against a Delta Exchange contract file. Replace before live sizing.",
      updated_at: updatedAt,
    });
  }

  private seedDemoStream(): void {
    const settings = getSettings();
    const now = new Date();
    const trades = 120;
    const shiftAfter = 90;
    const mu = 60.0;
    const sd = 500.0;
    const shiftPenalty = 2.0;
    const rng = createSeededRng(7);

    const bot: BotInstance = {
      bot_id: "BOT_DEMO_01",
      user_id: "USR_AARAV",
      strategy_id: "STRAT_BTC_STRANGLE",
      subscription_id: 1,
      status: "RUNNING",
      current_lot_multiplier: 1.0,
      max_lots: null,
      started_at: new Date(now.getTime() - trades * 60_000).toISOString().replace(/\.\d{3}Z$/, ""),
      paused_at: null,
      paused_reason: null,
      last_scored_at: null,
    };
    this.botInstances.set(bot.bot_id, bot);

    const startMs = now.getTime() - trades * 60_000;
    for (let i = 0; i < trades; i++) {
      const shifted = i >= shiftAfter;
      const realised =
        mu + sd * gaussFromRng(rng) - (shifted ? mu * shiftPenalty * 3.2 : 0.0);
      const filledAt = new Date(startMs + i * 60_000);
      const filledAtStr = filledAt.toISOString().replace(/\.\d{3}Z$/, "");

      this.createFill({
        bot_id: bot.bot_id,
        filled_at: filledAtStr,
        symbol: "BTCUSD",
        side: i % 2 === 0 ? "SELL" : "BUY",
        quantity: roundNum(Math.abs(1.0 + 0.1 * gaussFromRng(rng)) || 1.0, 4),
        lots: 1.0,
        price: roundNum(90000 + 250 * gaussFromRng(rng), 4),
        realised_pnl_pct: roundNum(realised, 4),
        expected_pnl_pct: roundNum(mu, 4),
        slippage_bps: roundNum(Math.abs(2.0 + gaussFromRng(rng)), 2),
      });

      const recent = this.recentFills(bot.bot_id, settings.guardWindowTrades);
      const realisedList = recent.map((f) => f.realised_pnl_pct);
      const expectedList = recent.map((f) => f.expected_pnl_pct);
      const expectedMu =
        expectedList.reduce((a, b) => a + b, 0) / expectedList.length;
      const noise = stdev(realisedList);

      const drift = computeDrift(realisedList, {
        expectedPctPerTrade: expectedMu,
        noiseSd: noise,
        window: settings.guardWindowTrades,
        throttleZ: settings.guardThrottleZ,
        pauseZ: settings.guardPauseZ,
      });

      const insufficient = !drift.window_complete || drift.noise_sd <= 0;
      const score = insufficient ? null : roundNum(drift.display_score, 2);
      const zone = insufficient ? null : drift.zone;
      let actionTaken: string | null = null;

      if (!insufficient && zone !== null) {
        const [nextStatus, nextMultiplier, trigger] = guardTransition(bot.status, zone);
        if (trigger !== null && nextMultiplier !== null) {
          actionTaken = trigger;
          const before = bot.current_lot_multiplier;
          const strat = this.strategies.get(bot.strategy_id);
          const facts = {
            strategy_name: strat ? strat.strategy_name : bot.strategy_id,
            bot_id: bot.bot_id,
            trigger_type: trigger,
            score: score ?? 0.0,
            window_trades: drift.window_trades,
            before_multiplier: before,
            after_multiplier: nextMultiplier,
            opened_at: filledAt,
          };
          this.insertIncident({
            bot_id: bot.bot_id,
            passport_id: null,
            opened_at: filledAtStr,
            trigger_type: trigger,
            score_at_trigger: score ?? 0.0,
            action_taken: trigger,
            window_trades: drift.window_trades,
            before_multiplier: before,
            after_multiplier: nextMultiplier,
            facts_json: JSON.stringify({
              ...facts,
              opened_at: filledAtStr,
            }),
            report_text: narrateIncident(facts),
            notified_via: null,
            notify_status: "NOT_SENT",
            acknowledged_at: null,
            resolved_at: null,
          });
          bot.status = nextStatus;
          bot.current_lot_multiplier = nextMultiplier;
          bot.last_scored_at = filledAtStr;
          if (nextStatus === "PAUSED") {
            bot.paused_at = filledAtStr;
            bot.paused_reason = `Drift score ${score} exceeded pause threshold ${settings.guardPauseZ}`;
          }
        } else if (nextMultiplier !== null) {
          bot.status = nextStatus;
          bot.current_lot_multiplier = nextMultiplier;
          bot.last_scored_at = filledAtStr;
        } else {
          bot.last_scored_at = filledAtStr;
        }
      }

      this.recordDrift({
        bot_id: bot.bot_id,
        scored_at: filledAtStr,
        window_trades: drift.window_trades,
        window_complete: drift.window_complete,
        shortfall_pct: roundNum(drift.shortfall_pct, 4),
        noise_sd: roundNum(drift.noise_sd, 4),
        z_score: score ?? 0.0,
        zone: zone ?? STATUS_COLLECTING_FALLBACK,
        action_taken: actionTaken,
      });
    }
  }

  listStrategies(): Strategy[] {
    return [...this.strategies.values()].sort((a, b) =>
      a.strategy_id.localeCompare(b.strategy_id)
    );
  }

  getStrategy(strategyId: string): Strategy | null {
    return this.strategies.get(strategyId) ?? null;
  }

  listReturns(strategyId: string): StrategyReturn[] {
    return this.strategyReturns
      .filter((r) => r.strategy_id === strategyId)
      .sort((a, b) => a.trade_date.localeCompare(b.trade_date));
  }

  listReturnsAsOf(strategyId: string, asOfDate: string): StrategyReturn[] {
    return this.strategyReturns
      .filter((r) => r.strategy_id === strategyId && r.trade_date <= asOfDate)
      .sort((a, b) => a.trade_date.localeCompare(b.trade_date));
  }

  regimeFitFor(strategyId: string): RegimeFitRow[] {
    const strat = this.strategies.get(strategyId);
    if (!strat) return [];
    const regimeByDate = new Map(
      this.marketRegimes.map((mr) => [mr.trade_date, mr.regime_label])
    );

    const groups = new Map<string, number[]>();
    for (const r of this.strategyReturns) {
      if (r.strategy_id !== strategyId) continue;
      const label = regimeByDate.get(r.trade_date);
      if (!label) continue;
      const list = groups.get(label) ?? [];
      list.push(r.daily_pnl_pct);
      groups.set(label, list);
    }

    const rows: RegimeFitRow[] = [];
    for (const [regimeLabel, pnls] of groups.entries()) {
      const days = pnls.length;
      const avg = pnls.reduce((a, b) => a + b, 0) / days;
      const wins = pnls.filter((v) => v > 0).length;
      const winRate = (wins * 100.0) / days;
      const fitScore =
        winRate >= 75 && avg > 0 ? 92.0 : winRate >= 50 && avg > 0 ? 74.0 : 22.0;

      rows.push({
        StrategyID: strat.strategy_id,
        StrategyName: strat.strategy_name,
        StrategyType: strat.strategy_type,
        PrimaryAsset: strat.primary_asset,
        HeadlineReturnPct: strat.headline_return_pct,
        SharpeRatio: strat.sharpe_ratio,
        MaxDrawdownPct: strat.max_drawdown_pct,
        RegimeLabel: regimeLabel,
        TradingDays: days,
        AvgDailyReturnPct: roundNum(avg, 4),
        RegimeWinRatePct: roundNum(winRate, 2),
        RegimeFitScorePct: fitScore,
      });
    }

    return rows.sort((a, b) => a.RegimeLabel.localeCompare(b.RegimeLabel));
  }

  listMarketSnapshot(symbol: string, limit: number): {
    symbol: string;
    regime: string | null;
    latest_date: string | null;
    market: Array<{
      date: string;
      close: number;
      iv_percentile: number;
      daily_return_pct: number;
      implied_vol_pct: number;
    }>;
  } {
    const normalized = symbol.trim().toUpperCase() || "BTCUSD";
    const rows = this.marketData
      .filter((m) => m.symbol.toUpperCase() === normalized)
      .sort((a, b) => a.trade_date.localeCompare(b.trade_date))
      .slice(-limit);
    const regimeByDate = new Map(
      this.marketRegimes.map((mr) => [mr.trade_date, mr.regime_label])
    );
    const latestRow = rows.length ? rows[rows.length - 1] : null;
    return {
      symbol: normalized,
      regime: latestRow ? regimeByDate.get(latestRow.trade_date) ?? null : null,
      latest_date: latestRow ? latestRow.trade_date : null,
      market: rows.map((r) => ({
        date: r.trade_date,
        close: r.close_price,
        iv_percentile: r.iv_percentile,
        daily_return_pct: r.daily_return_pct,
        implied_vol_pct: r.implied_vol_pct,
      })),
    };
  }

  getUser(userId: string): User | null {
    return this.users.get(userId) ?? null;
  }

  activeSubscription(userId: string, strategyId?: string): UserSubscription | null {
    const matches = this.userSubscriptions
      .filter(
        (sub) =>
          sub.user_id === userId &&
          sub.is_active &&
          (!strategyId || sub.strategy_id === strategyId)
      )
      .sort(
        (a, b) =>
          a.subscribed_on.localeCompare(b.subscribed_on) ||
          a.subscription_id - b.subscription_id
      );
    return matches[0] ?? null;
  }

  listSubscriptions(userId: string): Array<{ sub: UserSubscription; strat: Strategy }> {
    return this.userSubscriptions
      .filter((s) => s.user_id === userId)
      .sort((a, b) => a.subscription_id - b.subscription_id)
      .map((sub) => ({ sub, strat: this.strategies.get(sub.strategy_id)! }))
      .filter((pair) => Boolean(pair.strat));
  }

  getInstrument(symbol: string): Instrument | null {
    return this.instruments.get(symbol) ?? null;
  }

  listBots(userId?: string): BotInstance[] {
    return [...this.botInstances.values()]
      .filter((b) => !userId || b.user_id === userId)
      .sort((a, b) => a.bot_id.localeCompare(b.bot_id));
  }

  getBot(botId: string): BotInstance | null {
    return this.botInstances.get(botId) ?? null;
  }

  recentFills(botId: string, limit: number): BotFill[] {
    const rows = this.botFills
      .filter((f) => f.bot_id === botId)
      .sort(
        (a, b) =>
          b.filled_at.localeCompare(a.filled_at) || b.fill_id - a.fill_id
      )
      .slice(0, limit);
    return rows.reverse();
  }

  createFill(data: Omit<BotFill, "fill_id">): BotFill {
    const row: BotFill = {
      fill_id: this.nextFillId++,
      bot_id: data.bot_id,
      filled_at: data.filled_at,
      symbol: data.symbol,
      side: data.side,
      quantity: roundNum(data.quantity, 4),
      lots: roundNum(data.lots, 4),
      price: roundNum(data.price, 4),
      realised_pnl_pct: roundNum(data.realised_pnl_pct, 4),
      expected_pnl_pct: roundNum(data.expected_pnl_pct, 4),
      slippage_bps: data.slippage_bps !== null ? roundNum(data.slippage_bps, 2) : null,
    };
    this.botFills.push(row);
    return row;
  }

  recordDrift(data: Omit<DriftScore, "score_id">): DriftScore {
    const row: DriftScore = {
      score_id: this.nextScoreId++,
      ...data,
      shortfall_pct: roundNum(data.shortfall_pct, 4),
      noise_sd: roundNum(data.noise_sd, 4),
      z_score: roundNum(data.z_score, 4),
    };
    this.driftScores.push(row);
    return row;
  }

  recordPassport(
    data: Omit<PassportRun, "passport_id" | "created_at">
  ): PassportRun {
    const run: PassportRun = {
      passport_id: this.nextPassportId++,
      ...data,
      capital_inr: roundNum(data.capital_inr, 2),
      allocated_capital_inr: roundNum(data.allocated_capital_inr, 2),
      pd_drawdown_25_pct: roundNum(data.pd_drawdown_25_pct, 4),
      median_equity_inr: roundNum(data.median_equity_inr, 2),
      worst_drawdown_pct: roundNum(data.worst_drawdown_pct, 4),
      stop_level_inr: roundNum(data.stop_level_inr, 2),
      statistical_warning: data.statistical_warning
        ? data.statistical_warning.slice(0, 300)
        : null,
      created_at: nowIso(),
    };
    this.passportRuns.set(run.passport_id, run);
    return run;
  }

  getPassportRun(passportId: number): PassportRun | null {
    return this.passportRuns.get(passportId) ?? null;
  }

  listPassportRuns(opts: {
    userId?: string;
    strategyId?: string;
    limit?: number;
  }): PassportRun[] {
    const limit = opts.limit ?? 10;
    return [...this.passportRuns.values()]
      .filter(
        (r) =>
          (!opts.userId || r.user_id === opts.userId) &&
          (!opts.strategyId || r.strategy_id === opts.strategyId)
      )
      .sort(
        (a, b) =>
          b.created_at.localeCompare(a.created_at) ||
          b.passport_id - a.passport_id
      )
      .slice(0, limit);
  }

  activateCap(opts: {
    passport_id: number;
    user_id: string;
    strategy_id: string;
    max_lots: number;
    effective_from?: string;
    reason: string;
  }): PassportCap {
    for (const cap of this.passportCaps) {
      if (
        cap.user_id === opts.user_id &&
        cap.strategy_id === opts.strategy_id &&
        cap.is_active
      ) {
        cap.is_active = false;
      }
    }
    const created: PassportCap = {
      cap_id: this.nextCapId++,
      passport_id: opts.passport_id,
      user_id: opts.user_id,
      strategy_id: opts.strategy_id,
      max_lots: opts.max_lots,
      max_alloc_pct: null,
      effective_from: opts.effective_from ?? todayDateStr(),
      reason: opts.reason.slice(0, 300),
      is_active: true,
      created_at: nowIso(),
    };
    this.passportCaps.push(created);
    return created;
  }

  activeCap(userId: string, strategyId: string): PassportCap | null {
    const matches = this.passportCaps
      .filter(
        (c) =>
          c.user_id === userId &&
          c.strategy_id === strategyId &&
          c.is_active
      )
      .sort(
        (a, b) =>
          b.effective_from.localeCompare(a.effective_from) ||
          b.cap_id - a.cap_id
      );
    return matches[0] ?? null;
  }

  syncBotMaxLots(userId: string, strategyId: string, maxLots: number): void {
    for (const bot of this.botInstances.values()) {
      if (bot.user_id === userId && bot.strategy_id === strategyId) {
        bot.max_lots = maxLots;
      }
    }
  }

  listIncidents(botId?: string, limit = 50): Incident[] {
    return [...this.incidents.values()]
      .filter((i) => !botId || i.bot_id === botId)
      .sort(
        (a, b) =>
          b.opened_at.localeCompare(a.opened_at) ||
          b.incident_id - a.incident_id
      )
      .slice(0, limit);
  }

  getIncident(incidentId: number): Incident | null {
    return this.incidents.get(incidentId) ?? null;
  }

  insertIncident(data: Omit<Incident, "incident_id">): Incident {
    const inc: Incident = {
      incident_id: this.nextIncidentId++,
      ...data,
      score_at_trigger: roundNum(data.score_at_trigger, 4),
      before_multiplier: roundNum(data.before_multiplier, 2),
      after_multiplier: roundNum(data.after_multiplier, 2),
    };
    this.incidents.set(inc.incident_id, inc);
    return inc;
  }
}

export const store = new SentinelStore();
