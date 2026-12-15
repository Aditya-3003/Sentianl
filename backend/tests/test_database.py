"""Database plumbing tests against the isolated SQLite fixture."""

from __future__ import annotations

from sqlalchemy import text

from app import repositories as repo
from app.db import make_session_factory, ping, session_scope


def test_ping_succeeds_against_a_reachable_engine(engine):
    ok, detail = ping(engine)
    assert ok is True
    assert detail == "connected"


def test_ping_reports_failure_without_engine():
    ok, detail = ping(None)
    assert ok is False
    assert "not configured" in detail.lower() or "No database engine" in detail


def test_session_scope_commits(engine):
    factory = make_session_factory(engine)
    with session_scope(factory) as s:
        s.execute(text("SELECT 1"))
    with session_scope(factory) as s:
        assert s.execute(text("SELECT 1")).scalar() == 1


def test_session_scope_rolls_back_on_error(engine):
    """A failed unit of work must leave no row behind."""
    from decimal import Decimal

    from app.models import User

    factory = make_session_factory(engine)
    try:
        with session_scope(factory) as s:
            s.add(User(user_id="USR_ROLLBACK", user_name="X", total_capital_inr=Decimal("1.00")))
            s.flush()
            raise RuntimeError("boom")
    except RuntimeError:
        pass
    with session_scope(factory) as s:
        assert s.get(User, "USR_ROLLBACK") is None


def test_health_reports_connected_with_a_database(client):
    body = client.get("/api/v1/health").json()
    assert body["status"] == "ok"
    assert body["database"]["connected"] is True
    assert body["database"]["message"].startswith("Database connection is healthy")


def test_existing_tables_are_queryable(session):
    strategies = repo.list_strategies(session)
    assert [s.strategy_id for s in strategies] == ["STRAT_BTC_STRANGLE", "STRAT_ETH_PUTSELL"]

    user = repo.get_user(session, "USR_AARAV")
    assert user is not None
    assert repo.list_returns(session, "STRAT_BTC_STRANGLE")
    assert repo.active_subscription(session, "USR_AARAV", "STRAT_BTC_STRANGLE") is not None


def test_additive_tables_are_queryable(session):
    from app.models import BotFill, BotInstance, DriftScore, Incident, PassportCap, PassportRun

    for model in (BotInstance, BotFill, DriftScore, PassportRun, PassportCap, Incident):
        assert session.query(model).count() >= 0


def test_named_instance_connection_url_omits_forced_port():
    from app.config import Settings

    named = Settings(db_server=r".\SQLEXPRESS", db_port=1433)
    assert ":1433" not in named.connection_url()
    assert ":1433" not in named.masked_url()

    host_port = Settings(db_server="localhost", db_port=1433)
    assert ":1433" in host_port.connection_url()
    assert ":1433" in host_port.masked_url()


def test_password_is_masked_in_settings_and_urls():
    from pydantic import SecretStr

    from app.config import Settings

    cfg = Settings(db_user="sentinel_reader", db_password=SecretStr("super-secret-pw"))
    assert "super-secret-pw" not in cfg.masked_url()
    assert "super-secret-pw" not in repr(cfg)


def test_repository_sync_and_ordering_helpers(session):
    import datetime as dt
    from decimal import Decimal

    from app.models import BotInstance

    session.add(
        BotInstance(
            bot_id="BOT_REPO",
            user_id="USR_AARAV",
            strategy_id="STRAT_BTC_STRANGLE",
            subscription_id=1,
            status="RUNNING",
            current_lot_multiplier=Decimal("1.00"),
            max_lots=None,
            started_at=dt.datetime(2026, 12, 8, 9, 0),
        )
    )
    session.flush()

    same_ts = dt.datetime(2026, 12, 8, 10, 0)
    f1 = repo.create_fill(
        session,
        bot_id="BOT_REPO",
        filled_at=same_ts,
        symbol="BTCUSD",
        side="BUY",
        quantity=1.0,
        lots=1.0,
        price=90000.0,
        realised_pnl_pct=1.0,
        expected_pnl_pct=1.0,
        slippage_bps=None,
    )
    f2 = repo.create_fill(
        session,
        bot_id="BOT_REPO",
        filled_at=same_ts,
        symbol="BTCUSD",
        side="SELL",
        quantity=1.0,
        lots=1.0,
        price=90100.0,
        realised_pnl_pct=2.0,
        expected_pnl_pct=1.0,
        slippage_bps=None,
    )
    fills = repo.recent_fills(session, "BOT_REPO", limit=10)
    assert [f.fill_id for f in fills] == [f1.fill_id, f2.fill_id]

    repo.sync_bot_max_lots(session, user_id="USR_AARAV", strategy_id="STRAT_BTC_STRANGLE", max_lots=4)
    assert repo.get_bot(session, "BOT_REPO").max_lots == 4
