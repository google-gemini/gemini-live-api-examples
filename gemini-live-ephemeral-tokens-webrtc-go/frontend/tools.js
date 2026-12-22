// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

const VALID_THEMES = ["slate", "cobalt", "emerald", "amber", "rose"];

/**
 * Executes browser-side async client tools invoked via `function_call`.
 * Matches the declarations minted by the Go backend in session.go.
 */
export async function executeClientTool(name, args = {}, hooks = {}) {
  switch (name) {
    case "get_order_status": {
      const orderId =
        typeof args.order_id === "string" && args.order_id.trim()
          ? args.order_id.trim().toUpperCase()
          : "ORD-1234";

      // Simulate an asynchronous backend API lookup while speech continues.
      await new Promise((resolve) => setTimeout(resolve, 1200));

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
      const theme = VALID_THEMES.includes(requested) ? requested : "cobalt";
      document.documentElement.dataset.theme = theme;
      hooks.onThemeChanged?.(theme);
      return { applied: true, theme };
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
