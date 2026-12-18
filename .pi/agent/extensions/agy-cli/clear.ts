import { spawn } from "node:child_process";
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CONVERSATION_ID, inheritedEnv } from "#agy-cli-transport";

/** Entries under ~/.gemini/antigravity-cli that /agy-clear never deletes. The token keeps AGY signed in. */
export const AGY_KEEP: ReadonlySet<string> = new Set(["settings.json", "bin", "mcp", "antigravity-oauth-token"]);
const RUN_MS = 60_000;
const ROW = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\s+[\d.]+\s*[KMGT]?B\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(active|idle)\s/i;

export type RunResult = { code: number | null; stdout: string; stderr: string };
export type Runner = (command: string, args: readonly string[]) => Promise<RunResult>;
export type ClearReport = {
	conversations: number; reclaimed?: string; skippedOpen: number;
	brain: number; logs: number; shared?: number; sharedSkipped?: string;
};

export const runCommand: Runner = (command, args) => new Promise((resolve) => {
	const child = spawn(command, args, { env: inheritedEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	let stdout = "", stderr = "";
	child.stdout.on("data", (chunk) => { if (stdout.length < 1_000_000) stdout += chunk; });
	child.stderr.on("data", (chunk) => { if (stderr.length < 100_000) stderr += chunk; });
	const timer = setTimeout(() => child.kill("SIGKILL"), RUN_MS);
	child.on("error", (error) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: error.message }); });
	child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
});

/**
 * IDs that `agy conversations list --limit 0` reports as active, which means open in another process.
 * A row that starts with an ID but does not parse counts as active, so Pi keeps its data.
 */
export function parseActiveIds(text: string): Set<string> {
	const active = new Set<string>();
	for (const line of text.split("\n")) {
		const id = /^\s*([a-f0-9-]{36})\s/i.exec(line)?.[1];
		if (!id || !CONVERSATION_ID.test(id)) continue;
		const row = ROW.exec(line.trim());
		if (!row || row[2].toLowerCase() === "active") active.add(id.toLowerCase());
	}
	return active;
}

export function parseClearOutput(text: string) {
	const deleted = /Deleted (\d+) conversation\(s\), reclaimed ([\d.]+\s*[KMGT]?B)/.exec(text);
	const matched = /Matched (\d+) conversation\(s\)/.exec(text);
	const skipped = /Skipping (\d+) active conversation/.exec(text);
	return {
		deleted: deleted ? Number(deleted[1]) : 0,
		reclaimed: deleted?.[2],
		matched: matched ? Number(matched[1]) : 0,
		skippedOpen: skipped ? Number(skipped[1]) : 0,
	};
}

function failure(step: string, result: RunResult) {
	const line = `${result.stderr}\n${result.stdout}`.split("\n").map((text) => text.trim()).find(Boolean);
	return new Error(`${step} failed${result.code === null ? "" : ` (exit ${result.code})`}${line ? `: ${line.slice(0, 200)}` : "."}`);
}

async function entries(dir: string) {
	try { return await readdir(dir); } catch { return []; }
}

/**
 * Delete AGY CLI data under `base`, which must resolve to a directory ending in .gemini/antigravity-cli.
 * Phase A always runs: saved conversations (AGY skips ones open in another process), brain folders of
 * conversations that are not open, and log files. Phase B runs only when no agy process is running:
 * every top-level entry except AGY_KEEP. `rm` removes a symlink itself and never follows it.
 */
export async function clearAgyData(run: Runner = runCommand, base = join(homedir(), ".gemini", "antigravity-cli")): Promise<ClearReport> {
	const root = await realpath(base);
	if (!(await lstat(root)).isDirectory() || !root.endsWith(`${sep}.gemini${sep}antigravity-cli`)) {
		throw new Error(`Refusing to clear ${root}: not the AGY CLI data folder.`);
	}
	const list = await run("agy", ["conversations", "list", "--limit", "0"]);
	if (list.code !== 0) throw failure("agy conversations list", list);
	const active = parseActiveIds(list.stdout);
	const clean = await run("agy", ["conversations", "clean", "--older-than", "1s", "--yes"]);
	if (clean.code !== 0) throw failure("agy conversations clean", clean);
	const cleaned = parseClearOutput(clean.stdout);
	const report: ClearReport = { conversations: cleaned.deleted, reclaimed: cleaned.reclaimed, skippedOpen: cleaned.skippedOpen, brain: 0, logs: 0 };
	for (const name of await entries(join(root, "brain"))) {
		if (!CONVERSATION_ID.test(name) || active.has(name.toLowerCase())) continue;
		await rm(join(root, "brain", name), { recursive: true, force: true });
		report.brain += 1;
	}
	for (const name of await entries(join(root, "log"))) {
		const path = join(root, "log", name);
		if ((await lstat(path)).isDirectory()) continue;
		await rm(path, { force: true });
		report.logs += 1;
	}
	const running = await run("pgrep", ["-x", "agy"]);
	const processes = running.code === 0 ? running.stdout.split("\n").filter((line) => line.trim()).length : running.code === 1 ? 0 : -1;
	if (processes !== 0) {
		report.sharedSkipped = processes < 0
			? "could not check for running agy processes"
			: `${processes} agy process${processes === 1 ? "" : "es"} running; close other AGY sessions and run /agy-clear again`;
		return report;
	}
	report.shared = 0;
	for (const name of await entries(root)) {
		if (AGY_KEEP.has(name)) continue;
		await rm(join(root, name), { recursive: true, force: true });
		report.shared += 1;
	}
	return report;
}

export function formatClearReport(report: ClearReport) {
	const parts = [
		`deleted ${report.conversations} conversation${report.conversations === 1 ? "" : "s"}${report.reclaimed ? ` (${report.reclaimed})` : ""}`,
		`${report.brain} brain folder${report.brain === 1 ? "" : "s"}`,
		`${report.logs} log file${report.logs === 1 ? "" : "s"}`,
	];
	const shared = report.shared !== undefined
		? `deleted ${report.shared} other entr${report.shared === 1 ? "y" : "ies"}`
		: `skipped shared AGY data: ${report.sharedSkipped}`;
	const open = report.skippedOpen ? `; skipped ${report.skippedOpen} conversation${report.skippedOpen === 1 ? "" : "s"} open in another process` : "";
	return `AGY: ${parts.join(", ")}; ${shared}${open}.`;
}

const CONFIRM = [
	`Delete everything under ~/.gemini/antigravity-cli except ${[...AGY_KEEP].join(", ")}.`,
	"Saved conversations, their brain folders, and logs go now. AGY skips conversations open in another process.",
	"History, knowledge, cache, the summaries database, and other shared data go only when no other agy process is running.",
	"Other Pi sessions using agy-cli start a fresh AGY chat and replay their history from Pi's transcript.",
].join("\n\n");

export function registerClearCommand(pi: ExtensionAPI, deps: {
	busy(): boolean;
	closeChats(): Promise<void>;
	clear(): Promise<ClearReport>;
}) {
	pi.registerCommand("agy-clear", {
		description: "Delete all AGY CLI data except settings, bin, mcp, and the login token",
		handler: async (_args, ctx) => {
			if (!ctx.isIdle() || deps.busy()) {
				ctx.ui.notify("AGY: wait for the current turn to finish, then run /agy-clear.", "warning");
				return;
			}
			if (!ctx.hasUI) {
				ctx.ui.notify("AGY: /agy-clear needs an interactive confirmation.", "warning");
				return;
			}
			if (!await ctx.ui.confirm("Delete AGY data?", CONFIRM)) return;
			await deps.closeChats();
			try {
				ctx.ui.notify(formatClearReport(await deps.clear()), "info");
			} catch (error) {
				ctx.ui.notify(`AGY: /agy-clear stopped. ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
