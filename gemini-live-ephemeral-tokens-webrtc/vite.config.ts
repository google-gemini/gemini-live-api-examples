import "dotenv/config";
import type { IncomingMessage } from "node:http";
import { defineConfig, type Plugin } from "vite";
import { createLiveSession } from "./server/session.js";
import type { CreateSessionRequest } from "./shared/tools.js";

function readJsonBody(req: IncomingMessage): Promise<CreateSessionRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function liveSessionApiPlugin(): Plugin {
  return {
    name: "gemini-live-session-api",
    configureServer(server) {
      server.middlewares.use("/api/session", async (req, res, next) => {
        if (req.method !== "POST") {
          next();
          return;
        }

        try {
          const body = await readJsonBody(req);
          const session = await createLiveSession(body);
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(session));
        } catch (error) {
          const message =
            error instanceof Error
              ? error.message
              : "Failed to create live session.";
          console.error("POST /api/session error:", error);
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: message }));
        }
      });
    },
  };
}

const apiProxy = process.env.VITE_API_PROXY?.trim();

export default defineConfig({
  plugins: apiProxy ? [] : [liveSessionApiPlugin()],
  server: {
    port: 5173,
    ...(apiProxy
      ? {
          proxy: {
            "/api": {
              target: apiProxy,
              changeOrigin: true,
            },
          },
        }
      : {}),
  },
});
