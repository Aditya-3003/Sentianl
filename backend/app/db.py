"""Database plumbing: one engine per process, short-lived sessions per request.

The engine is created lazily and never connects at import time, so the service
starts cleanly on a machine where SQL Server is not installed yet and reports
itself as degraded instead of crashing. That is the difference between "we do
not know" and "the number is zero".
"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from contextlib import contextmanager

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session, sessionmaker

from .config import Settings, get_settings

logger = logging.getLogger("sentinel.db")


def build_engine(settings: Settings | None = None) -> Engine:
    """Create the SQLAlchemy engine for SQL Server (pyodbc + ODBC Driver 18)."""
    settings = settings or get_settings()
    return create_engine(
        settings.connection_url(),
        pool_pre_ping=True,
        pool_size=5,
        max_overflow=5,
        pool_recycle=1800,
        future=True,
        # Bulk loads of MarketData / StrategyReturns go through executemany.
        fast_executemany=True,
    )


def make_session_factory(engine: Engine) -> sessionmaker[Session]:
    return sessionmaker(bind=engine, expire_on_commit=False, autoflush=False)


@contextmanager
def session_scope(factory: sessionmaker[Session]) -> Iterator[Session]:
    session = factory()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def ping(engine: Engine | None) -> tuple[bool, str]:
    """Cheap liveness probe. Returns (ok, human readable detail)."""
    if engine is None:
        return False, "No database engine configured (SENTINEL_DB_* environment unset)."
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        return True, "connected"
    except SQLAlchemyError as exc:  # driver missing, server down, auth refused
        return False, f"{type(exc).__name__}: {str(exc).splitlines()[0][:300]}"
    except Exception as exc:  # noqa: BLE001 - surface, never swallow
        logger.warning("unexpected database probe failure: %s", exc)
        return False, f"{type(exc).__name__}: {exc}"
