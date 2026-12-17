# Sentinel – accountable algos for F&O traders
Delta Exchange × Techfest Hackathon · IIT Bombay

**Live app:** <your link>  ·  **Repo:** github.com/Aditya-3003/Sentianl

## The problem
Algo and bot traders on Delta lose trust (and stop trading) after one bad drawdown or a bot that quietly drifts from its backtest.

## What Sentinel does
1. **Fit Passport** – bootstraps live Delta returns (5,000 resamples) to estimate drawdown risk for a strategy and position size; flags if size exceeds a safe ceiling.
2. **Order check** – before an order goes out, it is ALLOWED, RESIZED or BLOCKED against the Passport ceiling.
3. **Drift Guard** – rolling z-score of live performance vs backtest; THROTTLE at z≥1.8 (half size), PAUSE at z≥2.8.
4. **Explainer** – Gemini turns the decision into plain English; every action shows the exact Delta order payload.

## User journey
Pick symbol & lots → Passport risk estimate → order check (allow/resize/block) → inject a market shock → Drift Guard throttles/pauses → prepared `POST /v2/orders` shown/sent → incident brief.

## Delta APIs used
`/v2/products`, `/v2/tickers`, `/v2/l2orderbook`, `/v2/history/candles`, `/v2/fills`, `/v2/orders` (signed, HMAC-SHA256). The in-app **API trace** shows every call live.

## Run locally
Requires Node 22+.
```bash
git clone https://github.com/Aditya-3003/Sentianl && cd Sentianl
npm install
cp .env.example .env     # fill DELTA_API_KEY, DELTA_API_SECRET, GEMINI_API_KEY
npm start                # http://localhost:3000
```
`DRY_RUN=true` (default) builds orders without sending them.

## Try it as a judge
Change lots, symbol, drawdown limit, or the shock slider – results, decision and order payload update live.

## Why Delta
<4 lines with the live numbers from the Why-Delta panel: bots surviving, drawdown avoided, extra volume/fees.>

## Architecture
Express (TypeScript) → `src/delta.ts` (API client) → `services.ts` (bootstrap, drift, order check) → `robot.ts` (Gemini) → single-page UI. No database or extra infrastructure.

## Limits
Prototype: dry-run by default, no live funds required; simulated fills on live prices where noted.
