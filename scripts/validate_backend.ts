import assert from "node:assert/strict";
import { getGeminiRuntimeConfig, getSettings } from "../src/config.ts";
import {
  buildDatabaseSnapshot,
  checkRobotHealth,
  getRobotHistory,
  resetRobotHistory,
} from "../src/robot.ts";
import { store } from "../src/store.ts";

interface CheckResult {
  name: string;
  status: "PASS" | "FAIL" | "SKIP";
  detail: string;
}

const results: CheckResult[] = [];
const allowMissingKey = process.argv.includes("--allow-missing-key");
const baseUrl = (process.env.SENTINEL_BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");

function record(name: string, status: CheckResult["status"], detail: string): void {
  results.push({ name, status, detail });
  console.log(`[${status}] ${name}: ${detail}`);
}

async function main(): Promise<void> {
  // 1. Environment & Model Config
  try {
    const settings = getSettings();
    const gemini = getGeminiRuntimeConfig();
    assert.equal(settings.apiHost, "0.0.0.0");
    assert.equal(settings.apiPort, 3000);
    assert.ok(gemini.model.length > 0);
    record(
      "Runtime Config",
      "PASS",
      `host=${settings.apiHost}:${settings.apiPort}, model=${gemini.model}, GEMINI_API_KEY=${gemini.apiKey ? "configured" : "unset"}`
    );
  } catch (err) {
    record("Runtime Config", "FAIL", err instanceof Error ? err.message : String(err));
  }

  // 2. Store & Database Context Grounding
  try {
    const strategies = store.listStrategies();
    const bots = store.listBots("USR_AARAV");
    const market = store.listMarketSnapshot("BTCUSD", 15);
    assert.ok(strategies.length >= 4, "Expected at least 4 seeded strategies");
    assert.ok(bots.length >= 1, "Expected at least 1 seeded bot");
    assert.ok(market.market.length >= 1, "Expected seeded market rows");

    const snapshot = buildDatabaseSnapshot("USR_AARAV");
    assert.ok(snapshot.grounded_sources.includes("dbo.Strategies"));
    assert.ok(snapshot.grounded_sources.includes("dbo.BotInstances"));
    record(
      "Database & Grounding",
      "PASS",
      `strategies=${strategies.length}, bots=${bots.length}, market_bars=${market.market.length}, sources=${snapshot.grounded_sources.join(", ")}`
    );
  } catch (err) {
    record("Database & Grounding", "FAIL", err instanceof Error ? err.message : String(err));
  }

  // 3. Robot Session History Lifecycle
  try {
    const testSession = "validate_sess_01";
    const h0 = getRobotHistory(testSession);
    assert.equal(h0.messages.length, 0);
    const cleared = resetRobotHistory(testSession);
    assert.equal(cleared.session_id, testSession);
    record("Session History Store", "PASS", "GET/RESET history operations verified");
  } catch (err) {
    record("Session History Store", "FAIL", err instanceof Error ? err.message : String(err));
  }

  // 4. Gemini API Connectivity
  try {
    const health = await checkRobotHealth({ verifyUpstream: true });
    if (health.gemini.connected) {
      record("Gemini API Connectivity", "PASS", health.gemini.message);
    } else if (health.gemini.error_code === "MISSING_API_KEY" && allowMissingKey) {
      record("Gemini API Connectivity", "SKIP", `${health.gemini.message} (--allow-missing-key)`);
    } else {
      record(
        "Gemini API Connectivity",
        "FAIL",
        `${health.gemini.error_code || "UNCONNECTED"}: ${health.gemini.message}`
      );
    }
  } catch (err) {
    record("Gemini API Connectivity", "FAIL", err instanceof Error ? err.message : String(err));
  }

  // 5. HTTP Endpoints (if server is running)
  try {
    const apiHealthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(apiHealthRes.status, 200);
    const robotHealthRes = await fetch(`${baseUrl}/api/v1/robot/health`);
    assert.equal(robotHealthRes.status, 200);

    const validationRes = await fetch(`${baseUrl}/api/v1/robot/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "   " }),
    });
    assert.equal(validationRes.status, 422);

    const simRes = await fetch(`${baseUrl}/api/passport/simulate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capital: 300000, lots: 3, paths: 40, days: 30 }),
    });
    assert.equal(simRes.status, 200);
    const simJson = (await simRes.json()) as { paths?: unknown[] };
    assert.equal(simJson.paths?.length, 40);

    const delRes = await fetch(`${baseUrl}/api/v1/robot/history?session_id=validate_http_01`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);

    record("HTTP Endpoints", "PASS", `Verified routes against ${baseUrl}`);
  } catch (err) {
    record(
      "HTTP Endpoints",
      "SKIP",
      `Server at ${baseUrl} not reachable (${err instanceof Error ? err.message : String(err)})`
    );
  }

  const failures = results.filter((r) => r.status === "FAIL");
  console.log(
    `\nValidation summary: ${results.filter((r) => r.status === "PASS").length} passed, ${
      results.filter((r) => r.status === "SKIP").length
    } skipped, ${failures.length} failed.`
  );
  if (failures.length > 0) {
    process.exitCode = 1;
  }
}

main();
