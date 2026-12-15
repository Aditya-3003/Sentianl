"""API v1 contracts.

Design rules encoded here:
  * Every modelled number is either historical, simulated, or an assumption -
    and each block is labelled so a reader can tell which.
  * ``status`` is a first-class field: a feature may legitimately answer
    ``insufficient_data``, which is not an error and never renders as zero.
  * No infrastructure details (host, user, driver internals) leave the process.
"""

from __future__ import annotations

import datetime as dt

from pydantic import BaseModel, ConfigDict, Field

STATUS_OK = "ok"
STATUS_INSUFFICIENT = "insufficient_data"


# ---------------------------------------------------------------------------
# System
# ---------------------------------------------------------------------------
class DatabaseHealthOut(BaseModel):
    connected: bool
    message: str  # sanitised: no host, user, driver string or connection string


class HealthOut(BaseModel):
    status: str  # "ok" | "degraded"
    api: str
    version: str
    timestamp: dt.datetime
    database: DatabaseHealthOut


class ErrorOut(BaseModel):
    detail: str
    hint: str | None = None


# ---------------------------------------------------------------------------
# Strategies / history
# ---------------------------------------------------------------------------
class StrategyOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    strategy_id: str
    strategy_name: str
    strategy_type: str
    primary_asset: str
    ideal_regime: str
    headline_return_pct: float
    sharpe_ratio: float
    max_drawdown_pct: float


class RegimeFitOut(BaseModel):
    regime_label: str
    trading_days: int
    avg_daily_return_pct: float
    regime_win_rate_pct: float
    regime_fit_score_pct: float


class PerformancePointOut(BaseModel):
    trade_date: dt.date
    daily_pnl_pct: float
    cumulative_equity: float
    drawdown_pct: float


class StrategyPerformanceOut(BaseModel):
    strategy_id: str
    observation_count: int
    first_date: dt.date | None
    last_date: dt.date | None
    points: list[PerformancePointOut]
    warnings: list[str] = Field(default_factory=list)
    regime_fit: list[RegimeFitOut] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Fit Passport
# ---------------------------------------------------------------------------
class FitPassportRequest(BaseModel):
    strategy_id: str = Field(min_length=1, max_length=20)
    user_id: str = Field(default="USR_AARAV", min_length=1, max_length=20)
    capital_inr: float | None = Field(default=None, gt=0, le=10_000_000_000)
    allocated_inr: float | None = Field(default=None, gt=0, le=10_000_000_000)
    lots: int = Field(default=3, ge=1, le=200)
    horizon_days: int | None = Field(default=None, ge=1, le=1000)
    n_resamples: int | None = Field(default=None, ge=100, le=20000)
    seed: int | None = Field(default=None, ge=0)


class HistoricalBlock(BaseModel):
    """Facts read straight from StrategyReturns."""

    source_table: str
    observation_count: int
    first_date: dt.date | None
    last_date: dt.date | None
    total_return_pct: float | None
    max_drawdown_pct: float | None
    worst_day_pct: float | None
    best_day_pct: float | None
    positive_days: int | None
    negative_days: int | None


class SimulationOutcomes(BaseModel):
    p5_inr: float | None
    p50_inr: float
    p95_inr: float | None
    p5_return_pct: float | None
    p50_return_pct: float | None
    p95_return_pct: float | None


class SimulationBlock(BaseModel):
    """Simulated - explicitly not a forecast."""

    method: str
    n_resamples: int
    horizon_days: int
    seed: int
    model_version: str
    drawdown_threshold_pct: float
    probability_drawdown_exceeds_threshold: float
    worst_simulated_drawdown_pct: float
    outcomes: SimulationOutcomes
    disclaimer: str


class AssumptionsBlock(BaseModel):
    sizing_model: str
    capital_inr: float
    allocated_capital_inr: float
    lots_evaluated: int
    per_lot_exposure_inr: float
    drawdown_threshold_pct: float
    notes: list[str] = Field(default_factory=list)


class DataQualityBlock(BaseModel):
    sufficient: bool
    status: str
    observation_count: int
    min_observations: int
    reasons: list[str] = Field(default_factory=list)


class HistoricalSeriesPointOut(BaseModel):
    trade_date: dt.date
    daily_pnl_pct: float
    strategy_equity: float
    scaled_equity_inr: float
    peak_equity_inr: float
    strategy_drawdown_pct: float
    scaled_drawdown_pct: float


class FanBandPointOut(BaseModel):
    step: int
    p5_inr: float
    p25_inr: float
    p50_inr: float
    p75_inr: float
    p95_inr: float
    dd_p50_pct: float
    dd_p95_pct: float


class HistogramBinOut(BaseModel):
    bin_start: float
    bin_end: float
    count: int
    share: float


class PassportChartsOut(BaseModel):
    historical_series: list[HistoricalSeriesPointOut] = Field(default_factory=list)
    fan_series: list[FanBandPointOut] = Field(default_factory=list)
    sample_paths: list[list[float]] = Field(default_factory=list)
    ending_equity_bins: list[HistogramBinOut] = Field(default_factory=list)
    drawdown_bins: list[HistogramBinOut] = Field(default_factory=list)


class PassportSummaryOut(BaseModel):
    passport_id: int
    user_id: str
    strategy_id: str
    as_of_date: dt.date
    capital_inr: float
    allocated_capital_inr: float
    lots_evaluated: int
    horizon_days: int
    n_resamples: int
    seed: int
    probability_drawdown_exceeds_threshold: float
    median_equity_inr: float
    worst_drawdown_pct: float
    verdict: str
    safe_lots: int
    stop_level_inr: float
    observation_count: int
    created_at: dt.datetime


class FitPassportResponse(BaseModel):
    status: str
    persisted: bool
    passport_id: int | None
    strategy_id: str
    user_id: str
    historical: HistoricalBlock
    simulation: SimulationBlock | None
    assumptions: AssumptionsBlock
    data_quality: DataQualityBlock
    verdict: str | None
    safe_lots: int | None
    stop_level_inr: float | None
    warning: str | None
    charts: PassportChartsOut | None = None
    created_at: dt.datetime | None = None


# ---------------------------------------------------------------------------
# Bots / fills / drift
# ---------------------------------------------------------------------------
class BotOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    bot_id: str
    user_id: str
    strategy_id: str
    status: str
    current_lot_multiplier: float
    max_lots: int | None
    started_at: dt.datetime
    paused_at: dt.datetime | None
    paused_reason: str | None
    last_scored_at: dt.datetime | None


class FillCreate(BaseModel):
    filled_at: dt.datetime
    symbol: str = Field(min_length=1, max_length=20)
    side: str = Field(pattern="^(BUY|SELL)$")
    quantity: float = Field(gt=0, le=1_000_000)
    lots: float = Field(gt=0, le=1000)
    price: float = Field(gt=0, le=100_000_000)
    realised_pnl_pct: float = Field(ge=-100, le=100)
    expected_pnl_pct: float = Field(ge=-100, le=100)
    slippage_bps: float | None = Field(default=None, ge=-10_000, le=10_000)


class FillOut(BaseModel):
    fill_id: int
    bot_id: str
    filled_at: dt.datetime
    symbol: str
    side: str
    quantity: float
    lots: float
    price: float
    realised_pnl_pct: float
    expected_pnl_pct: float
    slippage_bps: float | None


class DriftThresholds(BaseModel):
    window_trades: int
    throttle_z: float
    pause_z: float


class DriftOut(BaseModel):
    status: str
    bot_id: str
    strategy_id: str
    score: float | None
    zone: str | None
    window_complete: bool
    window_trades: int
    observed_trades: int
    noise_sd: float | None
    shortfall_pct: float | None
    expected_pct_per_trade: float | None
    as_of: dt.datetime | None
    bot_state: BotOut
    thresholds: DriftThresholds
    reasons: list[str] = Field(default_factory=list)


class FillAcceptedOut(BaseModel):
    accepted: bool
    fill: FillOut
    drift: DriftOut
    incident_id: int | None


# ---------------------------------------------------------------------------
# Size cap
# ---------------------------------------------------------------------------
class SizeCheckRequest(BaseModel):
    requested_lots: int = Field(ge=0, le=1000)
    allow_trim: bool = True


class SizeCheckResponse(BaseModel):
    status: str  # allowed | trim_recommended | blocked | insufficient_data
    requested_lots: int
    max_lots: int | None
    effective_lots: int | None
    explanation: str
    cap_id: int | None
    passport_id: int | None
    enforced: bool


# ---------------------------------------------------------------------------
# Incidents / reports
# ---------------------------------------------------------------------------
class IncidentOut(BaseModel):
    incident_id: int
    bot_id: str
    strategy_id: str | None
    passport_id: int | None
    opened_at: dt.datetime
    trigger_type: str
    score_at_trigger: float
    action_taken: str
    window_trades: int | None
    before_multiplier: float
    after_multiplier: float
    acknowledged_at: dt.datetime | None
    resolved_at: dt.datetime | None


class IncidentAckOut(BaseModel):
    incident_id: int
    acknowledged_at: dt.datetime
    already_acknowledged: bool


class ReportOut(BaseModel):
    report_id: int
    incident_id: int
    bot_id: str
    strategy_id: str | None
    opened_at: dt.datetime
    trigger_type: str
    score_at_trigger: float
    action_taken: str
    before_multiplier: float
    after_multiplier: float
    window_trades: int | None
    facts: dict
    narration: str | None
    narration_available: bool


# ---------------------------------------------------------------------------
# Account
# ---------------------------------------------------------------------------
class SubscriptionOut(BaseModel):
    subscription_id: int
    strategy_id: str
    strategy_name: str
    allocated_capital: float
    is_active: bool
    subscribed_on: dt.date


class MeOut(BaseModel):
    user_id: str
    user_name: str
    total_capital_inr: float
    subscriptions: list[SubscriptionOut]
