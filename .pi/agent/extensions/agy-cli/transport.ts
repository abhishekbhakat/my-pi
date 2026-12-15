import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { argsFor } from "#agy-cli-wire";

export const MAX_WIRE_BYTES = 8 * 1024 * 1024;
const CLEANUP_MS = 5_000;
// Only full IDs: AGY's cleanup CLI also accepts prefixes, which can match other conversations.
export const CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const INHERITED_ENV = [
	"PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR",
	"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
	"SystemRoot", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP",
];
export const AGY_ENV = {
	AGY_CLI_DISABLE_AUTO_UPDATE: "1",
	AGY_CLI_GRAPHICS: "off",
	AGY_CLI_DISABLE_LATEX: "1",
	AGY_CLI_DISABLE_INLINE_MERMAID: "1",
	AGY_CLI_DISABLE_MERMAID_ASCII: "1",
	AGY_CLI_HIDE_LOGO: "1",
	AGY_CLI_HIDE_ACCOUNT_INFO: "1",
	AGY_CLI_OSC94: "off",
} as const;

export type AgyTransport = {
	source: AsyncIterable<string>;
	send: (line: string) => void;
	stop: (graceful: boolean) => Promise<boolean>;
};

export function inheritedEnv(): NodeJS.ProcessEnv {
	return {
		...Object.fromEntries(INHERITED_ENV.flatMap((name) =>
			process.env[name] === undefined ? [] : [[name, process.env[name]]])),
		...AGY_ENV,
	};
}

function killChild(child: ChildProcess) {
	if (!child.pid) return;
	try {
		if (process.platform === "win32") child.kill("SIGKILL");
		else process.kill(-child.pid, "SIGKILL");
	} catch {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	}
}

async function waitForClose(closed: Promise<void>): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			closed.then(() => true),
			new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), CLEANUP_MS); }),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export async function removeConversation(id: string, env: NodeJS.ProcessEnv) {
	const child = spawn("agy", ["conversations", "clean", "--yes", id], {
		env, stdio: "ignore", detached: process.platform !== "win32", windowsHide: true,
	});
	child.on("error", () => {});
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	if (!await waitForClose(closed)) {
		child.unref();
		killChild(child);
	}
}

async function* lines(stdout: NonNullable<ChildProcess["stdout"]>) {
	const decoder = new StringDecoder("utf8");
	let tail = "";
	for await (const chunk of stdout) {
		const fragments = (tail + decoder.write(chunk)).split("\n");
		tail = fragments.pop() ?? "";
		if (tail.length > MAX_WIRE_BYTES) throw new Error("AGY output exceeds 8 MiB.");
		for (const fragment of fragments) if (fragment.trim()) yield fragment;
	}
	tail += decoder.end();
	if (tail.trim()) yield tail;
}

export function spawnTransport(
	model: string, cwd: string, env: NodeJS.ProcessEnv,
	onError: (error: Error) => void, conversationId?: string,
): AgyTransport {
	if (conversationId && !CONVERSATION_ID.test(conversationId)) throw new Error("Invalid AGY conversation id.");
	const running = spawn("agy", argsFor(model, conversationId), {
		cwd, env, stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32", windowsHide: true,
	});
	let stopped = false;
	let stopPromise: Promise<boolean> | undefined;
	const closed = new Promise<void>((resolve) => {
		running.once("close", () => resolve());
		running.once("error", () => { if (!running.pid) resolve(); });
	});
	function forceKill() {
		killChild(running);
		running.stdin.destroy();
		running.stdout.destroy();
	}
	running.on("error", () => { if (!stopped) onError(new Error("Could not start AGY. Check that agy is on PATH.")); });
	running.stdin.on("error", () => { if (!stopped) onError(new Error("Could not write AGY input.")); });
	return {
		source: lines(running.stdout),
		send(line) { running.stdin.write(line); },
		stop(graceful) {
			stopped = true;
			if (!graceful) forceKill();
			if (stopPromise) return stopPromise;
			stopPromise = (async () => {
				if (graceful) {
					try { running.stdin.end(); } catch { /* Stream may already be closed. */ }
					if (!await waitForClose(closed)) forceKill();
				}
				const exited = running.exitCode !== null || running.signalCode !== null || !running.pid || await waitForClose(closed);
				running.stdin.destroy();
				running.stdout.destroy();
				if (!exited) running.unref();
				return exited;
			})();
			return stopPromise;
		},
	};
}
