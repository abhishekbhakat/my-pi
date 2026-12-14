import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export const LEVELS = ["L1", "L2", "L3"] as const;
export type ClarityLevel = typeof LEVELS[number];
export const DEFAULT_LEVEL = "L1";
export const LEVEL_META = {
	L1: "No jargon + simple summary (default)",
	L2: "No jargon, usual format",
	L3: "Usual replies, unchanged",
};
type Config = { level: ClarityLevel; updatedAt: number };
const USAGE = "Usage: /clarity [L1|L2|L3|status]";

export function normalizeLevel(input: unknown): ClarityLevel | undefined {
	if (typeof input !== "string") return undefined;
	const value = input.trim().toUpperCase();
	return LEVELS.find(level => level === value || level.slice(1) === value);
}

const PLAIN = `Apply only to user-facing chat. Files, code, comments, commits and docs keep project voice. Respect exact output formats.
Keep self rules (Caveman, ADHD layout, pills, Anti-Slop). Clarity takes precedence on jargon. Replace expert labels with what the code actually does, step by step, and why that matters to the user.
Watch for race condition, TOCTOU, stale closure, hydration mismatch, idempotent, mutex, single-flight, backpressure, memoization, hoisting, short-circuit and fan-out.
Keep code, file paths, commands, flags, identifiers, numbers and literal error strings exact. If a term is needed to match code, config, docs or an error, explain the behavior first and put the term in parentheses on first use.
Examples, before and after:
- Stale closure: Timer still reads the old name after you edit it.
- Idempotent retry: Sending the same order twice creates only one order.
- Backpressure: Reader falls behind, so sender pauses until it catches up.`;

const SUMMARY = `Override self's Caveman-only and no-recap rules for **Summary:**. End every substantive reply with **Summary:** immediately before **Next:** if present, otherwise last. Omit only for trivial 1-2 line replies with no technical explanation or change. Never append prose to exact-format output.
Use 2 to 4 short, full sentences a school student with no project knowledge can understand. Explain the problem or goal, what changed or was found, and how that addresses the problem or what still needs work. Preserve uncertainty. No jargon, acronyms or fragments. Be direct and respectful. Use everyday comparisons only when helpful.
Example:
**Fix:** Ignore search results from older requests in search.ts.
**Summary:** You sometimes saw results for an earlier search. The app now checks which search came last. Only results for your latest search appear.`;

export function buildClarityPrompt(level: ClarityLevel): string | undefined {
	if (level === "L3") return undefined;
	return level === "L1"
		? `Clarity level L1: no jargon + school-student summary\n${PLAIN}\n${SUMMARY}`
		: `Clarity level L2: no jargon\n${PLAIN}`;
}

export function configPath(): string {
	return join(getAgentDir(), "clarity.json");
}

export function readConfig(path = configPath()): Config {
	try {
		const data = JSON.parse(readFileSync(path, "utf8"));
		const level = normalizeLevel(data?.level);
		if (!level) throw new Error("unknown level");
		return { level, updatedAt: Number.isFinite(data.updatedAt) ? data.updatedAt : 0 };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`Warning: invalid ${path}; using L1.`, error);
		return { level: DEFAULT_LEVEL, updatedAt: 0 };
	}
}

export function writeConfig(config: Config, path = configPath()): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.tmp.${process.pid}.${Date.now()}`;
	try {
		writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`);
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

export function resolveLevel(): ClarityLevel {
	return normalizeLevel(process.env.PI_CLARITY_LEVEL) ?? readConfig().level;
}

function refresh(ctx: ExtensionContext) {
	const level = resolveLevel();
	if (ctx.hasUI) ctx.ui.setStatus("clarity", level === "L3" ? "\x1b[2mclarity: L3\x1b[22m" : `clarity: ${level}`);
	return level;
}

export default function clarityExtension(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => { refresh(ctx); });
	pi.on("before_agent_start", (event, ctx) => {
		const sections = (event.systemPromptOptions.sections ??= {});
		if (process.env.PI_CAPABILITY_CHILD === "1") {
			delete sections.clarity;
			return;
		}
		const prompt = buildClarityPrompt(refresh(ctx));
		if (prompt) sections.clarity = prompt;
		else delete sections.clarity;
	});

	pi.registerCommand("clarity", {
		description: "Control reply clarity level (L1: student summary, L2: no jargon, L3: usual)",
		getArgumentCompletions: prefix => [...LEVELS, "status", "help"]
			.filter(item => item.toLowerCase().startsWith(prefix.trimStart().toLowerCase()))
			.map(value => ({ value, label: value })),
		handler: async (args, ctx) => {
			const active = refresh(ctx);
			const override = normalizeLevel(process.env.PI_CLARITY_LEVEL);
			const note = override ? ` (PI_CLARITY_LEVEL=${override} overrides saved level)` : "";
			const options = LEVELS.map(level => `${level}: ${LEVEL_META[level]}${level === active ? " [active]" : ""}`);
			const action = args.trim().toLowerCase();
			let level = normalizeLevel(action);
			if (!action && ctx.mode === "tui" && ctx.hasUI) {
				const choice = await ctx.ui.select("Clarity level", options);
				if (!choice) return;
				level = LEVELS[options.indexOf(choice)];
			} else if (["", "status", "help", "?"].includes(action)) {
				ctx.ui.notify([`Active: ${active}${note}`, ...options, configPath(), USAGE].join("\n"), "info");
				return;
			}
			if (!level) return ctx.ui.notify(USAGE, "warning");
			try {
				writeConfig({ level, updatedAt: Date.now() });
			} catch (error) {
				ctx.ui.notify(`Could not save clarity level: ${error}`, "error");
				return;
			}
			ctx.ui.notify(`Saved ${level}. Active: ${refresh(ctx)}${note}`, "info");
		},
	});
}
