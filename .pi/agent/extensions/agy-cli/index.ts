import {
	createAssistantMessageEventStream,
	getCurrentSystemPrompt, getCurrentTools,
	type Api, type AssistantMessage, type Model, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clearAgyData, registerClearCommand } from "#agy-cli-clear";
import { openAgy, type AgyChat, type AgyReply, type AgyRequest } from "#agy-cli-process";
import { addUsage, CONTEXT_WINDOW, MAX_OUTPUT_TOKENS, MODEL_LEVELS, resolveAgyModel } from "#agy-cli-models";
import { liveReply, visiblePrefix } from "#agy-cli-progress";
import { byteLength, inputContent, PART_BYTES, sendParts } from "#agy-cli-seed";
import { ACTION_FENCE, emptyUsage, encodeUserText, object, parseToolReply, toolCatalog, trailingToolResults, TURN_MS } from "#agy-cli-wire";

const PROVIDER = "agy-cli";

type TurnState = { corrections: number; lastCallIds?: ReadonlySet<string> };
type Connection = { modelId: string; key: string; chat: AgyChat; seeded: boolean; instructions?: string; catalog?: string };

export default function agyCli(pi: ExtensionAPI) {
	registerAgyCli(pi);
}

export function registerAgyCli(pi: ExtensionAPI, launch = openAgy, clear = () => clearAgyData()) {
	const active = new Map<AbortController, (reason: Error) => Promise<void>>();
	const pendingCloses = new Set<Promise<void>>();
	const closesByChat = new WeakMap<AgyChat, Promise<void>>();
	let session: ExtensionContext | undefined;
	let main: TurnState | undefined;
	let mainChat: Connection | undefined;
	let busy = false;
	pi.on("session_start", (_event, ctx) => {
		session = ctx;
		main = undefined;
		return resetChat("Pi session started.");
	});
	function closeChat(chat: AgyChat, reason?: Error): Promise<void> {
		const existing = closesByChat.get(chat);
		if (existing) return existing;
		const closing = Promise.resolve().then(() => chat.close(reason)).catch(() => {});
		closesByChat.set(chat, closing);
		pendingCloses.add(closing);
		void closing.then(() => pendingCloses.delete(closing));
		return closing;
	}
	async function resetChat(reason: string) {
		const error = new Error(reason);
		const previous = mainChat;
		mainChat = undefined;
		const closing = previous ? [closeChat(previous.chat, error)] : [];
		for (const [controller, close] of active) {
			controller.abort(error);
			closing.push(close(error));
		}
		await Promise.all(closing);
	}
	pi.on("session_before_compact", () => resetChat("Pi started compaction."));
	pi.on("session_compact", () => resetChat("Pi completed compaction."));
	pi.on("session_tree", () => {
		main = undefined;
		return resetChat("Pi navigated session tree.");
	});
	async function closeAll(reason: string) {
		main = undefined;
		await resetChat(reason);
		while (pendingCloses.size) await Promise.all(pendingCloses);
	}
	pi.on("session_shutdown", () => {
		session = undefined;
		return closeAll("Pi session closed.");
	});
	registerClearCommand(pi, { busy: () => busy || active.size > 0, closeChats: () => closeAll("Pi cleared AGY data."), clear });

	function streamSimple(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
		const stream = createAssistantMessageEventStream();
		const output: AssistantMessage = {
			role: "assistant", model: model.id, provider: model.provider, api: model.api,
			content: [], timestamp: Date.now(), stopReason: "stop", usage: emptyUsage(),
		};
		const controller = new AbortController();
		const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
		let timedOut = false;
		let chat: AgyChat | undefined;
		let opening: Promise<AgyChat> | undefined;
		let ownsMain = false;
		let phase: string | undefined;
		function release() {
			active.delete(controller);
			if (ownsMain) {
				ownsMain = false;
				busy = false;
			}
		}
		// Capability callers may pass metadata.onProgress to show AGY's phase before any content streams.
		const onProgress = options?.metadata?.onProgress;
		const reportPhase = typeof onProgress === "function" ? onProgress as (message?: string) => void : undefined;
		// Main turns show AGY's phase in Pi's working line. Pass nothing to restore the default.
		function progress(message?: string) {
			if (message === phase) return;
			if (reportPhase && !ownsMain) {
				phase = message;
				try { reportPhase(message); } catch { /* Progress display is optional. */ }
				return;
			}
			if (message !== undefined && !ownsMain) return;
			phase = message;
			try { session?.ui.setWorkingMessage(message); } catch { /* Some run modes have no working line. */ }
		}
		// Each AGY request gets its own time limit, so delivery in parts does not share one budget.
		async function timed<T>(work: (requestSignal: AbortSignal) => Promise<T>): Promise<T> {
			const timer = new AbortController();
			const id = setTimeout(() => {
				timedOut = true;
				timer.abort(new Error("AGY chat timed out."));
			}, TURN_MS);
			try { return await work(AbortSignal.any([signal, timer.signal])); }
			finally { clearTimeout(id); }
		}
		const run = async () => {
			signal.throwIfAborted();
			const ctx = session;
			const cwd = ctx?.cwd ?? process.cwd();
			const standalone = typeof options?.metadata?.capability === "string" || options?.disableContinuation || options?.toolChoice === "none";
			const tools = standalone ? [] : getCurrentTools(context.messages);
			const catalog = toolCatalog(tools);
			const instructions = getCurrentSystemPrompt(context.messages);
			const instructionsNotice = `Pi workspace instructions:\n${instructions}`;
			if (!standalone) {
				if (busy) throw new Error("AGY chat already has an active Pi turn.");
				ownsMain = busy = true;
			}
			const results = trailingToolResults(context.messages);
			const previousCallIds = main?.lastCallIds;
			const continuation = previousCallIds && results.length > 0 && results.every(({ toolCallId }) => previousCallIds.has(toolCallId));
			const turn: TurnState = !standalone && continuation && main ? main : { corrections: 0 };
			if (!standalone) main = turn;
			active.set(controller, async (reason) => {
				const opened = chat ?? await opening?.catch(() => undefined);
				if (opened) await closeChat(opened, reason);
			});
			const key = resolveAgyModel(model.id, options);
			let connection = standalone ? undefined : mainChat;
			if (connection && (connection.chat.closed || connection.modelId !== model.id)) {
				mainChat = undefined;
				await closeChat(connection.chat);
				connection = undefined;
			}
			if (connection && (connection.key !== key || connection.chat.suspended)) {
				if (connection.seeded && connection.chat.switchModel) {
					const resuming = connection.chat;
					chat = resuming;
					progress(resuming.suspended ? "AGY: resuming conversation" : "AGY: switching model");
					// A resume fails when AGY no longer has the conversation, for example after /agy-clear in
					// another session. Start a fresh chat that replays the transcript instead of failing the turn.
					const resumed = await timed((requestSignal) => resuming.switchModel!(key, requestSignal)).then(() => true, (error: unknown) => {
						if (signal.aborted) throw error;
						return false;
					});
					signal.throwIfAborted();
					if (resumed) connection.key = key;
					else {
						mainChat = undefined;
						await closeChat(resuming);
						connection = undefined;
						chat = undefined;
						timedOut = false;
					}
				} else {
					mainChat = undefined;
					await closeChat(connection.chat);
					connection = undefined;
				}
			}
			if (!connection) {
				signal.throwIfAborted();
				progress("AGY: starting");
				opening = launch(key, signal);
				chat = await opening;
				signal.throwIfAborted();
				connection = { modelId: model.id, key, chat, seeded: false };
				if (!standalone) mainChat = connection;
			}
			const current = connection;
			chat = current.chat;
			const request: Omit<AgyRequest, "line" | "signal"> = {
				onEvent: options?.onProviderStreamEvent ? (event) => options.onProviderStreamEvent!(event, model) : undefined,
				onConversationStart: !standalone && ctx
					? (id) => ctx.ui.notify(`agy --conversation=${id}`, "warning") : undefined,
			};
			const ask = (text: string, extra?: Partial<AgyRequest>) => timed((requestSignal) =>
				current.chat.ask({ ...request, ...extra, line: encodeUserText(text), signal: requestSignal }));
			let correction: string | undefined;
			stream.push({ type: "start", partial: output });
			for (;;) {
				const notices: string[] = [];
				if (current.instructions !== instructions) notices.push(instructionsNotice);
				if (current.catalog !== catalog) notices.push(catalog);
				let planned = correction
					? [
						`Pi did not run any actions from your last reply. ${correction} Send a corrected \`\`\`${ACTION_FENCE} JSON block, or respond in plain text.`,
						...notices,
					].join("\n\n")
					: inputContent(context, cwd, notices, current.seeded);
				// Delivered in parts, the latest user message goes last, next to the request to answer it.
				if (!correction && byteLength(planned) > PART_BYTES) planned = inputContent(context, cwd, notices, current.seeded, true);
				let text = planned;
				const replacement = await options?.onPayload?.(JSON.parse(encodeUserText(planned)), model);
				if (replacement !== undefined) {
					const envelope = object(replacement);
					const content = object(envelope?.message)?.content;
					if (envelope?.event !== "user" || typeof content !== "string") throw new Error("Invalid replacement AGY user message.");
					text = content;
				}
				signal.throwIfAborted();
				const seeded = current.seeded;
				const final = await sendParts(text, async (part) => {
					const ack = await ask(part);
					addUsage(output.usage, ack.usage);
					return ack;
				}, (index, count) => progress(`AGY: sending Pi history part ${index} of ${count}`));
				const live = liveReply(stream, output);
				progress("AGY: thinking");
				const reply: AgyReply = await ask(final, {
					// Only a seeded single-message request can resume after an abort; a partial delivery restarts.
					resumable: !standalone && seeded && final === text,
					onThinking: live.thinking,
					onDelta: (delta) => {
						progress("AGY: writing reply");
						live.delta(delta);
					},
				});
				signal.throwIfAborted();
				addUsage(output.usage, reply.usage);
				if (chat.closed) throw new Error("AGY chat closed before the turn finished.");
				current.seeded = true;
				// A replacement can omit or override either block. Resend both after a changed payload.
				current.instructions = text === planned ? instructions : undefined;
				current.catalog = text === planned ? catalog : undefined;
				const action = standalone ? undefined : parseToolReply(reply.text, tools);
				if (action?.kind === "invalid" && turn.corrections < 2) {
					turn.corrections += 1;
					correction = action.reason;
					live.finish(reply.thinking, visiblePrefix(reply.text).trimEnd());
					continue;
				}
				if (action?.kind === "tools") {
					live.finish(reply.thinking, action.prose);
					turn.lastCallIds = new Set(action.calls.map(({ id }) => id));
					for (const call of action.calls) {
						const contentIndex = output.content.length;
						output.content.push(call);
						stream.push({ type: "toolcall_start", contentIndex, partial: output });
						stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: output });
					}
					output.stopReason = "toolUse";
				} else {
					live.finish(reply.thinking, reply.text);
				}
				if (standalone) void closeChat(chat);
				release();
				stream.push({ type: "done", reason: output.stopReason === "toolUse" ? "toolUse" : "stop", message: output });
				return;
			}
		};
		void run().catch((error: unknown) => {
			output.stopReason = signal.aborted ? "aborted" : "error";
			output.errorMessage = timedOut && !signal.aborted ? "AGY chat timed out." : error instanceof Error ? error.message : "AGY chat failed.";
			// A suspended chat keeps its AGY conversation, and the next turn resumes it with --conversation.
			if (chat && !chat.suspended) {
				if (mainChat?.chat === chat) mainChat = undefined;
				void closeChat(chat, error instanceof Error ? error : undefined);
			}
			release();
			stream.push({ type: "error", reason: output.stopReason, error: output });
		}).finally(() => {
			progress();
			stream.end();
		});
		return stream;
	}

	pi.registerProvider(PROVIDER, {
		name: "Antigravity CLI (draft)", api: PROVIDER, baseUrl: "cli:agy", apiKey: "agy-local-cli",
		models: Array.from(MODEL_LEVELS, ([id, thinkingLevelMap]) => ({
			id, name: id, input: ["text"], reasoning: true, thinkingLevelMap, contextWindow: CONTEXT_WINDOW, maxTokens: MAX_OUTPUT_TOKENS,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		})),
		streamSimple,
	});
}
