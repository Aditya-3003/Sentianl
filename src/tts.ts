import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getVoiceRuntimeConfig } from "./config.ts";

// --------------------------------------------------------------------------
// 1. Grounding: the guard that stops the voice inventing a number
// --------------------------------------------------------------------------

const NUMBER_RE = /-?\d+(?:\.\d+)?/g;

export class UngroundedNumberError extends Error {
  readonly statusCode = 500;
  readonly rawNumber: string;

  constructor(rawNumber: string) {
    super(`number '${rawNumber}' is not a rounding of any supplied fact`);
    this.name = "UngroundedNumberError";
    this.rawNumber = rawNumber;
  }
}

export function extractAllowedNumbers(
  facts: Record<string, unknown>
): number[] {
  const nums: number[] = [];
  for (const val of Object.values(facts)) {
    if (typeof val === "number" && Number.isFinite(val)) {
      nums.push(Math.abs(val));
    } else if (typeof val === "string") {
      const matches = val.match(NUMBER_RE);
      if (matches) {
        for (const m of matches) {
          const parsed = Number(m);
          if (Number.isFinite(parsed)) nums.push(Math.abs(parsed));
        }
      }
    }
  }
  return nums;
}

export function assertGrounded(
  text: string,
  facts: Record<string, unknown>,
  tol = 0.006
): void {
  const allowed = extractAllowedNumbers(facts);
  const matches = text.match(NUMBER_RE);
  if (!matches) return;

  for (const raw of matches) {
    const n = Math.abs(Number(raw));
    if (!Number.isFinite(n)) continue;
    const matched = allowed.some(
      (a) =>
        Math.abs(n - a) <= Math.max(tol, tol * a) ||
        Math.abs(n - Math.abs(Number(a.toFixed(1)))) <= 1e-6 ||
        Math.abs(n - Math.abs(Number(a.toFixed(2)))) <= 1e-6
    );
    if (!matched) {
      throw new UngroundedNumberError(raw);
    }
  }
}

// --------------------------------------------------------------------------
// 2. Narration builders: facts in, speakable English out
// --------------------------------------------------------------------------

export function driftNarration(opts: {
  state: string;
  fills: number;
  window: number;
  z: number | null;
  demo?: boolean;
}): { text: string; facts: Record<string, number> } {
  const { state, fills, window, z, demo = false } = opts;
  const facts: Record<string, number> = { fills, window };
  const lead = demo ? "Demo data. " : "";

  if (
    state === "COLLECTING" ||
    state === "insufficient_data" ||
    fills < window ||
    z === null
  ) {
    return {
      text:
        `${lead}Drift guard collecting. ${fills} of ${window} fills in the window. ` +
        "No verdict yet.",
      facts,
    };
  }

  const absZ = Math.abs(z);
  facts.z = absZ;

  let body: string;
  if (absZ >= 2.8) {
    body = `Divergence guard paused. Drift score ${absZ.toFixed(1)}. The bot is deviating from its recorded record.`;
  } else if (absZ >= 1.8) {
    body = `Divergence guard throttled. Drift score ${absZ.toFixed(1)}. Size is being trimmed.`;
  } else {
    body = `Divergence guard normal. Drift score ${absZ.toFixed(1)}.`;
  }

  return { text: lead + body, facts };
}

export function incidentNarration(opts: {
  narration: string;
  facts: Record<string, unknown>;
  demo?: boolean;
}): { text: string; facts: Record<string, unknown> } {
  const lead = opts.demo ? "Demo data. " : "";
  return {
    text: lead + opts.narration.trim(),
    facts: opts.facts,
  };
}

export function speedForGuardState(state: string): number {
  const s = state.toLowerCase();
  if (s === "pause" || s === "paused") return 0.9;
  if (s === "throttle" || s === "throttled") return 0.95;
  return 1.0;
}

// --------------------------------------------------------------------------
// 3. Engines (NullEngine WAV + ElevenLabsEngine MP3)
// --------------------------------------------------------------------------

export interface TtsEngine {
  readonly name: "null" | "elevenlabs";
  readonly contentType: "audio/wav" | "audio/mpeg";
  readonly fileExt: ".wav" | ".mp3";
  synthesise(text: string, speed: number): Promise<Buffer>;
}

function buildSilenceWav(seconds: number, sampleRate = 24_000): Buffer {
  const numFrames = Math.max(1, Math.round(sampleRate * seconds));
  const numChannels = 1;
  const bitsPerSample = 16;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = numFrames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize, 0);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM header size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);

  return buf;
}

export class NullEngine implements TtsEngine {
  readonly name = "null" as const;
  readonly contentType = "audio/wav" as const;
  readonly fileExt = ".wav" as const;
  private readonly wordsPerSecond = 2.6;

  async synthesise(text: string, speed: number): Promise<Buffer> {
    const words = Math.max(1, text.trim().split(/\s+/).filter(Boolean).length);
    const seconds = Math.max(0.6, words / (this.wordsPerSecond * Math.max(0.5, speed)));
    return buildSilenceWav(seconds);
  }
}

export class ElevenLabsEngine implements TtsEngine {
  readonly name = "elevenlabs" as const;
  readonly contentType = "audio/mpeg" as const;
  readonly fileExt = ".mp3" as const;
  readonly model = "eleven_flash_v2_5";
  readonly voiceId: string;
  private readonly apiKey: string;

  constructor(voiceId: string, apiKey: string) {
    if (!apiKey) {
      throw new Error("ELEVENLABS_API_KEY is not set");
    }
    this.voiceId = voiceId;
    this.apiKey = apiKey;
  }

  async synthesise(text: string, speed: number): Promise<Buffer> {
    const boundedSpeed = Math.min(1.2, Math.max(0.7, Number(speed.toFixed(2))));
    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(this.voiceId)}`,
      {
        method: "POST",
        headers: {
          "xi-api-key": this.apiKey,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text,
          model_id: this.model,
          voice_settings: {
            stability: 0.5,
            similarity_boost: 0.75,
            speed: boundedSpeed,
          },
        }),
        signal: AbortSignal.timeout(25_000),
      }
    );

    if (!res.ok) {
      const detail = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`ElevenLabs TTS failed (HTTP ${res.status}): ${detail.slice(0, 200)}`);
    }

    const arrayBuf = await res.arrayBuffer();
    return Buffer.from(arrayBuf);
  }
}

// --------------------------------------------------------------------------
// 4. Content-Addressed Cache + SpeechService Facade
// --------------------------------------------------------------------------

export class SpeechService {
  readonly cacheDir: string;
  readonly engine: TtsEngine;
  readonly voice: string;

  constructor(opts?: { cacheDir?: string; engine?: TtsEngine; voice?: string }) {
    this.cacheDir =
      opts?.cacheDir ?? path.join(os.tmpdir(), "sentinel-tts");
    fs.mkdirSync(this.cacheDir, { recursive: true });

    if (opts?.engine) {
      this.engine = opts.engine;
      this.voice = opts.voice ?? "default";
    } else {
      const cfg = getVoiceRuntimeConfig();
      if (cfg.elevenLabsApiKey) {
        this.engine = new ElevenLabsEngine(
          cfg.elevenLabsVoiceId,
          cfg.elevenLabsApiKey
        );
        this.voice = cfg.elevenLabsVoiceId;
      } else {
        this.engine = new NullEngine();
        this.voice = "default";
      }
    }
  }

  key(text: string, speed: number): string {
    return crypto
      .createHash("sha256")
      .update(`${this.engine.name}|${this.voice}|${speed.toFixed(2)}|${text}`, "utf8")
      .digest("hex")
      .slice(0, 32);
  }

  async render(opts: {
    text: string;
    speed?: number;
    facts?: Record<string, unknown> | null;
  }): Promise<{
    audio: Buffer;
    etag: string;
    contentType: "audio/wav" | "audio/mpeg";
    engine: "null" | "elevenlabs";
    speed: number;
  }> {
    const speed = opts.speed ?? 1.0;
    if (opts.facts !== undefined && opts.facts !== null) {
      assertGrounded(opts.text, opts.facts);
    }

    const etag = this.key(opts.text, speed);
    const targetPath = path.join(this.cacheDir, `${etag}${this.engine.fileExt}`);

    if (fs.existsSync(targetPath)) {
      const cached = fs.readFileSync(targetPath);
      return {
        audio: cached,
        etag,
        contentType: this.engine.contentType,
        engine: this.engine.name,
        speed,
      };
    }

    const audio = await this.engine.synthesise(opts.text, speed);
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.part`;
    fs.writeFileSync(tmpPath, audio);
    fs.renameSync(tmpPath, targetPath);

    return {
      audio,
      etag,
      contentType: this.engine.contentType,
      engine: this.engine.name,
      speed,
    };
  }
}

let activeSpeechService: SpeechService | null = null;

export function getSpeechService(): SpeechService {
  if (!activeSpeechService) {
    activeSpeechService = new SpeechService();
  }
  return activeSpeechService;
}
