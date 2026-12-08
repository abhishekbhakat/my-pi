import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Usage } from "@earendil-works/pi-ai";
import { CONVERSATION_ID, inheritedEnv, MAX_WIRE_BYTES, removeConversation, spawnTransport, type AgyTransport } from "#agy-cli-transport";
import { AGENT, agentFile, emptyUsage, extractStepThinking, object, parseEvents } from "#agy-cli-wire";

export type { AgyTransport };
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
	switchModel?(model: string, signal: AbortSignal): Promise<void>;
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

// One active reader owns stdout across user lines. Fatal events stop the chat even between requests.
export function connectAgy(
	initial: AgyTransport,
	cleanup: (conversationIds: readonly string[], exited: boolean) => Promise<void>,
	reopen?: (model: string, conversationId: string, signal: AbortSignal) => Promise<AgyTransport>,
	readThinking = readStepThinking,
): AgyChat {
	let transport = initial;
	let call: Call | undefined;
	let conversationId: string | undefined;
	const conversationIds = new Set<string>();
	let usageSoFar = emptyUsage();
	let init: unknown;
	let ready = false;
	let announced = false;
	let generation = 0;
	let initWaiter: { resolve: () => void; reject: (error: Error) => void } | undefined;
	let switching: Promise<void> | undefined;
	let failure: Error | undefined;
	let closing: Promise<void> | undefined;
	const controller = new AbortController();

	function detach() {
		const current = call;
		call = undefined;
		if (current) current.request.signal.removeEventListener("abort", current.abort);
		return current;
	}
	function close(reason = new Error("AGY chat closed.")) {
		if (closing) return closing;
		failure = reason;
		controller.abort(reason);
		init = undefined;
		ready = false;
		const waiter = initWaiter;
		initWaiter = undefined;
		waiter?.reject(reason);
		detach()?.reject(reason);
		closing = (async () => {
			let exited = await transport.stop(false).catch(() => false);
			if (switching) {
				await switching.catch(() => {});
				exited = (await transport.stop(false).catch(() => false)) && exited;
			}
			await cleanup([...conversationIds], exited);
		})().catch(() => {});
		return closing;
	}
	function write(current: Call) {
		current.request.signal.throwIfAborted();
		transport.send(current.request.line);
	}
	async function startRequest(current: Call, initEvent?: unknown) {
		if (initEvent) {
			if (!announced && conversationId && CONVERSATION_ID.test(conversationId) && current.request.onConversationStart) {
				announced = true;
				current.request.onConversationStart(conversationId);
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
	function startReader(source: AsyncIterable<string>, myGen: number) {
		void (async () => {
			try {
				for await (const line of source) {
					if (failure || myGen !== generation) return;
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
						if (ready || typeof id !== "string" || !id) throw new Error("AGY reported an invalid conversation id.");
						conversationIds.add(id);
						if (conversationId && id !== conversationId) throw new Error("AGY changed conversation id on resume.");
						conversationId = id;
						ready = true;
						init = current ? undefined : raw;
						const waiter = initWaiter;
						initWaiter = undefined;
						waiter?.resolve();
						if (current) await startRequest(current, raw);
						continue;
					}
					await current?.request.onEvent?.(raw);
					if (failure || myGen !== generation || !event) continue;
					if (!ready || !conversationId || !current) throw new Error("AGY produced an unexpected chat event.");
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
				if (!failure && myGen === generation) await close(new Error("AGY exited before the chat closed."));
			} catch (error) {
				if (myGen === generation) await close(error instanceof Error ? error : new Error("AGY process failed."));
			}
		})().catch(() => {});
	}
	startReader(initial.source, generation);

	async function switchModel(nextModel: string, signal: AbortSignal) {
		if (failure) throw failure;
		if (call || switching) throw new Error("AGY chat already has an active request.");
		if (!ready || !conversationId || !CONVERSATION_ID.test(conversationId) || !reopen) {
			throw new Error("AGY chat cannot switch model before conversation starts.");
		}
		signal.throwIfAborted();
		const id = conversationId;
		const switchSignal = AbortSignal.any([signal, controller.signal]);
		const abort = () => {
			const reason = signal.reason instanceof Error ? signal.reason : new Error("AGY model switch aborted.");
			void close(reason).catch(() => {});
		};
		signal.addEventListener("abort", abort, { once: true });
		const runSwitch = (async () => {
			generation += 1;
			const myGen = generation;
			ready = false;
			init = undefined;
			const exited = await transport.stop(true);
			if (failure) throw failure;
			if (!exited) throw new Error("Previous AGY process did not exit.");
			switchSignal.throwIfAborted();
			const next = await reopen(nextModel, id, switchSignal);
			transport = next;
			if (failure) throw failure;
			const readyPromise = new Promise<void>((resolve, reject) => { initWaiter = { resolve, reject }; });
			startReader(next.source, myGen);
			await readyPromise;
			if (failure) throw failure;
		})();
		switching = runSwitch;
		let switchError: unknown;
		try { await runSwitch; }
		catch (error) { switchError = error; }
		finally {
			signal.removeEventListener("abort", abort);
			if (switching === runSwitch) switching = undefined;
		}
		if (switchError !== undefined) {
			if (!failure) await close(switchError instanceof Error ? switchError : new Error("AGY model switch failed."));
			throw switchError;
		}
	}

	return {
		get closed() { return failure !== undefined; }, close,
		...(reopen ? { switchModel } : {}),
		ask(request) {
			if (failure) return Promise.reject(failure);
			if (call || switching) return Promise.reject(new Error("AGY chat already has an active request."));
			if (request.signal.aborted) return Promise.reject(request.signal.reason);
			return new Promise((resolve, reject) => {
				const abort = () => { void close(request.signal.reason).catch(() => {}); };
				const current = { request, deltas: [], bytes: 0, resolve, reject, abort };
				call = current;
				request.signal.addEventListener("abort", abort, { once: true });
				if (ready) {
					const pendingInit = init;
					init = undefined;
					void startRequest(current, pendingInit).catch((error) => { void close(error).catch(() => {}); });
				}
			});
		},
	};
}

export const openAgy: OpenAgy = async (model, signal) => {
	signal.throwIfAborted();
	const cwd = await mkdtemp(join(await realpath(tmpdir()), "my-pi-agy-"));
	try {
		const dir = join(cwd, ".agents", "agents");
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, `${AGENT}.md`), agentFile(), { flag: "wx", mode: 0o600 });
		signal.throwIfAborted();
		const env = inheritedEnv();
		let chat: AgyChat | undefined;
		const onError = (error: Error) => { void chat?.close(error).catch(() => {}); };
		const initial = spawnTransport(model, cwd, env, onError);
		chat = connectAgy(
			initial,
			async (ids, exited) => {
				if (!exited) return;
				await rm(cwd, { recursive: true, force: true }).catch(() => {});
				await Promise.all(ids.filter((id) => CONVERSATION_ID.test(id)).map((id) => removeConversation(id, env)));
			},
			async (nextModel, id, resumeSignal) => {
				resumeSignal.throwIfAborted();
				return spawnTransport(nextModel, cwd, env, onError, id);
			},
		);
		return chat;
	} catch (error) {
		await rm(cwd, { recursive: true, force: true });
		throw error;
	}
};
