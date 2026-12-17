"""
app.py - a runnable voice API for the Sentinel backend.

Runs standalone with an in-memory stub repository, so you can hit the
endpoints before wiring the real DB:

    pip install -r requirements.txt
    uvicorn app:app --reload --port 8000
    curl -i "http://127.0.0.1:8000/api/v1/bots/7/drift/audio" -o drift.wav

Swap the stub for the real thing by replacing `repo = StubRepo()` with your
`repositories.SentinelRepository(session)` - the router only needs
`.get_incident(id)` and `.get_drift(bot_id, window)`.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from fastapi import FastAPI

from sentinel_tts import NullEngine, PiperEngine, SpeechService, build_router


# ---------------------------------------------------------------- stub repo
@dataclass
class Incident:
    id: int
    narration: str
    facts: dict[str, float]


@dataclass
class Drift:
    status: str          # normal | throttle | pause | COLLECTING | insufficient_data
    observed: int
    z: float | None


class StubRepo:
    """In-memory stand-in for repositories.py. No database, no side effects."""

    _incidents = {
        31: Incident(
            id=31,
            narration=(
                "Bot 7 paused. Drift score 3.1 against a recorded mean of 0.4. "
                "Twenty of twenty fills in the window. Size cap remains 4 lots."
            ),
            facts={"bot": 7, "z": 3.1, "mean": 0.4, "fills": 20, "window": 20, "lots": 4},
        ),
        32: Incident(
            id=32,
            narration="Incident acknowledged. No further escalation recorded.",
            facts={},
        ),
    }
    _drift = {
        7: Drift(status="pause", observed=20, z=3.1),
        8: Drift(status="throttle", observed=20, z=2.2),
        9: Drift(status="normal", observed=20, z=0.4),
        10: Drift(status="COLLECTING", observed=12, z=None),
    }

    def get_incident(self, report_id: int) -> Incident | None:
        return self._incidents.get(report_id)

    def get_drift(self, bot_id: int, window: int = 20) -> Drift | None:
        return self._drift.get(bot_id)


# ------------------------------------------------------------------- app
def create_app(repo=None, engine=None, voice: str = "default") -> FastAPI:
    app = FastAPI(
        title="Sentinel Voice API",
        version="1.0.0",
        description="Read-only spoken narration of incident reports and drift alerts.",
    )
    service = SpeechService(
        engine=engine or NullEngine(),
        cache_dir=Path("tts-cache"),
        voice=voice,
    )
    app.include_router(build_router(service, repo or StubRepo()))
    return app


app = create_app()

# To use a real local voice instead of silence:
#   app = create_app(engine=PiperEngine("voices/en_US-amy-medium.onnx"), voice="amy")

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=8000)
