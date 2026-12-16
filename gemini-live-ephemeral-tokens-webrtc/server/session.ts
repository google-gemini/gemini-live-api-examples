import { GoogleGenAI } from "@google/genai";
import {
  buildSessionTools,
  getAllowedThinkingLevels,
  getDefaultThinkingLevel,
  isDuplexModel,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type LiveModelId,
  type ThinkingLevel,
} from "../shared/tools.js";

const DEFAULT_SYSTEM_INSTRUCTION =
  "You are a helpful, concise voice partner. Keep spoken responses natural and direct.";
const DEFAULT_VOICE = "Fola";

function normalizeModel(model?: string): LiveModelId {
  const trimmed = model?.trim();
  if (trimmed) {
    return trimmed;
  }
  return process.env.MODEL?.trim() || "gemini-live-1";
}

function normalizeThinkingLevel(
  model: LiveModelId,
  requested?: string,
): ThinkingLevel {
  const allowed = getAllowedThinkingLevels(model);
  if (requested && (allowed as readonly string[]).includes(requested)) {
    return requested as ThinkingLevel;
  }
  return getDefaultThinkingLevel(model);
}

export async function createLiveSession(
  params: CreateSessionRequest = {},
): Promise<CreateSessionResponse> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY is not configured on the server. Add it to your .env file or shell environment.",
    );
  }

  const model = normalizeModel(params.model);
  const thinkingLevel = normalizeThinkingLevel(model, params.thinkingLevel);
  const systemInstruction =
    params.systemInstruction?.trim() || DEFAULT_SYSTEM_INSTRUCTION;
  const language = params.language?.trim() || "en-US";
  const requestedVoice = params.voice?.trim();
  const voice =
    !requestedVoice || requestedVoice === "default"
      ? DEFAULT_VOICE
      : requestedVoice;

  const tools = buildSessionTools({
    enableGoogleSearch: params.enableGoogleSearch ?? true,
    enableClientTools: params.enableClientTools ?? true,
  });

  // All Live Interactions calls require v1beta on both the client and method params.
  const serverAi = new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
  });

  // speech_config MUST be an array of objects when provided.
  // On Duplex 1, omitting speech_config uses the default voice Fola;
  // on gemini-live-1 and other models, explicitly pass Fola by default.
  const speechConfig =
    isDuplexModel(model) && voice === DEFAULT_VOICE
      ? undefined
      : [{ voice, language }];

  const interaction = await serverAi.interactions.create({
    model,
    store: false,
    system_instruction: systemInstruction,
    ...(tools.length > 0 ? { tools } : {}),
    generation_config: {
      thinking_level: thinkingLevel,
      ...(speechConfig ? { speech_config: speechConfig } : {}),
    },
    api_version: "v1beta",
  });

  if (!interaction.id) {
    throw new Error("Live interaction creation did not return an interaction ID.");
  }

  const tokenResponse = await serverAi.interactions.authTokens.create(
    interaction.id,
    { api_version: "v1beta" },
  );

  if (!tokenResponse.auth_token) {
    throw new Error("Failed to mint an interaction-scoped ephemeral auth token.");
  }

  // Return only the interaction ID and short-lived ephemeral token to the browser.
  return {
    interactionId: interaction.id,
    authToken: tokenResponse.auth_token,
    expiresAt: tokenResponse.expires_at,
    model,
    thinkingLevel,
  };
}
