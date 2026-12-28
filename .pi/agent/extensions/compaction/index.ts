/**
 * Local compaction summary. Prompts, serialize, split-turn merge, file tags
 * live in this folder. Core still chooses the cut (prepareCompaction).
 *
 * Returning a result sets fromHook. Next core compact skips inheriting file
 * lists from this entry.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { compactLocal } from "./compact.ts";
import { loadCompactionSummaryConfig, parseCompactionModelRef } from "./config.ts";

export default function (pi: ExtensionAPI) {
	pi.on("session_before_compact", async (event, ctx) => {
		const currentModel = ctx.model;
		if (!currentModel) return;

		const config = loadCompactionSummaryConfig();
		let model = currentModel;
		let thinkingLevel = ctx.thinkingLevel;
		if (config.model) {
			const parsed = parseCompactionModelRef(config.model);
			const configuredModel = parsed ? ctx.modelRegistry.find(parsed.provider, parsed.modelId) : undefined;
			if (configuredModel) {
				model = configuredModel;
				thinkingLevel = config.reasoningEffort ?? ctx.thinkingLevel;
			} else {
				ctx.ui.notify(`Compaction summary model ${config.model} is unavailable; using the current model`, "warning");
			}
		}

		let auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok && model !== currentModel) {
			ctx.ui.notify(`Compaction summary model ${config.model} has no auth; using the current model`, "warning");
			model = currentModel;
			thinkingLevel = ctx.thinkingLevel;
			auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		}
		if (!auth.ok) return;

		try {
			const result = await compactLocal(
				event.preparation,
				model,
				auth.apiKey,
				auth.headers,
				event.customInstructions,
				event.signal,
				thinkingLevel,
				undefined,
				auth.env,
				undefined,
				undefined,
				undefined,
				(message) => ctx.ui.setStatus(message),
			);
			return { compaction: result };
		} catch {
			ctx.ui.setStatus(undefined);
			return;
		}
	});
}
