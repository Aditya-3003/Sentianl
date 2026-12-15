# Sentinel Backend

Guardrails over the existing `RegimeLensDB`: a **Fit Passport** before an algo is
subscribed, a **Divergence Guard** with a **Drift Score** after it is running, a
**Passport Size Cap** on lot size, and factual **Incident Reports**.

The backend is **additive and read-only towards the project's existing tables**.
It writes only to the seven Sentinel tables created by
`migrations/010_additive_schema.sql`. It has **no broker connectivity and no
order execution path** - the size check is advisory text, nothing else.

---

## Status

| Item | State |
|---|---|
| API, services, repositories, migrations, tools | Complete |
| Test suite | **101 tests pass** (isolated SQLite fixture, no real DB touched) |
| Live server | Verified: health, OpenAPI, `/demo`, `/sentinel-live.js`, smoke |
| **Live SQL Server** | **Not provisioned** - no instance, no ODBC Driver 18 |
| Migrations applied | **No** - never executed anywhere (`--identify` is blocked by the same missing instance) |
| Frontend integration | Live bridge installed; falls back to demo mode when the API/DB is absent |

The service starts without a database on purpose. `/api/v1/health` reports
`degraded`, data endpoints answer **503**, and the frontend shows a **DEMO DATA**
badge instead of pretending the numbers are real.

---

## Installation & Environment Setup

1. Create and populate the Python virtual environment (already present in `.venv/`):

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

2. Create `backend/.env` from `.env.example` (excluded from Git via `.gitignore`):

```powershell
Copy-Item .env.example .env
```

Adjust `SENTINEL_DB_SERVER`, `SENTINEL_DB_NAME`, `SENTINEL_DB_DRIVER`, and (if not using Windows integrated authentication) `SENTINEL_DB_USER` / `SENTINEL_DB_PASSWORD`.

---

## Provisioning SQL Server (the one blocked step)

There is no SQL Server on this machine and the session is not elevated, so the
install requires a UAC prompt it cannot answer.

```powershell
# elevated PowerShell
winget install --id Microsoft.SQLServer.2022.Express --accept-package-agreements --accept-source-agreements
winget install --id Microsoft.msodbcsql.18 --accept-package-agreements --accept-source-agreements
```

Verify the SQL Server service (`MSSQL$SQLEXPRESS`) is running and **ODBC Driver 18 for SQL Server** is installed. Then, **only against a new, empty, disposable database** (back up any existing data first and skip this block if the base schema already exists), replay the base scripts once in order:

```powershell
sqlcmd -S .\SQLEXPRESS -E -i "DATABASE (SQL)\01_schema.sql"     # drops + creates RegimeLensDB
sqlcmd -S .\SQLEXPRESS -E -i "DATABASE (SQL)\02_seed.sql"
sqlcmd -S .\SQLEXPRESS -E -i "DATABASE (SQL)\03_regimes_view.sql"
sqlcmd -S .\SQLEXPRESS -E -i "DATABASE (SQL)\04_risk_proc.sql"
```

> `01_schema.sql` **drops `RegimeLensDB`**. `03_regimes_view.sql` truncates `dbo.MarketRegimes`. Never run them against data you need.

Then review and apply the additive migrations (`011_instruments_placeholder.sql` inserts placeholder instruments marked `IsPlaceholder = 1`; skip or replace before live production sizing):

```powershell
cd backend
.\.venv\Scripts\python.exe tools\apply_migrations.py                  # review only, no connection
.\.venv\Scripts\python.exe tools\apply_migrations.py --identify       # read-only: what exists?
.\.venv\Scripts\python.exe tools\apply_migrations.py --apply --confirm   # only after reviewing
```

`--apply` without `--confirm` refuses and writes nothing.

---

## Running Backend & Frontend

Start the FastAPI backend (which also serves the frontend at `/demo` and `/sentinel-live.js` when `SENTINEL_SERVE_FRONTEND=true`):

```powershell
cd backend
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

- API docs (Swagger UI): <http://127.0.0.1:8000/docs>
- Health check: <http://127.0.0.1:8000/api/v1/health>
- Frontend (live-wired UI): <http://127.0.0.1:8000/demo>

The page loads `sentinel-live.js` relatively, so it also works when opened
straight from disk - it then simply reports **DEMO DATA** because the API is not
reachable.

If a bot has no fills yet, nothing can be scored. To exercise the guard with a
**clearly-labelled synthetic stream** (opt-in, writes only `BotFills`):

```powershell
python tools/seed_demo_stream.py --yes-demo-data
```

---

## API v1

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/health` | status, DB connectivity, version, timestamp - no infra details |
| GET | `/api/v1/strategies` | the recorded strategies |
| GET | `/api/v1/strategies/{id}/performance` | recorded equity/drawdown + regime fit + data warnings |
| POST | `/api/v1/fit-passport/analyze` | historical facts + resampling + chart bands/histograms; `insufficient_data` when short |
| GET | `/api/v1/fit-passport` | recent stored Passport runs (filterable by `user_id`, `strategy_id`) |
| GET | `/api/v1/fit-passport/{id}` | stored verdict, simulation inputs, and reconstructed chart data |
| GET | `/api/v1/bots` | deployed bots |
| GET | `/api/v1/bots/{bot_id}` | one bot |
| GET | `/api/v1/bots/{bot_id}/drift` | rolling divergence or `insufficient_data` |
| POST | `/api/v1/bots/{bot_id}/fills` | record a fill, rescores, escalates, may raise an incident |
| POST | `/api/v1/bots/{bot_id}/size-check` | `allowed` / `trim_recommended` / `blocked` / `insufficient_data` |
| GET | `/api/v1/bots/{bot_id}/incidents` | incidents for a bot |
| GET | `/api/v1/incidents/{id}` | one incident |
| POST | `/api/v1/incidents/{id}/ack` | acknowledge (idempotent) |
| GET | `/api/v1/reports/{report_id}` | facts + narration; `report_id` **is** the incident id (no Reports table exists) |
| GET | `/api/v1/me` | capital and subscriptions |

Every feature response carries a `status`. `insufficient_data` is a valid,
first-class answer - it is never rendered as zero and never becomes a verdict.

---

## Architecture

```
app/
  config.py        pydantic-settings; secrets are SecretStr; nothing logs a password
  models.py        SQLAlchemy mappings; EXISTING vs NEW tables explicit
  db.py            engine, session factory, ping, session_scope
  services.py      ALL arithmetic: bootstrap, percentiles, drift, cap, narration
  repositories.py  ALL SQL
  routers.py       HTTP only - no maths, no silent fallbacks
  schemas.py       v1 contracts
  main.py          app factory, CORS, structured access log, exception handlers
```

Rules that the tests enforce rather than trust:

- **Numbers come from `services.py`.** Routers transport them.
- **Narration cannot invent a number.** `test_incident_report_narration_is_grounded`
  fails if the report text contains a value that is not a rounding of a fact.
- **Migrations cannot touch existing objects.** `test_schema.py` refuses any
  `DROP`/`ALTER`/`TRUNCATE` and asserts exactly seven `CREATE TABLE` targets.
- **Deactivation over deletion.** A superseded cap is set `IsActive = 0`; records
  are never deleted.

### Fit Passport method

Recorded daily returns are resampled with replacement (`seed` persisted, so a
verdict is reproducible). Because sizing is linear in lots, a drawdown at N lots
is exactly N times the 1-lot drawdown, so `P(DD>25% at 4 lots) ==
P(DD>6.25% at 1 lot)` - the property the safe-lot search relies on, asserted in
`test_passport_breach_probability_matches_linear_lot_scaling`.

A verdict is produced only when the record clears
`SENTINEL_PASSPORT_MIN_OBSERVATIONS`. The seeded database holds **15**
observations, so the honest current answer is `insufficient_data` with the
historical figures still returned.

### Divergence Guard method

`z = (W*MU - sum(realised)) / (SD*sqrt(W))` over the last `W = 20` fills, with
the prototype's thresholds (throttle 1.8, pause 2.8). A partial window returns
`COLLECTING` / `insufficient_data`, never a reassuring zero.

---

## Verification

```powershell
cd backend
.\.venv\Scripts\python.exe -m pytest -p no:logging     # 101 tests
.\.venv\Scripts\python.exe tools\smoke.py --base http://127.0.0.1:8000
```

The database tests use an **in-memory SQLite fixture** (`tests/conftest.py`)
created from the same metadata. It is isolated, discarded after each test, and
never points at a real database. SQLite cannot express `BIGINT IDENTITY` or the
`dbo` schema, so the models vary those two details per dialect; the T-SQL that
production runs is validated separately by mssql-dialect compilation, not by the
fixture.

---

## Honesty notes

1. **No live-database verification has happened.** Every SQL statement is
   unexecuted against SQL Server. That is the top remaining risk.
2. **Instrument rows are placeholders** (`IsPlaceholder = 1`, `Source` says so).
   Sizing that depends on them is indicative only.
3. **15 observations cannot support a drawdown probability.** The API says so in
   `data_quality.reasons` and produces no verdict.
4. **`Strategies.MaxDrawdownPct` conflicts with the recorded series** for all four
   strategies; the API reports both and states which drives calculations.
5. **`GET /fit-passport/{id}` reconstructs percentiles from seed**: when
   `dbo.StrategyReturns` up to `AsOfDate` still matches `ObservationCount`,
   percentile bands (`p5`, `p50`, `p95`) are deterministically re-derived from
   the persisted `Seed`; if the underlying series has changed, `p5`/`p95` are
   returned as `null` rather than substituting `0.0`.
