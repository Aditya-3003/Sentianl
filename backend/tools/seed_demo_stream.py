"""Generate a DEMO trade stream for Divergence Guard.

This is the only place in the backend that fabricates numbers, and it does so
loudly:
  * it requires the explicit flag --yes-demo-data
  * it writes ONLY to the additive tables (BotInstances, BotFills)
  * it never touches MarketData, StrategyReturns, Strategies, Users or
    UserSubscriptions
  * every row it writes belongs to a bot id it created itself

The generator mirrors the prototype's constants (mu=60, sd=500 per trade,
20-trade window) so the demo story the UI was designed around still holds,
while the numbers that reach the screen come from the database and are scored
by the real guard code.

Usage:
    python tools/seed_demo_stream.py --yes-demo-data
    python tools/seed_demo_stream.py --yes-demo-data --trades 120 --shift-after 90
"""

from __future__ import annotations

import argparse
import datetime as dt
import random
import sys
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import select  # noqa: E402

from app.config import get_settings  # noqa: E402
from app.db import build_engine, make_session_factory  # noqa: E402
from app.models import BotFill, BotInstance, Strategy, User, UserSubscription  # noqa: E402

MU = 60.0          # expected P&L per trade, prototype parity
SD = 500.0         # per-trade noise, prototype parity
SHIFT_PENALTY = 2.0  # realised P&L multiplier cost after the regime shift


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--yes-demo-data", action="store_true", required=True)
    parser.add_argument("--bot-id", default="BOT_DEMO_01")
    parser.add_argument("--user-id", default="USR_AARAV")
    parser.add_argument("--strategy-id", default="STRAT_BTC_STRANGLE")
    parser.add_argument("--symbol", default="BTCUSD")
    parser.add_argument("--trades", type=int, default=120)
    parser.add_argument("--shift-after", type=int, default=90)
    parser.add_argument("--seed", type=int, default=7)
    args = parser.parse_args()

    if not args.yes_demo_data:
        raise SystemExit("refusing to write demo data without --yes-demo-data")

    settings = get_settings()
    engine = build_engine(settings)
    factory = make_session_factory(engine)
    rng = random.Random(args.seed)
    now = dt.datetime.now(dt.UTC).replace(tzinfo=None)

    with factory() as session:
        user = session.get(User, args.user_id)
        strategy = session.get(Strategy, args.strategy_id)
        if user is None or strategy is None:
            raise SystemExit(
                f"missing seed rows: user={args.user_id!r} strategy={args.strategy_id!r}. "
                "Run 02_seed.sql against RegimeLensDB first."
            )

        subscription = session.scalars(
            select(UserSubscription).where(
                UserSubscription.user_id == args.user_id,
                UserSubscription.strategy_id == args.strategy_id,
            )
        ).first()

        bot = session.get(BotInstance, args.bot_id)
        if bot is None:
            bot = BotInstance(
                bot_id=args.bot_id,
                user_id=args.user_id,
                strategy_id=args.strategy_id,
                subscription_id=subscription.subscription_id if subscription else None,
                status="RUNNING",
                current_lot_multiplier=Decimal("1.00"),
                max_lots=None,
                started_at=now,
            )
            session.add(bot)
            session.flush()

        start = now - dt.timedelta(minutes=args.trades)
        written = 0
        for i in range(args.trades):
            shifted = i >= args.shift_after
            realised = MU + SD * rng.gauss(0, 1) - (MU * SHIFT_PENALTY if shifted else 0.0)
            session.add(
                BotFill(
                    bot_id=args.bot_id,
                    filled_at=start + dt.timedelta(minutes=i),
                    symbol=args.symbol,
                    side="SELL" if i % 2 == 0 else "BUY",
                    quantity=Decimal(str(round(abs(rng.gauss(1.0, 0.1)) or 1.0, 4))),
                    lots=Decimal("1.0000"),
                    price=Decimal(str(round(90000 + rng.gauss(0, 250), 4))),
                    realised_pnl_pct=Decimal(str(round(realised, 4))),
                    expected_pnl_pct=Decimal(str(round(MU, 4))),
                    slippage_bps=Decimal(str(round(abs(rng.gauss(2.0, 1.0)), 2))),
                )
            )
            written += 1
        session.commit()

    print("=" * 66)
    print("DEMO DATA WRITTEN - not real trading history")
    print(f"  bot      : {args.bot_id}")
    print(f"  strategy : {args.strategy_id}  (user {args.user_id})")
    print(f"  fills    : {written} (regime shift after trade {args.shift_after})")
    print(f"  generator: mu={MU}, sd={SD}, seed={args.seed}")
    print("  tables   : dbo.BotFills only")
    print("=" * 66)
    print("Next: GET /api/v1/bots/%s/drift or POST /api/v1/bots/%s/fills" % (args.bot_id, args.bot_id))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
