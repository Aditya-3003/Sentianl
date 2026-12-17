import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import { getSettings } from "./src/config.ts";
import { liveRouter } from "./src/live.ts";
import { apiRouter, uiApiRouter, VERSION } from "./src/routes.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.join(__dirname, "FRONTEND");
const PUBLIC_DIR = path.join(__dirname, "public");

function findFrontendHtml(): string | null {
  const indexPath = path.join(FRONTEND_DIR, "index.html");
  if (fs.existsSync(indexPath)) return indexPath;
  if (!fs.existsSync(FRONTEND_DIR)) return null;
  const entries = fs.readdirSync(FRONTEND_DIR).filter((f) => f.endsWith(".html")).sort();
  return entries.length ? path.join(FRONTEND_DIR, entries[0]) : null;
}

const settings = getSettings();
const app = express();

app.use(
  cors({
    origin: settings.corsOrigins.length ? settings.corsOrigins : true,
    methods: ["GET", "POST", "OPTIONS"],
    credentials: false,
  })
);
app.use(express.json());

if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR));
}
if (fs.existsSync(FRONTEND_DIR)) {
  app.use(express.static(FRONTEND_DIR));
}

app.use("/api/live", liveRouter);
app.use("/api", uiApiRouter);
app.use("/api/v1", apiRouter);

const frontendHtml = findFrontendHtml();

if (frontendHtml) {
  app.get("/", (_req: Request, res: Response) => {
    res.sendFile(frontendHtml);
  });

  app.get("/demo", (_req: Request, res: Response) => {
    res.sendFile(frontendHtml);
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method === "GET" && !req.path.startsWith("/api")) {
      return res.sendFile(frontendHtml);
    }
    next();
  });
} else {
  app.get("/", (_req: Request, res: Response) => {
    res.json({
      service: "Sentinel API",
      version: VERSION,
      health: "/api/health",
      demo: null,
    });
  });
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error("Unhandled error:", err);
  res.status(500).json({ detail: "Internal server error." });
});

const port = Number(process.env.PORT || process.env.SENTINEL_API_PORT) || 3000;
app.listen(port, "0.0.0.0", () => {
  console.log(
    `Sentinel API ${VERSION} listening on http://0.0.0.0:${port}`
  );
});
