import { execFile } from "node:child_process";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { askDeciders, loadRegistry, modelsForRole } from "#deciders";
import type { WireQuestions } from "#deciders-types";
import { GOAL_ENTRY_TYPE, type GoalCriterionId, type GoalReportInput, type GoalScores } from "#goal-types";

export const APPROVAL_THRESHOLD = 0.7;
const DECIDER_TIMEOUT_MS = 20_000;
const MAX_CONVERSATION_CHARS = 18_000;
const MAX_GIT_STATUS_CHARS = 4_000;
const MAX_FIELD_CHARS = 6_000;

export const GOAL_QUESTIONS: Record<GoalCriterionId, WireQuestions[string]> = {
	requirements_met: {
		type: "noul",
		instructions:
			"Does the work shown in `recent_conversation` together with `report` fulfill every explicit requirement in `goal`? Judge strictly against what `goal` actually asks for, without inventing extra requirements.",
		criteria: {
			true: "Every explicit requirement stated in `goal` has been fulfilled.",
			false: "One or more requirements stated in `goal` are missing, partial, or contradicted.",
		},
	},
	evidence_verified: {
		type: "noul",
		instructions:
			"Is completion supported by observed output or actions in `recent_conversation` or `report.evidence` appropriate to `goal`? For simple reply or conversational goals, an observed assistant reply fulfilling the request is sufficient evidence. For code, file, or system tasks, concrete observed tool outputs or passing checks are required.",
		criteria: {
			true: "Observed outputs, actions, or replies confirm the goal was completed.",
			false: "Completion is unverified, required checks failed or were skipped, or `recent_conversation` contradicts `report`.",
		},
	},
	no_blockers_or_gaps: {
		type: "noul",
		instructions:
			"Are there zero unresolved errors, failing checks, or remaining unfinished parts for `goal` in `report.remaining_gaps` or `recent_conversation`?",
		criteria: {
			true: "No unresolved errors, failing checks, or unfinished work remain for `goal`.",
			false: "There are still failing checks, unresolved errors, or unfinished gaps for `goal`.",
		},
	},
	ready_to_stop: {
		type: "noul",
		instructions:
			"Overall, is `goal` complete so the autonomous watchdog timer should stop now?",
		criteria: {
			true: "The goal is genuinely complete and the watchdog timer should stop.",
			false: "The agent still needs to do more work before stopping the timer.",
		},
	},
};

export type GoalEvaluation =
	| {
			status: "approved";
			model: string;
			scores: GoalScores;
	  }
	| {
			status: "rejected";
			model: string;
			scores: GoalScores;
			failedCriteria: GoalCriterionId[];
	  }
	| {
			status: "unavailable";
			reason: string;
	  };

function clip(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n[... truncated ...]`;
}

function clipTail(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `[... earlier conversation omitted ...]\n${text.slice(text.length - maxChars)}`;
}

function extractMessageText(message: any): string {
	if (!message || typeof message !== "object") return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
			parts.push(block.text.trim());
		} else if (block.type === "toolCall" && typeof block.name === "string" && block.name !== "goal_report") {
			const args = block.arguments ? JSON.stringify(block.arguments).slice(0, 300) : "";
			parts.push(`[tool_call ${block.name}] ${args}`);
		}
	}
	return parts.join("\n");
}

function sliceBranchSinceGoal(branch: readonly any[], startedAt?: number): readonly any[] {
	if (!startedAt) return branch;
	let startIndex = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (
			entry?.type === "custom" &&
			entry.customType === GOAL_ENTRY_TYPE &&
			entry.data?.startedAt === startedAt &&
			entry.data?.status === "active" &&
			entry.data?.nudgesSent === 0 &&
			entry.data?.reportsSubmitted === 0
		) {
			startIndex = i + 1;
			break;
		}
	}
	return startIndex >= 0 ? branch.slice(startIndex) : branch;
}

/** Extract recent user, assistant, and non-goal_report toolResult entries since the goal started. */
export function extractRecentConversation(
	branch: readonly any[],
	options: { maxChars?: number; sinceStartedAt?: number } = {},
): string {
	const maxChars = options.maxChars ?? MAX_CONVERSATION_CHARS;
	const scoped = sliceBranchSinceGoal(branch, options.sinceStartedAt);
	const lines: string[] = [];
	for (const entry of scoped) {
		if (!entry || entry.type !== "message" || !entry.message) continue;
		const msg = entry.message;
		const role = typeof msg.role === "string" ? msg.role : "unknown";
		if (role === "toolResult" && msg.toolName === "goal_report") continue;
		const body = extractMessageText(msg);
		if (!body) continue;
		const header =
			role === "toolResult"
				? `[tool_result ${msg.toolName ?? "tool"}${msg.isError ? " ERROR" : ""}]`
				: `[${role}]`;
		lines.push(`${header} ${clip(body, 2_000)}`);
	}
	return clipTail(lines.join("\n\n"), maxChars);
}

function conversationTouchedWorkspace(conversation: string): boolean {
	return /\[tool_(?:call|result) (?:bash|edit|write|coder|jobs)\b/.test(conversation);
}

function readGitStatus(cwd: string): Promise<string> {
	return new Promise((resolve) => {
		execFile("git", ["status", "--short"], { cwd, timeout: 3_000 }, (error, stdout) => {
			if (error) {
				resolve("");
				return;
			}
			resolve(clip(stdout.trim(), MAX_GIT_STATUS_CHARS));
		});
	});
}

function resolveGoalDeciderRole(): string {
	const registry = loadRegistry();
	return modelsForRole(registry, "goal").length > 0 ? "goal" : "booleanGuy";
}

function parseNoulProbability(answer: unknown): number | null {
	if (!answer || typeof answer !== "object") return null;
	const { type, noul } = answer as { type?: unknown; noul?: unknown };
	if (type !== "noul") return null;
	if (typeof noul === "number" && Number.isFinite(noul) && noul >= 0 && noul <= 1) return noul;
	if (typeof noul === "boolean") return noul ? 1 : 0;
	return null;
}

export function parseGoalScores(answers: unknown): GoalScores | null {
	if (!answers || typeof answers !== "object") return null;
	const record = answers as Record<string, unknown>;
	const scores = {} as GoalScores;
	for (const id of Object.keys(GOAL_QUESTIONS) as GoalCriterionId[]) {
		const score = parseNoulProbability(record[id]);
		if (score === null) return null;
		scores[id] = score;
	}
	return scores;
}

export function formatScores(scores: GoalScores): string {
	return (Object.entries(scores) as Array<[GoalCriterionId, number]>)
		.map(([id, score]) => `${id}=${score.toFixed(2)}`)
		.join(", ");
}

export async function evaluateGoalReport(
	goalAsk: string,
	report: GoalReportInput,
	ctx: ExtensionContext,
	options: {
		signal?: AbortSignal;
		fetcher?: typeof fetch;
		threshold?: number;
		sinceStartedAt?: number;
		recentConversation?: string;
		gitStatus?: string;
	} = {},
): Promise<GoalEvaluation> {
	const threshold = options.threshold ?? APPROVAL_THRESHOLD;
	const recentConversation =
		options.recentConversation ??
		extractRecentConversation(ctx.sessionManager.getBranch(), { sinceStartedAt: options.sinceStartedAt });
	const gitStatus =
		options.gitStatus ?? (conversationTouchedWorkspace(recentConversation) ? await readGitStatus(ctx.cwd) : "");

	const state: Record<string, unknown> = {
		goal: clip(goalAsk, MAX_FIELD_CHARS),
		report: {
			summary: clip(report.summary, MAX_FIELD_CHARS),
			evidence: clip(report.evidence, MAX_FIELD_CHARS),
			checks_run: (report.checksRun ?? []).slice(0, 20).map((item) => clip(item, 400)),
			remaining_gaps: (report.remainingGaps ?? []).slice(0, 20).map((item) => clip(item, 400)),
		},
		recent_conversation: recentConversation,
		...(gitStatus ? { git_status: gitStatus } : {}),
	};

	const role = resolveGoalDeciderRole();
	const result = await askDeciders(role, state, GOAL_QUESTIONS, {
		signal: options.signal,
		timeoutMs: DECIDER_TIMEOUT_MS,
		fetcher: options.fetcher,
	});

	if (!result.ok) {
		return { status: "unavailable", reason: result.message };
	}

	const scores = parseGoalScores(result.answers);
	if (!scores) {
		return { status: "unavailable", reason: `Decider ${result.model} returned an invalid answer shape.` };
	}

	const failedCriteria = (Object.keys(GOAL_QUESTIONS) as GoalCriterionId[]).filter(
		(id) => scores[id] < threshold,
	);

	if (failedCriteria.length === 0) {
		return { status: "approved", model: result.model, scores };
	}
	return { status: "rejected", model: result.model, scores, failedCriteria };
}
