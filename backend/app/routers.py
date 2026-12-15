"""API v1.

Rules enforced in this module:
  * No arithmetic. Every number arrives from ``services`` or a table.
  * No silent fallbacks. Missing data yields ``status="insufficient_data"``;
    missing entities yield 404; a missing database yields 503.
  * No writes to the project's existing tables. The only writes are to
    PassportRuns, PassportCaps, BotFills, DriftScores and Incidents.
  * No broker, no order routing, no trade execution - size checks are advisory.
"""

from __future__ import annotations

import datetime as dt
import json
from collections.abc import Iterator

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy.orm import Session

from . import repositories as repo
from . import services
from .config import get_settings
from .models import BotInstance, Incident
from .schemas import (
    AssumptionsBlock,
    BotOut,
    DataQualityBlock,
    DatabaseHealthOut,
    DriftOut,
    DriftThresholds,
    ErrorOut,
    FanBandPointOut,
    FillAcceptedOut,
    FillCreate,
    FillOut,
    FitPassportRequest,
    FitPassportResponse,
    HealthOut,
    HistoricalBlock,
    HistoricalSeriesPointOut,
    HistogramBinOut,
    IncidentAckOut,
    IncidentOut,
    MeOut,
    PassportChartsOut,
    PassportSummaryOut,
    PerformancePointOut,
    RegimeFitOut,
    ReportOut,
    SimulationBlock,
    SimulationOutcomes,
    SizeCheckRequest,
    SizeCheckResponse,
    STATUS_INSUFFICIENT,
    STATUS_OK,
    StrategyOut,
    StrategyPerformanceOut,
    SubscriptionOut,
)

VERSION = "0.2.0"

router = APIRouter(prefix="/api/v1")


# ---------------------------------------------------------------------------
# Dependencies and helpers
# ---------------------------------------------------------------------------
def _utcnow() -> dt.datetime:
    return dt.datetime.now(dt.UTC).replace(tzinfo=None)


def get_session(request: Request) -> Iterator[Session]:
    factory = getattr(request.app.state, "session_factory", None)
    if factory is None:
        raise HTTPException(
            status_code=503,
            detail="Database is not configured.",
            headers={"X-Sentinel-DB": "unconfigured"},
        )
    session = factory()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def _bot_or_404(session: Session, bot_id: str) -> BotInstance:
    bot = repo.get_bot(session, bot_id)
    if bot is None:
        raise HTTPException(status_code=404, detail=f"Unknown bot {bot_id!r}")
    return bot


def bot_out(bot: BotInstance) -> BotOut:
    return BotOut(
        bot_id=bot.bot_id,
        user_id=bot.user_id,
        strategy_id=bot.strategy_id,
        status=bot.status,
        current_lot_multiplier=float(bot.current_lot_multiplier),
        max_lots=bot.max_lots,
        started_at=bot.started_at,
        paused_at=bot.paused_at,
        paused_reason=bot.paused_reason,
        last_scored_at=bot.last_scored_at,
    )


def _incident_out(session: Session, incident: Incident) -> IncidentOut:
    bot = repo.get_bot(session, incident.bot_id)
    return IncidentOut(
        incident_id=incident.incident_id,
        bot_id=incident.bot_id,
        strategy_id=bot.strategy_id if bot else None,
        passport_id=incident.passport_id,
        opened_at=incident.opened_at,
        trigger_type=incident.trigger_type,
        score_at_trigger=float(incident.score_at_trigger),
        action_taken=incident.action_taken,
        window_trades=incident.window_trades,
        before_multiplier=float(incident.before_multiplier),
        after_multiplier=float(incident.after_multiplier),
        acknowledged_at=incident.acknowledged_at,
        resolved_at=incident.resolved_at,
    )


# ---------------------------------------------------------------------------
# Health
# ---------------------------------------------------------------------------
@router.get("/health", response_model=HealthOut, tags=["system"])
def health(request: Request) -> HealthOut:
    from . import db as db_module

    engine = getattr(request.app.state, "engine", None)
    connected, detail = db_module.ping(engine)
    if connected:
        message = "Database connection is healthy."
    elif engine is None:
        message = "Database is not configured on this deployment."
    else:
        # Sanitised: class of failure only, never host/user/driver/DSN text.
        kind = detail.split(":", 1)[0].strip() if detail else "connection failed"
        message = f"Database connection failed ({kind})."
    return HealthOut(
        status=STATUS_OK if connected else "degraded",
        api="reachable",
        version=VERSION,
        timestamp=_utcnow(),
        database=DatabaseHealthOut(connected=connected, message=message),
    )


# ---------------------------------------------------------------------------
# Strategies and recorded history
# ---------------------------------------------------------------------------
@router.get("/strategies", response_model=list[StrategyOut], tags=["strategies"])
def list_strategies(session: Session = Depends(get_session)) -> list[StrategyOut]:
    return [StrategyOut.model_validate(s) for s in repo.list_strategies(session)]


@router.get(
    "/strategies/{strategy_id}/performance",
    response_model=StrategyPerformanceOut,
    tags=["strategies"],
)
def strategy_performance(strategy_id: str, session: Session = Depends(get_session)) -> StrategyPerformanceOut:
    settings = get_settings()
    strategy = repo.get_strategy(session, strategy_id)
    if strategy is None:
        raise HTTPException(status_code=404, detail=f"Unknown strategy {strategy_id!r}")

    rows = repo.list_returns(session, strategy_id)
    if not rows:
        raise HTTPException(
            status_code=404,
            detail=f"Strategy {strategy_id!r} has no recorded returns in dbo.StrategyReturns.",
        )

    warnings: list[str] = []
    quality = services.assess_history(
        [float(r.daily_pnl_pct) for r in rows], min_observations=settings.passport_min_observations
    )
    warnings.extend(quality.reasons)

    series_min_dd = min(float(r.drawdown_pct) for r in rows)
    declared_dd = float(strategy.max_drawdown_pct)
    if abs(declared_dd - series_min_dd) > 0.5:
        warnings.append(
            f"Data conflict: Strategies.MaxDrawdownPct is {declared_dd:.2f} but the recorded series "
            f"bottoms at {series_min_dd:.2f}. Calculations use the recorded series."
        )

    fit = [
        RegimeFitOut(
            regime_label=row["RegimeLabel"],
            trading_days=int(row["TradingDays"]),
            avg_daily_return_pct=float(row["AvgDailyReturnPct"]),
            regime_win_rate_pct=float(row["RegimeWinRatePct"]),
            regime_fit_score_pct=float(row["RegimeFitScorePct"]),
        )
        for row in repo.regime_fit_for(session, strategy_id)
    ]

    return StrategyPerformanceOut(
        strategy_id=strategy_id,
        observation_count=len(rows),
        first_date=rows[0].trade_date,
        last_date=rows[-1].trade_date,
        points=[
            PerformancePointOut(
                trade_date=r.trade_date,
                daily_pnl_pct=float(r.daily_pnl_pct),
                cumulative_equity=float(r.cumulative_equity),
                drawdown_pct=float(r.drawdown_pct),
            )
            for r in rows
        ],
        warnings=warnings,
        regime_fit=fit,
    )


# ---------------------------------------------------------------------------
# Fit Passport
# ---------------------------------------------------------------------------
def _historical_block(rows) -> HistoricalBlock:
    stats = services.historical_stats([float(r.daily_pnl_pct) for r in rows])
    return HistoricalBlock(
        source_table="dbo.StrategyReturns",
        observation_count=stats.observation_count,
        first_date=rows[0].trade_date,
        last_date=rows[-1].trade_date,
        total_return_pct=stats.total_return_pct,
        max_drawdown_pct=stats.max_drawdown_pct,
        worst_day_pct=stats.worst_day_pct,
        best_day_pct=stats.best_day_pct,
        positive_days=stats.positive_days,
        negative_days=stats.negative_days,
    )


def _charts_out(
    rows,
    *,
    allocated_capital_inr: float,
    lots: int,
    sim_details: services.PassportChartData | None = None,
) -> PassportChartsOut:
    obs = [
        services.HistoricalObservation(
            trade_date=r.trade_date,
            daily_pnl_pct=float(r.daily_pnl_pct),
        )
        for r in rows
    ]
    hist_series = [
        HistoricalSeriesPointOut(
            trade_date=p.trade_date,
            daily_pnl_pct=p.daily_pnl_pct,
            strategy_equity=p.strategy_equity,
            scaled_equity_inr=p.scaled_equity_inr,
            peak_equity_inr=p.peak_equity_inr,
            strategy_drawdown_pct=p.strategy_drawdown_pct,
            scaled_drawdown_pct=p.scaled_drawdown_pct,
        )
        for p in services.build_historical_series(
            obs, allocated_capital_inr=allocated_capital_inr, lots=lots
        )
    ]
    if sim_details is None:
        return PassportChartsOut(historical_series=hist_series)
    return PassportChartsOut(
        historical_series=hist_series,
        fan_series=[
            FanBandPointOut(
                step=pt.step,
                p5_inr=pt.p5_inr,
                p25_inr=pt.p25_inr,
                p50_inr=pt.p50_inr,
                p75_inr=pt.p75_inr,
                p95_inr=pt.p95_inr,
                dd_p50_pct=pt.dd_p50_pct,
                dd_p95_pct=pt.dd_p95_pct,
            )
            for pt in sim_details.fan_series
        ],
        sample_paths=[list(path) for path in sim_details.sample_paths],
        ending_equity_bins=[
            HistogramBinOut(
                bin_start=b.bin_start,
                bin_end=b.bin_end,
                count=b.count,
                share=b.share,
            )
            for b in sim_details.ending_equity_bins
        ],
        drawdown_bins=[
            HistogramBinOut(
                bin_start=b.bin_start,
                bin_end=b.bin_end,
                count=b.count,
                share=b.share,
            )
            for b in sim_details.drawdown_bins
        ],
    )


@router.get("/fit-passport", response_model=list[PassportSummaryOut], tags=["fit-passport"])
def list_fit_passports(
    user_id: str | None = Query(default=None, max_length=20),
    strategy_id: str | None = Query(default=None, max_length=20),
    limit: int = Query(default=10, ge=1, le=50),
    session: Session = Depends(get_session),
) -> list[PassportSummaryOut]:
    runs = repo.list_passport_runs(session, user_id=user_id, strategy_id=strategy_id, limit=limit)
    return [
        PassportSummaryOut(
            passport_id=run.passport_id,
            user_id=run.user_id,
            strategy_id=run.strategy_id,
            as_of_date=run.as_of_date,
            capital_inr=float(run.capital_inr),
            allocated_capital_inr=float(run.allocated_capital_inr),
            lots_evaluated=run.lots_evaluated,
            horizon_days=run.horizon_days,
            n_resamples=run.n_resamples,
            seed=run.seed,
            probability_drawdown_exceeds_threshold=float(run.pd_drawdown_25_pct),
            median_equity_inr=float(run.median_equity_inr),
            worst_drawdown_pct=float(run.worst_drawdown_pct),
            verdict=run.verdict,
            safe_lots=run.safe_lots,
            stop_level_inr=float(run.stop_level_inr),
            observation_count=run.observation_count,
            created_at=run.created_at,
        )
        for run in runs
    ]


@router.post("/fit-passport/analyze", response_model=FitPassportResponse, tags=["fit-passport"])
def analyze_fit_passport(
    payload: FitPassportRequest, session: Session = Depends(get_session)
) -> FitPassportResponse:
    settings = get_settings()

    strategy = repo.get_strategy(session, payload.strategy_id)
    if strategy is None:
        raise HTTPException(status_code=404, detail=f"Unknown strategy {payload.strategy_id!r}")
    user = repo.get_user(session, payload.user_id)
    if user is None:
        raise HTTPException(status_code=404, detail=f"Unknown user {payload.user_id!r}")

    rows = repo.list_returns(session, payload.strategy_id)
    subscription = repo.active_subscription(session, payload.user_id, payload.strategy_id)
    capital = float(payload.capital_inr if payload.capital_inr is not None else user.total_capital_inr)
    if payload.allocated_inr is not None:
        allocated = float(payload.allocated_inr)
    elif payload.capital_inr is not None:
        allocated = float(payload.capital_inr)
    else:
        allocated = float(subscription.allocated_capital if subscription else capital)

    horizon = payload.horizon_days or settings.passport_horizon_days
    n_resamples = payload.n_resamples or settings.passport_n_resamples

    assumptions = AssumptionsBlock(
        sizing_model=(
            "Equity is allocated_capital and each lot scales that exposure linearly: "
            "equity_t = allocated * (1 + lots * cumulative_return_pct/100)."
        ),
        capital_inr=capital,
        allocated_capital_inr=allocated,
        lots_evaluated=payload.lots,
        per_lot_exposure_inr=allocated,
        drawdown_threshold_pct=round(settings.passport_dd_limit * 100, 2),
        notes=[
            "Resampling is i.i.d. with replacement over recorded daily returns; path dependence "
            "within the sample is not preserved.",
            "Simulated outcomes are not a forecast and imply no guarantee of future performance.",
        ],
    )

    if not rows:
        empty = HistoricalBlock(
            source_table="dbo.StrategyReturns",
            observation_count=0,
            first_date=None,
            last_date=None,
            total_return_pct=None,
            max_drawdown_pct=None,
            worst_day_pct=None,
            best_day_pct=None,
            positive_days=None,
            negative_days=None,
        )
        return FitPassportResponse(
            status=STATUS_INSUFFICIENT,
            persisted=False,
            passport_id=None,
            strategy_id=payload.strategy_id,
            user_id=payload.user_id,
            historical=empty,
            simulation=None,
            assumptions=assumptions,
            data_quality=DataQualityBlock(
                sufficient=False,
                status=STATUS_INSUFFICIENT,
                observation_count=0,
                min_observations=settings.passport_min_observations,
                reasons=[
                    f"Strategy {payload.strategy_id!r} has no rows in dbo.StrategyReturns, so no "
                    "drawdown distribution can be estimated."
                ],
            ),
            verdict=None,
            safe_lots=None,
            stop_level_inr=None,
            warning="No verdict produced: there is no recorded history to analyse.",
        )

    returns = [float(r.daily_pnl_pct) for r in rows]
    observations = [
        services.HistoricalObservation(trade_date=r.trade_date, daily_pnl_pct=float(r.daily_pnl_pct))
        for r in rows
    ]
    historical = _historical_block(rows)
    quality = services.validate_history_rows(
        observations, min_observations=settings.passport_min_observations
    )
    ratio = len(returns) / settings.passport_min_observations

    if not quality.sufficient:
        return FitPassportResponse(
            status=STATUS_INSUFFICIENT,
            persisted=False,
            passport_id=None,
            strategy_id=payload.strategy_id,
            user_id=payload.user_id,
            historical=historical,
            simulation=None,
            assumptions=assumptions,
            data_quality=DataQualityBlock(
                sufficient=False,
                status=STATUS_INSUFFICIENT,
                observation_count=quality.observation_count,
                min_observations=settings.passport_min_observations,
                reasons=list(quality.reasons),
            ),
            verdict=None,
            safe_lots=None,
            stop_level_inr=None,
            warning=(
                "No verdict produced. Historical figures above are factual; a drawdown "
                "probability from this sample would describe the sample, not the strategy. "
                f"The record holds {len(returns)} of {settings.passport_min_observations} "
                f"required observations ({ratio:.0%})."
            ),
            charts=_charts_out(rows, allocated_capital_inr=allocated, lots=payload.lots),
        )

    metrics, result = services.evaluate_passport(
        returns,
        allocated_capital_inr=allocated,
        lots=payload.lots,
        n_resamples=n_resamples,
        horizon_days=horizon,
        dd_limit=settings.passport_dd_limit,
        strong_fit_max=settings.passport_strong_fit_max,
        mismatch_min=settings.passport_mismatch_min,
        max_safe_lots=settings.passport_max_safe_lots,
        min_observations=settings.passport_min_observations,
        seed=payload.seed,
    )
    percentiles = services.outcome_percentiles(
        result, allocated_capital_inr=allocated, lots=payload.lots
    )
    sim_details = services.simulate_passport_details(
        returns,
        allocated_capital_inr=allocated,
        lots=payload.lots,
        n_resamples=n_resamples,
        horizon_days=horizon,
        seed=metrics.seed,
    )

    run = repo.record_passport(
        session,
        user_id=payload.user_id,
        strategy_id=payload.strategy_id,
        as_of_date=rows[-1].trade_date,
        capital_inr=capital,
        allocated_capital_inr=allocated,
        lots_evaluated=payload.lots,
        horizon_days=horizon,
        n_resamples=n_resamples,
        seed=metrics.seed,
        probability=metrics.probability_dd_breach,
        median_equity_inr=metrics.median_equity_inr,
        worst_drawdown_pct=metrics.worst_drawdown_pct,
        verdict=metrics.verdict,
        safe_lots=metrics.safe_lots,
        stop_level_inr=metrics.stop_level_inr,
        observation_count=metrics.observation_count,
        statistical_warning=metrics.statistical_warning,
        model_version=settings.passport_model_version,
    )

    repo.activate_cap(
        session,
        passport_id=run.passport_id,
        user_id=payload.user_id,
        strategy_id=payload.strategy_id,
        max_lots=metrics.safe_lots,
        effective_from=_utcnow().date(),
        reason=(
            f"Passport {run.passport_id}: verdict '{metrics.verdict}', "
            f"P(DD>{settings.passport_dd_limit:.0%})={metrics.probability_dd_breach:.3f}, "
            f"{metrics.observation_count} observations"
        ),
    )
    repo.sync_bot_max_lots(
        session,
        user_id=payload.user_id,
        strategy_id=payload.strategy_id,
        max_lots=metrics.safe_lots,
    )

    return FitPassportResponse(
        status=STATUS_OK,
        persisted=True,
        passport_id=run.passport_id,
        strategy_id=payload.strategy_id,
        user_id=payload.user_id,
        historical=historical,
        simulation=SimulationBlock(
            method="i.i.d. bootstrap with replacement over recorded daily returns",
            n_resamples=n_resamples,
            horizon_days=horizon,
            seed=metrics.seed,
            model_version=settings.passport_model_version,
            drawdown_threshold_pct=round(settings.passport_dd_limit * 100, 2),
            probability_drawdown_exceeds_threshold=metrics.probability_dd_breach,
            worst_simulated_drawdown_pct=metrics.worst_drawdown_pct,
            outcomes=SimulationOutcomes(
                p5_inr=percentiles.p5_inr,
                p50_inr=percentiles.p50_inr,
                p95_inr=percentiles.p95_inr,
                p5_return_pct=percentiles.p5_return_pct,
                p50_return_pct=percentiles.p50_return_pct,
                p95_return_pct=percentiles.p95_return_pct,
            ),
            disclaimer=(
                "Simulated distribution of this sample's returns, not a prediction. "
                "The same seed reproduces the same numbers."
            ),
        ),
        assumptions=assumptions,
        data_quality=DataQualityBlock(
            sufficient=True,
            status=STATUS_OK,
            observation_count=quality.observation_count,
            min_observations=settings.passport_min_observations,
            reasons=[],
        ),
        verdict=metrics.verdict,
        safe_lots=metrics.safe_lots,
        stop_level_inr=metrics.stop_level_inr,
        warning=(
            "Verdict is a statistical summary of the recorded sample. It is not advice, and it "
            "does not predict future returns."
        ),
        charts=_charts_out(
            rows, allocated_capital_inr=allocated, lots=payload.lots, sim_details=sim_details
        ),
        created_at=run.created_at,
    )


@router.get("/fit-passport/{passport_id}", response_model=FitPassportResponse, tags=["fit-passport"])
def get_fit_passport(passport_id: int, session: Session = Depends(get_session)) -> FitPassportResponse:
    settings = get_settings()
    run = repo.get_passport_run(session, passport_id)
    if run is None:
        raise HTTPException(status_code=404, detail=f"Unknown passport {passport_id}")

    rows = repo.list_returns_as_of(session, run.strategy_id, run.as_of_date)
    charts: PassportChartsOut | None = None
    if len(rows) == run.observation_count and rows:
        historical = _historical_block(rows)
        returns = [float(r.daily_pnl_pct) for r in rows]
        replayed = services.bootstrap_drawdowns(
            returns,
            n_resamples=run.n_resamples,
            horizon_days=run.horizon_days,
            seed=run.seed,
        )
        percentiles = services.outcome_percentiles(
            replayed,
            allocated_capital_inr=float(run.allocated_capital_inr),
            lots=run.lots_evaluated,
        )
        sim_details = services.simulate_passport_details(
            returns,
            allocated_capital_inr=float(run.allocated_capital_inr),
            lots=run.lots_evaluated,
            n_resamples=run.n_resamples,
            horizon_days=run.horizon_days,
            seed=run.seed,
        )
        charts = _charts_out(
            rows,
            allocated_capital_inr=float(run.allocated_capital_inr),
            lots=run.lots_evaluated,
            sim_details=sim_details,
        )
        outcomes = SimulationOutcomes(
            p5_inr=percentiles.p5_inr,
            p50_inr=float(run.median_equity_inr),
            p95_inr=percentiles.p95_inr,
            p5_return_pct=percentiles.p5_return_pct,
            p50_return_pct=percentiles.p50_return_pct,
            p95_return_pct=percentiles.p95_return_pct,
        )
        disclaimer = (
            "Simulated distribution re-derived deterministically from persisted seed and recorded "
            "daily returns up to as_of_date; not a prediction."
        )
    else:
        historical = HistoricalBlock(
            source_table="dbo.StrategyReturns",
            observation_count=run.observation_count,
            first_date=None,
            last_date=run.as_of_date,
            total_return_pct=None,
            max_drawdown_pct=None,
            worst_day_pct=None,
            best_day_pct=None,
            positive_days=None,
            negative_days=None,
        )
        outcomes = SimulationOutcomes(
            p5_inr=None,
            p50_inr=float(run.median_equity_inr),
            p95_inr=None,
            p5_return_pct=None,
            p50_return_pct=services.return_pct_from_equity(
                equity_inr=float(run.median_equity_inr),
                allocated_capital_inr=float(run.allocated_capital_inr),
            ),
            p95_return_pct=None,
        )
        disclaimer = (
            "Percentile bands are not persisted and the underlying return series has changed since "
            "this run; only the persisted median and breach probability are shown."
        )

    return FitPassportResponse(
        status=STATUS_OK,
        persisted=True,
        passport_id=run.passport_id,
        strategy_id=run.strategy_id,
        user_id=run.user_id,
        historical=historical,
        simulation=SimulationBlock(
            method="i.i.d. bootstrap with replacement over recorded daily returns",
            n_resamples=run.n_resamples,
            horizon_days=run.horizon_days,
            seed=run.seed,
            model_version=run.model_version,
            drawdown_threshold_pct=round(settings.passport_dd_limit * 100, 2),
            probability_drawdown_exceeds_threshold=float(run.pd_drawdown_25_pct),
            worst_simulated_drawdown_pct=float(run.worst_drawdown_pct),
            outcomes=outcomes,
            disclaimer=disclaimer,
        ),
        assumptions=AssumptionsBlock(
            sizing_model=(
                "Equity is allocated_capital and each lot scales that exposure linearly: "
                "equity_t = allocated * (1 + lots * cumulative_return_pct/100)."
            ),
            capital_inr=float(run.capital_inr),
            allocated_capital_inr=float(run.allocated_capital_inr),
            lots_evaluated=run.lots_evaluated,
            per_lot_exposure_inr=float(run.allocated_capital_inr),
            drawdown_threshold_pct=round(settings.passport_dd_limit * 100, 2),
            notes=["Reconstructed from dbo.PassportRuns."],
        ),
        data_quality=DataQualityBlock(
            sufficient=True,
            status=STATUS_OK,
            observation_count=run.observation_count,
            min_observations=settings.passport_min_observations,
            reasons=[],
        ),
        verdict=run.verdict,
        safe_lots=run.safe_lots,
        stop_level_inr=float(run.stop_level_inr),
        warning=run.statistical_warning,
        charts=charts,
        created_at=run.created_at,
    )


# ---------------------------------------------------------------------------
# Divergence Guard
# ---------------------------------------------------------------------------
def _drift_for_bot(session: Session, bot: BotInstance) -> DriftOut:
    settings = get_settings()
    fills = repo.recent_fills(session, bot.bot_id, settings.guard_window_trades)
    realised = [float(f.realised_pnl_pct) for f in fills]
    expected = [float(f.expected_pnl_pct) for f in fills]
    expected_mu = sum(expected) / len(expected) if expected else 0.0
    noise = services.stdev(realised)

    result = services.compute_drift(
        realised,
        expected_pct_per_trade=expected_mu,
        noise_sd=noise,
        window=settings.guard_window_trades,
        throttle_z=settings.guard_throttle_z,
        pause_z=settings.guard_pause_z,
    )

    reasons: list[str] = []
    if not result.window_complete:
        reasons.append(
            f"Collecting: {result.observed_trades} of {settings.guard_window_trades} fills observed. "
            "No drift score is reported until the rolling window is full."
        )
    if result.window_complete and result.noise_sd <= 0:
        reasons.append("Fill P&L has zero variance, so a z-score cannot be formed.")

    insufficient = not result.window_complete or result.noise_sd <= 0

    return DriftOut(
        status=STATUS_INSUFFICIENT if insufficient else STATUS_OK,
        bot_id=bot.bot_id,
        strategy_id=bot.strategy_id,
        score=None if insufficient else round(result.display_score, 2),
        zone=None if insufficient else result.zone,
        window_complete=result.window_complete,
        window_trades=settings.guard_window_trades,
        observed_trades=result.observed_trades,
        noise_sd=round(result.noise_sd, 4),
        shortfall_pct=round(result.shortfall_pct, 4),
        expected_pct_per_trade=round(expected_mu, 4),
        as_of=fills[-1].filled_at if fills else None,
        bot_state=bot_out(bot),
        thresholds=DriftThresholds(
            window_trades=settings.guard_window_trades,
            throttle_z=settings.guard_throttle_z,
            pause_z=settings.guard_pause_z,
        ),
        reasons=reasons,
    )


@router.get("/bots", response_model=list[BotOut], tags=["bots"])
def list_bots(
    user_id: str | None = Query(default=None, max_length=20),
    session: Session = Depends(get_session),
) -> list[BotOut]:
    return [bot_out(b) for b in repo.list_bots(session, user_id)]


@router.get("/bots/{bot_id}", response_model=BotOut, tags=["bots"])
def get_bot(bot_id: str, session: Session = Depends(get_session)) -> BotOut:
    return bot_out(_bot_or_404(session, bot_id))


@router.get("/bots/{bot_id}/drift", response_model=DriftOut, tags=["bots"])
def get_drift(bot_id: str, session: Session = Depends(get_session)) -> DriftOut:
    return _drift_for_bot(session, _bot_or_404(session, bot_id))


@router.post("/bots/{bot_id}/fills", response_model=FillAcceptedOut, tags=["bots"])
def record_fill(bot_id: str, payload: FillCreate, session: Session = Depends(get_session)) -> FillAcceptedOut:
    """Record a fill, score the rolling window, and escalate if a threshold is crossed.

    This endpoint stores what a bot reported. It never places, amends or cancels
    an order, and it holds no broker credentials.
    """
    settings = get_settings()
    bot = _bot_or_404(session, bot_id)

    if repo.get_instrument(session, payload.symbol) is None:
        raise HTTPException(
            status_code=422,
            detail=f"Unknown instrument {payload.symbol!r}; it is not present in dbo.Instruments.",
        )

    now = _utcnow()
    filled_at = payload.filled_at
    if filled_at.tzinfo is not None:
        filled_at = filled_at.astimezone(dt.UTC).replace(tzinfo=None)
    if filled_at > now + dt.timedelta(minutes=5):
        raise HTTPException(status_code=422, detail="filled_at is in the future.")
    if filled_at < now - dt.timedelta(days=365):
        raise HTTPException(status_code=422, detail="filled_at is more than a year old.")

    fill = repo.create_fill(
        session,
        bot_id=bot_id,
        filled_at=filled_at,
        symbol=payload.symbol,
        side=payload.side,
        quantity=payload.quantity,
        lots=payload.lots,
        price=payload.price,
        realised_pnl_pct=payload.realised_pnl_pct,
        expected_pnl_pct=payload.expected_pnl_pct,
        slippage_bps=payload.slippage_bps,
    )

    drift = _drift_for_bot(session, bot)
    incident_id: int | None = None
    action_taken: str | None = None

    if drift.status == STATUS_OK and drift.zone is not None:
        next_status, next_multiplier, trigger = services.guard_transition(bot.status, drift.zone)
        if trigger is not None and next_multiplier is not None:
            action_taken = trigger
            before = float(bot.current_lot_multiplier)
            strategy = repo.get_strategy(session, bot.strategy_id)
            facts = services.IncidentFacts(
                strategy_name=strategy.strategy_name if strategy else bot.strategy_id,
                bot_id=bot.bot_id,
                trigger_type=trigger,
                score=drift.score or 0.0,
                window_trades=drift.window_trades,
                before_multiplier=before,
                after_multiplier=next_multiplier,
                opened_at=now,
            )
            incident = repo.insert_incident(
                session,
                bot_id=bot.bot_id,
                passport_id=None,
                opened_at=now,
                trigger_type=trigger,
                score_at_trigger=drift.score or 0.0,
                action_taken=trigger,
                window_trades=drift.window_trades,
                before_multiplier=before,
                after_multiplier=next_multiplier,
                facts_json=json.dumps(facts.__dict__, default=str),
                report_text=services.narrate_incident(facts),
                notify_status="NOT_SENT",
            )
            incident_id = incident.incident_id

            bot.status = next_status
            bot.current_lot_multiplier = next_multiplier
            bot.last_scored_at = now
            if next_status == "PAUSED":
                bot.paused_at = now
                bot.paused_reason = (
                    f"Drift score {drift.score} exceeded pause threshold {settings.guard_pause_z}"
                )
            session.flush()
            drift.bot_state = bot_out(bot)
        elif next_multiplier is not None:
            bot.status = next_status
            bot.current_lot_multiplier = next_multiplier
            bot.last_scored_at = now
            session.flush()
            drift.bot_state = bot_out(bot)
        else:
            bot.last_scored_at = now
            session.flush()
            drift.bot_state = bot_out(bot)

    repo.record_drift(
        session,
        bot_id=bot.bot_id,
        scored_at=now,
        window_trades=drift.window_trades,
        window_complete=drift.window_complete,
        shortfall_pct=drift.shortfall_pct or 0.0,
        noise_sd=drift.noise_sd or 0.0,
        z_score=drift.score or 0.0,
        zone=drift.zone or services.ZONE_COLLECTING,
        action_taken=action_taken,
    )

    return FillAcceptedOut(
        accepted=True,
        fill=FillOut(
            fill_id=fill.fill_id,
            bot_id=fill.bot_id,
            filled_at=fill.filled_at,
            symbol=fill.symbol,
            side=fill.side.strip(),
            quantity=float(fill.quantity),
            lots=float(fill.lots),
            price=float(fill.price),
            realised_pnl_pct=float(fill.realised_pnl_pct),
            expected_pnl_pct=float(fill.expected_pnl_pct),
            slippage_bps=float(fill.slippage_bps) if fill.slippage_bps is not None else None,
        ),
        drift=drift,
        incident_id=incident_id,
    )


# ---------------------------------------------------------------------------
# Passport Size Cap
# ---------------------------------------------------------------------------
@router.post("/bots/{bot_id}/size-check", response_model=SizeCheckResponse, tags=["bots"])
def size_check(
    bot_id: str, payload: SizeCheckRequest, session: Session = Depends(get_session)
) -> SizeCheckResponse:
    """Advisory check against the active Passport cap. Never executes a trade."""
    bot = _bot_or_404(session, bot_id)
    cap = repo.active_cap(session, bot.user_id, bot.strategy_id)

    if cap is None:
        return SizeCheckResponse(
            status=STATUS_INSUFFICIENT,
            requested_lots=payload.requested_lots,
            max_lots=None,
            effective_lots=None,
            explanation=(
                "No active Passport cap exists for this user and strategy, so no ceiling could be "
                "applied. Run POST /fit-passport/analyze to establish one."
            ),
            cap_id=None,
            passport_id=None,
            enforced=False,
        )

    decision = services.precheck_lots(
        requested_lots=payload.requested_lots, max_lots=cap.max_lots, allow_trim=payload.allow_trim
    )
    status_map = {
        services.ACTION_ALLOW: "allowed",
        services.ACTION_TRIM: "trim_recommended",
        services.ACTION_BLOCK: "blocked",
    }
    return SizeCheckResponse(
        status=status_map[decision.action],
        requested_lots=decision.requested_lots,
        max_lots=decision.max_lots,
        effective_lots=decision.effective_lots,
        explanation=decision.reason,
        cap_id=cap.cap_id,
        passport_id=cap.passport_id,
        enforced=True,
    )


# ---------------------------------------------------------------------------
# Incidents and reports
# ---------------------------------------------------------------------------
@router.get("/bots/{bot_id}/incidents", response_model=list[IncidentOut], tags=["incidents"])
def bot_incidents(
    bot_id: str,
    limit: int = Query(default=50, ge=1, le=200),
    session: Session = Depends(get_session),
) -> list[IncidentOut]:
    _bot_or_404(session, bot_id)
    return [_incident_out(session, i) for i in repo.list_incidents(session, bot_id=bot_id, limit=limit)]


@router.get("/incidents/{incident_id}", response_model=IncidentOut, tags=["incidents"])
def get_incident(incident_id: int, session: Session = Depends(get_session)) -> IncidentOut:
    incident = repo.get_incident(session, incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail=f"Unknown incident {incident_id}")
    return _incident_out(session, incident)


@router.post("/incidents/{incident_id}/ack", response_model=IncidentAckOut, tags=["incidents"])
def acknowledge_incident(incident_id: int, session: Session = Depends(get_session)) -> IncidentAckOut:
    incident = repo.get_incident(session, incident_id)
    if incident is None:
        raise HTTPException(status_code=404, detail=f"Unknown incident {incident_id}")
    if incident.acknowledged_at is not None:
        return IncidentAckOut(
            incident_id=incident.incident_id,
            acknowledged_at=incident.acknowledged_at,
            already_acknowledged=True,
        )
    incident.acknowledged_at = _utcnow()
    session.flush()
    return IncidentAckOut(
        incident_id=incident.incident_id,
        acknowledged_at=incident.acknowledged_at,
        already_acknowledged=False,
    )


@router.get("/reports/{report_id}", response_model=ReportOut, tags=["incidents"])
def get_report(report_id: int, session: Session = Depends(get_session)) -> ReportOut:
    """A report is the narratable view of one incident.

    ``report_id`` is the incident id: the schema has no separate Reports table,
    and inventing one would mean inventing data. If narration is absent the
    verified facts are returned with ``narration_available = False``.
    """
    incident = repo.get_incident(session, report_id)
    if incident is None:
        raise HTTPException(status_code=404, detail=f"Unknown report {report_id}")

    try:
        facts = json.loads(incident.facts_json) if incident.facts_json else {}
    except json.JSONDecodeError:
        facts = {"unparsed_facts": incident.facts_json}

    bot = repo.get_bot(session, incident.bot_id)
    narration_text = incident.report_text.strip() if incident.report_text else ""
    return ReportOut(
        report_id=incident.incident_id,
        incident_id=incident.incident_id,
        bot_id=incident.bot_id,
        strategy_id=bot.strategy_id if bot else None,
        opened_at=incident.opened_at,
        trigger_type=incident.trigger_type,
        score_at_trigger=float(incident.score_at_trigger),
        action_taken=incident.action_taken,
        before_multiplier=float(incident.before_multiplier),
        after_multiplier=float(incident.after_multiplier),
        window_trades=incident.window_trades,
        facts=facts,
        narration=narration_text or None,
        narration_available=bool(narration_text),
    )


# ---------------------------------------------------------------------------
# Account
# ---------------------------------------------------------------------------
@router.get("/me", response_model=MeOut, tags=["account"])
def me(user_id: str = Query(default="USR_AARAV", max_length=20), session: Session = Depends(get_session)) -> MeOut:
    user = repo.get_user(session, user_id)
    if user is None:
        raise HTTPException(status_code=404, detail=f"Unknown user {user_id!r}")
    subs = [
        SubscriptionOut(
            subscription_id=sub.subscription_id,
            strategy_id=sub.strategy_id,
            strategy_name=strat.strategy_name,
            allocated_capital=float(sub.allocated_capital),
            is_active=bool(sub.is_active),
            subscribed_on=sub.subscribed_on,
        )
        for sub, strat in repo.list_subscriptions(session, user_id)
    ]
    return MeOut(
        user_id=user.user_id,
        user_name=user.user_name,
        total_capital_inr=float(user.total_capital_inr),
        subscriptions=subs,
    )


__all__ = ["router", "VERSION", "get_session", "ErrorOut"]
