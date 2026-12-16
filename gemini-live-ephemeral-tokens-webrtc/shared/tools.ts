export type KnownLiveModelId = "gemini-live-1" | "gemini-live-duplex-1";

export type LiveModelId = KnownLiveModelId | (string & {});

export type ThinkingLevel = "minimal" | "low" | "medium" | "high";

export interface LiveFunctionToolDeclaration {
  type: "function";
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<
      string,
      {
        type: string;
        description: string;
        enum?: string[];
      }
    >;
    required?: string[];
  };
}

export interface GoogleSearchToolDeclaration {
  type: "google_search";
}

export type LiveToolDeclaration =
  | LiveFunctionToolDeclaration
  | GoogleSearchToolDeclaration;

export interface CreateSessionRequest {
  model?: LiveModelId;
  systemInstruction?: string;
  thinkingLevel?: ThinkingLevel;
  voice?: string;
  language?: string;
  enableGoogleSearch?: boolean;
  enableClientTools?: boolean;
}

export interface CreateSessionResponse {
  interactionId: string;
  authToken: string;
  expiresAt?: string;
  model: LiveModelId;
  thinkingLevel: ThinkingLevel;
}

export const SUPPORTED_MODELS: readonly KnownLiveModelId[] = [
  "gemini-live-1",
  "gemini-live-duplex-1",
] as const;

export const ALLOWED_THINKING_LEVELS: Record<
  KnownLiveModelId,
  readonly ThinkingLevel[]
> = {
  "gemini-live-1": ["minimal", "low", "medium", "high"],
  // gemini-live-duplex-1 rejects "minimal" with INVALID_ARGUMENT.
  "gemini-live-duplex-1": ["low", "medium", "high"],
};

export const DEFAULT_THINKING_LEVEL: Record<KnownLiveModelId, ThinkingLevel> = {
  "gemini-live-1": "low",
  "gemini-live-duplex-1": "medium",
};

export function isDuplexModel(model: string): boolean {
  return model.trim().toLowerCase().includes("duplex");
}

export function getAllowedThinkingLevels(
  model: string,
): readonly ThinkingLevel[] {
  return isDuplexModel(model)
    ? ALLOWED_THINKING_LEVELS["gemini-live-duplex-1"]
    : ALLOWED_THINKING_LEVELS["gemini-live-1"];
}

export function getDefaultThinkingLevel(model: string): ThinkingLevel {
  return isDuplexModel(model)
    ? DEFAULT_THINKING_LEVEL["gemini-live-duplex-1"]
    : DEFAULT_THINKING_LEVEL["gemini-live-1"];
}

export const CLIENT_FUNCTION_TOOLS: LiveFunctionToolDeclaration[] = [
  {
    type: "function",
    name: "get_order_status",
    description:
      "Asynchronously looks up a customer order status by order ID (e.g. ORD-1234). Returns shipping status, items, and delivery ETA.",
    parameters: {
      type: "object",
      properties: {
        order_id: {
          type: "string",
          description: "The order identifier, such as 'ORD-1234'.",
        },
      },
      required: ["order_id"],
    },
  },
  {
    type: "function",
    name: "set_stage_theme",
    description:
      "Updates the visual accent color theme of the user's live workspace page.",
    parameters: {
      type: "object",
      properties: {
        theme: {
          type: "string",
          description: "The theme preset to apply to the workspace.",
          enum: ["slate", "cobalt", "emerald", "amber", "rose"],
        },
      },
      required: ["theme"],
    },
  },
  {
    type: "function",
    name: "get_local_time",
    description:
      "Returns the user's current local date, time, and browser time zone.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
];

export function buildSessionTools({
  enableGoogleSearch = true,
  enableClientTools = true,
}: {
  enableGoogleSearch?: boolean;
  enableClientTools?: boolean;
}): LiveToolDeclaration[] {
  const tools: LiveToolDeclaration[] = [];
  if (enableGoogleSearch) {
    tools.push({ type: "google_search" });
  }
  if (enableClientTools) {
    tools.push(...CLIENT_FUNCTION_TOOLS);
  }
  return tools;
}
