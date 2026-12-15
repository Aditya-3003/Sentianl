"""SQLAlchemy mappings for the RegimeLensDB schema.

Two groups of tables live here and they must never be confused:

EXISTING_TABLES
    Owned by the project's T-SQL scripts (01_schema.sql, 03_regimes_view.sql).
    The backend treats them as READ-ONLY. They are declared here only so that
    queries can be typed and joined. ``Base.metadata.create_all()`` would try
    to recreate them, so the backend never calls it - see
    ``tests/test_schema.py`` for the guard that enforces this.

NEW_TABLES
    Additive objects introduced by ``migrations/010_additive_schema.sql``.
    They are created by that migration, not by the ORM.

Column names, types, lengths and precisions mirror the SQL exactly so that a
schema drift shows up in tests instead of at runtime.
"""

from __future__ import annotations

import datetime as dt
from decimal import Decimal

from sqlalchemy import (
    BigInteger,
    Boolean,
    CHAR,
    Column,
    Date,
    DateTime,
    ForeignKey,
    Integer,
    Numeric,
    String,
    Table,
    Text,
    func,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    """Declarative base. Never used to emit DDL against the live database."""


EXISTING_TABLES: frozenset[str] = frozenset(
    {
        "MarketData",
        "MarketRegimes",
        "Strategies",
        "StrategyReturns",
        "Users",
        "UserSubscriptions",
    }
)

NEW_TABLES: frozenset[str] = frozenset(
    {
        "Instruments",
        "BotInstances",
        "BotFills",
        "DriftScores",
        "PassportRuns",
        "PassportCaps",
        "Incidents",
    }
)

# SQL Server uses BIGINT IDENTITY for the additive tables. SQLite (used only as
# the isolated unit-test fixture) auto-increments only for an exact INTEGER PK,
# so the type is varied per dialect. The T-SQL DDL emitted for mssql is
# unchanged - tests/test_schema.py asserts BIGINT/IDENTITY still compiles.
BigIntPK = BigInteger().with_variant(Integer, "sqlite")


# ---------------------------------------------------------------------------
# Existing schema - read only
# ---------------------------------------------------------------------------
class MarketData(Base):
    __tablename__ = "MarketData"
    __table_args__ = {"schema": "dbo"}

    market_data_id: Mapped[int] = mapped_column("MarketDataID", Integer, primary_key=True, autoincrement=True)
    trade_date: Mapped[dt.date] = mapped_column("TradeDate", Date, nullable=False)
    symbol: Mapped[str] = mapped_column("Symbol", String(20), nullable=False)
    close_price: Mapped[Decimal] = mapped_column("ClosePrice", Numeric(18, 2), nullable=False)
    daily_return_pct: Mapped[Decimal] = mapped_column("DailyReturnPct", Numeric(10, 4), nullable=False)
    implied_vol_pct: Mapped[Decimal] = mapped_column("ImpliedVolPct", Numeric(6, 2), nullable=False)
    iv_percentile: Mapped[Decimal] = mapped_column("IVPercentile", Numeric(5, 2), nullable=False)
    funding_rate_pct: Mapped[Decimal] = mapped_column("FundingRatePct", Numeric(8, 5), nullable=False)
    open_interest_usd: Mapped[Decimal] = mapped_column("OpenInterestUSD", Numeric(18, 2), nullable=False)


class MarketRegime(Base):
    __tablename__ = "MarketRegimes"
    __table_args__ = {"schema": "dbo"}

    regime_id: Mapped[int] = mapped_column("RegimeID", Integer, primary_key=True, autoincrement=True)
    trade_date: Mapped[dt.date] = mapped_column("TradeDate", Date, nullable=False, unique=True)
    regime_label: Mapped[str] = mapped_column("RegimeLabel", String(40), nullable=False)
    volatility_score: Mapped[Decimal] = mapped_column("VolatilityScore", Numeric(5, 2), nullable=False)
    trend_strength: Mapped[Decimal] = mapped_column("TrendStrength", Numeric(5, 2), nullable=False)


class Strategy(Base):
    __tablename__ = "Strategies"
    __table_args__ = {"schema": "dbo"}

    strategy_id: Mapped[str] = mapped_column("StrategyID", String(20), primary_key=True)
    strategy_name: Mapped[str] = mapped_column("StrategyName", String(100), nullable=False)
    strategy_type: Mapped[str] = mapped_column("StrategyType", String(50), nullable=False)
    primary_asset: Mapped[str] = mapped_column("PrimaryAsset", String(20), nullable=False)
    ideal_regime: Mapped[str] = mapped_column("IdealRegime", String(40), nullable=False)
    headline_return_pct: Mapped[Decimal] = mapped_column("HeadlineReturnPct", Numeric(8, 2), nullable=False)
    sharpe_ratio: Mapped[Decimal] = mapped_column("SharpeRatio", Numeric(5, 2), nullable=False)
    max_drawdown_pct: Mapped[Decimal] = mapped_column("MaxDrawdownPct", Numeric(6, 2), nullable=False)


class StrategyReturn(Base):
    __tablename__ = "StrategyReturns"
    __table_args__ = {"schema": "dbo"}

    return_id: Mapped[int] = mapped_column("ReturnID", Integer, primary_key=True, autoincrement=True)
    strategy_id: Mapped[str] = mapped_column(
        "StrategyID", String(20), ForeignKey("dbo.Strategies.StrategyID"), nullable=False
    )
    trade_date: Mapped[dt.date] = mapped_column("TradeDate", Date, nullable=False)
    daily_pnl_pct: Mapped[Decimal] = mapped_column("DailyPnLPct", Numeric(10, 4), nullable=False)
    cumulative_equity: Mapped[Decimal] = mapped_column("CumulativeEquity", Numeric(12, 4), nullable=False)
    drawdown_pct: Mapped[Decimal] = mapped_column("DrawdownPct", Numeric(8, 4), nullable=False)


class User(Base):
    __tablename__ = "Users"
    __table_args__ = {"schema": "dbo"}

    user_id: Mapped[str] = mapped_column("UserID", String(20), primary_key=True)
    user_name: Mapped[str] = mapped_column("UserName", String(80), nullable=False)
    total_capital_inr: Mapped[Decimal] = mapped_column("TotalCapitalINR", Numeric(14, 2), nullable=False)


class UserSubscription(Base):
    __tablename__ = "UserSubscriptions"
    __table_args__ = {"schema": "dbo"}

    subscription_id: Mapped[int] = mapped_column("SubscriptionID", Integer, primary_key=True, autoincrement=True)
    user_id: Mapped[str] = mapped_column("UserID", String(20), ForeignKey("dbo.Users.UserID"), nullable=False)
    strategy_id: Mapped[str] = mapped_column(
        "StrategyID", String(20), ForeignKey("dbo.Strategies.StrategyID"), nullable=False
    )
    allocated_capital: Mapped[Decimal] = mapped_column("AllocatedCapital", Numeric(14, 2), nullable=False)
    is_active: Mapped[bool] = mapped_column("IsActive", Boolean, nullable=False)
    subscribed_on: Mapped[dt.date] = mapped_column("SubscribedOn", Date, nullable=False)


# The view has no primary key; it is queried with select(), never mapped to an
# ORM class. Declared so joins and column names stay typed.
vw_strategy_regime_fit = Table(
    "vw_StrategyRegimeFit",
    Base.metadata,
    *[
        Column(name, typ)
        for name, typ in (
            ("StrategyID", String(20)),
            ("StrategyName", String(100)),
            ("StrategyType", String(50)),
            ("PrimaryAsset", String(20)),
            ("HeadlineReturnPct", Numeric(8, 2)),
            ("SharpeRatio", Numeric(5, 2)),
            ("MaxDrawdownPct", Numeric(6, 2)),
            ("RegimeLabel", String(40)),
            ("TradingDays", Integer),
            ("AvgDailyReturnPct", Numeric(8, 4)),
            ("RegimeWinRatePct", Numeric(5, 2)),
            ("RegimeFitScorePct", Numeric(5, 2)),
        )
    ],
    schema="dbo",
    info={"managed": "external"},
)


# ---------------------------------------------------------------------------
# Additive schema - created by migrations/010_additive_schema.sql
# ---------------------------------------------------------------------------
class Instrument(Base):
    __tablename__ = "Instruments"
    __table_args__ = {"schema": "dbo"}

    symbol: Mapped[str] = mapped_column("Symbol", String(20), primary_key=True)
    display_name: Mapped[str] = mapped_column("DisplayName", String(80), nullable=False)
    segment: Mapped[str] = mapped_column("Segment", String(30), nullable=False)
    contract_size: Mapped[Decimal] = mapped_column("ContractSize", Numeric(18, 8), nullable=False)
    contract_unit: Mapped[str] = mapped_column("ContractUnit", String(20), nullable=False)
    tick_size: Mapped[Decimal] = mapped_column("TickSize", Numeric(18, 8), nullable=False)
    margin_pct: Mapped[Decimal] = mapped_column("MarginPct", Numeric(6, 2), nullable=False)
    is_placeholder: Mapped[bool] = mapped_column("IsPlaceholder", Boolean, nullable=False)
    source: Mapped[str] = mapped_column("Source", String(200), nullable=False)
    updated_at: Mapped[dt.datetime] = mapped_column(
        "UpdatedAt", DateTime, nullable=False, server_default=func.now()
    )


class BotInstance(Base):
    __tablename__ = "BotInstances"
    __table_args__ = {"schema": "dbo"}

    bot_id: Mapped[str] = mapped_column("BotID", String(24), primary_key=True)
    user_id: Mapped[str] = mapped_column("UserID", String(20), ForeignKey("dbo.Users.UserID"), nullable=False)
    strategy_id: Mapped[str] = mapped_column(
        "StrategyID", String(20), ForeignKey("dbo.Strategies.StrategyID"), nullable=False
    )
    subscription_id: Mapped[int | None] = mapped_column(
        "SubscriptionID", Integer, ForeignKey("dbo.UserSubscriptions.SubscriptionID"), nullable=True
    )
    status: Mapped[str] = mapped_column("Status", String(16), nullable=False)
    current_lot_multiplier: Mapped[Decimal] = mapped_column("CurrentLotMultiplier", Numeric(5, 2), nullable=False)
    max_lots: Mapped[int | None] = mapped_column("MaxLots", Integer, nullable=True)
    started_at: Mapped[dt.datetime] = mapped_column(
        "StartedAt", DateTime, nullable=False, server_default=func.now()
    )
    paused_at: Mapped[dt.datetime | None] = mapped_column("PausedAt", DateTime, nullable=True)
    paused_reason: Mapped[str | None] = mapped_column("PausedReason", String(300), nullable=True)
    last_scored_at: Mapped[dt.datetime | None] = mapped_column("LastScoredAt", DateTime, nullable=True)


class BotFill(Base):
    __tablename__ = "BotFills"
    __table_args__ = {"schema": "dbo"}

    fill_id: Mapped[int] = mapped_column("FillID", BigIntPK, primary_key=True, autoincrement=True)
    bot_id: Mapped[str] = mapped_column(
        "BotID", String(24), ForeignKey("dbo.BotInstances.BotID"), nullable=False
    )
    filled_at: Mapped[dt.datetime] = mapped_column("FilledAt", DateTime, nullable=False)
    symbol: Mapped[str] = mapped_column(
        "Symbol", String(20), ForeignKey("dbo.Instruments.Symbol"), nullable=False
    )
    side: Mapped[str] = mapped_column("Side", CHAR(4), nullable=False)
    quantity: Mapped[Decimal] = mapped_column("Quantity", Numeric(18, 4), nullable=False)
    lots: Mapped[Decimal] = mapped_column("Lots", Numeric(10, 4), nullable=False)
    price: Mapped[Decimal] = mapped_column("Price", Numeric(18, 4), nullable=False)
    realised_pnl_pct: Mapped[Decimal] = mapped_column("RealisedPnLPct", Numeric(10, 4), nullable=False)
    expected_pnl_pct: Mapped[Decimal] = mapped_column("ExpectedPnLPct", Numeric(10, 4), nullable=False)
    slippage_bps: Mapped[Decimal | None] = mapped_column("SlippageBps", Numeric(8, 2), nullable=True)


class DriftScore(Base):
    __tablename__ = "DriftScores"
    __table_args__ = {"schema": "dbo"}

    score_id: Mapped[int] = mapped_column("ScoreID", BigIntPK, primary_key=True, autoincrement=True)
    bot_id: Mapped[str] = mapped_column(
        "BotID", String(24), ForeignKey("dbo.BotInstances.BotID"), nullable=False
    )
    scored_at: Mapped[dt.datetime] = mapped_column(
        "ScoredAt", DateTime, nullable=False, server_default=func.now()
    )
    window_trades: Mapped[int] = mapped_column("WindowTrades", Integer, nullable=False)
    window_complete: Mapped[bool] = mapped_column("WindowComplete", Boolean, nullable=False)
    shortfall_pct: Mapped[Decimal] = mapped_column("ShortfallPct", Numeric(10, 4), nullable=False)
    noise_sd: Mapped[Decimal] = mapped_column("NoiseSD", Numeric(10, 4), nullable=False)
    z_score: Mapped[Decimal] = mapped_column("ZScore", Numeric(8, 4), nullable=False)
    zone: Mapped[str] = mapped_column("Zone", String(12), nullable=False)
    action_taken: Mapped[str | None] = mapped_column("ActionTaken", String(16), nullable=True)


class PassportRun(Base):
    __tablename__ = "PassportRuns"
    __table_args__ = {"schema": "dbo"}

    passport_id: Mapped[int] = mapped_column("PassportID", BigIntPK, primary_key=True, autoincrement=True)
    user_id: Mapped[str] = mapped_column("UserID", String(20), ForeignKey("dbo.Users.UserID"), nullable=False)
    strategy_id: Mapped[str] = mapped_column(
        "StrategyID", String(20), ForeignKey("dbo.Strategies.StrategyID"), nullable=False
    )
    as_of_date: Mapped[dt.date] = mapped_column("AsOfDate", Date, nullable=False)
    capital_inr: Mapped[Decimal] = mapped_column("CapitalINR", Numeric(14, 2), nullable=False)
    allocated_capital_inr: Mapped[Decimal] = mapped_column("AllocatedCapitalINR", Numeric(14, 2), nullable=False)
    lots_evaluated: Mapped[int] = mapped_column("LotsEvaluated", Integer, nullable=False)
    horizon_days: Mapped[int] = mapped_column("HorizonDays", Integer, nullable=False)
    n_resamples: Mapped[int] = mapped_column("NResamples", Integer, nullable=False)
    seed: Mapped[int] = mapped_column("Seed", BigInteger, nullable=False)
    pd_drawdown_25_pct: Mapped[Decimal] = mapped_column("PDDrawdown25Pct", Numeric(5, 4), nullable=False)
    median_equity_inr: Mapped[Decimal] = mapped_column("MedianEquityINR", Numeric(14, 2), nullable=False)
    worst_drawdown_pct: Mapped[Decimal] = mapped_column("WorstDrawdownPct", Numeric(8, 4), nullable=False)
    verdict: Mapped[str] = mapped_column("Verdict", String(40), nullable=False)
    safe_lots: Mapped[int] = mapped_column("SafeLots", Integer, nullable=False)
    stop_level_inr: Mapped[Decimal] = mapped_column("StopLevelINR", Numeric(14, 2), nullable=False)
    observation_count: Mapped[int] = mapped_column("ObservationCount", Integer, nullable=False)
    statistical_warning: Mapped[str | None] = mapped_column("StatisticalWarning", String(300), nullable=True)
    model_version: Mapped[str] = mapped_column("ModelVersion", String(20), nullable=False)
    created_at: Mapped[dt.datetime] = mapped_column(
        "CreatedAt", DateTime, nullable=False, server_default=func.now()
    )


class PassportCap(Base):
    __tablename__ = "PassportCaps"
    __table_args__ = {"schema": "dbo"}

    cap_id: Mapped[int] = mapped_column("CapID", BigIntPK, primary_key=True, autoincrement=True)
    passport_id: Mapped[int] = mapped_column(
        "PassportID", BigInteger, ForeignKey("dbo.PassportRuns.PassportID"), nullable=False
    )
    user_id: Mapped[str] = mapped_column("UserID", String(20), ForeignKey("dbo.Users.UserID"), nullable=False)
    strategy_id: Mapped[str] = mapped_column(
        "StrategyID", String(20), ForeignKey("dbo.Strategies.StrategyID"), nullable=False
    )
    max_lots: Mapped[int] = mapped_column("MaxLots", Integer, nullable=False)
    max_alloc_pct: Mapped[Decimal | None] = mapped_column("MaxAllocPct", Numeric(6, 2), nullable=True)
    effective_from: Mapped[dt.date] = mapped_column("EffectiveFrom", Date, nullable=False)
    reason: Mapped[str] = mapped_column("Reason", String(300), nullable=False)
    is_active: Mapped[bool] = mapped_column("IsActive", Boolean, nullable=False)
    created_at: Mapped[dt.datetime] = mapped_column(
        "CreatedAt", DateTime, nullable=False, server_default=func.now()
    )


class Incident(Base):
    __tablename__ = "Incidents"
    __table_args__ = {"schema": "dbo"}

    incident_id: Mapped[int] = mapped_column("IncidentID", BigIntPK, primary_key=True, autoincrement=True)
    bot_id: Mapped[str] = mapped_column(
        "BotID", String(24), ForeignKey("dbo.BotInstances.BotID"), nullable=False
    )
    passport_id: Mapped[int | None] = mapped_column(
        "PassportID", BigInteger, ForeignKey("dbo.PassportRuns.PassportID"), nullable=True
    )
    opened_at: Mapped[dt.datetime] = mapped_column(
        "OpenedAt", DateTime, nullable=False, server_default=func.now()
    )
    trigger_type: Mapped[str] = mapped_column("TriggerType", String(24), nullable=False)
    score_at_trigger: Mapped[Decimal] = mapped_column("ScoreAtTrigger", Numeric(8, 4), nullable=False)
    action_taken: Mapped[str] = mapped_column("ActionTaken", String(24), nullable=False)
    window_trades: Mapped[int | None] = mapped_column("WindowTrades", Integer, nullable=True)
    before_multiplier: Mapped[Decimal] = mapped_column("BeforeMultiplier", Numeric(5, 2), nullable=False)
    after_multiplier: Mapped[Decimal] = mapped_column("AfterMultiplier", Numeric(5, 2), nullable=False)
    facts_json: Mapped[str] = mapped_column("FactsJSON", Text, nullable=False)
    report_text: Mapped[str] = mapped_column("ReportText", Text, nullable=False)
    notified_via: Mapped[str | None] = mapped_column("NotifiedVia", String(20), nullable=True)
    notify_status: Mapped[str | None] = mapped_column("NotifyStatus", String(20), nullable=True)
    acknowledged_at: Mapped[dt.datetime | None] = mapped_column("AcknowledgedAt", DateTime, nullable=True)
    resolved_at: Mapped[dt.datetime | None] = mapped_column("ResolvedAt", DateTime, nullable=True)
