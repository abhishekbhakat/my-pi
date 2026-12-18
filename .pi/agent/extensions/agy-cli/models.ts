import type { ModelThinkingLevel, SimpleStreamOptions, Usage } from "@earendil-works/pi-ai";

const CARBON_LEVELS = {
	off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null,
};
const EXTENDED_LEVELS = { ...CARBON_LEVELS, xhigh: "xhigh" };
export const MODEL_LEVELS = new Map<string, Record<ModelThinkingLevel, string | null>>([
	["gemini-4-neon", EXTENDED_LEVELS],
	["gemini-4-carbon", CARBON_LEVELS],
	["gemini-4-hydrogen", EXTENDED_LEVELS],
]);

/**
 * Pi compacts at this window. AGY's models accept about 1M tokens, so a larger replay still goes
 * to AGY, and Pi compacts after the reply.
 */
export const CONTEXT_WINDOW = 262_144;
export const MAX_OUTPUT_TOKENS = 16_384;

export function resolveAgyModel(modelId: string, options?: SimpleStreamOptions) {
	const levels = MODEL_LEVELS.get(modelId);
	if (!levels) throw new Error(`Unknown AGY model: ${modelId}.`);
	const explicit = options?.metadata?.agyEffort;
	if (explicit !== undefined) {
		if (typeof explicit !== "string" || !Object.values(levels).includes(explicit)) {
			throw new Error("Invalid AGY effort override.");
		}
		return `${modelId}-${explicit}`;
	}
	const requested = options?.reasoning ?? "low";
	const effort = levels[requested] ?? (requested === "max" || requested === "xhigh" ? levels.xhigh ?? levels.high : levels.low);
	return `${modelId}-${effort}`;
}

export function addUsage(total: Usage, usage: Usage) {
	// Corrections add generation work, but Pi checks context size using the last reply.
	for (const key of ["input", "cacheRead", "cacheWrite", "totalTokens"] as const) total[key] = usage[key];
	total.output += usage.output;
	if (usage.reasoning !== undefined) total.reasoning = (total.reasoning ?? 0) + usage.reasoning;
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) total.cost[key] += usage.cost[key];
}
