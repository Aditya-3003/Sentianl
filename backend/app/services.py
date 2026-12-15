"""Pure domain logic - no database, no framework, fully unit-testable.

Everything in this module is deterministic given its inputs. That is a
deliberate architectural choice: the numbers that a trader sees are produced
here, and the database only stores and serves them. The API layer must not
contain arithmetic, and the narration layer must not contain any number that it
was not handed.

Reference behaviour (parity targets from the existing frontend prototype):
  * Drift score:  ``z = (W*MU - sum(realised)) / (SD * sqrt(W))``
    (prototype line 334), zones throttle at 1.8, pause at 2.8.
  * Passport: drawdown probability against a 25% line, verdict bands
    0.12 / 0.40 (prototype line 313), horizon 120 days.
"""

from __future__ import annotations

import datetime as dt
import math
import random
import statistics
from bisect import bisect_left
from dataclasses import dataclass, field
from typing import Sequence

# ---------------------------------------------------------------------------
# Shared vocabulary
# ---------------------------------------------------------------------------
ZONE_NORMAL = "NORMAL"
ZONE_THROTTLE = "THROTTLE"
ZONE_PAUSE = "PAUSE"
ZONE_COLLECTING = "COLLECTING"

ACTION_ALLOW = "ALLOW"
ACTION_TRIM = "TRIM"
ACTION_BLOCK = "BLOCK"


# ---------------------------------------------------------------------------
# Fit Passport - i.i.d. bootstrap of the strategy's own daily return record
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class BootstrapResult:
    """Distribution summary. Drawdowns are expressed at exactly 1 lot.

    Because the sizing model is linear in lots (equity_t = base * (1 + lots * cum_pct)),
    a drawdown at N lots is exactly N times the 1-lot drawdown (until the
    account reaches zero). Storing the 1-lot distribution therefore answers
    every lot count without re-running the bootstrap - and provably so, which is
    what makes the safe-lot search defensible.
    """

    n_resamples: int
    horizon_days: int
    observation_count: int
    seed: int
    dd_sorted: tuple[float, ...]
    total_sorted: tuple[float, ...]


@dataclass(frozen=True)
class PassportMetrics:
    probability_dd_breach: float
    median_equity_inr: float
    worst_drawdown_pct: float
    verdict: str
    safe_lots: int
    stop_level_inr: float
    observation_count: int
    statistical_warning: str | None
    seed: int
    n_resamples: int
    horizon_days: int


def bootstrap_drawdowns(
    returns_pct: Sequence[float],
    *,
    n_resamples: int,
    horizon_days: int,
    seed: int,
) -> BootstrapResult:
    """Resample the observed daily returns with replacement.

    This is the same resampling idea the prototype implements in JavaScript,
    but driven by real recorded returns instead of ``180 + 2400*gauss()``.
    """
    if not returns_pct:
        raise ValueError("cannot bootstrap an empty return series")
    if n_resamples <= 0:
        raise ValueError("n_resamples must be positive")
    if horizon_days <= 0:
        raise ValueError("horizon_days must be positive")

    pool = tuple(float(r) for r in returns_pct)
    n = len(pool)
    rng = random.Random(seed)

    drawdowns: list[float] = []
    totals: list[float] = []

    for _ in range(n_resamples):
        equity = 1.0
        peak = 1.0
        worst = 0.0
        for _ in range(horizon_days):
            equity *= 1.0 + pool[rng.randrange(n)] / 100.0
            if equity <= 0.0:  # ruin: a hundred percent loss ends the path
                equity = 0.0
                worst = 1.0
                break
            if equity > peak:
                peak = equity
            current = (peak - equity) / peak
            if current > worst:
                worst = current
        drawdowns.append(worst)
        totals.append(equity - 1.0)

    drawdowns.sort()
    totals.sort()
    return BootstrapResult(
        n_resamples=n_resamples,
        horizon_days=horizon_days,
        observation_count=n,
        seed=seed,
        dd_sorted=tuple(drawdowns),
        total_sorted=tuple(totals),
    )


def probability_of_drawdown(result: BootstrapResult, *, lots: int, limit: float = 0.25) -> float:
    """Share of resampled paths whose drawdown exceeds ``limit`` at ``lots``."""
    if lots <= 0:
        return 0.0
    if limit <= 0:
        raise ValueError("limit must be positive")
    threshold = limit / lots
    total = result.n_resamples
    # dd_sorted ascending; count entries >= threshold
    return (total - bisect_left(result.dd_sorted, threshold)) / total


def median_total_return(result: BootstrapResult) -> float:
    return result.total_sorted[len(result.total_sorted) // 2]


def verdict_for(probability: float, *, strong_fit_max: float, mismatch_min: float) -> str:
    """Verdict strings are kept identical to the prototype's labels."""
    if probability < strong_fit_max:
        return "Strong fit"
    if probability < mismatch_min:
        return "Oversized: cut lots"
    return "Mismatch: do not subscribe"


def safe_lots_for(
    result: BootstrapResult,
    *,
    target_probability: float,
    limit: float,
    max_lots: int,
) -> int:
    """Largest lot count that keeps the breach probability at or under target.

    Returns 0 when even a single lot is too large for the stated tolerance -
    which is a meaningful answer ("do not subscribe at this capital"), not an
    error and definitely not a missing value.
    """
    best = 0
    for lots in range(1, max_lots + 1):
        if probability_of_drawdown(result, lots=lots, limit=limit) <= target_probability:
            best = lots
        else:
            break
    return best


def evaluate_passport(
    returns_pct: Sequence[float],
    *,
    allocated_capital_inr: float,
    lots: int,
    n_resamples: int,
    horizon_days: int,
    dd_limit: float,
    strong_fit_max: float,
    mismatch_min: float,
    max_safe_lots: int,
    min_observations: int,
    seed: int | None = None,
) -> tuple[PassportMetrics, BootstrapResult]:
    """Compute the whole Fit Passport verdict from a strategy's daily record."""
    if allocated_capital_inr <= 0:
        raise ValueError("allocated capital must be positive")
    if lots <= 0:
        raise ValueError("lots must be positive")

    resolved_seed = seed if seed is not None else random.SystemRandom().randrange(2**31)
    result = bootstrap_drawdowns(
        returns_pct, n_resamples=n_resamples, horizon_days=horizon_days, seed=resolved_seed
    )

    probability = probability_of_drawdown(result, lots=lots, limit=dd_limit)
    median_equity = allocated_capital_inr * (1.0 + lots * median_total_return(result))
    # Worst observed path, scaled from the 1-lot distribution and floored at ruin.
    worst_dd = min(result.dd_sorted[-1] * lots, 1.0)

    warning = None
    if result.observation_count < min_observations:
        warning = (
            f"Verdict rests on {result.observation_count} observations; at least "
            f"{min_observations} are needed for a reliable drawdown estimate. "
            "Treat this as indicative, not as a sizing recommendation."
        )

    metrics = PassportMetrics(
        probability_dd_breach=round(probability, 4),
        median_equity_inr=round(median_equity, 2),
        worst_drawdown_pct=round(-worst_dd * 100.0, 4),  # negative, matching DB convention
        verdict=verdict_for(probability, strong_fit_max=strong_fit_max, mismatch_min=mismatch_min),
        safe_lots=safe_lots_for(
            result, target_probability=strong_fit_max, limit=dd_limit, max_lots=max_safe_lots
        ),
        stop_level_inr=round(allocated_capital_inr * (1.0 - dd_limit), 2),
        observation_count=result.observation_count,
        statistical_warning=warning,
        seed=resolved_seed,
        n_resamples=n_resamples,
        horizon_days=horizon_days,
    )
    return metrics, result


# ---------------------------------------------------------------------------
# Divergence Guard / Drift Score
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class DriftResult:
    z: float
    display_score: float
    zone: str
    window_complete: bool
    window_trades: int
    observed_trades: int
    shortfall_pct: float
    expected_total_pct: float
    realised_total_pct: float
    noise_sd: float


def compute_drift(
    realised_pct: Sequence[float],
    *,
    expected_pct_per_trade: float,
    noise_sd: float,
    window: int = 20,
    throttle_z: float = 1.8,
    pause_z: float = 2.8,
) -> DriftResult:
    """Rolling shortfall expressed in standard deviations.

    A window shorter than ``window`` returns ``COLLECTING`` rather than a
    reassuring zero: "not enough evidence" must never render as "healthy".
    """
    if window <= 0:
        raise ValueError("window must be positive")
    if not realised_pct:
        return DriftResult(
            z=0.0,
            display_score=0.0,
            zone=ZONE_COLLECTING,
            window_complete=False,
            window_trades=window,
            observed_trades=0,
            shortfall_pct=0.0,
            expected_total_pct=0.0,
            realised_total_pct=0.0,
            noise_sd=noise_sd,
        )

    recent = [float(r) for r in realised_pct[-window:]]
    realised_total = sum(recent)
    expected_total = expected_pct_per_trade * window
    shortfall = expected_total - realised_total

    if len(recent) < window:
        return DriftResult(
            z=0.0,
            display_score=0.0,
            zone=ZONE_COLLECTING,
            window_complete=False,
            window_trades=window,
            observed_trades=len(recent),
            shortfall_pct=shortfall,
            expected_total_pct=expected_total,
            realised_total_pct=realised_total,
            noise_sd=noise_sd,
        )

    denominator = noise_sd * math.sqrt(window)
    z = shortfall / denominator if denominator > 0 else 0.0

    if z >= pause_z:
        zone = ZONE_PAUSE
    elif z >= throttle_z:
        zone = ZONE_THROTTLE
    else:
        zone = ZONE_NORMAL

    return DriftResult(
        z=z,
        display_score=max(z, 0.0),
        zone=zone,
        window_complete=True,
        window_trades=window,
        observed_trades=len(recent),
        shortfall_pct=shortfall,
        expected_total_pct=expected_total,
        realised_total_pct=realised_total,
        noise_sd=noise_sd,
    )


def stdev(values: Sequence[float]) -> float:
    """Sample standard deviation; 0.0 for fewer than two observations."""
    return float(statistics.stdev(values)) if len(values) >= 2 else 0.0


def zone_to_bot_status(zone: str) -> str:
    return {
        ZONE_NORMAL: "RUNNING",
        ZONE_COLLECTING: "RUNNING",
        ZONE_THROTTLE: "THROTTLED",
        ZONE_PAUSE: "PAUSED",
    }[zone]


def multiplier_for_zone(zone: str) -> float:
    return {ZONE_PAUSE: 0.0, ZONE_THROTTLE: 0.5}.get(zone, 1.0)


def escalation(previous_zone: str, new_zone: str) -> str | None:
    """Trigger type when the guard newly escalates, else None."""
    if new_zone == previous_zone:
        return None
    if new_zone == ZONE_PAUSE:
        return "PAUSE"
    if new_zone == ZONE_THROTTLE:
        return "THROTTLE"
    return None


def guard_transition(current_status: str, new_zone: str) -> tuple[str, float | None, str | None]:
    """Compute (next_status, next_multiplier, incident_trigger) for a bot.

    * PAUSED / STOPPED bots remain halted until manual review.
    * Escalations (RUNNING -> THROTTLED, RUNNING/THROTTLED -> PAUSED) return an
      incident trigger ("THROTTLE" or "PAUSE").
    * Recovery (THROTTLED -> RUNNING when zone returns to NORMAL) restores
      1.0x multiplier without emitting a spurious escalation incident.
    """
    if current_status in ("PAUSED", "STOPPED"):
        return current_status, None, None
    target_status = zone_to_bot_status(new_zone)
    if target_status == current_status:
        return current_status, None, None
    if target_status == "PAUSED":
        return "PAUSED", multiplier_for_zone(ZONE_PAUSE), "PAUSE"
    if target_status == "THROTTLED":
        return "THROTTLED", multiplier_for_zone(ZONE_THROTTLE), "THROTTLE"
    if current_status == "THROTTLED" and target_status == "RUNNING":
        return "RUNNING", multiplier_for_zone(ZONE_NORMAL), None
    return current_status, None, None


# ---------------------------------------------------------------------------
# Passport Size Cap
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class CapDecision:
    action: str
    requested_lots: int
    max_lots: int
    effective_lots: int
    reason: str


def precheck_lots(*, requested_lots: int, max_lots: int, allow_trim: bool = True) -> CapDecision:
    """Allow, trim or block an order against the Passport ceiling.

    The ceiling is never raised by this function. Growth has to come from a new
    Passport with a better record, which is the product claim being enforced.
    """
    if requested_lots < 0:
        raise ValueError("requested_lots cannot be negative")
    if max_lots < 0:
        raise ValueError("max_lots cannot be negative")

    if requested_lots == 0:
        return CapDecision(ACTION_ALLOW, 0, max_lots, 0, "No size requested.")

    if requested_lots <= max_lots:
        return CapDecision(
            ACTION_ALLOW,
            requested_lots,
            max_lots,
            requested_lots,
            f"Within the Passport ceiling of {max_lots} lots.",
        )

    if allow_trim:
        return CapDecision(
            ACTION_TRIM,
            requested_lots,
            max_lots,
            max_lots,
            f"Trimmed from {requested_lots} to {max_lots} lots, the ceiling this Passport allows.",
        )

    return CapDecision(
        ACTION_BLOCK,
        requested_lots,
        max_lots,
        0,
        f"Blocked: {requested_lots} lots exceeds the Passport ceiling of {max_lots} lots.",
    )


# ---------------------------------------------------------------------------
# Incident narration - restates facts, never produces a new number
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class IncidentFacts:
    strategy_name: str
    bot_id: str
    trigger_type: str
    score: float
    window_trades: int
    before_multiplier: float
    after_multiplier: float
    opened_at: dt.datetime


def narrate_incident(facts: IncidentFacts) -> str:
    """At most five plain sentences, every number traceable to ``facts``."""
    when = facts.opened_at.strftime("%Y-%m-%d %H:%M")
    score = f"{facts.score:.1f}"

    if facts.trigger_type == "PAUSE":
        action = (
            f"Sentinel paused {facts.bot_id} after its drift score reached {score} "
            f"across the last {facts.window_trades} trades."
        )
        consequence = (
            f"Position size went from {facts.before_multiplier:.1f}x to "
            f"{facts.after_multiplier:.1f}x, so the bot is no longer placing trades."
        )
        next_step = "Review the strategy before restarting it at a smaller size."
    elif facts.trigger_type == "THROTTLE":
        action = (
            f"Sentinel cut {facts.bot_id} to half size at {when} after its drift score "
            f"reached {score} across the last {facts.window_trades} trades."
        )
        consequence = (
            f"Position size went from {facts.before_multiplier:.1f}x to "
            f"{facts.after_multiplier:.1f}x; the bot keeps trading, at reduced exposure."
        )
        next_step = "If the score falls back to normal, size returns to the Passport ceiling."
    else:
        action = f"{facts.strategy_name} recorded a {facts.trigger_type.lower()} event at {when}."
        consequence = (
            f"The drift score at the time was {score} over the last {facts.window_trades} trades."
        )
        next_step = "No automatic size change was made."

    return " ".join(
        [
            f"This is about {facts.strategy_name}.",
            action,
            consequence,
            "Nothing was invented here: these are the numbers the guard recorded.",
            next_step,
        ]
    )


def numeric_tokens_are_grounded(text: str, facts: IncidentFacts) -> bool:
    """True when every number in ``text`` also appears in the facts.

    Used by the test suite to enforce the product's "never adds numbers"
    promise mechanically rather than by review.
    """
    import re

    allowed = set(
        re.findall(
            r"\d+(?:\.\d+)?",
            " ".join(
                [
                    facts.strategy_name,
                    facts.bot_id,
                    facts.trigger_type,
                    f"{facts.score:.1f}",
                    str(facts.window_trades),
                    f"{facts.before_multiplier:.1f}",
                    f"{facts.after_multiplier:.1f}",
                    facts.opened_at.strftime("%Y-%m-%d %H:%M"),
                ]
            ),
        )
    )
    return set(re.findall(r"\d+(?:\.\d+)?", text)) <= allowed


# ---------------------------------------------------------------------------
# Historical facts, outcome percentiles, and data-quality gating
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class HistoricalStats:
    """What actually happened - computed from the recorded series, not simulated."""

    observation_count: int
    total_return_pct: float
    max_drawdown_pct: float  # negative, matching the DB convention
    worst_day_pct: float
    best_day_pct: float
    positive_days: int
    negative_days: int


def historical_stats(returns_pct: Sequence[float]) -> HistoricalStats:
    if not returns_pct:
        raise ValueError("cannot summarise an empty series")

    equity = 1.0
    peak = 1.0
    worst_dd = 0.0
    for r in returns_pct:
        equity *= 1.0 + float(r) / 100.0
        if equity <= 0:
            equity = 0.0
            worst_dd = 1.0
            break
        peak = max(peak, equity)
        worst_dd = max(worst_dd, (peak - equity) / peak)

    values = [float(r) for r in returns_pct]
    return HistoricalStats(
        observation_count=len(values),
        total_return_pct=round((equity - 1.0) * 100.0, 4),
        max_drawdown_pct=round(-worst_dd * 100.0, 4),
        worst_day_pct=round(min(values), 4),
        best_day_pct=round(max(values), 4),
        positive_days=sum(1 for v in values if v > 0),
        negative_days=sum(1 for v in values if v < 0),
    )


@dataclass(frozen=True)
class DataQuality:
    """The gate that decides whether a verdict may be produced at all."""

    sufficient: bool
    observation_count: int
    min_observations: int
    reasons: tuple[str, ...]


def assess_history(
    returns_pct: Sequence[float],
    *,
    min_observations: int,
    min_distinct_values: int = 3,
) -> DataQuality:
    """Insufficient data must be reported as such, never smoothed over.

    A 15-day record cannot support a drawdown *probability*: the resampler would
    be describing its own small sample rather than the strategy's behaviour.
    """
    values = [float(r) for r in returns_pct]
    reasons: list[str] = []

    if len(values) < min_observations:
        reasons.append(
            f"Only {len(values)} historical observations; at least {min_observations} are required "
            "before a simulated drawdown distribution is meaningful."
        )
    if len(set(values)) < min_distinct_values:
        reasons.append(
            f"Only {len(set(values))} distinct daily returns in the series; there is too little "
            "variation to resample."
        )
    if all(abs(v) < 1e-9 for v in values):
        reasons.append("The return series is flat (every day is zero), so no drawdown can be estimated.")

    return DataQuality(
        sufficient=not reasons,
        observation_count=len(values),
        min_observations=min_observations,
        reasons=tuple(reasons),
    )


@dataclass(frozen=True)
class OutcomePercentiles:
    p5_inr: float
    p50_inr: float
    p95_inr: float
    p5_return_pct: float
    p50_return_pct: float
    p95_return_pct: float


def outcome_percentiles(
    result: BootstrapResult, *, allocated_capital_inr: float, lots: int
) -> OutcomePercentiles:
    """Nearest-rank percentiles of the simulated final equity, scaled to lots."""
    totals = result.total_sorted
    n = len(totals)

    def pick(q: float) -> float:
        index = min(n - 1, max(0, int(round(q * (n - 1)))))
        return totals[index]

    out = {}
    for label, q in (("p5", 0.05), ("p50", 0.50), ("p95", 0.95)):
        ret = pick(q) * lots
        out[label] = (round(allocated_capital_inr * (1.0 + ret), 2), round(ret * 100.0, 4))

    return OutcomePercentiles(
        p5_inr=out["p5"][0],
        p50_inr=out["p50"][0],
        p95_inr=out["p95"][0],
        p5_return_pct=out["p5"][1],
        p50_return_pct=out["p50"][1],
        p95_return_pct=out["p95"][1],
    )


def return_pct_from_equity(*, equity_inr: float, allocated_capital_inr: float) -> float | None:
    """Percentage return derived from persisted equity and allocated capital."""
    if allocated_capital_inr <= 0:
        return None
    return round(((equity_inr / allocated_capital_inr) - 1.0) * 100.0, 4)


@dataclass(frozen=True)
class HistoricalObservation:
    trade_date: dt.date
    daily_pnl_pct: float


@dataclass(frozen=True)
class HistoricalSeriesPoint:
    trade_date: dt.date
    daily_pnl_pct: float
    strategy_equity: float
    scaled_equity_inr: float
    peak_equity_inr: float
    strategy_drawdown_pct: float
    scaled_drawdown_pct: float


@dataclass(frozen=True)
class FanBandPoint:
    step: int
    p5_inr: float
    p25_inr: float
    p50_inr: float
    p75_inr: float
    p95_inr: float
    dd_p50_pct: float
    dd_p95_pct: float


@dataclass(frozen=True)
class HistogramBin:
    bin_start: float
    bin_end: float
    count: int
    share: float


@dataclass(frozen=True)
class PassportChartData:
    fan_series: tuple[FanBandPoint, ...]
    sample_paths: tuple[tuple[float, ...], ...]
    ending_equity_bins: tuple[HistogramBin, ...]
    drawdown_bins: tuple[HistogramBin, ...]


def validate_history_rows(
    observations: Sequence[HistoricalObservation],
    *,
    min_observations: int,
    min_distinct_values: int = 3,
) -> DataQuality:
    """Validate observation dates, ordering, duplicates, finiteness, and depth."""
    reasons: list[str] = []
    if not observations:
        return DataQuality(
            sufficient=False,
            observation_count=0,
            min_observations=min_observations,
            reasons=("No historical observations found in dbo.StrategyReturns.",),
        )

    dates = [obs.trade_date for obs in observations]
    if any(d is None for d in dates):
        reasons.append("One or more observations are missing a TradeDate.")

    seen_dates: set[dt.date] = set()
    duplicates = 0
    out_of_order = False
    prev_date: dt.date | None = None
    for d in dates:
        if d in seen_dates:
            duplicates += 1
        seen_dates.add(d)
        if prev_date is not None and d < prev_date:
            out_of_order = True
        prev_date = d

    if duplicates:
        reasons.append(f"Found {duplicates} duplicate TradeDate observation(s) in dbo.StrategyReturns.")
    if out_of_order:
        reasons.append("Historical observations are not ordered chronologically by TradeDate.")

    returns: list[float] = []
    non_finite = 0
    for obs in observations:
        val = float(obs.daily_pnl_pct)
        if not math.isfinite(val):
            non_finite += 1
        else:
            returns.append(val)
    if non_finite:
        reasons.append(f"Found {non_finite} non-finite DailyPnLPct value(s).")

    base_quality = assess_history(
        returns, min_observations=min_observations, min_distinct_values=min_distinct_values
    )
    reasons.extend(base_quality.reasons)
    return DataQuality(
        sufficient=not reasons,
        observation_count=len(observations),
        min_observations=min_observations,
        reasons=tuple(reasons),
    )


def build_historical_series(
    observations: Sequence[HistoricalObservation],
    *,
    allocated_capital_inr: float,
    lots: int,
) -> tuple[HistoricalSeriesPoint, ...]:
    """Build chronological equity and peak-to-trough drawdown series."""
    if not observations:
        return ()

    strat_eq = 100.0
    strat_peak = 100.0
    scaled_peak = max(0.0, allocated_capital_inr)
    points: list[HistoricalSeriesPoint] = []

    for obs in observations:
        r = float(obs.daily_pnl_pct)
        strat_eq = max(0.0, strat_eq * (1.0 + r / 100.0))
        strat_peak = max(strat_peak, strat_eq)
        strat_dd = -((strat_peak - strat_eq) / strat_peak * 100.0) if strat_peak > 0 else -100.0

        cum_ret = strat_eq / 100.0 - 1.0
        scaled_eq = max(0.0, allocated_capital_inr * (1.0 + lots * cum_ret))
        scaled_peak = max(scaled_peak, scaled_eq)
        scaled_dd = -((scaled_peak - scaled_eq) / scaled_peak * 100.0) if scaled_peak > 0 else -100.0

        points.append(
            HistoricalSeriesPoint(
                trade_date=obs.trade_date,
                daily_pnl_pct=round(r, 4),
                strategy_equity=round(strat_eq, 4),
                scaled_equity_inr=round(scaled_eq, 2),
                peak_equity_inr=round(scaled_peak, 2),
                strategy_drawdown_pct=round(strat_dd, 4),
                scaled_drawdown_pct=round(scaled_dd, 4),
            )
        )
    return tuple(points)


def _nearest_quantile(sorted_vals: Sequence[float], q: float) -> float:
    n = len(sorted_vals)
    idx = min(n - 1, max(0, int(round(q * (n - 1)))))
    return sorted_vals[idx]


def _build_histogram(values: Sequence[float], *, bins: int, clamp_span: tuple[float, float] | None = None) -> tuple[HistogramBin, ...]:
    if not values:
        return ()
    lo = min(values) if clamp_span is None else clamp_span[0]
    hi = max(values) if clamp_span is None else clamp_span[1]
    if hi <= lo:
        hi = lo + 1.0
    width = (hi - lo) / bins
    counts = [0] * bins
    for v in values:
        pos = int((v - lo) / width)
        idx = min(bins - 1, max(0, pos))
        counts[idx] += 1
    total = len(values)
    return tuple(
        HistogramBin(
            bin_start=round(lo + i * width, 2),
            bin_end=round(lo + (i + 1) * width, 2),
            count=counts[i],
            share=round(counts[i] / total, 4),
        )
        for i in range(bins)
    )


def simulate_passport_details(
    returns_pct: Sequence[float],
    *,
    allocated_capital_inr: float,
    lots: int,
    n_resamples: int,
    horizon_days: int,
    seed: int,
    max_checkpoints: int = 61,
    eq_bins: int = 20,
    dd_bins: int = 16,
) -> PassportChartData:
    """Generate aggregated fan bands, sample paths, and histograms deterministically.

    Uses the exact same RNG draw order as ``bootstrap_drawdowns`` so summary
    metrics and chart series stay mathematically identical for a given seed.
    """
    if not returns_pct:
        raise ValueError("cannot simulate an empty return series")

    pool = tuple(float(r) for r in returns_pct)
    n = len(pool)
    rng = random.Random(seed)

    if horizon_days <= max_checkpoints - 1:
        checkpoints = list(range(0, horizon_days + 1))
    else:
        stride = max(1, math.ceil(horizon_days / (max_checkpoints - 1)))
        checkpoints = list(range(0, horizon_days, stride))
        if checkpoints[-1] != horizon_days:
            checkpoints.append(horizon_days)

    checkpoint_set = set(checkpoints)
    eq_at_step: dict[int, list[float]] = {s: [] for s in checkpoints}
    dd_at_step: dict[int, list[float]] = {s: [] for s in checkpoints}
    captured_paths: list[list[float]] = []
    ending_equities: list[float] = []
    worst_dds_pct: list[float] = []

    for _ in range(n_resamples):
        equity = 1.0
        peak = 1.0
        worst = 0.0
        path_points: list[float] = []
        if 0 in checkpoint_set:
            eq_at_step[0].append(allocated_capital_inr)
            dd_at_step[0].append(0.0)
            path_points.append(round(allocated_capital_inr, 2))

        for day in range(1, horizon_days + 1):
            if equity > 0.0:
                equity *= 1.0 + pool[rng.randrange(n)] / 100.0
                if equity <= 0.0:
                    equity = 0.0
                    worst = 1.0
                else:
                    if equity > peak:
                        peak = equity
                    current = (peak - equity) / peak
                    if current > worst:
                        worst = current

            if day in checkpoint_set:
                scaled_eq = max(0.0, allocated_capital_inr * (1.0 + lots * (equity - 1.0)))
                scaled_dd = min(worst * lots, 1.0) * 100.0
                eq_at_step[day].append(scaled_eq)
                dd_at_step[day].append(scaled_dd)
                path_points.append(round(scaled_eq, 2))

        captured_paths.append(path_points)
        ending_equities.append(max(0.0, allocated_capital_inr * (1.0 + lots * (equity - 1.0))))
        worst_dds_pct.append(-round(min(worst * lots, 1.0) * 100.0, 2))

    fan: list[FanBandPoint] = []
    for step in checkpoints:
        eqs = sorted(eq_at_step[step])
        dds = sorted(dd_at_step[step])
        fan.append(
            FanBandPoint(
                step=step,
                p5_inr=round(_nearest_quantile(eqs, 0.05), 2),
                p25_inr=round(_nearest_quantile(eqs, 0.25), 2),
                p50_inr=round(_nearest_quantile(eqs, 0.50), 2),
                p75_inr=round(_nearest_quantile(eqs, 0.75), 2),
                p95_inr=round(_nearest_quantile(eqs, 0.95), 2),
                dd_p50_pct=-round(_nearest_quantile(dds, 0.50), 2),
                dd_p95_pct=-round(_nearest_quantile(dds, 0.95), 2),
            )
        )

    ranked_indices = sorted(range(n_resamples), key=lambda idx: ending_equities[idx])
    sample_qs = (0.05, 0.25, 0.50, 0.75, 0.95)
    sample_paths = tuple(
        tuple(captured_paths[ranked_indices[min(n_resamples - 1, max(0, int(round(q * (n_resamples - 1)))))]])
        for q in sample_qs
    )

    return PassportChartData(
        fan_series=tuple(fan),
        sample_paths=sample_paths,
        ending_equity_bins=_build_histogram(ending_equities, bins=eq_bins),
        drawdown_bins=_build_histogram(worst_dds_pct, bins=dd_bins),
    )

