import { parseGitCommands, type GitInvocation } from "./shell.ts";

export type GitoutMode = "allow" | "no-stage" | "readonly" | "deny";

export function parseMode(raw: string): GitoutMode | undefined {
	switch (raw.trim().toLowerCase()) {
		case "allow": return "allow";
		case "no-stage": case "no-staging": return "no-stage";
		case "readonly": case "read-only": return "readonly";
		case "deny": case "block": return "deny";
	}
}

export function resolveGitoutMode(raw?: string): GitoutMode {
	return raw?.trim() ? parseMode(raw) ?? "deny" : "no-stage";
}

const blockedCommands = new Set(["add", "stage", "reset", "rm", "mv", "update-index", "read-tree", "checkout-index"]);
const commitFlags = new Set(["--all", "--interactive", "--patch", "--only", "--include", "--pathspec-from-file"]);
const commitValues = new Set(["--message", "--file", "--author", "--date", "--template", "--cleanup", "--reuse-message", "--reedit-message", "--fixup", "--squash", "--trailer"]);

// A commit of the existing index is allowed. Do not scan option values (including
// attached messages) for short flags or mistake them for positional paths.
function commitViolation(args: string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") return i + 1 < args.length ? "<path>" : undefined;
		if (!arg.startsWith("-") || arg === "-") return "<path>";
		if (arg.startsWith("--")) {
			const [flag] = arg.split("=", 1);
			if (commitFlags.has(flag)) return flag;
			if (commitValues.has(arg)) i++;
			continue;
		}
		for (let j = 1; j < arg.length; j++) {
			if ("aiop".includes(arg[j])) return `-${arg[j]}`;
			if (arg[j] === "S") break; // optional attached signing key
			if ("mFCct".includes(arg[j])) {
				if (j === arg.length - 1) i++;
				break;
			}
		}
	}
}

function stagingViolation({ subcommand, args }: GitInvocation): string | undefined {
	if (blockedCommands.has(subcommand)) return subcommand;
	const separator = args.indexOf("--");
	const options = separator === -1 ? args : args.slice(0, separator);
	if (subcommand === "stash") return ["list", "show"].includes(args[0]) ? undefined : "stash";
	if (subcommand === "commit") return commitViolation(args);
	if (subcommand === "restore") return options.find(arg => arg === "--staged" || /^-[^-]*S/.test(arg));
	if (subcommand === "checkout" && separator > 0 && options.some(arg => !arg.startsWith("-"))) return "<tree> -- <path>";
	if (subcommand === "apply") return options.find(arg => ["--index", "--cached", "--3way", "-3"].includes(arg));
	// Reading staged changes is fine. Branch, sync and unknown operations are
	// permitted unless they explicitly request index or cached writes.
	if (["diff", "diff-index", "diff-files", "diff-tree", "grep", "ls-files", "show", "log"].includes(subcommand)) return;
	return options.find(arg => arg === "--index" || arg === "--cached");
}

const queries = new Set([
	"status", "diff", "log", "show", "blame", "annotate", "rev-parse", "rev-list", "ls-files", "ls-tree",
	"cat-file", "describe", "shortlog", "name-rev", "merge-base", "for-each-ref", "count-objects", "whatchanged",
	"check-ignore", "check-attr", "check-mailmap", "version", "help", "var", "ls-remote",
]);

// Bare branch/tag names create refs. Only explicit listing or verification
// permits patterns or names after the options.
function refQuery(args: string[], branch: boolean): boolean {
	let patterns = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") return patterns || i === args.length - 1;
		if (!arg.startsWith("-")) {
			if (!patterns) return false;
		} else if (arg === "--list" || (!branch && arg === "--verify")) patterns = true;
		else if (branch && ["--all", "--remotes", "--verbose", "--show-current"].includes(arg)) continue;
		else if (branch ? /^-[arlv]+$/.test(arg) : /^-[lv]+$/.test(arg)) patterns ||= arg.includes("l") || !branch;
		else if (!branch && /^(-n\d*|--n(=\d+)?)$/.test(arg)) continue;
		else if (/^--(sort|format|points-at|contains|no-contains|merged|no-merged)(=|$)/.test(arg)) {
			if (!arg.includes("=") && (arg === "--sort" || arg === "--format" || arg === "--points-at" || !args[i + 1]?.startsWith("-"))) i++;
		} else return false;
	}
	return true;
}

function configQuery(args: string[]): boolean {
	if (args.some(arg => /^(--(unset|unset-all|add|replace-all|rename-section|remove-section|edit)|-e)(=|$)/.test(arg))) return false;
	let query = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--" || !arg.startsWith("-")) break;
		if (["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"].includes(arg)) query = true;
		else if (["--file", "-f", "--blob", "--type", "--default"].includes(arg)) i++;
		else if (!/^--(global|system|local|worktree|show-origin|show-scope|name-only|null|includes|no-includes|(?:file|blob|type|default)=.*)$/.test(arg)) return false;
	}
	return query;
}

function readOnly({ subcommand, args, globalOptions }: GitInvocation): boolean {
	// Command-local configuration can replace pagers, filters and other helpers.
	if (globalOptions.some(arg => /^(-c|--config-env|--exec-path)/.test(arg))) return false;
	if (!subcommand) return globalOptions.some(arg => ["--version", "-v", "--help", "-h"].includes(arg));
	// Even a history query can write a file or run an external diff driver.
	if (args.some(arg => /^--(ext-diff|output|output-file|textconv|upload-pack|exec|filters)(=|$)/.test(arg))) return false;
	if (queries.has(subcommand)) return true;
	const [first, second] = args;
	switch (subcommand) {
		case "branch": case "tag": return refQuery(args, subcommand === "branch");
		case "stash": return first === "list" || first === "show";
		case "remote": {
			const action = first === "-v" || first === "--verbose" ? second : first;
			return action === undefined || action === "show" || action === "get-url";
		}
		case "config": return configQuery(args);
		case "reflog": return !args.some(arg => ["expire", "delete", "drop", "write"].includes(arg)) &&
			(!first || first.startsWith("-") || first === "show" || first === "exists");
		case "symbolic-ref": {
			let refs = 0;
			for (let i = 0; i < args.length; i++) {
				if (args[i] === "-m") i++;
				else if (!args[i].startsWith("-")) refs++;
				else if (!["-q", "--quiet", "--short", "--recurse", "--no-recurse"].includes(args[i])) return false;
			}
			return refs === 1;
		}
		case "worktree": return first === "list";
		case "submodule": return first === undefined || first === "status";
		case "hash-object": return !args.some(arg => /^-[^-]*w|^--write/.test(arg));
		default: return false;
	}
}

function blocked(mode: GitoutMode, matched: string) {
	const rule = mode === "deny" ? "No Git commands allowed."
		: mode === "readonly" ? "Only read-only Git commands are allowed. Use non-Git reads or report back to the parent."
		: "No staging or unstaging. Leave changes unstaged for the parent or user.";
	return { allowed: false, matched, reason: `BLOCKED by gitout (${mode} mode): ${matched}. ${rule} Do not retry or work around this block.` };
}

export function evaluateGitout(command: string, mode: GitoutMode): { allowed: boolean; reason?: string; matched?: string } {
	if (mode === "allow") return { allowed: true };
	const { invocations, unparseable } = parseGitCommands(command);
	for (const invocation of invocations) {
		const name = `git ${invocation.subcommand}`.trim();
		if (mode === "deny") return blocked(mode, name);
		if (mode === "readonly") {
			if (!readOnly(invocation)) return blocked(mode, name);
			continue;
		}
		const violation = stagingViolation(invocation);
		if (violation) return blocked(mode, violation === invocation.subcommand ? name : `${name} ${violation}`);
	}
	if (unparseable && /(?:^|[\s/;&|()`'"<>])git(?=$|[\s;&|()`'"<>])/.test(command)) return blocked(mode, "unparseable Git command");
	return { allowed: true };
}
