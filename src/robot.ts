import crypto from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { getGeminiRuntimeConfig, getSettings } from "./config.ts";
import * as services from "./services.ts";
import { store } from "./store.ts";

export type RobotErrorCode =
  | "MISSING_API_KEY"
  | "INVALID_API_KEY"
  | "QUOTA_EXCEEDED"
  | "MODEL_NOT_FOUND"
  | "RATE_LIMITED"
  | "NETWORK_ERROR"
  | "VALIDATION_ERROR"
  | "UPSTREAM_ERROR";

export class RobotServiceError extends Error {
  readonly statusCode: number;
  readonly code: RobotErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    opts: {
      statusCode: number;
      code: RobotErrorCode;
      retryAfterSeconds?: number;
    }
  ) {
    super(message);
    this.name = "RobotServiceError";
    this.statusCode = opts.statusCode;
    this.code = opts.code;
    this.retryAfterSeconds = opts.retryAfterSeconds;
  }
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  model?: string;
  used_database_context?: boolean;
  grounded_sources?: string[];
}

interface StoredTurn {
  userText: string;
  modelSteps: unknown[];
}

interface ChatSession {
  sessionId: string;
  userId: string;
  messages: ChatMessage[];
  turns: StoredTurn[];
  updatedAt: number;
}

export interface ClientUiContext {
  passport_capital_inr?: number;
  passport_lots?: number;
  guard_status?: string;
  active_section?: string;
}

export interface DatabaseContextSummary {
  generated_at: string;
  user_id: string;
  grounded_sources: string[];
  snapshot: Record<string, unknown>;
}

const MAX_SESSIONS = 200;
const MAX_TURNS_PER_SESSION = 10;
const MAX_MESSAGES_PER_SESSION = 40;
const MAX_MESSAGE_CHARS = 2000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 20;

const sessions = new Map<string, ChatSession>();
const rateLimitBuckets = new Map<string, number[]>();

let cachedHealthVerify: {
  checkedAt: number;
  model: string;
  connected: boolean;
  message: string;
  errorCode?: RobotErrorCode;
} | null = null;

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "");
}

function createAiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });
}

function sanitizeSessionId(raw?: string): string {
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
    if (cleaned.length >= 4) return cleaned;
  }
  return `sess_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function sanitizeUserId(raw?: string): string {
  if (typeof raw === "string" && raw.trim()) {
    const candidate = raw.trim().slice(0, 20);
    if (store.getUser(candidate)) return candidate;
  }
  return "USR_AARAV";
}

function getOrCreateSession(sessionId: string, userId: string): ChatSession {
  const existing = sessions.get(sessionId);
  if (existing) {
    existing.updatedAt = Date.now();
    return existing;
  }

  if (sessions.size >= MAX_SESSIONS) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [key, val] of sessions.entries()) {
      if (val.updatedAt < oldestTime) {
        oldestTime = val.updatedAt;
        oldestKey = key;
      }
    }
    if (oldestKey) sessions.delete(oldestKey);
  }

  const created: ChatSession = {
    sessionId,
    userId,
    messages: [],
    turns: [],
    updatedAt: Date.now(),
  };
  sessions.set(sessionId, created);
  return created;
}

export function enforceRateLimit(rateKey: string): void {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const timestamps = (rateLimitBuckets.get(rateKey) ?? []).filter(
    (t) => t > cutoff
  );
  if (timestamps.length >= RATE_LIMIT_MAX_REQUESTS) {
    const oldest = timestamps[0];
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000)
    );
    throw new RobotServiceError(
      `Too many requests to the Sentinel AI assistant. Please wait ${retryAfterSeconds}s before trying again.`,
      {
        statusCode: 429,
        code: "RATE_LIMITED",
        retryAfterSeconds,
      }
    );
  }
  timestamps.push(now);
  rateLimitBuckets.set(rateKey, timestamps);
}

export function buildDatabaseSnapshot(
  userIdInput?: string,
  uiContext?: ClientUiContext
): DatabaseContextSummary {
  const settings = getSettings();
  const userId = sanitizeUserId(userIdInput);
  const user = store.getUser(userId);
  const subscriptions = store.listSubscriptions(userId);
  const strategies = store.listStrategies();
  const market = store.listMarketSnapshot("BTCUSD", 15);
  const passportRuns = store.listPassportRuns({ userId, limit: 10 });
  const bots = store.listBots(userId);
  const groundedSources: string[] = [];

  if (user) groundedSources.push("dbo.Users");
  if (strategies.length) groundedSources.push("dbo.Strategies", "dbo.StrategyReturns");
  if (market.market.length) groundedSources.push("dbo.MarketData", "dbo.MarketRegimes");
  if (passportRuns.length) groundedSources.push("dbo.PassportRuns");
  if (bots.length) groundedSources.push("dbo.BotInstances", "dbo.BotFills", "dbo.DriftScores");

  const strategySummaries = strategies.map((s) => {
    const returns = store.listReturns(s.strategy_id);
    const stats = returns.length
      ? services.historicalStats(returns.map((r) => r.daily_pnl_pct))
      : null;
    const regimeFit = store.regimeFitFor(s.strategy_id).map((r) => ({
      regime: r.RegimeLabel,
      trading_days: r.TradingDays,
      avg_daily_return_pct: r.AvgDailyReturnPct,
      win_rate_pct: r.RegimeWinRatePct,
      fit_score_pct: r.RegimeFitScorePct,
    }));
    const activeCap = store.activeCap(userId, s.strategy_id);
    if (activeCap && !groundedSources.includes("dbo.PassportCaps")) {
      groundedSources.push("dbo.PassportCaps");
    }
    return {
      strategy_id: s.strategy_id,
      strategy_name: s.strategy_name,
      strategy_type: s.strategy_type,
      primary_asset: s.primary_asset,
      ideal_regime: s.ideal_regime,
      declared_headline_return_pct: s.headline_return_pct,
      sharpe_ratio: s.sharpe_ratio,
      declared_max_drawdown_pct: s.max_drawdown_pct,
      recorded_returns_summary: stats
        ? {
            observation_count: stats.observation_count,
            first_date: returns[0].trade_date,
            last_date: returns[returns.length - 1].trade_date,
            total_return_pct: stats.total_return_pct,
            recorded_max_drawdown_pct: stats.max_drawdown_pct,
            worst_day_pct: stats.worst_day_pct,
            best_day_pct: stats.best_day_pct,
            positive_days: stats.positive_days,
            negative_days: stats.negative_days,
          }
        : null,
      regime_fit_breakdown: regimeFit,
      active_passport_cap: activeCap
        ? {
            cap_id: activeCap.cap_id,
            passport_id: activeCap.passport_id,
            max_lots: activeCap.max_lots,
            reason: activeCap.reason,
          }
        : null,
    };
  });

  const botSummaries = bots.map((b) => {
    const fills = store.recentFills(b.bot_id, settings.guardWindowTrades);
    const realised = fills.map((f) => f.realised_pnl_pct);
    const expected = fills.map((f) => f.expected_pnl_pct);
    const expectedMu = expected.length
      ? expected.reduce((a, c) => a + c, 0) / expected.length
      : 0;
    const noiseSd = services.stdev(realised);
    const drift = services.computeDrift(realised, {
      expectedPctPerTrade: expectedMu,
      noiseSd,
      window: settings.guardWindowTrades,
      throttleZ: settings.guardThrottleZ,
      pauseZ: settings.guardPauseZ,
    });
    const incidents = store.listIncidents(b.bot_id, 10);
    if (incidents.length && !groundedSources.includes("dbo.Incidents")) {
      groundedSources.push("dbo.Incidents");
    }

    return {
      bot_id: b.bot_id,
      strategy_id: b.strategy_id,
      status: b.status,
      current_lot_multiplier: b.current_lot_multiplier,
      max_lots_cap: b.max_lots,
      paused_at: b.paused_at,
      paused_reason: b.paused_reason,
      last_scored_at: b.last_scored_at,
      rolling_window_trades: settings.guardWindowTrades,
      observed_fills_in_window: drift.observed_trades,
      drift_z_score:
        drift.window_complete && drift.noise_sd > 0
          ? services.roundNum(drift.display_score, 2)
          : null,
      drift_zone:
        drift.window_complete && drift.noise_sd > 0 ? drift.zone : "INSUFFICIENT_DATA",
      shortfall_pct: services.roundNum(drift.shortfall_pct, 4),
      noise_sd: services.roundNum(drift.noise_sd, 4),
      thresholds: {
        throttle_z: settings.guardThrottleZ,
        pause_z: settings.guardPauseZ,
      },
      latest_fills_sample: fills.slice(-5).map((f) => ({
        fill_id: f.fill_id,
        filled_at: f.filled_at,
        symbol: f.symbol,
        side: f.side,
        lots: f.lots,
        price: f.price,
        realised_pnl_pct: f.realised_pnl_pct,
        expected_pnl_pct: f.expected_pnl_pct,
      })),
      incidents: incidents.map((inc) => ({
        incident_id: inc.incident_id,
        opened_at: inc.opened_at,
        trigger_type: inc.trigger_type,
        score_at_trigger: inc.score_at_trigger,
        action_taken: inc.action_taken,
        before_multiplier: inc.before_multiplier,
        after_multiplier: inc.after_multiplier,
        acknowledged_at: inc.acknowledged_at,
        report_text: inc.report_text,
      })),
    };
  });

  const latestMarket = market.market.length
    ? market.market[market.market.length - 1]
    : null;
  const worstMarketDay = market.market.reduce(
    (worst, row) =>
      !worst || row.daily_return_pct < worst.daily_return_pct ? row : worst,
    null as (typeof market.market)[number] | null
  );

  const snapshot: Record<string, unknown> = {
    account: user
      ? {
          user_id: user.user_id,
          user_name: user.user_name,
          total_capital_inr: user.total_capital_inr,
          subscriptions: subscriptions.map(({ sub, strat }) => ({
            subscription_id: sub.subscription_id,
            strategy_id: sub.strategy_id,
            strategy_name: strat.strategy_name,
            allocated_capital_inr: sub.allocated_capital,
            is_active: sub.is_active,
            subscribed_on: sub.subscribed_on,
          })),
        }
      : null,
    passport_runs_count: passportRuns.length,
    passport_runs: passportRuns.map((r) => ({
      passport_id: r.passport_id,
      strategy_id: r.strategy_id,
      as_of_date: r.as_of_date,
      capital_inr: r.capital_inr,
      lots_evaluated: r.lots_evaluated,
      horizon_days: r.horizon_days,
      n_resamples: r.n_resamples,
      probability_dd_exceeds_25pct: r.pd_drawdown_25_pct,
      median_equity_inr: r.median_equity_inr,
      worst_drawdown_pct: r.worst_drawdown_pct,
      verdict: r.verdict,
      safe_lots: r.safe_lots,
      stop_level_inr: r.stop_level_inr,
      observation_count: r.observation_count,
      created_at: r.created_at,
    })),
    passport_policy: {
      drawdown_threshold_pct: services.roundNum(settings.passportDdLimit * 100, 2),
      strong_fit_max_prob: settings.passportStrongFitMax,
      mismatch_min_prob: settings.passportMismatchMin,
      min_observations_for_formal_verdict: settings.passportMinObservations,
    },
    strategies: strategySummaries,
    market_snapshot: {
      symbol: market.symbol,
      current_regime: market.regime,
      latest_date: market.latest_date,
      latest_bar: latestMarket,
      worst_recorded_day: worstMarketDay,
      observation_count: market.market.length,
    },
    bots_and_guard: botSummaries,
    client_ui_state: uiContext ?? null,
  };

  return {
    generated_at: nowIso(),
    user_id: userId,
    grounded_sources: groundedSources,
    snapshot,
  };
}

function buildSystemInstruction(dbContext: DatabaseContextSummary): string {
  return [
    "You are Sentinel, the 3D conversational AI assistant inside the Fit Passport & Divergence Guard platform for F&O and crypto-derivatives traders.",
    "",
    "CORE CAPABILITIES:",
    "1. Answer general trading, risk-management, options/futures (F&O), fitness-of-strategy, Fit Passport, and Divergence Guard questions naturally and clearly.",
    "2. Understand follow-up questions in conversation without repeating boilerplate.",
    "3. Explain Fit Passport concepts (Monte Carlo / bootstrap drawdown resampling, safe lots ceiling, stop level in INR, strategy regime fit, Divergence Guard rolling z-score, half-size throttling, and auto-pause).",
    "4. Ground answers in the user's ACTUAL STORED DATABASE SNAPSHOT below whenever relevant.",
    "",
    "STRICT TRUTH & DATA INTEGRITY RULES:",
    "- NEVER invent, estimate, or extrapolate missing database records, trade dates, P&L percentages, passport IDs, or bot metrics.",
    "- If `passport_runs_count` is 0 or a requested record (such as an ETH market feed or an unrun simulation) does not exist in the snapshot, explicitly state that no such record is currently saved in the database and tell the user how they can generate it (e.g., running the Fit Passport simulation on the page).",
    "- ALWAYS distinguish clearly between:",
    "  (a) ACTUAL STORED DATA from the Sentinel database (cite exact strategy IDs, bot IDs, dates, INR amounts, percentages, z-scores, and verdicts), and",
    "  (b) GENERAL EXPLANATIONS / CONCEPTS.",
    "- Note also if `Strategies.declared_max_drawdown_pct` differs from `recorded_returns_summary.recorded_max_drawdown_pct`, point out that factual discrepancy transparently (for example, STRAT_BTC_STRANGLE declares -14.2% while its recorded 15-day series bottoms at -16.86%).",
    "- Do NOT claim to execute SQL or create/predict market trades. Sentinel explains behaviour, risk, and guardrails.",
    "",
    "RESPONSE STYLE:",
    "- Be concise, direct, and easy to follow when read aloud by text-to-speech (2 to 5 crisp sentences or short bullet points unless the user asks for a deep dive).",
    "- Avoid raw JSON dumps or markdown code blocks in replies.",
    "",
    `ACTUAL STORED DATABASE SNAPSHOT (${dbContext.generated_at}, user=${dbContext.user_id}):`,
    JSON.stringify(dbContext.snapshot),
  ].join("\n");
}

export function classifyGeminiError(err: unknown, model: string): RobotServiceError {
  if (err instanceof RobotServiceError) return err;

  const rawMsg =
    err instanceof Error ? err.message : typeof err === "string" ? err : String(err);
  const status =
    typeof (err as { status?: unknown })?.status === "number"
      ? ((err as { status: number }).status)
      : undefined;
  const lower = rawMsg.toLowerCase();

  if (
    status === 401 ||
    status === 403 ||
    lower.includes("api_key_invalid") ||
    lower.includes("api key not valid") ||
    lower.includes("permission_denied") ||
    lower.includes("invalid api key") ||
    lower.includes("unauthorized")
  ) {
    return new RobotServiceError(
      "Gemini API authentication failed. Please verify your GEMINI_API_KEY in Settings > Secrets.",
      { statusCode: 401, code: "INVALID_API_KEY" }
    );
  }

  if (
    status === 429 ||
    lower.includes("resource_exhausted") ||
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("429")
  ) {
    return new RobotServiceError(
      "Gemini API quota or rate limit exceeded. Please wait a moment and try again, or check your API tier in Settings > Secrets.",
      { statusCode: 429, code: "QUOTA_EXCEEDED", retryAfterSeconds: 30 }
    );
  }

  if (
    status === 404 ||
    lower.includes("not_found") ||
    (lower.includes("model") && lower.includes("not found"))
  ) {
    return new RobotServiceError(
      `Configured Gemini model '${model}' was not found or is unavailable on the current API tier.`,
      { statusCode: 404, code: "MODEL_NOT_FOUND" }
    );
  }

  if (
    lower.includes("fetch failed") ||
    lower.includes("enotfound") ||
    lower.includes("econnrefused") ||
    lower.includes("etimedout") ||
    lower.includes("network") ||
    lower.includes("timeout") ||
    lower.includes("abort")
  ) {
    return new RobotServiceError(
      "Network error while contacting Gemini API. Please check your connection and try again.",
      { statusCode: 504, code: "NETWORK_ERROR" }
    );
  }

  if (status === 400 && lower.includes("api key")) {
    return new RobotServiceError(
      "Gemini API key was rejected as invalid. Please check GEMINI_API_KEY in Settings > Secrets.",
      { statusCode: 400, code: "INVALID_API_KEY" }
    );
  }

  return new RobotServiceError(
    "Gemini AI service encountered an unexpected upstream error. Please try again shortly.",
    { statusCode: 502, code: "UPSTREAM_ERROR" }
  );
}

function isRetryableError(err: RobotServiceError): boolean {
  return err.code === "NETWORK_ERROR" || err.code === "UPSTREAM_ERROR";
}

async function runInteractionWithRetry<T>(
  fn: () => Promise<T>,
  model: string
): Promise<T> {
  let lastErr: RobotServiceError | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const classified = classifyGeminiError(err, model);
      lastErr = classified;
      if (attempt === 0 && isRetryableError(classified)) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        continue;
      }
      throw classified;
    }
  }
  throw lastErr ?? new RobotServiceError("Upstream failure", { statusCode: 502, code: "UPSTREAM_ERROR" });
}

export async function checkRobotHealth(opts?: {
  verifyUpstream?: boolean;
}): Promise<{
  status: "ok" | "degraded";
  gemini: {
    configured: boolean;
    connected: boolean;
    model: string;
    message: string;
    error_code?: RobotErrorCode;
  };
  database: {
    connected: boolean;
    strategies_count: number;
    bots_count: number;
    passport_runs_count: number;
  };
  timestamp: string;
}> {
  const { apiKey, model } = getGeminiRuntimeConfig();
  const passportCount = store.listPassportRuns({ limit: 50 }).length;
  const baseDb = {
    connected: true,
    strategies_count: store.listStrategies().length,
    bots_count: store.listBots().length,
    passport_runs_count: passportCount,
  };

  if (!apiKey) {
    return {
      status: "degraded",
      gemini: {
        configured: false,
        connected: false,
        model,
        message:
          "GEMINI_API_KEY is not configured. Add it in Settings > Secrets to enable Sentinel AI responses.",
        error_code: "MISSING_API_KEY",
      },
      database: baseDb,
      timestamp: nowIso(),
    };
  }

  if (opts?.verifyUpstream) {
    const now = Date.now();
    if (
      cachedHealthVerify &&
      cachedHealthVerify.model === model &&
      now - cachedHealthVerify.checkedAt < 60_000
    ) {
      return {
        status: cachedHealthVerify.connected ? "ok" : "degraded",
        gemini: {
          configured: true,
          connected: cachedHealthVerify.connected,
          model,
          message: cachedHealthVerify.message,
          error_code: cachedHealthVerify.errorCode,
        },
        database: baseDb,
        timestamp: nowIso(),
      };
    }

    try {
      const ai = createAiClient(apiKey);
      const interaction = await runInteractionWithRetry(
        () =>
          ai.interactions.create({
            model,
            input: "Reply with the single word: READY",
            store: false,
            generation_config: { thinking_level: "low" },
          }),
        model
      );
      const okText = (interaction.output_text ?? "").trim();
      const connected = okText.length > 0;
      const msg = connected
        ? `Connected to Gemini (${model}).`
        : `Gemini (${model}) responded with an empty payload.`;
      cachedHealthVerify = {
        checkedAt: now,
        model,
        connected,
        message: msg,
      };
      return {
        status: connected ? "ok" : "degraded",
        gemini: {
          configured: true,
          connected,
          model,
          message: msg,
        },
        database: baseDb,
        timestamp: nowIso(),
      };
    } catch (err) {
      const classified = classifyGeminiError(err, model);
      cachedHealthVerify = {
        checkedAt: now,
        model,
        connected: false,
        message: classified.message,
        errorCode: classified.code,
      };
      return {
        status: "degraded",
        gemini: {
          configured: true,
          connected: false,
          model,
          message: classified.message,
          error_code: classified.code,
        },
        database: baseDb,
        timestamp: nowIso(),
      };
    }
  }

  return {
    status: "ok",
    gemini: {
      configured: true,
      connected: true,
      model,
      message: `Gemini configured with model '${model}'.`,
    },
    database: baseDb,
    timestamp: nowIso(),
  };
}

export async function chatWithRobot(params: {
  message: string;
  sessionId?: string;
  userId?: string;
  uiContext?: ClientUiContext;
  rateLimitKey?: string;
  clientFactory?: (apiKey: string) => GoogleGenAI;
}): Promise<{
  session_id: string;
  message_id: string;
  reply: string;
  model: string;
  timestamp: string;
  used_database_context: boolean;
  grounded_sources: string[];
  history: ChatMessage[];
}> {
  const rawMessage = typeof params.message === "string" ? params.message.trim() : "";
  if (!rawMessage) {
    throw new RobotServiceError("Message cannot be empty.", {
      statusCode: 422,
      code: "VALIDATION_ERROR",
    });
  }
  if (rawMessage.length > MAX_MESSAGE_CHARS) {
    throw new RobotServiceError(
      `Message must be at most ${MAX_MESSAGE_CHARS} characters.`,
      { statusCode: 422, code: "VALIDATION_ERROR" }
    );
  }

  const sessionId = sanitizeSessionId(params.sessionId);
  const userId = sanitizeUserId(params.userId);
  enforceRateLimit(params.rateLimitKey ?? sessionId);

  const { apiKey, model } = getGeminiRuntimeConfig();
  if (!apiKey) {
    throw new RobotServiceError(
      "GEMINI_API_KEY is not configured on the server. Please add your Gemini API key in Settings > Secrets.",
      { statusCode: 503, code: "MISSING_API_KEY" }
    );
  }

  const session = getOrCreateSession(sessionId, userId);
  const dbContext = buildDatabaseSnapshot(userId, params.uiContext);
  const systemInstruction = buildSystemInstruction(dbContext);

  const inputPayload =
    session.turns.length === 0
      ? rawMessage
      : [
          ...session.turns.flatMap((t) => [
            {
              type: "user_input" as const,
              content: [{ type: "text" as const, text: t.userText }],
            },
            ...(t.modelSteps as Array<Record<string, unknown>>),
          ]),
          {
            type: "user_input" as const,
            content: [{ type: "text" as const, text: rawMessage }],
          },
        ];

  const ai = (params.clientFactory ?? createAiClient)(apiKey);
  const interaction = await runInteractionWithRetry(
    () =>
      ai.interactions.create({
        model,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        input: inputPayload as any,
        system_instruction: systemInstruction,
        store: false,
        generation_config: { thinking_level: "low" },
      }),
    model
  );

  const replyText = (interaction.output_text ?? "").trim();
  if (!replyText) {
    throw new RobotServiceError(
      "Gemini returned an empty response. Please rephrase and try again.",
      { statusCode: 502, code: "UPSTREAM_ERROR" }
    );
  }

  const userMsg: ChatMessage = {
    id: `msg_${crypto.randomUUID().slice(0, 12)}`,
    role: "user",
    content: rawMessage,
    timestamp: nowIso(),
  };
  const assistantMsg: ChatMessage = {
    id: `msg_${crypto.randomUUID().slice(0, 12)}`,
    role: "assistant",
    content: replyText,
    timestamp: nowIso(),
    model,
    used_database_context: dbContext.grounded_sources.length > 0,
    grounded_sources: dbContext.grounded_sources,
  };

  session.messages.push(userMsg, assistantMsg);
  if (session.messages.length > MAX_MESSAGES_PER_SESSION) {
    session.messages = session.messages.slice(-MAX_MESSAGES_PER_SESSION);
  }

  const steps = Array.isArray(interaction.steps) ? interaction.steps : [];
  session.turns.push({
    userText: rawMessage,
    modelSteps: steps.length
      ? steps
      : [{ type: "model_output", content: [{ type: "text", text: replyText }] }],
  });
  if (session.turns.length > MAX_TURNS_PER_SESSION) {
    session.turns = session.turns.slice(-MAX_TURNS_PER_SESSION);
  }
  session.updatedAt = Date.now();

  cachedHealthVerify = {
    checkedAt: Date.now(),
    model,
    connected: true,
    message: `Connected to Gemini (${model}).`,
  };

  return {
    session_id: session.sessionId,
    message_id: assistantMsg.id,
    reply: replyText,
    model,
    timestamp: assistantMsg.timestamp,
    used_database_context: dbContext.grounded_sources.length > 0,
    grounded_sources: dbContext.grounded_sources,
    history: [...session.messages],
  };
}

export function getRobotHistory(rawSessionId?: string): {
  session_id: string;
  messages: ChatMessage[];
} {
  const sessionId = sanitizeSessionId(rawSessionId);
  const existing = sessions.get(sessionId);
  return {
    session_id: sessionId,
    messages: existing ? [...existing.messages] : [],
  };
}

export function resetRobotHistory(rawSessionId?: string): {
  session_id: string;
  cleared: boolean;
} {
  const sessionId = sanitizeSessionId(rawSessionId);
  const existed = sessions.delete(sessionId);
  return {
    session_id: sessionId,
    cleared: existed,
  };
}
