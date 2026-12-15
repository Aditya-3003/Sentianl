"""Endpoint smoke test against a running server.

Three outcomes are reported so a database-less run is not mistaken for failure:
    OK        2xx (or a documented 4xx for a deliberately invalid probe)
    DEGRADED  503 - database not provisioned/reachable
    FAIL      anything else

Usage:
    python tools/smoke.py
    python tools/smoke.py --base http://127.0.0.1:8000
"""

from __future__ import annotations

import argparse
import sys

import httpx

GET_CHECKS = [
    ("/", "service root"),
    ("/api/v1/health", "health"),
    ("/openapi.json", "openapi"),
    ("/api/v1/strategies", "strategies"),
    ("/api/v1/me", "account"),
    ("/api/v1/bots", "bots"),
    ("/demo", "frontend"),
    ("/sentinel-live.js", "live bridge"),
]

EXPECTED_4XX = [
    ("/api/v1/fit-passport/999999", 404, "unknown passport"),
    ("/api/v1/bots/NOPE", 404, "unknown bot"),
    ("/api/v1/reports/999999", 404, "unknown report"),
]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="http://127.0.0.1:8000")
    args = parser.parse_args()

    failures = 0
    with httpx.Client(base_url=args.base, timeout=20.0) as client:
        for path, label in GET_CHECKS:
            try:
                response = client.get(path)
            except httpx.HTTPError as exc:
                print(f"FAIL      {label:20} {path} -> {type(exc).__name__}: {exc}")
                failures += 1
                continue
            if response.status_code < 300:
                verdict = "OK"
            elif response.status_code == 503:
                verdict = "DEGRADED"
            else:
                verdict = "FAIL"
                failures += 1
            print(f"{verdict:9} {label:20} {path} -> HTTP {response.status_code}")

        for path, expected, label in EXPECTED_4XX:
            try:
                response = client.get(path)
            except httpx.HTTPError as exc:
                print(f"FAIL      {label:20} {path} -> {type(exc).__name__}")
                failures += 1
                continue
            ok = response.status_code in (expected, 503)
            if not ok:
                failures += 1
            print(f"{'OK' if ok else 'FAIL':9} {label:20} {path} -> HTTP {response.status_code}")

        # Invalid payload must be rejected, never silently accepted.
        try:
            response = client.post("/api/v1/fit-passport/analyze", json={"lots": 1})
            ok = response.status_code in (422, 503)
            if not ok:
                failures += 1
            print(f"{'OK' if ok else 'FAIL':9} {'invalid payload':20} POST /api/v1/fit-passport/analyze -> HTTP {response.status_code}")
        except httpx.HTTPError as exc:
            print(f"FAIL      invalid payload -> {type(exc).__name__}")
            failures += 1

    print()
    if failures:
        print(f"{failures} check(s) failed")
        return 1
    print("all checks responded as designed (DEGRADED = database not provisioned)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
