# Sentinel — Accountable Algos for F&O Traders

Delta Exchange × Techfest Hackathon · IIT Bombay  
Live app: <PASTE DEPLOYED URL>  
Repo: https://github.com/Aditya-3003/Sentianl

## The problem

Algo and bot traders on Delta Exchange often size positions from backtest headlines rather than tail-risk distributions, then freeze or abandon the exchange after a single severe drawdown or quiet strategy decay. Sentinel adds two pre- and post-trade safety layers around a strategy: pre-trade drawdown sizing before capital goes at risk, and live drift throttling or pausing if real returns diverge from baseline.

## What Sentinel does

1. **Fit Passport** (`POST /api/passport/simulate`) — Fetches up to 365 daily Delta candles (`1d`), computes daily percentage returns (falling back to the bundled sample series if live candles are unavailable), and runs Monte Carlo bootstrap paths to estimate `P(drawdown >= 25%)`, median equity, worst drawdown, verdict (`Strong fit`, `Oversized: cut lots`, or `Mismatch: do not subscribe`), and a `safe_lots` ceiling.
2. **Drift Guard** (`POST /api/live/guard-run`) — Loads 200 live Delta candles (`15m`, `1h`, or `4h`), runs an `EMA(8)/EMA(21)` trend-following strategy, splits the series 50/50 into baseline vs. live replay, injects an optional market shock and per-bar edge decay, and evaluates rolling 20-bar z-scores (`THROTTLE` at `z >= 1.8` for 0.5× size, `PAUSE` at `z >= 2.8` for 0× size) requiring 3 consecutive alarm bars (`confirm_bars = 3`) before acting.
3. **Order check & execution** (`POST /api/live/prepare-order`, `POST /api/live/send-order`) — Fetches live product specs (`contract_value`, `tick_size`) and ticker quotes (`mark_price`, `best_bid`, `best_ask`), enforces `min(requested_lots, safe_lots) * guard_multiplier`, outputs `ALLOW`, `RESIZE`, or `BLOCK`, converts approved INR lots to Delta contracts, rounds `limit_price` to `tick_size`, and builds the `POST /v2/orders` payload. `send-order` always rebuilds the payload server-side and defaults to `DRY_RUN=true`.
4. **Plain-English explanation** (`explain()` in `src/live.ts`) — Calls Gemini (`@google/genai`) with a 9-second timeout using only computed run facts; falls back cleanly to deterministic template narration (`services.narrateIncident`) if no `GEMINI_API_KEY` is configured or on upstream errors.
5. **Value for Delta panel** (`POST /api/live/value`) — Runs 50–500 seeded scenarios (120 bars each) over the live `EMA(8)/EMA(21)` return pool with configurable shock probability, executing the exact same 3-bar Drift Guard loop to estimate survival rates with vs. without Sentinel, drawdown avoided, extra traders retained, and illustrative daily/annual fee retention.

## Delta Exchange endpoints actually used

All Delta calls live in `src/delta.ts` and are recorded in the in-memory API trace (`GET /api/live/trace`):

- **Public market data:** `GET /v2/history/candles`, `GET /v2/tickers/{symbol}`, `GET /v2/l2orderbook/{symbol}`, `GET /v2/products/{symbol}`
- **Signed (`HMAC-SHA256`, when `DELTA_API_KEY` / `DELTA_API_SECRET` are set):** `GET /v2/wallet/balances`, `GET /v2/positions/margined`, `GET /v2/orders` (open orders in desk status), and `POST /v2/orders` (only when `DRY_RUN=false` and `confirm: true`)

## Run locally

Requires **Node.js 22+**.

```bash
npm install
cp .env.example .env   # Optional: add GEMINI_API_KEY, DELTA_API_KEY, DELTA_API_SECRET
npm start              # Starts Express + UI on http://localhost:3000
```

Validation check:

```bash
npm run validate:backend
```

## How a judge can try it

Open `http://localhost:3000/` and scroll to **Live Delta Journey & Guard Desk** (or test any endpoint via `curl`):

1. Pick a symbol (`BTCUSD`, `ETHUSD`, `SOLUSD`, `XRPUSD`, `BNBUSD`, `DOGEUSD`), candle size (`15m`, `1h`, `4h`), capital, position lots, adverse shock %, edge decay %/bar, order side, and order size.
2. Click **Run live journey**. The page calls Passport → Drift Guard → Prepare Order → Value for Delta → API Trace in sequence, plots equity with vs. without Sentinel on the canvas, and shows the live Delta badge, plain-English decision brief, exact `POST /v2/orders` payload, and HTTP trace table.
3. Click **Send order to Delta (dry-run)** to verify server-side order reconstruction and dispatch gating.

## Why Delta (Value panel)

The **Value for Delta** panel connects trader drawdown protection directly to exchange retention: keeping traders below the 25% drawdown limit (`passportDdLimit`) reduces account blow-ups across shocked market regimes, estimating extra retained traders, retained daily notional volume, and taker fees (`extra_fees_usd_per_day`, `extra_fees_usd_per_year`) using live Delta return volatility. All retention, volume, and fee outputs are **illustrative scenario estimates**, not guaranteed exchange forecasts.

## Architecture

- `server.ts` — Express server on `PORT || SENTINEL_API_PORT || 3000`, static UI serving (`FRONTEND/`, `public/`), mounts `/api/live`, `/api`, and `/api/v1`.
- `src/delta.ts` — Delta Exchange REST client, `HMAC-SHA256` request signing, product/ticker/candle/orderbook/order helpers, pattern/indicator analysis, and 25-call API trace buffer.
- `src/live.ts` — Live Drift Guard replay (`runGuard`, `executeGuardLoop`), Gemini risk explainer (`explain`), server-rebuilt order preparation/dispatch, Monte Carlo value estimator, and `/api/live/trace`.
- `src/services.ts` & `src/routes.ts` — Bootstrap simulation, drift math, pre-trade lot checks, market snapshot (`/api/market/snapshot`), and Delta chart desk endpoints.
- `src/store.ts` & `src/robot.ts` — In-memory store (seeded strategy baselines) and conversational Gemini Q&A / ElevenLabs voice endpoints.
- `FRONTEND/index.html` & `public/live-desk.js` — Single-page UI with self-contained live journey desk injected before `#versus`.

## Honest limits

- `DRY_RUN=true` is enabled by default so no real orders or funds move unless `DRY_RUN=false` is explicitly set with whitelisted `DELTA_API_KEY` / `DELTA_API_SECRET`.
- Strategy replay in `/api/live/guard-run` evaluates an `EMA(8)/EMA(21)` signal on live Delta candle closes with user-injected shock/decay parameters and deterministic lot exposure (`1 lot = ₹100,000`), not live historical exchange fills.
- Passport and guard state are stored in memory (`src/store.ts`); restarting the server resets in-memory session runs.
- Live Delta API calls require outbound HTTPS access to `api.india.delta.exchange` (or `DELTA_API_BASE_URL`); if unreachable, `/api/market/snapshot` and `/api/passport/simulate` fall back to bundled `"offline-sample"` data while `/api/live/*` endpoints report upstream errors clearly.
