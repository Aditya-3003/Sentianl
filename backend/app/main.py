"""Application factory for the Sentinel API (v1).

Boots without a database on purpose: the engine is created lazily, ``/api/v1/health``
reports ``degraded``, and data endpoints answer 503. A missing database must
never look like a system full of zeros.
"""

from __future__ import annotations

import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.exception_handlers import http_exception_handler
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from sqlalchemy.exc import SQLAlchemyError

from . import db
from .config import Settings, get_settings
from .routers import VERSION, router

PROJECT_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = PROJECT_ROOT / "FRONTEND"
_UNSET = object()

logger = logging.getLogger("sentinel.api")


def _configure_logging() -> None:
    root = logging.getLogger("sentinel")
    if root.handlers:
        return
    handler = logging.StreamHandler()
    handler.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)-7s %(name)s %(message)s", "%Y-%m-%dT%H:%M:%S")
    )
    root.addHandler(handler)
    root.setLevel(logging.INFO)
    root.propagate = False


def _frontend_file() -> Path | None:
    if not FRONTEND_DIR.is_dir():
        return None
    candidates = sorted(FRONTEND_DIR.glob("*.html"))
    return candidates[0] if candidates else None


def create_app(settings: Settings | None = None, engine=_UNSET) -> FastAPI:
    _configure_logging()
    settings = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        logger.info("sentinel api %s starting (db=%s)", VERSION, settings.masked_url())
        yield
        if getattr(app.state, "engine", None) is not None:
            app.state.engine.dispose()
            logger.info("database engine disposed")

    app = FastAPI(
        title="Sentinel API",
        version=VERSION,
        description=(
            "Accountable-algo guardrails over the existing RegimeLensDB. Read-only against the "
            "project's existing tables; writes only to the additive Sentinel tables. No broker "
            "connectivity, no order execution."
        ),
        lifespan=lifespan,
    )

    if engine is _UNSET:
        try:
            engine = db.build_engine(settings)
        except Exception as exc:  # noqa: BLE001
            logger.warning("could not build database engine: %s", type(exc).__name__)
            engine = None

    app.state.engine = engine
    app.state.session_factory = db.make_session_factory(engine) if engine is not None else None
    app.state.settings = settings

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origin_list,
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["*"],
    )

    @app.middleware("http")
    async def access_log(request: Request, call_next):
        started = time.perf_counter()
        try:
            response = await call_next(request)
        except Exception:
            logger.exception("unhandled error on %s %s", request.method, request.url.path)
            raise
        elapsed_ms = (time.perf_counter() - started) * 1000
        logger.info(
            "%s %s -> %s in %.1fms", request.method, request.url.path, response.status_code, elapsed_ms
        )
        return response

    @app.exception_handler(SQLAlchemyError)
    async def database_error_handler(request: Request, exc: SQLAlchemyError) -> JSONResponse:
        logger.error("database error on %s %s: %s", request.method, request.url.path, type(exc).__name__)
        return JSONResponse(
            status_code=503,
            content={
                "detail": "Database error; the request was not completed.",
                "hint": type(exc).__name__,
            },
        )

    @app.exception_handler(HTTPException)
    async def http_error_handler(request: Request, exc: HTTPException):
        return await http_exception_handler(request, exc)

    @app.exception_handler(Exception)
    async def unhandled_error_handler(request: Request, exc: Exception) -> JSONResponse:
        logger.exception("unhandled server error on %s %s", request.method, request.url.path)
        return JSONResponse(
            status_code=500,
            content={"detail": "Internal server error."},
        )

    app.include_router(router)

    @app.get("/", include_in_schema=False)
    def root() -> dict:
        return {
            "service": "Sentinel API",
            "version": VERSION,
            "docs": "/docs",
            "health": "/api/v1/health",
            "demo": "/demo" if _frontend_file() else None,
        }

    frontend = _frontend_file()
    if settings.serve_frontend and frontend is not None:

        @app.get("/demo", include_in_schema=False)
        def demo() -> FileResponse:
            return FileResponse(frontend)

        @app.get("/sentinel-live.js", include_in_schema=False)
        def live_bridge() -> FileResponse:
            """The prototype references this relatively, so it must resolve at /."""
            script = FRONTEND_DIR / "sentinel-live.js"
            if not script.is_file():
                raise HTTPException(status_code=404, detail="live bridge not installed")
            return FileResponse(script, media_type="application/javascript")

    return app


app = create_app()
