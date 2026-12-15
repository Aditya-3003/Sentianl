"""Shared fixtures.

The database used by tests is an **in-memory SQLite** instance created from the
same SQLAlchemy metadata. It is an isolated fixture, never the real database,
and it is thrown away when the test ends.

Schema fidelity note: the models target SQL Server and are varied to SQLite only
where SQLite cannot express them (BIGINT IDENTITY -> INTEGER, dbo schema -> no
schema). The T-SQL that production will actually run is validated separately by
tests/test_schema.py through mssql-dialect compilation, so this fixture never
becomes the source of truth for the production schema.
"""

from __future__ import annotations

import datetime as dt
import random
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.config import Settings
from app.main import create_app
from app.models import (
    Base,
    Instrument,
    Strategy,
    StrategyReturn,
    User,
    UserSubscription,
)

# The real 15-day BTC Short Strangle record from DATABASE (SQL)/02_seed.sql.
BTC_STRANGLE_RETURNS = [
    (dt.date(2026, 11, 24), 0.85), (dt.date(2026, 11, 25), 0.90),
    (dt.date(2026, 11, 26), 0.75), (dt.date(2026, 11, 27), 0.95),
    (dt.date(2026, 11, 28), 0.88), (dt.date(2026, 11, 29), -2.40),
    (dt.date(2026, 11, 30), -9.80), (dt.date(2026, 12, 1), -3.50),
    (dt.date(2026, 12, 2), -1.20), (dt.date(2026, 12, 3), 1.10),
    (dt.date(2026, 12, 4), 0.95), (dt.date(2026, 12, 5), 0.92),
    (dt.date(2026, 12, 6), 0.85), (dt.date(2026, 12, 7), -2.80),
    (dt.date(2026, 12, 8), -1.90),
]


def _seed(engine) -> None:
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    with factory() as session:
        session.add(
            User(user_id="USR_AARAV", user_name="Aarav", total_capital_inr=Decimal("200000.00"))
        )
        session.add(
            Strategy(
                strategy_id="STRAT_BTC_STRANGLE",
                strategy_name="BTC Short Strangle Pro",
                strategy_type="Option Selling",
                primary_asset="BTCUSD",
                ideal_regime="Low-Vol Range",
                headline_return_pct=Decimal("118.40"),
                sharpe_ratio=Decimal("2.35"),
                max_drawdown_pct=Decimal("-14.20"),
            )
        )
        session.add(
            Strategy(
                strategy_id="STRAT_ETH_PUTSELL",
                strategy_name="ETH Momentum Put-Seller",
                strategy_type="Option Selling",
                primary_asset="ETHUSD",
                ideal_regime="Low-Vol Range",
                headline_return_pct=Decimal("124.80"),
                sharpe_ratio=Decimal("2.41"),
                max_drawdown_pct=Decimal("-16.50"),
            )
        )
        session.add(
            UserSubscription(
                subscription_id=1,
                user_id="USR_AARAV",
                strategy_id="STRAT_BTC_STRANGLE",
                allocated_capital=Decimal("100000.00"),
                is_active=True,
                subscribed_on=dt.date(2026, 11, 15),
            )
        )
        equity = Decimal("100.0")
        peak = Decimal("100.0")
        for trade_date, pct in BTC_STRANGLE_RETURNS:
            equity = equity * (Decimal("1") + Decimal(str(pct)) / Decimal("100"))
            peak = max(peak, equity)
            drawdown = (equity - peak) / peak * Decimal("100")
            session.add(
                StrategyReturn(
                    strategy_id="STRAT_BTC_STRANGLE",
                    trade_date=trade_date,
                    daily_pnl_pct=Decimal(str(pct)),
                    cumulative_equity=equity.quantize(Decimal("0.0001")),
                    drawdown_pct=drawdown.quantize(Decimal("0.0001")),
                )
            )
        session.add(
            Instrument(
                symbol="BTCUSD",
                display_name="Bitcoin Perpetual",
                segment="PERP",
                contract_size=Decimal("1.0"),
                contract_unit="USD",
                tick_size=Decimal("0.5"),
                margin_pct=Decimal("10.00"),
                is_placeholder=True,
                source="TEST FIXTURE - not an exchange specification",
                updated_at=dt.datetime(2026, 12, 8, 0, 0),
            )
        )
        session.commit()


@pytest.fixture()
def engine():
    eng = create_engine(
        "sqlite+pysqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )
    eng = eng.execution_options(schema_translate_map={"dbo": None})
    Base.metadata.create_all(eng)
    _seed(eng)
    yield eng
    eng.dispose()


@pytest.fixture()
def session(engine) -> Session:
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    with factory() as s:
        yield s


@pytest.fixture()
def client(engine) -> TestClient:
    return TestClient(create_app(Settings(), engine=engine))


@pytest.fixture()
def client_no_db() -> TestClient:
    return TestClient(create_app(Settings(), engine=None))


def make_fills(count: int, *, good: bool = True, spread: float = 500.0) -> list[dict]:
    """Deterministic fill payloads: realised P&L around a mean, expected fixed."""
    rng = random.Random(42)
    shift = 0.0 if good else -120.0
    out = []
    for index in range(count):
        realised = 60.0 + shift + spread * (rng.random() * 2 - 1)
        out.append(
            {
                "filled_at": (
                    dt.datetime(2026, 12, 8, 10, 0) + dt.timedelta(minutes=index)
                ).isoformat(),
                "symbol": "BTCUSD",
                "side": "SELL" if index % 2 == 0 else "BUY",
                "quantity": 1.0,
                "lots": 1.0,
                "price": 90000.0,
                "realised_pnl_pct": round(realised, 4),
                "expected_pnl_pct": 60.0,
                "slippage_bps": 2.0,
            }
        )
    return out
