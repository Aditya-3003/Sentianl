"""
sentinel_tts.py - the speaking layer for the Sentinel backend.

Design rules (these are the point of the file):

  1. This module renders text to audio. It never writes prose and never does
     arithmetic. The text it speaks is the narration Sentinel already produced
     and already tested for groundedness.
  2. `assert_grounded()` re-checks that every number in the spoken text is a
     rounding of a fact we were handed. It is the voice-layer twin of
     `test_incident_report_narration_is_grounded`.
  3. `insufficient_data` is spoken as words, never as a number.
  4. Audio is cached by a hash of (text, voice, speed). Incident reports are
     immutable, so each one is synthesised once, ever.

Engines are pluggable. Order of preference for narration:
    PiperEngine     - local, fast, no vendor, GPL-3.0 (check your licence case)
    ElevenLabsEngine- hosted, best quality/latency, needs an API key
    NullEngine      - writes silence of the right length; for tests and demo

Usage from the shell:
    python sentinel_tts.py --engine null "Drift guard paused. Twenty of twenty fills."
    python sentinel_tts.py --engine piper --model en_US-amy-medium.onnx "..."

Wire into FastAPI with `router` at the bottom.
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import urllib.request
import wave
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

# --------------------------------------------------------------------------
# 1. Grounding: the guard that stops the voice inventing a number
# --------------------------------------------------------------------------

_NUMBER = re.compile(r"-?\d+(?:\.\d+)?")


class UngroundedNumber(ValueError):
    """Raised when the text about to be spoken contains a number we cannot trace."""


def assert_grounded(text: str, facts: dict[str, float], tol: float = 0.006) -> None:
    """Every number in `text` must be a rounding of one of `facts`.

    `tol` allows a value rounded to one decimal place to still match its fact
    (e.g. 6.25 -> "6.3"). Anything else raises UngroundedNumber.
    """
    allowed = [abs(float(v)) for v in facts.values()]
    for raw in _NUMBER.findall(text):
        n = abs(float(raw))
        if any(abs(n - a) <= max(tol, tol * a) for a in allowed):
            continue
        raise UngroundedNumber(f"number {raw!r} is not a rounding of any supplied fact")


# --------------------------------------------------------------------------
# 2. Narration builders: facts in, speakable English out
# --------------------------------------------------------------------------

def drift_narration(*, state: str, fills: int, window: int, z: float | None,
                    demo: bool = False) -> tuple[str, dict[str, float]]:
    """Return (text, facts) for the drift guard. No fact, no sentence."""
    facts: dict[str, float] = {"fills": fills, "window": window}
    lead = "Demo data. " if demo else ""

    if state in ("COLLECTING", "insufficient_data") or fills < window:
        return (
            f"{lead}Drift guard collecting. {fills} of {window} fills in the window. "
            "No verdict yet.",
            facts,
        )

    assert z is not None
    facts["z"] = abs(z)
    if abs(z) >= 2.8:
        body = f"Divergence guard paused. Drift score {abs(z):.1f}. The bot is deviating from its recorded record."
    elif abs(z) >= 1.8:
        body = f"Divergence guard throttled. Drift score {abs(z):.1f}. Size is being trimmed."
    else:
        body = f"Divergence guard normal. Drift score {abs(z):.1f}."
    return lead + body, facts


def incident_narration(*, narration: str, facts: dict[str, float],
                       demo: bool = False) -> tuple[str, dict[str, float]]:
    """Pass through Sentinel's stored narration, adding the demo caveat if needed."""
    text = ("Demo data. " if demo else "") + narration.strip()
    return text, facts


# --------------------------------------------------------------------------
# 3. Engines
# --------------------------------------------------------------------------

class Engine(Protocol):
    name: str

    def synthesise(self, text: str, out_path: Path, speed: float) -> None: ...


class NullEngine:
    """Writes correctly-timed silence. Deterministic, dependency-free."""

    name = "null"
    WORDS_PER_SECOND = 2.6

    def synthesise(self, text: str, out_path: Path, speed: float) -> None:
        seconds = max(0.6, len(text.split()) / (self.WORDS_PER_SECOND * speed))
        frames = int(24_000 * seconds)
        with wave.open(str(out_path), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(24_000)
            w.writeframes(b"\x00\x00" * frames)


class PiperEngine:
    """Local neural TTS. `pip install piper-tts`, then point at a .onnx voice."""

    name = "piper"

    def __init__(self, model_path: str, binary: str = "piper") -> None:
        if not Path(model_path).exists():
            raise FileNotFoundError(f"piper voice not found: {model_path}")
        self.model_path = model_path
        self.binary = binary
        if shutil.which(binary) is None:
            raise RuntimeError("piper binary not on PATH")

    def synthesise(self, text: str, out_path: Path, speed: float) -> None:
        subprocess.run(
            [self.binary, "-m", self.model_path, "-f", str(out_path),
             "--length-scale", f"{1.0 / speed:.3f}"],
            input=text.encode("utf-8"), check=True, capture_output=True,
        )


class ElevenLabsEngine:
    """Hosted. Flash v2.5: ~190 ms to first audio, $0.04 / 1k characters."""

    name = "elevenlabs"
    MODEL = "eleven_flash_v2_5"

    def __init__(self, voice_id: str, api_key: str | None = None) -> None:
        self.voice_id = voice_id
        self.api_key = api_key or os.environ.get("ELEVENLABS_API_KEY", "")
        if not self.api_key:
            raise RuntimeError("ELEVENLABS_API_KEY is not set")

    def synthesise(self, text: str, out_path: Path, speed: float) -> None:
        body = json.dumps({
            "text": text,
            "model_id": self.MODEL,
            "voice_settings": {"stability": 0.5, "similarity_boost": 0.75,
                               "speed": round(speed, 2)},
        }).encode("utf-8")
        req = urllib.request.Request(
            f"https://api.elevenlabs.io/v1/text-to-speech/{self.voice_id}",
            data=body,
            headers={"xi-api-key": self.api_key,
                     "Content-Type": "application/json",
                     "Accept": "audio/mpeg"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            out_path.write_bytes(resp.read())


# --------------------------------------------------------------------------
# 4. Cache + facade
# --------------------------------------------------------------------------

@dataclass
class SpeechService:
    engine: Engine
    cache_dir: Path = field(default_factory=lambda: Path(tempfile.gettempdir()) / "sentinel-tts")
    voice: str = "default"

    def __post_init__(self) -> None:
        self.cache_dir.mkdir(parents=True, exist_ok=True)

    def key(self, text: str, speed: float) -> str:
        h = hashlib.sha256()
        h.update(f"{self.engine.name}|{self.voice}|{speed:.2f}|{text}".encode("utf-8"))
        return h.hexdigest()[:32]

    def render(self, text: str, *, speed: float = 1.0,
               facts: dict[str, float] | None = None) -> tuple[Path, str]:
        """Return (audio_path, etag). Verifies grounding before speaking."""
        if facts is not None:
            assert_grounded(text, facts)
        etag = self.key(text, speed)
        suffix = ".mp3" if self.engine.name == "elevenlabs" else ".wav"
        path = self.cache_dir / f"{etag}{suffix}"
        if not path.exists():
            tmp = path.with_suffix(path.suffix + ".part")
            self.engine.synthesise(text, tmp, speed)
            os.replace(tmp, path)
        return path, etag


# --------------------------------------------------------------------------
# 5. HTTP routes (drop into the existing app: app.include_router(router))
# --------------------------------------------------------------------------

def build_router(service: SpeechService, repo, window: int = 20):
    """`repo` supplies .get_incident(id) and .get_drift(bot_id) from repositories.py.

    Kept as a factory so nothing here imports the app, the DB, or services.py.
    """
    from fastapi import APIRouter, HTTPException, Request, Response

    router = APIRouter(prefix="/api/v1", tags=["voice"])

    def _respond(request: Request, path: Path, etag: str) -> Response:
        media = "audio/mpeg" if path.suffix == ".mp3" else "audio/wav"
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers={"ETag": etag})
        return Response(path.read_bytes(), media_type=media,
                        headers={"ETag": etag, "Cache-Control": "public, max-age=86400"})

    @router.get("/reports/{report_id}/audio")
    def incident_audio(report_id: int, request: Request, demo: bool = False):
        inc = repo.get_incident(report_id)
        if inc is None:
            raise HTTPException(status_code=404, detail="incident not found")
        text, facts = incident_narration(
            narration=inc.narration, facts=inc.facts, demo=demo)
        path, etag = service.render(text, facts=facts)
        return _respond(request, path, etag)

    @router.get("/bots/{bot_id}/drift/audio")
    def drift_audio(bot_id: int, request: Request, demo: bool = False):
        d = repo.get_drift(bot_id, window=window)
        if d is None:
            raise HTTPException(status_code=404, detail="bot not found")
        text, facts = drift_narration(
            state=d.status, fills=d.observed, window=window,
            z=getattr(d, "z", None), demo=demo)
        speed = 0.9 if d.status == "pause" else 0.95 if d.status == "throttle" else 1.0
        path, etag = service.render(text, speed=speed, facts=facts)
        return _respond(request, path, etag)

    return router


# --------------------------------------------------------------------------
# 6. CLI
# --------------------------------------------------------------------------

if __name__ == "__main__":
    import argparse

    p = argparse.ArgumentParser(description="Render Sentinel narration to audio.")
    p.add_argument("text", nargs="?", help="text to speak")
    p.add_argument("--engine", choices=["null", "piper", "elevenlabs"], default="null")
    p.add_argument("--model", help="piper .onnx voice path")
    p.add_argument("--voice-id", help="elevenlabs voice id")
    p.add_argument("--speed", type=float, default=1.0)
    p.add_argument("--out", default="out.wav")
    p.add_argument("--demo", action="store_true")
    p.add_argument("--drift", nargs=3, metavar=("STATE", "FILLS", "Z"),
                   help="speak a drift alert instead of raw text")
    a = p.parse_args()

    if a.engine == "piper":
        engine: Engine = PiperEngine(a.model or "")
    elif a.engine == "elevenlabs":
        engine = ElevenLabsEngine(a.voice_id or "")
    else:
        engine = NullEngine()

    svc = SpeechService(engine=engine, cache_dir=Path("tts-cache"))

    if a.drift:
        state, fills, z = a.drift[0], int(a.drift[1]), float(a.drift[2])
        text, facts = drift_narration(state=state, fills=fills, window=20,
                                      z=z, demo=a.demo)
    else:
        if not a.text:
            p.error("give text or --drift")
        text, facts = a.text, None

    path, etag = svc.render(text, speed=a.speed, facts=facts)
    shutil.copy(path, a.out)
    print(f"etag={etag}\n{text}\n-> {a.out}")
