"""Frontend/API compatibility tests.

The prototype is a static file, so its integration surface is a script tag plus
the endpoint strings in the bridge. These tests keep that surface honest.
"""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app

FRONTEND = Path(__file__).resolve().parents[2] / "FRONTEND"


def _html() -> str:
    return next(FRONTEND.glob("*.html")).read_text(encoding="utf-8", errors="replace")


def _bridge() -> str:
    return (FRONTEND / "sentinel-live.js").read_text(encoding="utf-8")


def client() -> TestClient:
    return TestClient(create_app(Settings(), engine=None))


def test_page_still_has_its_original_sections():
    html = _html()
    for anchor in ('id="passport"', 'id="guard"', 'id="show"', 'id="ask"', "Fit Passport", "Divergence Guard"):
        assert anchor in html, anchor


def test_bridge_is_loaded_relatively_so_file_open_still_works():
    assert 'src="sentinel-live.js"' in _html()


def test_bridge_targets_versioned_api_only():
    js = _bridge()
    assert '"/api/v1"' in js
    assert "/api/" not in js.replace("/api/v1", ""), "bridge must not call an unversioned path"
    assert "localhost:8000" not in js and "127.0.0.1" not in js, "no hardcoded host"


def test_every_endpoint_the_bridge_uses_is_documented():
    paths = set(client().get("/openapi.json").json()["paths"])
    js = _bridge()
    expectations = [
        ("/health", "/api/v1/health"),
        ("/me?user_id=", "/api/v1/me"),
        ("/performance", "/api/v1/strategies/{strategy_id}/performance"),
        ("/fit-passport/analyze", "/api/v1/fit-passport/analyze"),
        ("/bots", "/api/v1/bots"),
        ("/drift", "/api/v1/bots/{bot_id}/drift"),
        ("/incidents", "/api/v1/bots/{bot_id}/incidents"),
    ]
    for fragment, documented in expectations:
        assert fragment in js, fragment
        assert documented in paths, documented


def test_bridge_reports_insufficient_data_instead_of_a_verdict():
    js = _bridge()
    assert "Insufficient data" in js
    assert 'if (body.status !== "ok")' in js
    assert "DEMO DATA" in js, "must label itself when the API is absent"


def test_bridge_does_not_overwrite_labelled_metrics_with_free_text():
    js = _bridge()
    # #gsv is the "capital saved" metric; it must not be reused as a notes area.
    assert 'setText("#gsv"' not in js


def test_bridge_suppresses_synthetic_guard_loop_and_wires_rerun():
    js = _bridge()
    assert "window.gStep" in js
    assert "drawFanChart" in js
    assert "drawHistoricalEquity" in js
    assert "drawDrawdownChart" in js
    assert "drawEndingDistribution" in js
    assert "setPassportLoading" in js
    assert "markPassportOutdated" in js
    assert "loadPassportById" in js
    assert '"#rerun"' in js
    assert "No guard incidents recorded." in js


def test_passport_html_has_strategy_selector_five_charts_and_previous_lookup():
    html = _html()
    for element_id in (
        'id="strat"',
        'id="cap"',
        'id="lots"',
        'id="rerun"',
        'id="mc"',
        'id="fp-hist"',
        'id="fp-dd"',
        'id="fp-dist"',
        'id="fp-summary"',
        'id="fp-safe-lots"',
        'id="fp-lookup-id"',
        'id="fp-recent"',
    ):
        assert element_id in html, element_id
    assert "@media(max-width:760px)" in html


def test_bridge_documents_fit_passport_list_and_detail_routes():
    paths = set(client().get("/openapi.json").json()["paths"])
    js = _bridge()
    assert "/fit-passport?" in js
    assert "/fit-passport/" in js
    assert "/api/v1/fit-passport" in paths
    assert "/api/v1/fit-passport/{passport_id}" in paths
