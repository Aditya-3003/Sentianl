"""API behaviour without any database - the degraded path."""

from __future__ import annotations

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app


def make_client() -> TestClient:
    return TestClient(create_app(Settings(), engine=None))


def test_health_reports_degraded_without_database():
    response = make_client().get("/api/v1/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "degraded"
    assert body["database"]["connected"] is False
    assert body["api"] == "reachable"
    assert body["version"]
    assert body["timestamp"]


def test_health_never_leaks_infrastructure_details():
    body = make_client().get("/api/v1/health").json()
    serialised = str(body).lower()
    for leak in ("sqlexpress", "odbc", "password", "server", "driver", "trusted_connection"):
        assert leak not in serialised, f"health payload leaks {leak!r}"


def test_data_endpoints_return_503_not_fake_data():
    client = make_client()
    for path in ("/api/v1/strategies", "/api/v1/me", "/api/v1/bots"):
        response = client.get(path)
        assert response.status_code == 503, path
        assert "not configured" in response.json()["detail"].lower()


def test_openapi_documents_the_v1_contract():
    schema = make_client().get("/openapi.json").json()
    paths = set(schema["paths"])
    for expected in (
        "/api/v1/health",
        "/api/v1/strategies",
        "/api/v1/fit-passport/analyze",
        "/api/v1/fit-passport/{passport_id}",
        "/api/v1/bots",
        "/api/v1/bots/{bot_id}",
        "/api/v1/bots/{bot_id}/drift",
        "/api/v1/bots/{bot_id}/fills",
        "/api/v1/bots/{bot_id}/size-check",
        "/api/v1/bots/{bot_id}/incidents",
        "/api/v1/incidents/{incident_id}",
        "/api/v1/reports/{report_id}",
    ):
        assert expected in paths, expected


def test_unknown_route_is_404_not_500():
    assert make_client().get("/api/v1/nope").status_code == 404


def test_root_advertises_docs_demo_and_health():
    body = make_client().get("/").json()
    assert body["docs"] == "/docs"
    assert body["health"] == "/api/v1/health"


def test_demo_route_serves_the_existing_prototype_untouched():
    response = make_client().get("/demo")
    assert response.status_code == 200
    assert "text/html" in response.headers["content-type"]
    assert "Sentinel" in response.text


def test_repeated_create_app_does_not_duplicate_log_handlers():
    import logging

    create_app(Settings(), engine=None)
    count_after_first = len(logging.getLogger("sentinel").handlers)
    create_app(Settings(), engine=None)
    count_after_second = len(logging.getLogger("sentinel").handlers)
    assert count_after_first == count_after_second == 1


def test_unhandled_exception_returns_sanitised_500():
    app = create_app(Settings(), engine=None)

    @app.get("/api/v1/_test_boom")
    def boom():
        raise RuntimeError("secret-db-password-leak")

    client = TestClient(app, raise_server_exceptions=False)
    response = client.get("/api/v1/_test_boom")
    assert response.status_code == 500
    body = response.json()
    assert body["detail"] == "Internal server error."
    assert "secret-db-password-leak" not in response.text
