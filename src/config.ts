export interface Settings {
  apiHost: string;
  apiPort: number;
  corsOrigins: string[];
  serveFrontend: boolean;
  passportNResamples: number;
  passportHorizonDays: number;
  passportDdLimit: number;
  passportStrongFitMax: number;
  passportMismatchMin: number;
  passportMaxSafeLots: number;
  passportMinObservations: number;
  passportModelVersion: string;
  guardWindowTrades: number;
  guardThrottleZ: number;
  guardPauseZ: number;
}

function parseNumber(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (!raw || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  return fallback;
}

let cachedSettings: Settings | null = null;

export function getSettings(): Settings {
  if (cachedSettings) return cachedSettings;

  const corsRaw =
    process.env.SENTINEL_CORS_ORIGINS && process.env.SENTINEL_CORS_ORIGINS.trim() !== ""
      ? process.env.SENTINEL_CORS_ORIGINS
      : "";

  cachedSettings = {
    apiHost: "0.0.0.0",
    apiPort: 3000,
    corsOrigins: corsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    serveFrontend: parseBool(process.env.SENTINEL_SERVE_FRONTEND, true),
    passportNResamples: parseNumber(process.env.SENTINEL_PASSPORT_N_RESAMPLES, 5000),
    passportHorizonDays: parseNumber(process.env.SENTINEL_PASSPORT_HORIZON_DAYS, 120),
    passportDdLimit: parseNumber(process.env.SENTINEL_PASSPORT_DD_LIMIT, 0.25),
    passportStrongFitMax: parseNumber(process.env.SENTINEL_PASSPORT_STRONG_FIT_MAX, 0.12),
    passportMismatchMin: parseNumber(process.env.SENTINEL_PASSPORT_MISMATCH_MIN, 0.4),
    passportMaxSafeLots: parseNumber(process.env.SENTINEL_PASSPORT_MAX_SAFE_LOTS, 50),
    passportMinObservations: parseNumber(process.env.SENTINEL_PASSPORT_MIN_OBSERVATIONS, 250),
    passportModelVersion: "bootstrap-iid-v1",
    guardWindowTrades: parseNumber(process.env.SENTINEL_GUARD_WINDOW_TRADES, 20),
    guardThrottleZ: parseNumber(process.env.SENTINEL_GUARD_THROTTLE_Z, 1.8),
    guardPauseZ: parseNumber(process.env.SENTINEL_GUARD_PAUSE_Z, 2.8),
  };

  return cachedSettings;
}

export interface GeminiRuntimeConfig {
  apiKey: string;
  model: string;
}

export interface DeltaRuntimeConfig {
  apiKey: string;
  apiSecret: string;
  baseUrl: string;
}

export function getGeminiRuntimeConfig(): GeminiRuntimeConfig {
  const apiKey = (process.env.GEMINI_API_KEY ?? "").trim();
  const rawModel = (process.env.GEMINI_MODEL ?? "").trim();
  const model = /^gemini-[a-z0-9._-]+$/i.test(rawModel)
    ? rawModel
    : "gemini-2.5-flash";
  return { apiKey, model };
}

export function getDeltaRuntimeConfig(): DeltaRuntimeConfig {
  const apiKey = (process.env.DELTA_API_KEY ?? "").trim();
  const apiSecret = (process.env.DELTA_API_SECRET ?? "").trim();
  const rawBase = (process.env.DELTA_API_BASE_URL ?? "").trim();
  const allowedBases = new Set([
    "https://api.india.delta.exchange",
    "https://api.delta.exchange",
    "https://cdn-ind.testnet.deltaex.org",
  ]);
  const normalized = rawBase.replace(/\/+$/, "");
  const baseUrl = allowedBases.has(normalized)
    ? normalized
    : "https://api.india.delta.exchange";
  return { apiKey, apiSecret, baseUrl };
}

export interface VoiceRuntimeConfig {
  elevenLabsApiKey: string;
  elevenLabsVoiceId: string;
}

export function getVoiceRuntimeConfig(): VoiceRuntimeConfig {
  const elevenLabsApiKey = (process.env.ELEVENLABS_API_KEY ?? "").trim();
  const elevenLabsVoiceId =
    (process.env.ELEVENLABS_VOICE_ID ?? "").trim() || "21m00Tcm4TlvDq8ikWAM";
  return { elevenLabsApiKey, elevenLabsVoiceId };
}
