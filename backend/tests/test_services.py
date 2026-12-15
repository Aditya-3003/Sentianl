"""Tests for the pure domain layer.

These run with no database at all, which is the point: the numbers a trader
sees must be verifiable independently of whether SQL Server happens to be up.
"""

from __future__ import annotations

import math

import pytest

from app import services


# ---------------------------------------------------------------------------
# Drift score - parity with the existing frontend formula
# ---------------------------------------------------------------------------
def test_drift_matches_frontend_formula_exactly():
    """Prototype line 334: z=(W*MU - sum(raw))/(SD*sqrt(W))."""
    window = 20
    mu = 60.0
    sd = 500.0
    realised = [40.0, 55.0, 61.0, 30.0, 72.0, 48.0, 66.0, 51.0, 44.0, 70.0,
                58.0, 62.0, 33.0, 47.0, 65.0, 52.0, 41.0, 69.0, 57.0, 50.0]

    expected_z = (window * mu - sum(realised)) / (sd * math.sqrt(window))
    result = services.compute_drift(realised, expected_pct_per_trade=mu, noise_sd=sd, window=window)

    assert result.window_complete is True
    assert result.z == pytest.approx(expected_z, rel=1e-12)
    assert result.shortfall_pct == pytest.approx(window * mu - sum(realised))


def test_drift_zone_boundaries_are_inclusive_at_threshold():
    window, mu, sd = 20, 60.0, 500.0

    def series_for_z(z: float) -> list[float]:
        shortfall = z * sd * math.sqrt(window)
        total = window * mu - shortfall
        return [total / window] * window  # constant series, exact sum

    assert services.compute_drift(series_for_z(1.79), expected_pct_per_trade=mu, noise_sd=sd).zone == services.ZONE_NORMAL
    assert services.compute_drift(series_for_z(1.8), expected_pct_per_trade=mu, noise_sd=sd).zone == services.ZONE_THROTTLE
    assert services.compute_drift(series_for_z(2.79), expected_pct_per_trade=mu, noise_sd=sd).zone == services.ZONE_THROTTLE
    assert services.compute_drift(series_for_z(2.8), expected_pct_per_trade=mu, noise_sd=sd).zone == services.ZONE_PAUSE
    assert services.compute_drift(series_for_z(9.0), expected_pct_per_trade=mu, noise_sd=sd).zone == services.ZONE_PAUSE


def test_short_window_is_collecting_not_healthy():
    """A partial window must never render as 'normal' - that is a false all-clear."""
    result = services.compute_drift([10.0] * 5, expected_pct_per_trade=60.0, noise_sd=500.0, window=20)
    assert result.zone == services.ZONE_COLLECTING
    assert result.window_complete is False
    assert result.observed_trades == 5
    assert result.display_score == 0.0


def test_display_score_never_negative():
    result = services.compute_drift([500.0] * 20, expected_pct_per_trade=60.0, noise_sd=500.0, window=20)
    assert result.z < 0
    assert result.display_score == 0.0
    assert result.zone == services.ZONE_NORMAL


def test_zero_noise_does_not_divide_by_zero():
    result = services.compute_drift([60.0] * 20, expected_pct_per_trade=60.0, noise_sd=0.0, window=20)
    assert result.z == 0.0
    assert result.zone == services.ZONE_NORMAL


def test_zone_maps_to_bot_state_and_multiplier():
    assert services.zone_to_bot_status(services.ZONE_PAUSE) == "PAUSED"
    assert services.zone_to_bot_status(services.ZONE_THROTTLE) == "THROTTLED"
    assert services.zone_to_bot_status(services.ZONE_NORMAL) == "RUNNING"
    assert services.multiplier_for_zone(services.ZONE_THROTTLE) == 0.5
    assert services.multiplier_for_zone(services.ZONE_PAUSE) == 0.0
    assert services.multiplier_for_zone(services.ZONE_NORMAL) == 1.0


def test_escalation_only_on_change():
    assert services.escalation(services.ZONE_NORMAL, services.ZONE_THROTTLE) == "THROTTLE"
    assert services.escalation(services.ZONE_THROTTLE, services.ZONE_PAUSE) == "PAUSE"
    assert services.escalation(services.ZONE_PAUSE, services.ZONE_PAUSE) is None
    assert services.escalation(services.ZONE_PAUSE, services.ZONE_NORMAL) is None


# ---------------------------------------------------------------------------
# Fit Passport
# ---------------------------------------------------------------------------
def _passport(returns, **overrides):
    kwargs = dict(
        allocated_capital_inr=100_000.0,
        lots=3,
        n_resamples=400,
        horizon_days=60,
        dd_limit=0.25,
        strong_fit_max=0.12,
        mismatch_min=0.40,
        max_safe_lots=50,
        min_observations=250,
        seed=12345,
    )
    kwargs.update(overrides)
    return services.evaluate_passport(returns, **kwargs)


def test_passport_is_deterministic_for_a_fixed_seed():
    returns = [0.5, -0.8, 1.2, -0.3, 0.7] * 50
    first, _ = _passport(returns)
    second, _ = _passport(returns)
    assert first.probability_dd_breach == second.probability_dd_breach
    assert first.median_equity_inr == second.median_equity_inr
    assert first.seed == second.seed


def test_passport_differs_with_a_different_seed_but_stays_in_range():
    returns = [0.5, -0.8, 1.2, -0.3, 0.7] * 50
    a, _ = _passport(returns, seed=1)
    b, _ = _passport(returns, seed=2)
    assert 0.0 <= a.probability_dd_breach <= 1.0
    assert 0.0 <= b.probability_dd_breach <= 1.0
    assert a.probability_dd_breach != b.probability_dd_breach or a.median_equity_inr != b.median_equity_inr


def test_passport_all_positive_series_is_strong_fit():
    metrics, _ = _passport([0.4] * 300)
    assert metrics.probability_dd_breach == 0.0
    assert metrics.verdict == "Strong fit"
    assert metrics.worst_drawdown_pct == 0.0


def test_passport_probability_is_monotonic_in_lots():
    returns = [1.0, -2.5, 0.8, -1.9, 1.4, -0.6] * 50
    p1, _ = _passport(returns, lots=1)
    p3, _ = _passport(returns, lots=3)
    p10, _ = _passport(returns, lots=10)
    assert p1.probability_dd_breach <= p3.probability_dd_breach <= p10.probability_dd_breach


def test_passport_breach_probability_matches_linear_lot_scaling():
    """A drawdown at N lots is N times the 1-lot drawdown, so P(DD>25% at 4 lots)
    must equal P(DD>6.25% at 1 lot). This is the property the safe-lot search relies on."""
    returns = [1.0, -2.5, 0.8, -1.9, 1.4, -0.6] * 50
    base = services.bootstrap_drawdowns(returns, n_resamples=800, horizon_days=120, seed=99)
    p_at_4 = services.probability_of_drawdown(base, lots=4, limit=0.25)
    p_at_1_quarter = services.probability_of_drawdown(base, lots=1, limit=0.0625)
    assert p_at_4 == p_at_1_quarter


def test_passport_flags_insufficient_history():
    metrics, _ = _passport([0.5, -0.4] * 8)  # 16 observations
    assert metrics.observation_count == 16
    assert metrics.statistical_warning is not None
    assert "16 observations" in metrics.statistical_warning


def test_passport_has_no_warning_when_history_is_sufficient():
    metrics, _ = _passport([0.5, -0.4] * 150)  # 300 observations
    assert metrics.statistical_warning is None


def test_passport_worst_drawdown_is_negative_and_bounded():
    metrics, _ = _passport([-9.0, -8.0, 2.0] * 100, lots=5)
    assert -100.0 <= metrics.worst_drawdown_pct <= 0.0


def test_passport_safe_lots_is_zero_when_even_one_lot_breaches():
    metrics, _ = _passport([-15.0, -12.0, -9.0] * 100, lots=1)
    assert metrics.safe_lots == 0
    assert metrics.verdict == "Mismatch: do not subscribe"


def test_passport_verdict_bands_match_prototype_labels():
    assert services.verdict_for(0.05, strong_fit_max=0.12, mismatch_min=0.40) == "Strong fit"
    assert services.verdict_for(0.20, strong_fit_max=0.12, mismatch_min=0.40) == "Oversized: cut lots"
    assert services.verdict_for(0.60, strong_fit_max=0.12, mismatch_min=0.40) == "Mismatch: do not subscribe"


def test_passport_stop_level_is_the_drawdown_line():
    metrics, _ = _passport([0.1] * 300)
    assert metrics.stop_level_inr == pytest.approx(75_000.0)


def test_passport_rejects_invalid_inputs():
    with pytest.raises(ValueError):
        services.evaluate_passport([], allocated_capital_inr=1000, lots=1, n_resamples=10, horizon_days=5,
                                   dd_limit=0.25, strong_fit_max=0.12, mismatch_min=0.4,
                                   max_safe_lots=5, min_observations=250)
    with pytest.raises(ValueError):
        _passport([0.1] * 300, lots=0)


# ---------------------------------------------------------------------------
# Passport Size Cap
# ---------------------------------------------------------------------------
def test_cap_allows_within_ceiling():
    decision = services.precheck_lots(requested_lots=3, max_lots=5)
    assert decision.action == services.ACTION_ALLOW
    assert decision.effective_lots == 3
    assert "Within" in decision.reason


def test_cap_trims_above_ceiling():
    decision = services.precheck_lots(requested_lots=9, max_lots=5)
    assert decision.action == services.ACTION_TRIM
    assert decision.effective_lots == 5
    assert decision.max_lots == 5


def test_cap_blocks_when_trim_disabled():
    decision = services.precheck_lots(requested_lots=9, max_lots=5, allow_trim=False)
    assert decision.action == services.ACTION_BLOCK
    assert decision.effective_lots == 0


def test_cap_zero_lots_is_allowed_and_never_raises_the_ceiling():
    assert services.precheck_lots(requested_lots=0, max_lots=0).action == services.ACTION_ALLOW
    with pytest.raises(ValueError):
        services.precheck_lots(requested_lots=-1, max_lots=5)


# ---------------------------------------------------------------------------
# Incident narration - no invented numbers
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("trigger", ["THROTTLE", "PAUSE", "MANUAL"])
def test_narration_numbers_are_all_grounded_in_facts(trigger):
    import datetime as dt

    facts = services.IncidentFacts(
        strategy_name="BTC Short Strangle Pro",
        bot_id="BOT_AARAV_01",
        trigger_type=trigger,
        score=2.31,
        window_trades=20,
        before_multiplier=1.0,
        after_multiplier=0.5,
        opened_at=dt.datetime(2026, 12, 8, 14, 32),
    )
    text = services.narrate_incident(facts)
    assert services.numeric_tokens_are_grounded(text, facts), text
    assert text.count(".") <= 8  # short, plain sentences
    assert "BTC Short Strangle Pro" in text


def test_narration_is_stable_for_the_same_facts():
    import datetime as dt

    facts = services.IncidentFacts(
        strategy_name="X", bot_id="BOT_1", trigger_type="PAUSE", score=3.0,
        window_trades=20, before_multiplier=1.0, after_multiplier=0.0,
        opened_at=dt.datetime(2026, 1, 1, 0, 0),
    )
    assert services.narrate_incident(facts) == services.narrate_incident(facts)


def test_guard_transition_handles_escalation_recovery_and_paused_lock():
    assert services.guard_transition("RUNNING", services.ZONE_THROTTLE) == ("THROTTLED", 0.5, "THROTTLE")
    assert services.guard_transition("RUNNING", services.ZONE_PAUSE) == ("PAUSED", 0.0, "PAUSE")
    assert services.guard_transition("THROTTLED", services.ZONE_PAUSE) == ("PAUSED", 0.0, "PAUSE")
    assert services.guard_transition("THROTTLED", services.ZONE_NORMAL) == ("RUNNING", 1.0, None)
    assert services.guard_transition("PAUSED", services.ZONE_NORMAL) == ("PAUSED", None, None)
    assert services.guard_transition("PAUSED", services.ZONE_THROTTLE) == ("PAUSED", None, None)


def test_historical_stats_and_return_pct_from_equity():
    stats = services.historical_stats([10.0, -10.0, 5.0])
    assert stats.observation_count == 3
    assert stats.max_drawdown_pct == pytest.approx(-10.0)
    assert stats.positive_days == 2
    assert stats.negative_days == 1
    assert services.return_pct_from_equity(equity_inr=115_000.0, allocated_capital_inr=100_000.0) == pytest.approx(15.0)
    assert services.return_pct_from_equity(equity_inr=100_000.0, allocated_capital_inr=0.0) is None


def test_validate_history_rows_catches_duplicates_ordering_and_short_series():
    import datetime as dt

    d0 = dt.date(2026, 1, 1)
    d1 = dt.date(2026, 1, 2)
    dup = [
        services.HistoricalObservation(d0, 0.5),
        services.HistoricalObservation(d0, -0.4),
        services.HistoricalObservation(d1, 0.2),
    ]
    q_dup = services.validate_history_rows(dup, min_observations=250)
    assert q_dup.sufficient is False
    assert any("duplicate" in r.lower() for r in q_dup.reasons)

    unordered = [
        services.HistoricalObservation(d1, 0.5),
        services.HistoricalObservation(d0, -0.4),
        services.HistoricalObservation(d1 + dt.timedelta(days=1), 0.2),
    ]
    q_ord = services.validate_history_rows(unordered, min_observations=250)
    assert q_ord.sufficient is False
    assert any("chronologically" in r.lower() for r in q_ord.reasons)


def test_build_historical_series_uses_peak_to_trough_drawdown():
    import datetime as dt

    obs = [
        services.HistoricalObservation(dt.date(2026, 1, 1), 10.0),   # 110 -> scaled 120k (at 2 lots)
        services.HistoricalObservation(dt.date(2026, 1, 2), -10.0),  # 99  -> scaled 98k
    ]
    pts = services.build_historical_series(obs, allocated_capital_inr=100_000.0, lots=2)
    assert len(pts) == 2
    assert pts[0].scaled_equity_inr == pytest.approx(120_000.0)
    assert pts[0].peak_equity_inr == pytest.approx(120_000.0)
    assert pts[0].scaled_drawdown_pct == 0.0
    assert pts[1].scaled_equity_inr == pytest.approx(98_000.0)
    # Peak-to-trough: (98k - 120k) / 120k = -18.3333%
    assert pts[1].scaled_drawdown_pct == pytest.approx(-18.3333, abs=0.01)


def test_simulate_passport_details_is_deterministic_and_consistent():
    returns = [0.6, -0.5, 0.9, -1.1, 0.3] * 60
    metrics, _ = services.evaluate_passport(
        returns,
        allocated_capital_inr=300_000.0,
        lots=2,
        n_resamples=300,
        horizon_days=60,
        dd_limit=0.25,
        strong_fit_max=0.12,
        mismatch_min=0.40,
        max_safe_lots=50,
        min_observations=250,
        seed=42,
    )
    charts_a = services.simulate_passport_details(
        returns, allocated_capital_inr=300_000.0, lots=2, n_resamples=300, horizon_days=60, seed=42
    )
    charts_b = services.simulate_passport_details(
        returns, allocated_capital_inr=300_000.0, lots=2, n_resamples=300, horizon_days=60, seed=42
    )
    assert charts_a == charts_b
    assert charts_a.fan_series[0].step == 0
    assert charts_a.fan_series[-1].step == 60
    for pt in charts_a.fan_series:
        assert pt.p5_inr <= pt.p25_inr <= pt.p50_inr <= pt.p75_inr <= pt.p95_inr
        assert pt.dd_p95_pct <= pt.dd_p50_pct <= 0.0
    assert charts_a.fan_series[-1].p50_inr == pytest.approx(metrics.median_equity_inr, abs=1.0)
    assert len(charts_a.sample_paths) == 5
    assert sum(b.count for b in charts_a.ending_equity_bins) == 300
    assert sum(b.count for b in charts_a.drawdown_bins) == 300
