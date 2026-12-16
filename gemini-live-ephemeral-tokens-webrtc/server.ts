import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLiveSession } from "./server/session.js";
import type { CreateSessionRequest } from "./shared/tools.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, "dist");
const port = Number(process.env.PORT || 3000);

const app = express();
app.use(express.json({ limit: "32kb" }));

app.post("/api/session", async (req, res) => {
  try {
    const body = (req.body ?? {}) as CreateSessionRequest;
    const session = await createLiveSession(body);
    res.json(session);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to create live session.";
    console.error("POST /api/session error:", error);
    res.status(500).json({ error: message });
  }
});

app.use(express.static(distDir));
// Express 5 (path-to-regexp v8) requires a named wildcard; bare "*" throws a PathError.
app.get("/{*splat}", (_req, res) => {
  res.sendFile(path.join(distDir, "index.html"));
});

app.listen(port, () => {
  console.log(`Gemini Live Interactions (WebRTC) server listening at http://localhost:${port}`);
});
