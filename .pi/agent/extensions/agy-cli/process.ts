import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import type { Usage } from "@earendil-works/pi-ai";
import { AGENT, agentFile, argsFor, emptyUsage, extractStepThinking, object, parseEvents } from "#agy-cli-wire";

const MAX_WIRE_BYTES = 8 * 1024 * 1024;
const CLEANUP_MS = 5_000;
// Only full IDs: AGY's cleanup CLI also accepts prefixes, which can match other conversations.
const CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const INHERITED_ENV = [
	"PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR",
	"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
	"SystemRoot", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP",
];

export type AgyReply = { text: string; deltas: string[]; usage: Usage; thinking?: string };
export type AgyRequest = {
	line: string;
	signal: AbortSignal;
	onEvent?: (event: unknown) => void | Promise<void>;
	onConversationStart?: (id: string) => void;
};
export type AgyChat = {
	readonly closed: boolean;
	ask(request: AgyRequest): Promise<AgyReply>;
	close(reason?: Error): Promise<void>;
};
export type OpenAgy = (model: string, signal: AbortSignal) => Promise<AgyChat>;

type Call = {
	request: AgyRequest;
	deltas: string[];
	stepIndex?: number;
	bytes: number;
	resolve: (reply: AgyReply) => void;
	reject: (error: Error) => void;
	abort: () => void;
};

export function readStepThinking(conversationId: string, stepIndex?: number): string | undefined {
	if (!CONVERSATION_ID.test(conversationId)) return;
	try {
		const path = join(homedir(), ".gemini", "antigravity-cli", "conversations", `${conversationId}.db`);
		const db = new DatabaseSync(path, { readOnly: true });
		try {
			const select = "SELECT step_payload FROM steps WHERE step_type = 15";
			const row = stepIndex === undefined
				? db.prepare(`${select} ORDER BY idx DESC LIMIT 1`).get()
				: db.prepare(`${select} AND idx = ?`).get(stepIndex);
			const payload = object(row)?.step_payload;
			if (payload instanceof Uint8Array && payload.length <= MAX_WIRE_BYTES) return extractStepThinking(payload);
		} finally {
			db.close();
		}
	} catch {
		// AGY may not have flushed this step yet, or its database format may differ.
	}
}

// One reader owns stdout across every user line. Fatal events stop the process even between requests.
export function connectAgy(
	source: AsyncIterable<string>, send: (line: string) => void, destroy: (conversationId?: string) => Promise<void>,
	readThinking = readStepThinking,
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
		const id = conversationId;
		conversationId = undefined;
		init = undefined;
		detach()?.reject(reason);
		cleanup = Promise.resolve().then(() => destroy(id)).catch(() => {});
		return cleanup;
	}
	function write(current: Call) {
		current.request.signal.throwIfAborted();
		send(current.request.line);
	}
	async function startRequest(current: Call, initEvent?: unknown) {
		if (initEvent) {
			if (conversationId && CONVERSATION_ID.test(conversationId)) {
				current.request.onConversationStart?.(conversationId);
			}
			await current.request.onEvent?.(initEvent);
		}
		if (!failure) write(current);
	}
	function finish(current: Call, id: string, text: string, usage: Usage) {
		const streamed = current.deltas.join("");
		text ||= streamed;
		const chunks = text.startsWith(streamed) ? [...current.deltas, text.slice(streamed.length)] : [text];
		let thinking: string | undefined;
		try { thinking = readThinking(id, current.stepIndex); } catch { /* Thinking recovery is optional. */ }
		detach()?.resolve({ text, deltas: chunks.filter(Boolean), usage, thinking });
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
					if (current) await startRequest(current, raw);
					continue;
				}
				await current?.request.onEvent?.(raw);
				if (failure || !event) continue;
				if (!conversationId || !current) throw new Error("AGY produced an unexpected chat event.");
				if (event.type === "delta") {
					if (event.text) current.deltas.push(event.text);
					if (event.stepIndex !== undefined) current.stepIndex = event.stepIndex;
				} else {
					const result = object(object(raw)?.result);
					if (result?.conversation_id !== conversationId) throw new Error("AGY changed conversation id mid-chat.");
					const usage = emptyUsage();
					if (object(result.usage)) {
						// AGY 1.5.24 reports conversation totals, while Pi expects request usage.
						for (const key of ["input", "output", "reasoning", "cacheRead", "cacheWrite", "totalTokens"] as const) {
							const total = event.usage[key] ?? 0;
							usage[key] = Math.max(0, total - (usageSoFar[key] ?? 0));
						}
						const prompt = usage.input;
						usage.cacheRead = Math.min(usage.cacheRead, prompt);
						usage.input = prompt - usage.cacheRead;
						usage.totalTokens = Math.max(usage.totalTokens, prompt + usage.output);
						usageSoFar = event.usage;
					}
					finish(current, conversationId, event.text, usage);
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
					// Include raw init if it arrived before the first consumer registered.
					void startRequest(current, init).catch((error) => { void close(error).catch(() => {}); });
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

async function removeConversation(id: string, env: NodeJS.ProcessEnv) {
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

export const openAgy: OpenAgy = async (model, signal) => {
	signal.throwIfAborted();
	const cwd = await mkdtemp(join(await realpath(tmpdir()), "my-pi-agy-"));
	try {
		const dir = join(cwd, ".agents", "agents");
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, `${AGENT}.md`), agentFile(), { flag: "wx", mode: 0o600 });
		signal.throwIfAborted();
		const env = Object.fromEntries(INHERITED_ENV.flatMap((name) =>
			process.env[name] === undefined ? [] : [[name, process.env[name]]]));
		const running = spawn("agy", argsFor(model), {
			cwd, env, stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32", windowsHide: true,
		});
		const closed = new Promise<void>((resolve) => running.once("close", () => resolve()));
		const chat = connectAgy(lines(running.stdout), (line) => running.stdin.write(line), async (id) => {
			killChild(running);
			running.stdin.destroy();
			running.stdout.destroy();
			if (!await waitForClose(closed)) {
				running.unref();
				return;
			}
			await rm(cwd, { recursive: true, force: true }).catch(() => {});
			if (id && CONVERSATION_ID.test(id)) await removeConversation(id, env);
		});
		running.on("error", () => void chat.close(new Error("Could not start AGY. Check that agy is on PATH.")).catch(() => {}));
		running.stdin.on("error", () => void chat.close(new Error("Could not write AGY input.")).catch(() => {}));
		return chat;
	} catch (error) {
		await rm(cwd, { recursive: true, force: true });
		throw error;
	}
};
