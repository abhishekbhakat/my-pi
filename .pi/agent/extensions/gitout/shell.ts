import { basename } from "node:path";
import { split } from "shlex";

export interface GitInvocation {
	subcommand: string;
	args: string[];
	globalOptions: string[];
}

// Options that consume the following word. Attached values need no extra skip.
const wrapperOptions = new Map([
	["sudo", "-u -g -h -C -p -U -r -t -D --user --group --host --chdir"],
	["env", "-u -C --unset --chdir"], ["command", ""], ["exec", "-a"],
	["time", "-f -o --format --output"], ["nice", "-n --adjustment"], ["nohup", ""],
	["timeout", "-k -s --kill-after --signal"], ["stdbuf", "-i -o -e --input --output --error"],
	["ionice", "-c -n -p -P -u --class --classdata --pid --pgid --uid"],
	["xargs", "-n -P -I -L -s -d -a -E --max-args --max-procs --replace --max-lines --max-chars --delimiter --arg-file --eof"],
	["rtk", ""], ["proxy", ""], ["!", ""], ["if", ""], ["then", ""], ["else", ""], ["while", ""], ["do", ""], ["{", ""],
]);
const gitOptions = "-C -c --git-dir --work-tree --namespace --config-env --super-prefix --attr-source";
const shells = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

function skipOptions(words: string[], start: number, options: string): number {
	const paired = options.split(" ");
	let i = start;
	while (words[i]?.startsWith("-")) {
		const flag = words[i++];
		if (flag === "--") break;
		if (paired.includes(flag)) i++;
	}
	return i;
}

function inspect(words: string[], found: GitInvocation[], nested: (source: string) => void) {
	let i = 0;
	while (i < words.length) {
		const word = words[i++];
		if (/^[A-Za-z_]\w*=/.test(word)) continue;
		const name = basename(word);
		if (name === "git") {
			const start = i;
			i = skipOptions(words, i, gitOptions);
			found.push({ subcommand: words[i] ?? "", args: words.slice(i + 1), globalOptions: words.slice(start, i) });
			return;
		}
		if (shells.has(name)) {
			while (words[i]?.startsWith("-")) {
				if (/^-[a-zA-Z]*c/.test(words[i++])) {
					nested(words[i] ?? "");
					return;
				}
			}
			return;
		}
		const options = wrapperOptions.get(name);
		if (options === undefined) return;
		i = skipOptions(words, i, options);
		if (name === "timeout") i++; // duration
	}
}

// shlex splits words, but leaves attached operators intact and discards newlines.
// Scan boundaries first, preserving quotes for shlex and inspecting substitutions
// in their own quote context. Never expand variables or execute shell code.
export function parseGitCommands(raw: string) {
	const invocations: GitInvocation[] = [];
	let unparseable = false;
	function scan(source: string, depth: number, start = 0, end = ""): number {
		if (depth > 6) throw new Error("Shell nesting limit");
		let quote = "";
		let part = "";
		function flush() {
			if (part.trim()) inspect(split(part), invocations, payload => scan(payload, depth + 1));
			part = "";
		}
		for (let i = start; i < source.length; i++) {
			const c = source[i];
			if (c === "\\" && quote !== "'") {
				if (source[i + 1] !== "\n") part += source.slice(i, i + 2);
				i++;
			} else if (!quote && c === end) {
				flush();
				return i;
			} else if (c === "'" || c === '"') {
				if (!quote) quote = c;
				else if (quote === c) quote = "";
				part += c;
			} else if (quote !== "'" && (c === "`" || source.startsWith("$(", i))) {
				i = c === "`" ? scan(source, depth + 1, i + 1, "`") : scan(source, depth + 1, i + 2, ")");
				part += "SUBSTITUTION";
			} else if (!quote && c === "#" && (!part || /\s$/.test(part))) {
				const newline = source.indexOf("\n", i);
				i = newline < 0 ? source.length : newline - 1;
			} else if (!quote && (c === ">" || c === "<")) {
				// Keep an attached redirect from becoming part of the Git verb or flag.
				part += ` ${c}`;
			} else if (!quote && ";|&\n()".includes(c)) {
				flush();
				if (c === "(") i = scan(source, depth + 1, i + 1, ")");
			} else part += c;
		}
		if (end || quote) throw new Error("Unclosed shell expression");
		flush();
		return source.length;
	}
	try {
		scan(raw, 0);
	} catch {
		unparseable = true;
	}
	return { raw, invocations, unparseable };
}
