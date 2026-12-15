/**
 * Google AI Ultra Usage Extension
 *
 * Adds /google-ai-ultra-usage to read the plan quota through Pi's existing
 * google-ai-ultra OAuth credential. Token stays in memory, never logged.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER = "google-ai-ultra";
const QUOTA_URL = "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";

type ModelUsage = { modelId?: unknown; usedPercentage?: unknown };
type QuotaResponse = {
	remainingPercentage?: unknown;
	resetTime?: unknown;
	modelUsages?: unknown;
};

function percent(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function formatReset(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const time = Date.parse(raw);
	if (!Number.isFinite(time)) return undefined;
	return new Date(time).toLocaleString();
}

function formatUsage(data: QuotaResponse): string | undefined {
	if (!percent(data.remainingPercentage)) return undefined;
	const lines = [`Google AI Ultra: ${data.remainingPercentage}% left`];
	const reset = formatReset(data.resetTime);
	if (reset) lines[0] += ` · resets ${reset}`;
	if (Array.isArray(data.modelUsages)) {
		for (const item of data.modelUsages as ModelUsage[]) {
			if (typeof item?.modelId === "string" && percent(item.usedPercentage)) {
				lines.push(`${item.modelId}: ${item.usedPercentage}% used`);
			}
		}
	}
	return lines.join("\n");
}

export default function googleAiUltraUsageExtension(pi: ExtensionAPI) {
	pi.registerCommand("google-ai-ultra-usage", {
		description: "Show Google AI Ultra plan quota usage",
		handler: async (_args, ctx) => {
			const signIn = `Google AI Ultra is not signed in. Run /login ${PROVIDER}.`;
			let resolved;
			try {
				resolved = await ctx.modelRegistry.getProviderAuth(PROVIDER);
			} catch {
				ctx.ui.notify("Could not read the Google AI Ultra credential.", "error");
				return;
			}
			if (!resolved || resolved.source !== "OAuth") {
				ctx.ui.notify(signIn, "warning");
				return;
			}
			const headers = resolved.auth.headers;
			const bearer = headers?.Authorization ?? headers?.authorization;
			if (typeof bearer !== "string" || !bearer.startsWith("Bearer ")) {
				ctx.ui.notify(signIn, "warning");
				return;
			}
			try {
				const response = await fetch(QUOTA_URL, {
					headers: { Authorization: bearer },
					redirect: "error",
					cache: "no-store",
					signal: AbortSignal.timeout(15000),
				});
				if (!response.ok) {
					await response.body?.cancel();
					const hint = response.status === 401 ? ` ${signIn}` : "";
					ctx.ui.notify(`Google AI Ultra usage failed: HTTP ${response.status}.${hint}`, "error");
					return;
				}
				const text = formatUsage((await response.json()) as QuotaResponse);
				if (!text) {
					ctx.ui.notify("Google AI Ultra usage response had no readable quota.", "error");
					return;
				}
				ctx.ui.notify(text, "info");
			} catch {
				ctx.ui.notify("Google AI Ultra usage request failed.", "error");
			}
		},
	});
}
