export const GOAL_ENTRY_TYPE = "goal";
export const DEFAULT_INTERVAL_MS = 2 * 60_000; // 2 minutes
export const MIN_INTERVAL_MS = 10_000; // 10 seconds
export const MAX_INTERVAL_MS = 24 * 60 * 60_000; // 24 hours
export const DEFAULT_MAX_NUDGES = 0; // 0 = unlimited

export type GoalStatus = "inactive" | "active" | "completed" | "stopped" | "exhausted";

export type GoalCriterionId =
	| "requirements_met"
	| "evidence_verified"
	| "no_blockers_or_gaps"
	| "ready_to_stop";

export type GoalScores = Record<GoalCriterionId, number>;

export type GoalVerdictSummary = {
	approved: boolean;
	model: string;
	scores: GoalScores;
	failedCriteria: GoalCriterionId[];
	evaluatedAt: number;
};

export type GoalState = {
	status: GoalStatus;
	ask: string;
	intervalMs: number;
	maxNudges: number;
	startedAt: number;
	endedAt?: number;
	nudgesSent: number;
	reportsSubmitted: number;
	lastVerdict?: GoalVerdictSummary;
};

export type GoalReportInput = {
	summary: string;
	evidence: string;
	checksRun?: string[];
	remainingGaps?: string[];
};

export type ParsedGoalCommand =
	| { kind: "status" }
	| { kind: "stop" }
	| { kind: "help"; error?: string }
	| {
			kind: "start";
			ask: string;
			intervalMs: number;
			maxNudges: number;
			attach: boolean;
	  };

export function createInactiveGoal(): GoalState {
	return {
		status: "inactive",
		ask: "",
		intervalMs: DEFAULT_INTERVAL_MS,
		maxNudges: DEFAULT_MAX_NUDGES,
		startedAt: 0,
		nudgesSent: 0,
		reportsSubmitted: 0,
	};
}

/** Parse duration strings like 30s, 2m, 1.5m, 1h (bare numbers count as minutes). */
export function parseDurationMs(raw: string): number | null {
	const trimmed = raw.trim().toLowerCase();
	const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs)?$/);
	if (!match) return null;
	const amount = Number(match[1]);
	if (!Number.isFinite(amount) || amount <= 0) return null;
	const unit = match[2] ?? "m";
	const factor = unit.startsWith("h") ? 3_600_000 : unit.startsWith("s") ? 1_000 : 60_000;
	const ms = Math.round(amount * factor);
	if (ms < MIN_INTERVAL_MS || ms > MAX_INTERVAL_MS) return null;
	return ms;
}

export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.ceil(ms / 1_000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const remMinutes = minutes % 60;
	return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

export function parseGoalCommand(rawArgs: string): ParsedGoalCommand {
	const trimmed = rawArgs.trim();
	if (!trimmed) return { kind: "status" };

	const lower = trimmed.toLowerCase();
	if (lower === "status") return { kind: "status" };
	if (lower === "stop" || lower === "cancel" || lower === "off") return { kind: "stop" };
	if (lower === "help" || lower === "-h" || lower === "--help") return { kind: "help" };

	let rest = trimmed;
	let intervalMs = DEFAULT_INTERVAL_MS;
	let maxNudges = DEFAULT_MAX_NUDGES;
	let attach = false;

	while (rest.startsWith("--")) {
		const flagMatch = rest.match(/^--([a-z-]+)(?:\s+(.*))?$/s);
		if (!flagMatch) break;
		const flag = flagMatch[1];
		const after = (flagMatch[2] ?? "").trimStart();

		if (flag === "attach") {
			attach = true;
			rest = after;
			continue;
		}
		if (flag === "every" || flag === "interval") {
			const valMatch = after.match(/^(\S+)(?:\s+(.*))?$/s);
			if (!valMatch) return { kind: "help", error: "Missing duration after --every (example: --every 2m)." };
			const parsed = parseDurationMs(valMatch[1]);
			if (parsed === null) {
				return {
					kind: "help",
					error: `Invalid duration "${valMatch[1]}". Use 10s to 24h (examples: 30s, 2m, 1h).`,
				};
			}
			intervalMs = parsed;
			rest = (valMatch[2] ?? "").trimStart();
			continue;
		}
		if (flag === "max") {
			const valMatch = after.match(/^(\S+)(?:\s+(.*))?$/s);
			if (!valMatch) return { kind: "help", error: "Missing count after --max (example: --max 20, or 0 for unlimited)." };
			const count = Number(valMatch[1]);
			if (!Number.isInteger(count) || count < 0 || count > 1000) {
				return { kind: "help", error: `Invalid --max "${valMatch[1]}". Use an integer from 0 (unlimited) to 1000.` };
			}
			maxNudges = count;
			rest = (valMatch[2] ?? "").trimStart();
			continue;
		}
		return { kind: "help", error: `Unknown flag --${flag}.` };
	}

	const ask = rest.trim();
	if (!ask) {
		return { kind: "help", error: "Goal description is required. Example: /goal --every 2m Fix tests and verify build." };
	}

	return { kind: "start", ask, intervalMs, maxNudges, attach };
}

export function isGoalState(value: unknown): value is GoalState {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return (
		typeof candidate.status === "string" &&
		typeof candidate.ask === "string" &&
		typeof candidate.intervalMs === "number" &&
		typeof candidate.maxNudges === "number" &&
		typeof candidate.startedAt === "number" &&
		typeof candidate.nudgesSent === "number" &&
		typeof candidate.reportsSubmitted === "number"
	);
}
