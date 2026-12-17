# Sentinel Voice API

Read-only spoken narration of Sentinel incident reports and drift alerts.
Two GET endpoints, no new tables, no arithmetic, no order path.

## Files

| File | Purpose |
|---|---|
| `sentinel_tts.py` | the whole voice layer: grounding guard, narration builders, engines, cache, router |
| `app.py` | runnable FastAPI app with an in-memory stub repository |
| `test_api.py` | 9 tests, all passing |
| `requirements.txt` | fastapi + uvicorn |

## Run it

```bash
pip install -r requirements.txt
uvicorn app:app --port 8000
```

Then:

```bash
curl -i "http://127.0.0.1:8000/api/v1/bots/7/drift/audio"      -o drift.wav
curl -i "http://127.0.0.1:8000/api/v1/reports/31/audio"        -o incident.wav
curl -i "http://127.0.0.1:8000/api/v1/reports/31/audio?demo=true" -o demo.wav
curl -i "http://127.0.0.1:8000/api/v1/bots/999/drift/audio"     # 404
```

Swagger UI: http://127.0.0.1:8000/docs

Out of the box the app uses `NullEngine`, which writes correctly-timed silence.
That is deliberate: it lets you test routing, ETags, caching and grounding with
no TTS engine installed. Swap it for real audio with one line in `app.py`:

```python
from sentinel_tts import PiperEngine
app = create_app(engine=PiperEngine("voices/en_US-amy-medium.onnx"), voice="amy")
```

or, for hosted audio:

```python
from sentinel_tts import ElevenLabsEngine
app = create_app(engine=ElevenLabsEngine(voice_id="<id>"), voice="<id>")  # needs ELEVENLABS_API_KEY
```

## Endpoints

### `GET /api/v1/reports/{report_id}/audio`

| Param | In | Default | Notes |
|---|---|---|---|
| `report_id` | path | — | the incident id (same id as `/api/v1/reports/{report_id}`) |
| `demo` | query | `false` | prefix the speech with "Demo data." |

### `GET /api/v1/bots/{bot_id}/drift/audio`

| Param | In | Default | Notes |
|---|---|---|---|
| `bot_id` | path | — | deployed bot id |
| `demo` | query | `false` | prefix the speech with "Demo data." |

Speed is set by the guard state, not by the caller: 1.0 normal, 0.95 throttle,
0.9 pause. The words are identical across all three, so the grounding check
keeps covering them.

### Response

| Header | Value |
|---|---|
| `Content-Type` | `audio/wav` (piper/null) or `audio/mpeg` (elevenlabs) |
| `ETag` | `sha256(engine\|voice\|speed\|text)[:32]` |
| `Cache-Control` | `public, max-age=86400` |

Send `If-None-Match: <etag>` for a **304** with no body. Incident narrations are
immutable, so each is synthesised once, ever.

| Code | When |
|---|---|
| 200 | audio returned |
| 304 | `If-None-Match` matched |
| 404 | unknown incident or bot |
| 500 | narration failed the grounding check — a bug, not a client error |

## The grounding rule

Before any text reaches the TTS engine, `assert_grounded(text, facts)` requires
every number in that text to be a rounding of a supplied fact. If it finds a
number it cannot trace, the endpoint fails loudly instead of reading out an
invented figure.

This caught a real bug while the package was being built: the stub incident
narration said "Bot 7 paused…" but the facts dict had no `bot` entry, so `7`
was ungrounded and the endpoint returned 500. The fix was to supply the fact,
not to relax the check.

`insufficient_data` and `COLLECTING` are spoken as words — "12 of 20 fills in
the window. No verdict yet." — never as a zero, matching the backend's rule that
`insufficient_data` is a first-class answer.

## Wiring into the real backend

```python
from sentinel_tts import SpeechService, PiperEngine, build_router
service = SpeechService(engine=PiperEngine("voices/amy.onnx"), voice="amy")
app.include_router(build_router(service, repositories.SentinelRepository(session)))
```

The router needs exactly two methods on your existing `repositories.py`:

```python
repo.get_incident(report_id) -> object with .narration: str, .facts: dict[str, float]
repo.get_drift(bot_id, window=20) -> object with .status: str, .observed: int, .z: float | None
```

`status` must be one of `normal`, `throttle`, `pause`, `COLLECTING`,
`insufficient_data` — the drift guard already produces these.

`build_router` takes `repo` as an argument and imports neither the app, the DB
nor `services.py`, so the layering rule holds: routers transport, services
compute, and this module only renders.

## Tests

```bash
pytest -q     # 9 passed
```

Covers: 200 with audio, ETag revalidation to 304, `insufficient_data` path,
404 on unknown bot and incident, demo prefix producing a different ETag, and
the guard rejecting a fabricated `4.7` when only `3.1` was supplied.

## Known limits

- No TTS engine ships in the box, so the default audio is silence.
- `PiperEngine` shells out to the GPL-3.0 `piper` binary. Running it as a
  separate process is usually fine, but check the licence for your distribution.
- No authentication of its own — it inherits whatever `/api/v1` already uses.
- Nothing here has been run against the real SQL Server, same as the rest of
  the backend.
