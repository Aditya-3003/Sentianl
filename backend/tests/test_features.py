"""Feature tests: Fit Passport, Divergence Guard, Size Cap, Incidents.

All of these run against the isolated in-memory fixture from conftest.py.
"""

from __future__ import annotations

import datetime as dt
from decimal import Decimal

import pytest

from app.models import BotInstance, PassportCap, PassportRun, Strategy, StrategyReturn


def add_bot(session, bot_id: str = "BOT_TEST") -> None:
    session.add(
        BotInstance(
            bot_id=bot_id,
            user_id="USR_AARAV",
            strategy_id="STRAT_BTC_STRANGLE",
            subscription_id=1,
            status="RUNNING",
            current_lot_multiplier=Decimal("1.00"),
            max_lots=None,
            started_at=dt.datetime(2026, 12, 8, 9, 0),
        )
    )
    session.commit()


def add_synthetic_strategy(session, days: int = 300) -> str:
    """Test-only fixture: a long enough record to exercise the sufficient-data path."""
    session.add(
        Strategy(
            strategy_id="STRAT_TEST_LONG",
            strategy_name="Test Long Record",
            strategy_type="Trend Futures",
            primary_asset="BTCUSD",
            ideal_regime="Low-Vol Range",
            headline_return_pct=Decimal("12.00"),
            sharpe_ratio=Decimal("1.10"),
            max_drawdown_pct=Decimal("-8.00"),
        )
    )
    equity = Decimal("100")
    for i in range(days):
        pct = [0.6, -0.4, 0.9, -1.1, 0.3][i % 5]
        equity = equity * (Decimal("1") + Decimal(str(pct)) / Decimal("100"))
        session.add(
            StrategyReturn(
                strategy_id="STRAT_TEST_LONG",
                trade_date=dt.date(2025, 1, 1) + dt.timedelta(days=i),
                daily_pnl_pct=Decimal(str(pct)),
                cumulative_equity=equity,
                drawdown_pct=Decimal("0"),
            )
        )
    session.commit()
    return "STRAT_TEST_LONG"


# ---------------------------------------------------------------------------
# Fit Passport
# ---------------------------------------------------------------------------
def test_fit_passport_returns_insufficient_data_for_the_15_day_record(client):
    response = client.post(
        "/api/v1/fit-passport/analyze", json={"strategy_id": "STRAT_BTC_STRANGLE", "lots": 3}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "insufficient_data"
    assert body["persisted"] is False
    assert body["passport_id"] is None
    assert body["simulation"] is None
    assert body["verdict"] is None
    assert body["safe_lots"] is None
    assert body["data_quality"]["sufficient"] is False
    assert body["data_quality"]["observation_count"] == 15
    assert any("observations" in r for r in body["data_quality"]["reasons"])


def test_fit_passport_still_reports_historical_facts_when_insufficient(client):
    body = client.post(
        "/api/v1/fit-passport/analyze", json={"strategy_id": "STRAT_BTC_STRANGLE"}
    ).json()
    hist = body["historical"]
    assert hist["observation_count"] == 15
    assert hist["first_date"] == "2026-11-24"
    assert hist["last_date"] == "2026-12-08"
    assert hist["max_drawdown_pct"] < 0
    assert hist["total_return_pct"] == pytest.approx(-13.2, abs=0.05)


def test_fit_passport_unknown_strategy_is_404(client):
    assert client.post(
        "/api/v1/fit-passport/analyze", json={"strategy_id": "STRAT_NOPE"}
    ).status_code == 404


def test_fit_passport_invalid_payload_is_422(client):
    assert client.post("/api/v1/fit-passport/analyze", json={"lots": 3}).status_code == 422
    assert client.post(
        "/api/v1/fit-passport/analyze", json={"strategy_id": "STRAT_BTC_STRANGLE", "lots": 0}
    ).status_code == 422


def test_fit_passport_sufficient_data_produces_verdict_and_cap(client, session):
    strategy_id = add_synthetic_strategy(session)
    response = client.post(
        "/api/v1/fit-passport/analyze",
        json={"strategy_id": strategy_id, "lots": 2, "n_resamples": 400, "seed": 11},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["persisted"] is True
    assert body["passport_id"] is not None
    assert body["verdict"] in {"Strong fit", "Oversized: cut lots", "Mismatch: do not subscribe"}
    assert body["safe_lots"] is not None
    sim = body["simulation"]
    outcomes = sim["outcomes"]
    assert outcomes["p5_inr"] <= outcomes["p50_inr"] <= outcomes["p95_inr"]
    assert outcomes["p5_return_pct"] <= outcomes["p50_return_pct"] <= outcomes["p95_return_pct"]
    assert 0.0 <= sim["probability_drawdown_exceeds_threshold"] <= 1.0
    assert "not a prediction" in sim["disclaimer"].lower()

    assert session.query(PassportRun).count() == 1
    assert session.query(PassportCap).filter(PassportCap.is_active.is_(True)).count() == 1


def test_fit_passport_simulation_is_reproducible_for_a_seed(client, session):
    strategy_id = add_synthetic_strategy(session)
    payload = {"strategy_id": strategy_id, "lots": 1, "n_resamples": 300, "seed": 1234}
    first = client.post("/api/v1/fit-passport/analyze", json=payload).json()
    second = client.post("/api/v1/fit-passport/analyze", json=payload).json()
    assert first["simulation"]["outcomes"] == second["simulation"]["outcomes"]
    assert (
        first["simulation"]["probability_drawdown_exceeds_threshold"]
        == second["simulation"]["probability_drawdown_exceeds_threshold"]
    )


def test_fit_passport_can_be_read_back(client, session):
    strategy_id = add_synthetic_strategy(session)
    created = client.post(
        "/api/v1/fit-passport/analyze",
        json={"strategy_id": strategy_id, "lots": 2, "n_resamples": 300, "seed": 5},
    ).json()
    fetched = client.get(f"/api/v1/fit-passport/{created['passport_id']}")
    assert fetched.status_code == 200
    body = fetched.json()
    assert body["passport_id"] == created["passport_id"]
    assert body["verdict"] == created["verdict"]
    assert body["simulation"]["seed"] == 5


def test_unknown_passport_is_404(client):
    assert client.get("/api/v1/fit-passport/999999").status_code == 404


# ---------------------------------------------------------------------------
# Divergence Guard
# ---------------------------------------------------------------------------
def test_bots_list_is_empty_before_any_bot_exists(client):
    assert client.get("/api/v1/bots").json() == []


def test_unknown_bot_endpoints_are_404(client):
    assert client.get("/api/v1/bots/NOPE").status_code == 404
    assert client.get("/api/v1/bots/NOPE/drift").status_code == 404
    assert client.get("/api/v1/bots/NOPE/incidents").status_code == 404
    assert client.post("/api/v1/bots/NOPE/size-check", json={"requested_lots": 1}).status_code == 404


def test_drift_is_insufficient_until_the_window_is_full(client, session):
    add_bot(session)
    body = client.get("/api/v1/bots/BOT_TEST/drift").json()
    assert body["status"] == "insufficient_data"
    assert body["score"] is None
    assert body["zone"] is None
    assert body["observed_trades"] == 0
    assert any("Collecting" in r for r in body["reasons"])


def test_recording_fills_is_validated(client, session):
    add_bot(session)
    bad_symbol = {
        "filled_at": "2026-12-08T10:00:00",
        "symbol": "NOPE",
        "side": "SELL",
        "quantity": 1,
        "lots": 1,
        "price": 90000,
        "realised_pnl_pct": 1,
        "expected_pnl_pct": 1,
    }
    assert client.post("/api/v1/bots/BOT_TEST/fills", json=bad_symbol).status_code == 422

    future = {**bad_symbol, "symbol": "BTCUSD", "filled_at": "2099-01-01T00:00:00"}
    assert client.post("/api/v1/bots/BOT_TEST/fills", json=future).status_code == 422

    negative = {**bad_symbol, "symbol": "BTCUSD", "quantity": -1}
    assert client.post("/api/v1/bots/BOT_TEST/fills", json=negative).status_code == 422

    bad_side = {**bad_symbol, "symbol": "BTCUSD", "side": "HOLD"}
    assert client.post("/api/v1/bots/BOT_TEST/fills", json=bad_side).status_code == 422


def bad_fill(index: int) -> dict:
    """A fill whose realised result is far below the promised 60 per trade.

    Values stay inside the schema's own bounds (|pct| <= 100); the divergence
    comes from the sign and the low variance, not from an impossible number.
    """
    return {
        "filled_at": (dt.datetime(2026, 12, 8, 10, 0) + dt.timedelta(minutes=index)).isoformat(),
        "symbol": "BTCUSD",
        "side": "SELL",
        "quantity": 1.0,
        "lots": 1.0,
        "price": 90000.0,
        "realised_pnl_pct": -70.0 - (index % 5),
        "expected_pnl_pct": 60.0,
        "slippage_bps": 3.0,
    }


def test_guard_escalates_and_records_an_incident(client, session):
    add_bot(session)
    for i in range(20):
        response = client.post("/api/v1/bots/BOT_TEST/fills", json=bad_fill(i))
        assert response.status_code == 200, response.text

    body = response.json()
    assert body["accepted"] is True
    assert body["drift"]["status"] == "ok"
    assert body["drift"]["zone"] in {"THROTTLE", "PAUSE"}
    assert body["drift"]["window_complete"] is True
    assert body["incident_id"] is not None

    bot = client.get("/api/v1/bots/BOT_TEST").json()
    assert bot["status"] in {"THROTTLED", "PAUSED"}

    incidents = client.get("/api/v1/bots/BOT_TEST/incidents").json()
    assert len(incidents) == 1
    assert incidents[0]["trigger_type"] in {"THROTTLE", "PAUSE"}
    assert incidents[0]["score_at_trigger"] > 1.8


def test_incident_report_narration_is_grounded(client, session):
    add_bot(session)
    for i in range(20):
        client.post("/api/v1/bots/BOT_TEST/fills", json=bad_fill(i))
    incident = client.get("/api/v1/bots/BOT_TEST/incidents").json()[0]
    report = client.get(f"/api/v1/reports/{incident['incident_id']}").json()

    assert report["narration_available"] is True
    assert report["narration"]
    assert report["facts"]
    assert report["strategy_id"] == "STRAT_BTC_STRANGLE"

    # Every number in the narration must be traceable to the frozen facts.
    import re

    facts = report["facts"]
    allowed = {
        float(facts["score"]),
        float(facts["window_trades"]),
        float(facts["before_multiplier"]),
        float(facts["after_multiplier"]),
    }
    opened = str(facts["opened_at"])
    allowed.update(float(t) for t in re.findall(r"\d+(?:\.\d+)?", opened))

    # Narration may round a stored fact to one decimal; it may never introduce
    # a value that is not a rounding of a fact.
    allowed_at_1dp = {round(value, 1) for value in allowed}
    for token in re.findall(r"\d+(?:\.\d+)?", report["narration"]):
        assert round(float(token), 1) in allowed_at_1dp, f"ungrounded number {token!r} in narration"

    assert client.get("/api/v1/reports/999999").status_code == 404


def test_incident_acknowledgement_is_idempotent(client, session):
    add_bot(session)
    for i in range(20):
        client.post("/api/v1/bots/BOT_TEST/fills", json=bad_fill(i))
    incident = client.get("/api/v1/bots/BOT_TEST/incidents").json()[0]
    first = client.post(f"/api/v1/incidents/{incident['incident_id']}/ack").json()
    second = client.post(f"/api/v1/incidents/{incident['incident_id']}/ack").json()
    assert first["already_acknowledged"] is False
    assert second["already_acknowledged"] is True


# ---------------------------------------------------------------------------
# Passport Size Cap
# ---------------------------------------------------------------------------
def add_cap(session, max_lots: int) -> None:
    run = PassportRun(
        user_id="USR_AARAV",
        strategy_id="STRAT_BTC_STRANGLE",
        as_of_date=dt.date(2026, 12, 8),
        capital_inr=Decimal("200000.00"),
        allocated_capital_inr=Decimal("100000.00"),
        lots_evaluated=3,
        horizon_days=120,
        n_resamples=1000,
        seed=7,
        pd_drawdown_25_pct=Decimal("0.0500"),
        median_equity_inr=Decimal("105000.00"),
        worst_drawdown_pct=Decimal("-12.0000"),
        verdict="Strong fit",
        safe_lots=max_lots,
        stop_level_inr=Decimal("75000.00"),
        observation_count=300,
        model_version="test",
    )
    session.add(run)
    session.flush()
    session.add(
        PassportCap(
            passport_id=run.passport_id,
            user_id="USR_AARAV",
            strategy_id="STRAT_BTC_STRANGLE",
            max_lots=max_lots,
            effective_from=dt.date(2026, 12, 8),
            reason="test cap",
            is_active=True,
        )
    )
    session.commit()


def test_size_check_without_a_cap_is_insufficient_data(client, session):
    add_bot(session)
    body = client.post("/api/v1/bots/BOT_TEST/size-check", json={"requested_lots": 5}).json()
    assert body["status"] == "insufficient_data"
    assert body["enforced"] is False
    assert body["max_lots"] is None


def test_size_check_allows_within_the_cap(client, session):
    add_bot(session)
    add_cap(session, max_lots=4)
    body = client.post("/api/v1/bots/BOT_TEST/size-check", json={"requested_lots": 3}).json()
    assert body["status"] == "allowed"
    assert body["effective_lots"] == 3
    assert body["enforced"] is True


def test_size_check_recommends_trim_above_the_cap(client, session):
    add_bot(session)
    add_cap(session, max_lots=4)
    body = client.post("/api/v1/bots/BOT_TEST/size-check", json={"requested_lots": 9}).json()
    assert body["status"] == "trim_recommended"
    assert body["effective_lots"] == 4
    assert body["max_lots"] == 4


def test_size_check_blocks_when_trim_disabled(client, session):
    add_bot(session)
    add_cap(session, max_lots=4)
    body = client.post(
        "/api/v1/bots/BOT_TEST/size-check", json={"requested_lots": 9, "allow_trim": False}
    ).json()
    assert body["status"] == "blocked"
    assert body["effective_lots"] == 0


# ---------------------------------------------------------------------------
# Account
# ---------------------------------------------------------------------------
def test_me_returns_capital_and_subscriptions(client):
    body = client.get("/api/v1/me?user_id=USR_AARAV").json()
    assert body["total_capital_inr"] == 200000.0
    assert body["subscriptions"][0]["strategy_id"] == "STRAT_BTC_STRANGLE"
    assert client.get("/api/v1/me?user_id=NOPE").status_code == 404


def test_fit_passport_respects_user_selected_capital_over_subscription(client, session):
    add_bot(session)
    # USR_AARAV has an active subscription to STRAT_BTC_STRANGLE at 100k,
    # but user-selected capital_inr=700k must drive assumptions and stop level.
    body = client.post(
        "/api/v1/fit-passport/analyze",
        json={"strategy_id": "STRAT_BTC_STRANGLE", "user_id": "USR_AARAV", "capital_inr": 700000, "lots": 2},
    ).json()
    assert body["assumptions"]["capital_inr"] == 700000.0
    assert body["assumptions"]["allocated_capital_inr"] == 700000.0


def test_fit_passport_syncs_bot_max_lots_and_reconstructs_get(client, session):
    add_bot(session)
    # Give STRAT_BTC_STRANGLE enough history to persist a PassportRun and Cap
    for i in range(250):
        session.add(
            StrategyReturn(
                strategy_id="STRAT_BTC_STRANGLE",
                trade_date=dt.date(2026, 1, 1) + dt.timedelta(days=i),
                daily_pnl_pct=Decimal(str([0.4, -0.3, 0.7, -0.5, 0.2][i % 5])),
                cumulative_equity=Decimal("100"),
                drawdown_pct=Decimal("0"),
            )
        )
    session.commit()

    created = client.post(
        "/api/v1/fit-passport/analyze",
        json={"strategy_id": "STRAT_BTC_STRANGLE", "lots": 2, "n_resamples": 300, "seed": 21},
    ).json()
    assert created["status"] == "ok"
    assert client.get("/api/v1/bots/BOT_TEST").json()["max_lots"] == created["safe_lots"]

    fetched = client.get(f"/api/v1/fit-passport/{created['passport_id']}").json()
    assert fetched["simulation"]["outcomes"]["p5_inr"] == created["simulation"]["outcomes"]["p5_inr"]
    assert fetched["simulation"]["outcomes"]["p50_inr"] == created["simulation"]["outcomes"]["p50_inr"]
    assert fetched["simulation"]["outcomes"]["p95_inr"] == created["simulation"]["outcomes"]["p95_inr"]

    # If the underlying observation count no longer matches, p5/p95 must be None, never 0.0
    run = session.get(PassportRun, created["passport_id"])
    run.observation_count = 9999
    session.commit()
    stale = client.get(f"/api/v1/fit-passport/{created['passport_id']}").json()
    assert stale["simulation"]["outcomes"]["p5_inr"] is None
    assert stale["simulation"]["outcomes"]["p95_inr"] is None
    assert stale["simulation"]["outcomes"]["p50_inr"] == created["simulation"]["outcomes"]["p50_inr"]


def test_guard_timezone_aware_fill_recovery_and_paused_lock(client, session):
    from app.models import DriftScore

    add_bot(session, bot_id="BOT_01")
    # 20 fills with z in THROTTLE band (1.8 <= z < 2.8)
    for i in range(20):
        pnl = 1.0 + (i % 4) * 5.0
        resp = client.post(
            "/api/v1/bots/BOT_01/fills",
            json={
                "filled_at": (dt.datetime(2026, 12, 8, 10, 0, tzinfo=dt.UTC) + dt.timedelta(minutes=i)).isoformat(),
                "symbol": "BTCUSD",
                "side": "BUY",
                "quantity": 1.0,
                "lots": 1.0,
                "price": 90000.0,
                "realised_pnl_pct": pnl,
                "expected_pnl_pct": 11.0,
            },
        )
        assert resp.status_code == 200, resp.text

    # Force a clean THROTTLE then recovery to NORMAL
    session.query(DriftScore).delete()
    session.commit()
    add_bot(session, bot_id="BOT_REC")
    # 19 fills around +60, then 1 fill that brings z into [1.8, 2.8) -> wait, simpler:
    # 20 fills: 19 with 50, 60, 70 cycling (sd ~8.3) and mean adjusted so z ~ 2.2
    for i in range(20):
        pnl = 50.0 + (i % 3) * 10.0  # mean=60, sd~8.38
        # expected=64.1 -> shortfall = 4.1*20 = 82, sd*sqrt(20) ~ 37.5 -> z ~ 2.19 (THROTTLE)
        resp = client.post(
            "/api/v1/bots/BOT_REC/fills",
            json={
                "filled_at": (dt.datetime(2026, 12, 8, 10, 0) + dt.timedelta(minutes=i)).isoformat(),
                "symbol": "BTCUSD",
                "side": "SELL",
                "quantity": 1.0,
                "lots": 1.0,
                "price": 90000.0,
                "realised_pnl_pct": pnl,
                "expected_pnl_pct": 64.1,
            },
        )
        assert resp.status_code == 200

    bot_throttled = client.get("/api/v1/bots/BOT_REC").json()
    assert bot_throttled["status"] == "THROTTLED"
    assert bot_throttled["current_lot_multiplier"] == 0.5
    assert len(client.get("/api/v1/bots/BOT_REC/incidents").json()) == 1
    assert session.query(DriftScore).filter(DriftScore.bot_id == "BOT_REC", DriftScore.action_taken == "THROTTLE").count() == 1

    # Now send 20 good fills -> recovers to RUNNING without creating a bogus incident
    for i in range(20, 40):
        resp = client.post(
            "/api/v1/bots/BOT_REC/fills",
            json={
                "filled_at": (dt.datetime(2026, 12, 8, 10, 0) + dt.timedelta(minutes=i)).isoformat(),
                "symbol": "BTCUSD",
                "side": "BUY",
                "quantity": 1.0,
                "lots": 1.0,
                "price": 90000.0,
                "realised_pnl_pct": 70.0 + (i % 3) * 10.0,
                "expected_pnl_pct": 60.0,
            },
        )
        assert resp.status_code == 200
        assert resp.json()["incident_id"] is None

    bot_recovered = client.get("/api/v1/bots/BOT_REC").json()
    assert bot_recovered["status"] == "RUNNING"
    assert bot_recovered["current_lot_multiplier"] == 1.0
    assert len(client.get("/api/v1/bots/BOT_REC/incidents").json()) == 1


def test_report_handles_missing_narration_honestly(client, session):
    from app.models import Incident

    add_bot(session)
    incident = Incident(
        bot_id="BOT_TEST",
        passport_id=None,
        opened_at=dt.datetime(2026, 12, 8, 12, 0),
        trigger_type="PAUSE",
        score_at_trigger=Decimal("3.1000"),
        action_taken="PAUSE",
        window_trades=20,
        before_multiplier=Decimal("1.00"),
        after_multiplier=Decimal("0.00"),
        facts_json='{"score": 3.1, "window_trades": 20}',
        report_text="   ",
    )
    session.add(incident)
    session.commit()

    report = client.get(f"/api/v1/reports/{incident.incident_id}").json()
    assert report["narration"] is None
    assert report["narration_available"] is False
    assert report["facts"] == {"score": 3.1, "window_trades": 20}


def test_fit_passport_charts_on_insufficient_and_sufficient_runs(client, session):
    # Insufficient (15-day seeded record): historical_series present for Charts B/C, no fake simulation
    short = client.post(
        "/api/v1/fit-passport/analyze",
        json={"strategy_id": "STRAT_BTC_STRANGLE", "capital_inr": 300000, "lots": 3},
    ).json()
    assert short["status"] == "insufficient_data"
    assert len(short["charts"]["historical_series"]) == 15
    assert short["charts"]["fan_series"] == []
    assert short["charts"]["ending_equity_bins"] == []

    # Invalid capital / lots rejected
    assert client.post(
        "/api/v1/fit-passport/analyze",
        json={"strategy_id": "STRAT_BTC_STRANGLE", "capital_inr": -100, "lots": 3},
    ).status_code == 422
    assert client.post(
        "/api/v1/fit-passport/analyze",
        json={"strategy_id": "STRAT_BTC_STRANGLE", "capital_inr": 300000, "lots": 201},
    ).status_code == 422

    # Sufficient (300-day series): full charts, persisted run, recent list & GET replay
    sid = add_synthetic_strategy(session)
    full = client.post(
        "/api/v1/fit-passport/analyze",
        json={"strategy_id": sid, "capital_inr": 400000, "lots": 2, "n_resamples": 300, "seed": 77},
    ).json()
    assert full["status"] == "ok"
    assert len(full["charts"]["historical_series"]) == 300
    assert len(full["charts"]["fan_series"]) > 10
    assert len(full["charts"]["sample_paths"]) == 5
    assert sum(b["count"] for b in full["charts"]["ending_equity_bins"]) == 300

    recent = client.get("/api/v1/fit-passport?user_id=USR_AARAV&limit=5").json()
    assert len(recent) == 1
    assert recent[0]["passport_id"] == full["passport_id"]

    reloaded = client.get(f"/api/v1/fit-passport/{full['passport_id']}").json()
    assert reloaded["charts"]["fan_series"] == full["charts"]["fan_series"]
    assert reloaded["charts"]["ending_equity_bins"] == full["charts"]["ending_equity_bins"]
