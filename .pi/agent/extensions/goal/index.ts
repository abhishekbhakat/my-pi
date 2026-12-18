import { Type } from "@sinclair/typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compactToolRenderers } from "#compact-blocks";
import { APPROVAL_THRESHOLD, evaluateGoalReport, formatScores } from "#goal-evaluate";
import {
	createInactiveGoal,
	DEFAULT_INTERVAL_MS,
	DEFAULT_MAX_NUDGES,
	formatDuration,
	GOAL_ENTRY_TYPE,
	isGoalState,
	parseGoalCommand,
	type GoalReportInput,
	type GoalState,
} from "#goal-types";

const TICK_MS = 1_000;

const USAGE = [
	"Usage:",
	"  /goal <task>                         Start goal (check-in every 2m, unlimited)",
	"  /goal --every 3m --max 15 <task>     Custom interval (10s..24h) and optional check-in cap",
	"  /goal --attach [--every 2m] <task>   Arm timer for ongoing work without sending prompt now",
	"  /goal status                         Show current goal and countdown",
	"  /goal stop                           Stop active goal (user-only)",
].join("\n");

const REPORT_SCHEMA = Type.Object({
	summary: Type.String({
		description: "Concise summary of what was completed against the active goal.",
	}),
	evidence: Type.String({
		description: "Concrete observed evidence: files changed, commands run, exit codes, and verified outputs.",
	}),
	checksRun: Type.Optional(
		Type.Array(Type.String(), {
			description: "List of verification checks or tests run and their observed outcomes.",
		}),
	),
	remainingGaps: Type.Optional(
		Type.Array(Type.String(), {
			description: "Any unfinished items, caveats, or unverified parts (omit or pass [] if none).",
		}),
	),
});

function buildStartPrompt(goal: GoalState): string {
	return [
		`[Goal active — check-in every ${formatDuration(goal.intervalMs)}] ${goal.ask}`,
		"",
		"Work until every requirement is complete and verified. You cannot stop the goal timer directly: when everything is genuinely done and verified, call `goal_report` with concrete evidence so the decision model can approve stopping the timer.",
	].join("\n");
}

function buildCheckInPrompt(goal: GoalState): string {
	const budget = goal.maxNudges > 0 ? `${goal.nudgesSent}/${goal.maxNudges}` : `#${goal.nudgesSent}`;
	return [
		`[Goal check-in ${budget}] Review progress against the user's goal and keep working until it is completely done.`,
		"",
		`Goal: ${goal.ask}`,
		"",
		"Inspect what is still missing, broken, or unverified. Complete any remaining work and run real checks. Only when every requirement is verified complete, call `goal_report` with concrete evidence so the decision model can approve stopping the timer.",
	].join("\n");
}

function formatBudget(goal: GoalState): string {
	return goal.maxNudges > 0 ? `${goal.nudgesSent}/${goal.maxNudges}` : `${goal.nudgesSent}`;
}

function restoreGoal(ctx: ExtensionContext, forceInactive = false): GoalState {
	if (forceInactive) return createInactiveGoal();
	let latest = createInactiveGoal();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === GOAL_ENTRY_TYPE && isGoalState(entry.data)) {
			latest = { ...entry.data };
		}
	}
	return latest;
}

export default function goalExtension(pi: ExtensionAPI): void {
	let goal: GoalState = createInactiveGoal();
	let activeCtx: ExtensionContext | undefined;
	let agentRunning = false;
	let nextCheckAt = 0;
	let tickTimer: ReturnType<typeof setInterval> | undefined;

	function persist(state: GoalState): void {
		const sessionId = activeCtx?.sessionManager.getSessionId()?.trim();
		if (sessionId) pi.appendEntry(GOAL_ENTRY_TYPE, state);
	}

	function stopTicker(): void {
		if (tickTimer) {
			clearInterval(tickTimer);
			tickTimer = undefined;
		}
	}

	function updateStatusBar(ctx: ExtensionContext | undefined): void {
		if (!ctx?.hasUI) return;
		if (goal.status !== "active") {
			ctx.ui.setStatus("goal", undefined);
			return;
		}
		const budget = formatBudget(goal);
		if (agentRunning || !ctx.isIdle()) {
			ctx.ui.setStatus("goal", `\x1b[36mgoal: working (${budget})\x1b[0m`);
			return;
		}
		const remaining = Math.max(0, nextCheckAt - Date.now());
		ctx.ui.setStatus("goal", `\x1b[36mgoal: check in ${formatDuration(remaining)} (${budget})\x1b[0m`);
	}

	function ensureTicker(): void {
		if (goal.status !== "active") {
			stopTicker();
			return;
		}
		if (tickTimer) return;
		tickTimer = setInterval(() => {
			onTick();
		}, TICK_MS);
		tickTimer.unref?.();
	}

	function armFromNow(): void {
		nextCheckAt = Date.now() + goal.intervalMs;
		ensureTicker();
		updateStatusBar(activeCtx);
	}

	function onTick(): void {
		const ctx = activeCtx;
		if (!ctx || goal.status !== "active") {
			stopTicker();
			return;
		}
		updateStatusBar(ctx);
		if (agentRunning || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		if (Date.now() < nextCheckAt) return;

		if (goal.maxNudges > 0 && goal.nudgesSent >= goal.maxNudges) {
			goal = { ...goal, status: "exhausted", endedAt: Date.now() };
			persist(goal);
			stopTicker();
			updateStatusBar(ctx);
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Goal reached max check-ins (${goal.maxNudges}) without decider approval. Timer stopped.`,
					"warning",
				);
			}
			return;
		}

		const nextState: GoalState = { ...goal, nudgesSent: goal.nudgesSent + 1 };
		const prompt = buildCheckInPrompt(nextState);
		try {
			pi.sendUserMessage(prompt);
		} catch {
			// Pi can reject message injection during compaction; retry on next tick.
			return;
		}
		goal = nextState;
		nextCheckAt = Date.now() + goal.intervalMs;
		persist(goal);
		updateStatusBar(ctx);
	}

	function formatStatusReport(): string {
		if (goal.status === "inactive") {
			return `No active goal.\n\n${USAGE}`;
		}
		const elapsed = formatDuration((goal.endedAt ?? Date.now()) - goal.startedAt);
		const lines = [
			`Goal status: ${goal.status.toUpperCase()}`,
			`Task: ${goal.ask}`,
			`Check-in interval: ${formatDuration(goal.intervalMs)} | Check-ins sent: ${formatBudget(goal)} | Reports: ${goal.reportsSubmitted} | Elapsed: ${elapsed}`,
		];
		if (goal.status === "active") {
			const nextText =
				agentRunning || !activeCtx?.isIdle()
					? "paused while agent is working"
					: `in ${formatDuration(Math.max(0, nextCheckAt - Date.now()))}`;
			lines.push(`Next check-in: ${nextText}`);
		}
		if (goal.lastVerdict) {
			const v = goal.lastVerdict;
			lines.push(
				`Last decider verdict: ${v.approved ? "APPROVED" : "REJECTED"} — ${formatScores(v.scores)}`,
			);
		}
		return lines.join("\n");
	}

	pi.on("session_start", (event, ctx) => {
		activeCtx = ctx;
		agentRunning = false;
		const isFork = event.reason === "fork";
		goal = restoreGoal(ctx, isFork);
		if (isFork) persist(goal);
		if (goal.status === "active") armFromNow();
		else {
			stopTicker();
			updateStatusBar(ctx);
		}
	});

	pi.on("session_tree", (_event, ctx) => {
		activeCtx = ctx;
		goal = restoreGoal(ctx);
		if (goal.status === "active") armFromNow();
		else {
			stopTicker();
			updateStatusBar(ctx);
		}
	});

	pi.on("agent_start", (_event, ctx) => {
		activeCtx = ctx;
		agentRunning = true;
		updateStatusBar(ctx);
	});

	pi.on("agent_end", (_event, ctx) => {
		activeCtx = ctx;
		agentRunning = false;
		if (goal.status === "active") {
			nextCheckAt = Date.now() + goal.intervalMs;
			ensureTicker();
		}
		updateStatusBar(ctx);
	});

	pi.on("session_shutdown", () => {
		stopTicker();
		activeCtx = undefined;
	});

	pi.registerCommand("goal", {
		description: "Set an autonomous goal watchdog that periodically checks in until the decider approves completion",
		getArgumentCompletions: (prefix) =>
			["status", "stop", "--every 2m", "--max 20", "--attach", "help"]
				.filter((item) => item.startsWith(prefix.toLowerCase()))
				.map((item) => ({ value: item, label: item })),
		handler: async (args, ctx) => {
			activeCtx = ctx;
			const parsed = parseGoalCommand(args);

			if (parsed.kind === "status") {
				ctx.ui.notify(formatStatusReport(), "info");
				return;
			}

			if (parsed.kind === "help") {
				const msg = parsed.error ? `${parsed.error}\n\n${USAGE}` : USAGE;
				ctx.ui.notify(msg, parsed.error ? "warning" : "info");
				return;
			}

			if (parsed.kind === "stop") {
				if (goal.status !== "active") {
					ctx.ui.notify("No active goal to stop.", "info");
					return;
				}
				goal = { ...goal, status: "stopped", endedAt: Date.now() };
				persist(goal);
				stopTicker();
				updateStatusBar(ctx);
				ctx.ui.notify("Goal watchdog stopped.", "info");
				return;
			}

			goal = {
				status: "active",
				ask: parsed.ask,
				intervalMs: parsed.intervalMs || DEFAULT_INTERVAL_MS,
				maxNudges: parsed.maxNudges ?? DEFAULT_MAX_NUDGES,
				startedAt: Date.now(),
				nudgesSent: 0,
				reportsSubmitted: 0,
			};
			persist(goal);
			armFromNow();

			const capLabel = goal.maxNudges > 0 ? `max ${goal.maxNudges}` : "unlimited";
			ctx.ui.notify(
				`Goal started (every ${formatDuration(goal.intervalMs)}, ${capLabel}). Run /goal stop to cancel.`,
				"info",
			);

			if (!parsed.attach) {
				const prompt = buildStartPrompt(goal);
				if (ctx.isIdle()) pi.sendUserMessage(prompt);
				else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
			}
		},
	});

	pi.registerTool({
		name: "goal_report",
		label: "Goal Report",
		...compactToolRenderers("goal_report", { icon: ">" }),
		description:
			"Submit a completion report for the active /goal watchdog. You cannot stop or cancel a goal directly; this tool asks the configured decision model to judge your report against the user's goal and recent observed conversation/tool outputs. Only decider approval stops the timer.",
		promptSnippet: "Submit a completion report with concrete evidence to verify and stop an active /goal watchdog.",
		promptGuidelines: [
			"Call goal_report only after every requirement of the active /goal is complete and verified.",
			"You cannot stop or disable /goal directly; only decider approval via goal_report or user /goal stop ends it.",
		],
		parameters: REPORT_SCHEMA,
		async execute(_toolCallId, params: GoalReportInput, signal, onUpdate, ctx) {
			activeCtx = ctx;
			if (goal.status !== "active") {
				return {
					content: [{ type: "text" as const, text: "No active goal. Nothing to evaluate." }],
					details: { status: goal.status },
				};
			}

			if (!params.summary?.trim() || !params.evidence?.trim()) {
				return {
					content: [
						{
							type: "text" as const,
							text: "Goal report rejected: both `summary` and concrete `evidence` are required. Timer remains active.",
						},
					],
					details: { status: "invalid" },
					isError: true,
				};
			}

			onUpdate?.({
				content: [{ type: "text" as const, text: "Evaluating goal completion with decider..." }],
				details: { status: "evaluating" },
			});

			const evaluation = await evaluateGoalReport(goal.ask, params, ctx, {
				signal,
				sinceStartedAt: goal.startedAt,
			});
			const reportsSubmitted = goal.reportsSubmitted + 1;

			if (evaluation.status === "unavailable") {
				goal = { ...goal, reportsSubmitted };
				persist(goal);
				return {
					content: [
						{
							type: "text" as const,
							text: `Decider unavailable (${evaluation.reason}). Goal stays active (fail-closed) and timer remains armed. Retry goal_report once available, or wait for the user to run /goal stop.`,
						},
					],
					details: { status: "unavailable", reason: evaluation.reason },
					isError: true,
				};
			}

			const verdict = {
				approved: evaluation.status === "approved",
				model: evaluation.model,
				scores: evaluation.scores,
				failedCriteria: evaluation.status === "rejected" ? evaluation.failedCriteria : [],
				evaluatedAt: Date.now(),
			};

			if (evaluation.status === "approved") {
				goal = {
					...goal,
					status: "completed",
					endedAt: Date.now(),
					reportsSubmitted,
					lastVerdict: verdict,
				};
				persist(goal);
				stopTicker();
				updateStatusBar(ctx);
				if (ctx.hasUI) {
					ctx.ui.notify("Goal APPROVED by decider. Watchdog timer stopped.", "info");
				}
				return {
					content: [
						{
							type: "text" as const,
							text: [
								`Goal APPROVED by decider (threshold ${APPROVAL_THRESHOLD.toFixed(2)}).`,
								`Scores: ${formatScores(evaluation.scores)}`,
								"Watchdog timer stopped. Present your concise final summary to the user.",
							].join("\n"),
						},
					],
					details: { status: "approved", model: evaluation.model, scores: evaluation.scores },
				};
			}

			goal = {
				...goal,
				reportsSubmitted,
				lastVerdict: verdict,
			};
			persist(goal);
			updateStatusBar(ctx);
			return {
				content: [
					{
						type: "text" as const,
						text: [
							`Goal NOT approved by decider (threshold ${APPROVAL_THRESHOLD.toFixed(2)}). Timer remains active.`,
							`Failed criteria: ${evaluation.failedCriteria.join(", ")}`,
							`Scores: ${formatScores(evaluation.scores)}`,
							"Keep working to close these gaps and gather concrete observed verification before calling goal_report again.",
						].join("\n"),
					},
				],
				details: {
					status: "rejected",
					model: evaluation.model,
					scores: evaluation.scores,
					failedCriteria: evaluation.failedCriteria,
				},
				isError: true,
			};
		},
	});
}
