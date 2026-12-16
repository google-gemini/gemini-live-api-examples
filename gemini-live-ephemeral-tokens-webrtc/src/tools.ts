export type StageTheme = "slate" | "cobalt" | "emerald" | "amber" | "rose";

const VALID_THEMES: readonly StageTheme[] = [
  "slate",
  "cobalt",
  "emerald",
  "amber",
  "rose",
] as const;

export interface ToolExecutionHooks {
  onThemeChanged?: (theme: StageTheme) => void;
}

/**
 * Executes browser-side async client tools invoked via `function_call`.
 * Tools are kept concise and fast (< 15s) to align with Gemini Live Duplex 1
 * and Gemini Live 1 non-blocking tool execution guidelines.
 */
export async function executeClientTool(
  name: string,
  args: Record<string, unknown>,
  hooks: ToolExecutionHooks = {},
): Promise<Record<string, unknown>> {
  switch (name) {
    case "get_order_status": {
      const orderId =
        typeof args.order_id === "string" && args.order_id.trim()
          ? args.order_id.trim().toUpperCase()
          : "ORD-1234";

      // Simulate an asynchronous backend API call (~1.5s) while speech continues.
      await new Promise<void>((resolve) => setTimeout(resolve, 1500));

      return {
        order_id: orderId,
        status: "in_transit",
        carrier: "Express Parcel",
        estimated_delivery: "Tomorrow by 5:00 PM",
        items: [
          { name: "Studio Condenser Mic", quantity: 1, unit_price_usd: 129.0 },
          { name: "USB-C Audio Interface", quantity: 1, unit_price_usd: 89.0 },
        ],
        total_usd: 218.0,
      };
    }

    case "set_stage_theme": {
      const requested =
        typeof args.theme === "string" ? args.theme.toLowerCase() : "";
      const theme: StageTheme = (VALID_THEMES as readonly string[]).includes(
        requested,
      )
        ? (requested as StageTheme)
        : "cobalt";

      document.documentElement.dataset.theme = theme;
      hooks.onThemeChanged?.(theme);

      return {
        applied: true,
        theme,
      };
    }

    case "get_local_time": {
      const now = new Date();
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      return {
        local_time: now.toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        }),
        local_date: now.toLocaleDateString([], {
          weekday: "long",
          year: "numeric",
          month: "long",
          day: "numeric",
        }),
        time_zone: timeZone,
        iso: now.toISOString(),
      };
    }

    default:
      throw new Error(`Unknown client tool: "${name}"`);
  }
}
