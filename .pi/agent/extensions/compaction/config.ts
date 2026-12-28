import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export type CompactionSummaryConfig = {
	model?: string;
	reasoningEffort?: ThinkingLevel;
};

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function parseCompactionModelRef(ref: string): { provider: string; modelId: string } | undefined {
	const trimmed = ref.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) return undefined;
	return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
}

export function loadCompactionSummaryConfig(
	path = fileURLToPath(new URL("../../compaction.json", import.meta.url)),
): CompactionSummaryConfig {
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const config: CompactionSummaryConfig = {};
		if (typeof raw.model === "string" && parseCompactionModelRef(raw.model)) config.model = raw.model.trim();
		if (typeof raw.reasoningEffort === "string" && THINKING_LEVELS.has(raw.reasoningEffort)) {
			config.reasoningEffort = raw.reasoningEffort as ThinkingLevel;
		}
		return config;
	} catch {
		return {};
	}
}
