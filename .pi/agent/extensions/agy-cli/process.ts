import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Usage } from "@earendil-works/pi-ai";
import { AGENT, agentFile, argsFor, emptyUsage, object, parseEvents } from "#agy-cli-wire";

const MAX_WIRE_BYTES = 8 * 1024 * 1024;
const INHERITED_ENV = [
	"PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR",
	"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
	"SystemRoot", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP",
];

export type AgyReply = { text: string; deltas: string[]; usage: Usage };
export type AgyRequest = {
	line: string;
	signal: AbortSignal;
	onEvent?: (event: unknown) => void | Promise<void>;
};
export type AgyChat = {
	readonly closed: boolean;
	ask(request: AgyRequest): Promise<AgyReply>;
	close(reason?: Error): Promise<void>;
};
export type OpenAgy = (model: string, effort: string | undefined, signal: AbortSignal) => Promise<AgyChat>;

type Call = {
	request: AgyRequest;
	deltas: string[];
	bytes: number;
	resolve: (reply: AgyReply) => void;
	reject: (error: Error) => void;
	abort: () => void;
};

// One reader owns stdout across every user line. Fatal events stop the process even between requests.
export function connectAgy(
	source: AsyncIterable<string>, send: (line: string) => void, destroy: () => Promise<void>,
): AgyChat {
	let call: Call | undefined;
	let conversationId: string | undefined;
	let usageSoFar = emptyUsage();
	let init: unknown;
	let failure: Error | undefined;
	let cleanup: Promise<void> | undefined;

	function detach() {
		const current = call;
		call = undefined;
		if (current) current.request.signal.removeEventListener("abort", current.abort);
		return current;
	}
	function close(reason = new Error("AGY chat closed.")) {
		if (cleanup) return cleanup;
		failure = reason;
		conversationId = undefined;
		init = undefined;
		detach()?.reject(reason);
		cleanup = destroy();
		return cleanup;
	}
	function write(current: Call) {
		current.request.signal.throwIfAborted();
		send(current.request.line);
	}
	function finish(current: Call, text: string, usage: Usage) {
		const streamed = current.deltas.join("");
		text ||= streamed;
		const chunks = text.startsWith(streamed) ? [...current.deltas, text.slice(streamed.length)] : [text];
		detach()?.resolve({ text, deltas: chunks.filter(Boolean), usage });
	}

	void (async () => {
		try {
			for await (const line of source) {
				if (failure) return;
				const length = Buffer.byteLength(line);
				if (call) call.bytes += length;
				if (length > MAX_WIRE_BYTES || (call?.bytes ?? 0) > MAX_WIRE_BYTES) throw new Error("AGY output exceeds 8 MiB.");
				let raw: unknown;
				try { raw = JSON.parse(line); }
				catch { throw new Error("AGY emitted invalid NDJSON."); }
				const event = parseEvents(raw);
				const current = call;
				if (event?.type === "init") {
					const id = object(raw)?.conversation_id;
					if (conversationId || typeof id !== "string" || !id) throw new Error("AGY reported an invalid conversation id.");
					conversationId = id;
					init = current ? undefined : raw;
					if (current) {
						await current.request.onEvent?.(raw);
						if (!failure) write(current);
					}
					continue;
				}
				await current?.request.onEvent?.(raw);
				if (failure || !event) continue;
				if (!conversationId || !current) throw new Error("AGY produced an unexpected chat event.");
				if (event.type === "delta") current.deltas.push(event.text);
				else {
					const result = object(object(raw)?.result);
					if (result?.conversation_id !== conversationId) throw new Error("AGY changed conversation id mid-chat.");
					const usage = emptyUsage();
					if (object(result.usage)) {
						// AGY 1.5.24 reports conversation totals, while Pi expects request usage.
						for (const key of ["input", "output", "reasoning", "cacheRead", "cacheWrite", "totalTokens"] as const) {
							const total = event.usage[key] ?? 0;
							usage[key] = Math.max(0, total - (usageSoFar[key] ?? 0));
						}
						usageSoFar = event.usage;
					}
					finish(current, event.text, usage);
				}
			}
			if (!failure) await close(new Error("AGY exited before the chat closed."));
		} catch (error) {
			await close(error instanceof Error ? error : new Error("AGY process failed."));
		}
	})().catch(() => {});

	return {
		get closed() { return failure !== undefined; }, close,
		ask(request) {
			if (failure) return Promise.reject(failure);
			if (call) return Promise.reject(new Error("AGY chat already has an active request."));
			if (request.signal.aborted) return Promise.reject(request.signal.reason);
			return new Promise((resolve, reject) => {
				const abort = () => { void close(request.signal.reason).catch(() => {}); };
				const current = { request, deltas: [], bytes: 0, resolve, reject, abort };
				call = current;
				request.signal.addEventListener("abort", abort, { once: true });
				if (conversationId) {
					void (async () => {
						// Include raw init if it arrived before the first consumer registered.
						if (init) await current.request.onEvent?.(init);
						if (!failure) write(current);
					})().catch((error) => { void close(error).catch(() => {}); });
				}
				init = undefined;
			});
		},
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

export const openAgy: OpenAgy = async (model, effort, signal) => {
	signal.throwIfAborted();
	const cwd = await mkdtemp(join(await realpath(tmpdir()), "my-pi-agy-"));
	try {
		const dir = join(cwd, ".agents", "agents");
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, `${AGENT}.md`), agentFile(), { flag: "wx", mode: 0o600 });
		signal.throwIfAborted();
		const env = Object.fromEntries(INHERITED_ENV.flatMap((name) =>
			process.env[name] === undefined ? [] : [[name, process.env[name]]]));
		const running = spawn("agy", argsFor(model, effort), {
			cwd, env, stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32", windowsHide: true,
		});
		const closed = new Promise<void>((resolve) => running.once("close", () => resolve()));
		const chat = connectAgy(lines(running.stdout), (line) => running.stdin.write(line), async () => {
			killChild(running);
			running.stdin.destroy();
			running.stdout.destroy();
			await closed;
			await rm(cwd, { recursive: true, force: true });
		});
		running.on("error", () => void chat.close(new Error("Could not start AGY. Check that agy is on PATH.")).catch(() => {}));
		running.stdin.on("error", () => void chat.close(new Error("Could not write AGY input.")).catch(() => {}));
		return chat;
	} catch (error) {
		await rm(cwd, { recursive: true, force: true });
		throw error;
	}
};
