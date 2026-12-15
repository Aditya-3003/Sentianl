"""Data access. One function per query, all session-scoped, no arithmetic.

Read paths touch only the existing objects (SELECT). Write paths touch only the
additive tables. Nothing here issues DDL.
"""

from __future__ import annotations

import datetime as dt
from decimal import Decimal
from typing import Sequence

from sqlalchemy import desc, select
from sqlalchemy.orm import Session

from .models import (
    BotFill,
    BotInstance,
    DriftScore,
    Incident,
    Instrument,
    MarketRegime,
    PassportCap,
    PassportRun,
    Strategy,
    StrategyReturn,
    User,
    UserSubscription,
    vw_strategy_regime_fit,
)


# ---------------------------------------------------------------------------
# Existing schema - reads only
# ---------------------------------------------------------------------------
def list_strategies(session: Session) -> Sequence[Strategy]:
    return session.scalars(select(Strategy).order_by(Strategy.strategy_id)).all()


def get_strategy(session: Session, strategy_id: str) -> Strategy | None:
    return session.get(Strategy, strategy_id)


def list_returns(session: Session, strategy_id: str) -> Sequence[StrategyReturn]:
    return session.scalars(
        select(StrategyReturn)
        .where(StrategyReturn.strategy_id == strategy_id)
        .order_by(StrategyReturn.trade_date)
    ).all()


def list_returns_as_of(session: Session, strategy_id: str, as_of_date: dt.date) -> Sequence[StrategyReturn]:
    return session.scalars(
        select(StrategyReturn)
        .where(
            StrategyReturn.strategy_id == strategy_id,
            StrategyReturn.trade_date <= as_of_date,
        )
        .order_by(StrategyReturn.trade_date)
    ).all()


def regime_fit_for(session: Session, strategy_id: str):
    stmt = (
        select(vw_strategy_regime_fit)
        .where(vw_strategy_regime_fit.c.StrategyID == strategy_id)
        .order_by(vw_strategy_regime_fit.c.RegimeLabel)
    )
    return session.execute(stmt).mappings().all()


def latest_regime(session: Session) -> MarketRegime | None:
    return session.scalars(select(MarketRegime).order_by(desc(MarketRegime.trade_date)).limit(1)).first()


def get_user(session: Session, user_id: str) -> User | None:
    return session.get(User, user_id)


def active_subscription(session: Session, user_id: str, strategy_id: str | None = None) -> UserSubscription | None:
    stmt = select(UserSubscription).where(
        UserSubscription.user_id == user_id, UserSubscription.is_active.is_(True)
    )
    if strategy_id:
        stmt = stmt.where(UserSubscription.strategy_id == strategy_id)
    # Deterministic pick: the existing proc used TOP 1 without ORDER BY.
    return session.scalars(stmt.order_by(UserSubscription.subscribed_on, UserSubscription.subscription_id)).first()


def list_subscriptions(session: Session, user_id: str):
    stmt = (
        select(UserSubscription, Strategy)
        .join(Strategy, Strategy.strategy_id == UserSubscription.strategy_id)
        .where(UserSubscription.user_id == user_id)
        .order_by(UserSubscription.subscription_id)
    )
    return session.execute(stmt).all()


def get_instrument(session: Session, symbol: str) -> Instrument | None:
    return session.get(Instrument, symbol)


# ---------------------------------------------------------------------------
# Additive schema
# ---------------------------------------------------------------------------
def get_bot(session: Session, bot_id: str) -> BotInstance | None:
    return session.get(BotInstance, bot_id)


def recent_fills(session: Session, bot_id: str, limit: int) -> list[BotFill]:
    rows = session.scalars(
        select(BotFill)
        .where(BotFill.bot_id == bot_id)
        .order_by(desc(BotFill.filled_at), desc(BotFill.fill_id))
        .limit(limit)
    ).all()
    return list(reversed(rows))  # chronological


def latest_score(session: Session, bot_id: str) -> DriftScore | None:
    return session.scalars(
        select(DriftScore)
        .where(DriftScore.bot_id == bot_id)
        .order_by(desc(DriftScore.scored_at), desc(DriftScore.score_id))
        .limit(1)
    ).first()


def record_drift(
    session: Session,
    *,
    bot_id: str,
    scored_at: dt.datetime,
    window_trades: int,
    window_complete: bool,
    shortfall_pct: float,
    noise_sd: float,
    z_score: float,
    zone: str,
    action_taken: str | None,
) -> DriftScore:
    row = DriftScore(
        bot_id=bot_id,
        scored_at=scored_at,
        window_trades=window_trades,
        window_complete=window_complete,
        shortfall_pct=Decimal(str(round(shortfall_pct, 4))),
        noise_sd=Decimal(str(round(noise_sd, 4))),
        z_score=Decimal(str(round(z_score, 4))),
        zone=zone,
        action_taken=action_taken,
    )
    session.add(row)
    session.flush()
    return row


def record_passport(
    session: Session,
    *,
    user_id: str,
    strategy_id: str,
    as_of_date: dt.date,
    capital_inr: float,
    allocated_capital_inr: float,
    lots_evaluated: int,
    horizon_days: int,
    n_resamples: int,
    seed: int,
    probability: float,
    median_equity_inr: float,
    worst_drawdown_pct: float,
    verdict: str,
    safe_lots: int,
    stop_level_inr: float,
    observation_count: int,
    statistical_warning: str | None,
    model_version: str,
) -> PassportRun:
    run = PassportRun(
        user_id=user_id,
        strategy_id=strategy_id,
        as_of_date=as_of_date,
        capital_inr=Decimal(str(round(capital_inr, 2))),
        allocated_capital_inr=Decimal(str(round(allocated_capital_inr, 2))),
        lots_evaluated=lots_evaluated,
        horizon_days=horizon_days,
        n_resamples=n_resamples,
        seed=seed,
        pd_drawdown_25_pct=Decimal(str(round(probability, 4))),
        median_equity_inr=Decimal(str(round(median_equity_inr, 2))),
        worst_drawdown_pct=Decimal(str(round(worst_drawdown_pct, 4))),
        verdict=verdict,
        safe_lots=safe_lots,
        stop_level_inr=Decimal(str(round(stop_level_inr, 2))),
        observation_count=observation_count,
        statistical_warning=statistical_warning[:300] if statistical_warning else None,
        model_version=model_version,
        created_at=dt.datetime.now(dt.UTC).replace(tzinfo=None),
    )
    session.add(run)
    session.flush()
    return run


def activate_cap(
    session: Session,
    *,
    passport_id: int,
    user_id: str,
    strategy_id: str,
    max_lots: int,
    effective_from: dt.date,
    reason: str,
) -> PassportCap:
    """Retire the previous active cap for this user+strategy, then insert the new one.

    The previous row is DEACTIVATED, never deleted: cap history is audit
    evidence, and deleting records is forbidden by this project's safety rules.
    The filtered unique index UX_PassportCaps_Active keeps one active row.
    """
    from sqlalchemy import update

    session.execute(
        update(PassportCap)
        .where(
            PassportCap.user_id == user_id,
            PassportCap.strategy_id == strategy_id,
            PassportCap.is_active.is_(True),
        )
        .values(is_active=False)
    )
    session.flush()
    cap = PassportCap(
        passport_id=passport_id,
        user_id=user_id,
        strategy_id=strategy_id,
        max_lots=max_lots,
        max_alloc_pct=None,
        effective_from=effective_from,
        reason=reason[:300],
        is_active=True,
        created_at=dt.datetime.now(dt.UTC).replace(tzinfo=None),
    )
    session.add(cap)
    session.flush()
    return cap


def active_cap(session: Session, user_id: str, strategy_id: str) -> PassportCap | None:
    return session.scalars(
        select(PassportCap)
        .where(
            PassportCap.user_id == user_id,
            PassportCap.strategy_id == strategy_id,
            PassportCap.is_active.is_(True),
        )
        .order_by(desc(PassportCap.effective_from), desc(PassportCap.cap_id))
        .limit(1)
    ).first()


def sync_bot_max_lots(session: Session, *, user_id: str, strategy_id: str, max_lots: int) -> None:
    """Propagate the active Passport cap ceiling onto matching BotInstances."""
    from sqlalchemy import update

    session.execute(
        update(BotInstance)
        .where(BotInstance.user_id == user_id, BotInstance.strategy_id == strategy_id)
        .values(max_lots=max_lots)
    )
    session.flush()


def list_incidents(session: Session, *, bot_id: str | None, limit: int) -> list[Incident]:
    stmt = select(Incident).order_by(desc(Incident.opened_at), desc(Incident.incident_id)).limit(limit)
    if bot_id:
        stmt = stmt.where(Incident.bot_id == bot_id)
    return list(session.scalars(stmt).all())


def get_incident(session: Session, incident_id: int) -> Incident | None:
    return session.get(Incident, incident_id)


def insert_incident(session: Session, **kwargs) -> Incident:
    incident = Incident(**kwargs)
    session.add(incident)
    session.flush()
    return incident


def list_bots(session: Session, user_id: str | None = None) -> list[BotInstance]:
    stmt = select(BotInstance).order_by(BotInstance.bot_id)
    if user_id:
        stmt = stmt.where(BotInstance.user_id == user_id)
    return list(session.scalars(stmt).all())


def create_fill(
    session: Session,
    *,
    bot_id: str,
    filled_at: dt.datetime,
    symbol: str,
    side: str,
    quantity: float,
    lots: float,
    price: float,
    realised_pnl_pct: float,
    expected_pnl_pct: float,
    slippage_bps: float | None,
) -> BotFill:
    fill = BotFill(
        bot_id=bot_id,
        filled_at=filled_at,
        symbol=symbol,
        side=side,
        quantity=Decimal(str(round(quantity, 4))),
        lots=Decimal(str(round(lots, 4))),
        price=Decimal(str(round(price, 4))),
        realised_pnl_pct=Decimal(str(round(realised_pnl_pct, 4))),
        expected_pnl_pct=Decimal(str(round(expected_pnl_pct, 4))),
        slippage_bps=Decimal(str(round(slippage_bps, 2))) if slippage_bps is not None else None,
    )
    session.add(fill)
    session.flush()
    return fill


def count_fills(session: Session, bot_id: str) -> int:
    from sqlalchemy import func

    return int(
        session.scalar(select(func.count()).select_from(BotFill).where(BotFill.bot_id == bot_id)) or 0
    )


def get_passport_run(session: Session, passport_id: int) -> PassportRun | None:
    return session.get(PassportRun, passport_id)


def list_passport_runs(
    session: Session,
    *,
    user_id: str | None = None,
    strategy_id: str | None = None,
    limit: int = 10,
) -> list[PassportRun]:
    stmt = select(PassportRun).order_by(desc(PassportRun.created_at), desc(PassportRun.passport_id)).limit(limit)
    if user_id:
        stmt = stmt.where(PassportRun.user_id == user_id)
    if strategy_id:
        stmt = stmt.where(PassportRun.strategy_id == strategy_id)
    return list(session.scalars(stmt).all())

