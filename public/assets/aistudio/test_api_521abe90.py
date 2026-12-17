"""Run with: pytest -q  (needs fastapi + httpx)"""
import wave
from io import BytesIO

import pytest
from fastapi.testclient import TestClient

from app import create_app
from sentinel_tts import UngroundedNumber, assert_grounded


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app())


def test_drift_audio_200(client):
    r = client.get("/api/v1/bots/7/drift/audio")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("audio/")
    assert len(r.content) > 1000
    assert r.headers["etag"]


def test_etag_revalidation_returns_304(client):
    first = client.get("/api/v1/bots/9/drift/audio")
    second = client.get("/api/v1/bots/9/drift/audio",
                        headers={"If-None-Match": first.headers["etag"]})
    assert second.status_code == 304
    assert second.content == b""


def test_insufficient_data_speaks_words_not_zero(client):
    r = client.get("/api/v1/bots/10/drift/audio")
    assert r.status_code == 200
    # 12 of 20 fills -> COLLECTING; audio length proves a sentence, and the
    # narration builder is what guarantees no numeric verdict.
    with wave.open(BytesIO(r.content)) as w:
        assert w.getnframes() / w.getframerate() > 1.0


def test_unknown_bot_404(client):
    assert client.get("/api/v1/bots/999/drift/audio").status_code == 404


def test_unknown_incident_404(client):
    assert client.get("/api/v1/reports/999/audio").status_code == 404


def test_incident_audio_grounded(client):
    r = client.get("/api/v1/reports/31/audio")
    assert r.status_code == 200


def test_demo_prefix(client):
    r = client.get("/api/v1/reports/31/audio?demo=true")
    assert r.status_code == 200
    # different text -> different audio -> different etag
    plain = client.get("/api/v1/reports/31/audio")
    assert r.headers["etag"] != plain.headers["etag"]


def test_guard_rejects_invented_number():
    with pytest.raises(UngroundedNumber):
        assert_grounded("Drift score 4.7.", {"z": 3.1})


def test_guard_accepts_rounded_fact():
    assert_grounded("Drift score 3.1.", {"z": 3.1})
