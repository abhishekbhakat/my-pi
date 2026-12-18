import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function envPositiveInt(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export const MAX_BASH_OUTPUT_CHARS = envPositiveInt("PI_BASH_MAX_OUTPUT_CHARS", 12_000);
const OUTPUT_DIR = join(tmpdir(), "pi-bash-output");

const PATH_ALIASES: Record<string, string> = {
	file_path: "path",
	filePath: "path",
	filename: "path",
	file: "path",
	absolute_path: "path",
};

const DIR_PATH_ALIASES: Record<string, string> = {
	...PATH_ALIASES,
	dir: "path",
	directory: "path",
};

const BASH_ALIASES: Record<string, string> = {
	cmd: "command",
	script: "command",
	timeout_seconds: "timeout",
	timeoutSeconds: "timeout",
	timeout_sec: "timeout",
};

const READ_ALIASES: Record<string, string> = {
	...PATH_ALIASES,
	start_line: "offset",
	line: "offset",
	lines: "limit",
	max_lines: "limit",
};

const WRITE_ALIASES: Record<string, string> = {
	...PATH_ALIASES,
	contents: "content",
	text: "content",
	data: "content",
};

const EDIT_ITEM_ALIASES: Record<string, string> = {
	old_string: "oldText",
	new_string: "newText",
	old_str: "oldText",
	new_str: "newText",
	old: "oldText",
	new: "newText",
};

let savedFileCounter = 0;

function aliasObject(args: unknown, map: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

/** Normalize common cross-model parameter aliases before Pi validates tool arguments. */
export function prepareToolArguments(
	name: string,
	args: unknown,
	basePrepare?: (input: unknown) => unknown,
): unknown {
	let out = args;
	if (name === "bash") {
		out = aliasObject(out, BASH_ALIASES);
		if (out && typeof out === "object" && !Array.isArray(out)) {
			const record = out as Record<string, unknown>;
			if (typeof record.timeout === "string" && /^\d+(\.\d+)?$/.test(record.timeout)) {
				record.timeout = Number(record.timeout);
			}
		}
		return basePrepare ? basePrepare(out) : out;
	}

	if (name === "read") {
		out = aliasObject(out, READ_ALIASES);
		return basePrepare ? basePrepare(out) : out;
	}

	if (name === "write") {
		out = aliasObject(out, WRITE_ALIASES);
		return basePrepare ? basePrepare(out) : out;
	}

	if (name === "edit") {
		out = aliasObject(out, PATH_ALIASES);
		out = aliasObject(out, EDIT_ITEM_ALIASES);
		if (out && typeof out === "object" && !Array.isArray(out)) {
			const record = out as Record<string, unknown>;
			if (Array.isArray(record.edits)) {
				record.edits = record.edits.map((item) => aliasObject(item, EDIT_ITEM_ALIASES));
			} else if (record.edits && typeof record.edits === "object") {
				record.edits = aliasObject(record.edits, EDIT_ITEM_ALIASES);
			}
		}
		out = basePrepare ? basePrepare(out) : out;
		if (out && typeof out === "object" && !Array.isArray(out)) {
			const record = out as Record<string, unknown>;
			if (Array.isArray(record.edits)) {
				record.edits = record.edits.map((item) => aliasObject(item, EDIT_ITEM_ALIASES));
			}
		}
		return out;
	}

	if (name === "grep" || name === "find" || name === "ls") {
		out = aliasObject(out, DIR_PATH_ALIASES);
		return basePrepare ? basePrepare(out) : out;
	}

	return basePrepare ? basePrepare(out) : out;
}

/** Collapse carriage-return progress bars to the final visible text on each line. */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			if (!line.includes("\r")) return line;
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) {
				if (parts[i] !== "") return parts[i];
			}
			return "";
		})
		.join("\n");
}

function countLines(text: string): number {
	if (text === "") return 0;
	return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function saveFullOutput(text: string): string | undefined {
	try {
		mkdirSync(OUTPUT_DIR, { recursive: true });
		const filePath = join(OUTPUT_DIR, `run-${process.pid}-${++savedFileCounter}.log`);
		writeFileSync(filePath, text, "utf8");
		return filePath;
	} catch {
		return undefined;
	}
}

/** Keep 1/3 head and 2/3 tail on line boundaries, with a middle marker and file search hints. */
export function truncateMiddle(
	text: string,
	limit: number,
	fullPath?: string,
	totalLinesOverride?: number,
): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;

	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget;
	else headEnd += 1;

	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) {
		tailStart = text.length - tailBudget;
	} else {
		tailStart += 1;
	}

	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const headLines = countLines(head);
	const tailLines = countLines(tail);
	const totalLines = totalLinesOverride ?? countLines(text);
	const firstOmitted = headLines + (head.endsWith("\n") || head === "" ? 1 : 0);
	const lastOmitted = Math.max(
		firstOmitted,
		totalLines - tailLines + (tail.startsWith("\n") || text[tailStart - 1] === "\n" ? 0 : 1),
	);
	const omittedChars = tailStart - headEnd;
	const where = fullPath
		? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const leadNewline = head.endsWith("\n") ? "" : "\n";
	const marker = `${leadNewline}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${lastOmitted} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

/** Collapse progress bars and apply 1/3 head + 2/3 tail truncation on bash results. */
export function shapeBashResult(result: any): any {
	if (!result || typeof result !== "object") return result;

	const structured = result.structuredContent;
	if (structured && typeof structured.output === "string") {
		const cleaned = collapseCarriageReturns(structured.output);
		let fullPath: string | undefined = result.details?.fullOutputPath;
		let body = cleaned;
		if (cleaned.length > MAX_BASH_OUTPUT_CHARS) {
			if (!fullPath) fullPath = saveFullOutput(cleaned);
			const totalLinesOverride =
				structured.truncated && typeof result.details?.truncation?.totalLines === "number"
					? result.details.truncation.totalLines
					: undefined;
			body = truncateMiddle(cleaned, MAX_BASH_OUTPUT_CHARS, fullPath, totalLinesOverride).text;
		}
		const trimmed = body.trim() === "" ? "(no output)" : body.replace(/\n+$/, "");
		const exitCode = typeof structured.exit_code === "number" ? structured.exit_code : 0;
		const finalText = exitCode !== 0 ? `${trimmed}\n\nCommand exited with code ${exitCode}` : trimmed;
		return {
			...result,
			content: [{ type: "text", text: finalText }],
			details: fullPath ? { ...(result.details ?? {}), fullOutputPath: fullPath } : result.details,
		};
	}

	if (!Array.isArray(result.content)) return result;
	let fullPath: string | undefined = result.details?.fullOutputPath;
	let changed = false;
	const content = result.content.map((block: any) => {
		if (block?.type !== "text" || typeof block.text !== "string") return block;
		const cleaned = collapseCarriageReturns(block.text);
		let nextText = cleaned;
		if (cleaned.length > MAX_BASH_OUTPUT_CHARS) {
			if (!fullPath) fullPath = saveFullOutput(cleaned);
			nextText = truncateMiddle(cleaned, MAX_BASH_OUTPUT_CHARS, fullPath).text;
		}
		if (nextText === block.text) return block;
		changed = true;
		return { ...block, text: nextText };
	});
	if (!changed) return result;
	return {
		...result,
		content,
		details: fullPath ? { ...(result.details ?? {}), fullOutputPath: fullPath } : result.details,
	};
}

/** Shape thrown bash error messages (timeout/abort) so progress bars and long logs stay compact. */
export function shapeBashError(error: unknown): unknown {
	if (!(error instanceof Error) || !error.message) return error;
	const cleaned = collapseCarriageReturns(error.message);
	let nextMessage = cleaned;
	if (cleaned.length > MAX_BASH_OUTPUT_CHARS) {
		const fullPath = saveFullOutput(cleaned);
		nextMessage = truncateMiddle(cleaned, MAX_BASH_OUTPUT_CHARS, fullPath).text;
	}
	if (nextMessage === error.message) return error;
	return new Error(nextMessage);
}

/** Label image read results with the requested file path so multi-image turns stay unambiguous. */
export function shapeReadResult(result: any, params: Record<string, unknown>): any {
	const path = typeof params?.path === "string" ? params.path : "";
	if (!path || !result || typeof result !== "object" || !Array.isArray(result.content)) return result;
	let changed = false;
	const content = result.content.map((block: any) => {
		if (block?.type === "text" && typeof block.text === "string" && block.text.startsWith("Read image file [")) {
			changed = true;
			return { ...block, text: block.text.replace(/^Read image file \[/, `Image ${path} [`) };
		}
		return block;
	});
	if (!changed) return result;
	const structured = result.structuredContent;
	const nextStructured =
		structured &&
		typeof structured === "object" &&
		structured.type === "image" &&
		typeof structured.note === "string" &&
		structured.note.startsWith("Read image file [")
			? { ...structured, note: structured.note.replace(/^Read image file \[/, `Image ${path} [`) }
			: structured;
	return {
		...result,
		content,
		...(structured !== undefined ? { structuredContent: nextStructured } : {}),
	};
}
