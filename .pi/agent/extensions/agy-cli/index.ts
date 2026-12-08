import {
	createAssistantMessageEventStream,
	getCurrentSystemPrompt, getCurrentTools,
	type Api, type AssistantMessage, type Model, type ModelThinkingLevel, type SimpleStreamOptions, type TranscriptContext, type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openAgy, type AgyChat } from "#agy-cli-process";
import { emptyUsage, encodeUserText, inputLine, object, parseToolReply, toolCatalog, trailingToolResults, TURN_MS } from "#agy-cli-wire";

const PROVIDER = "agy-cli";
const CARBON_LEVELS = {
	off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null,
};
const EXTENDED_LEVELS = { ...CARBON_LEVELS, xhigh: "xhigh" };
const MODEL_LEVELS = new Map<string, Record<ModelThinkingLevel, string | null>>([
	["gemini-4-neon", EXTENDED_LEVELS],
	["gemini-4-carbon", CARBON_LEVELS],
	["gemini-4-hydrogen", EXTENDED_LEVELS],
]);

type TurnState = { corrections: number; lastCallIds?: ReadonlySet<string> };
type Connection = { modelId: string; key: string; chat: AgyChat; seeded: boolean; instructions?: string; catalog?: string };

function resolveAgyModel(modelId: string, options?: SimpleStreamOptions) {
	const levels = MODEL_LEVELS.get(modelId);
	if (!levels) throw new Error(`Unknown AGY model: ${modelId}.`);
	const explicit = options?.metadata?.agyEffort;
	if (explicit !== undefined) {
		if (typeof explicit !== "string" || !Object.values(levels).includes(explicit)) {
			throw new Error("Invalid AGY effort override.");
		}
		return `${modelId}-${explicit}`;
	}
	const requested = options?.reasoning ?? "low";
	const effort = levels[requested] ?? (requested === "max" || requested === "xhigh" ? levels.xhigh ?? levels.high : levels.low);
	return `${modelId}-${effort}`;
}

function addUsage(total: Usage, usage: Usage) {
	// Corrections add generation work, but Pi checks context size using the last reply.
	for (const key of ["input", "cacheRead", "cacheWrite", "totalTokens"] as const) total[key] = usage[key];
	total.output += usage.output;
	if (usage.reasoning !== undefined) total.reasoning = (total.reasoning ?? 0) + usage.reasoning;
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) total.cost[key] += usage.cost[key];
}

export default function agyCli(pi: ExtensionAPI) {
	registerAgyCli(pi);
}

export function registerAgyCli(pi: ExtensionAPI, launch = openAgy) {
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
	pi.on("session_shutdown", async () => {
		session = undefined;
		main = undefined;
		await resetChat("Pi session closed.");
		while (pendingCloses.size) await Promise.all(pendingCloses);
	});

	function streamSimple(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
		const stream = createAssistantMessageEventStream();
		const output: AssistantMessage = {
			role: "assistant", model: model.id, provider: model.provider, api: model.api,
			content: [], timestamp: Date.now(), stopReason: "stop", usage: emptyUsage(),
		};
		const controller = new AbortController();
		const sources = [controller.signal, AbortSignal.timeout(TURN_MS)];
		if (options?.signal) sources.push(options.signal);
		const signal = AbortSignal.any(sources);
		let chat: AgyChat | undefined;
		let opening: Promise<AgyChat> | undefined;
		let ownsMain = false;
		function release() {
			active.delete(controller);
			if (ownsMain) {
				ownsMain = false;
				busy = false;
			}
		}
		function thinking(text?: string) {
			if (!text) return;
			const contentIndex = output.content.length;
			const part = { type: "thinking" as const, thinking: "" };
			output.content.push(part);
			stream.push({ type: "thinking_start", contentIndex, partial: output });
			part.thinking = text;
			stream.push({ type: "thinking_delta", contentIndex, delta: text, partial: output });
			stream.push({ type: "thinking_end", contentIndex, content: text, partial: output });
		}
		function answer(text: string) {
			if (!text) return;
			const contentIndex = output.content.length;
			const part = { type: "text" as const, text: "" };
			output.content.push(part);
			stream.push({ type: "text_start", contentIndex, partial: output });
			part.text = text;
			stream.push({ type: "text_delta", contentIndex, delta: text, partial: output });
			stream.push({ type: "text_end", contentIndex, content: text, partial: output });
		}
		const run = async () => {
			signal.throwIfAborted();
			const ctx = session;
			const standalone = typeof options?.metadata?.capability === "string" || options?.disableContinuation || options?.toolChoice === "none";
			const tools = standalone ? [] : getCurrentTools(context.messages);
			const catalog = toolCatalog(tools);
			const instructions = getCurrentSystemPrompt(context.messages);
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
			if (connection && connection.key !== key) {
				if (connection.seeded && connection.chat.switchModel) {
					chat = connection.chat;
					await connection.chat.switchModel(key, signal);
					signal.throwIfAborted();
					connection.key = key;
				} else {
					mainChat = undefined;
					await closeChat(connection.chat);
					connection = undefined;
				}
			}
			if (!connection) {
				signal.throwIfAborted();
				opening = launch(key, signal);
				chat = await opening;
				signal.throwIfAborted();
				connection = { modelId: model.id, key, chat, seeded: false };
				if (!standalone) mainChat = connection;
			}
			chat = connection.chat;
			let correction: string | undefined;
			stream.push({ type: "start", partial: output });
			for (;;) {
				const notices: string[] = [];
				if (connection.instructions !== instructions) notices.push(`Pi workspace instructions:\n${instructions}`);
				if (connection.catalog !== catalog) notices.push(catalog);
				const plannedLine = correction
					? encodeUserText([
						`Pi did not run any actions from your last reply. ${correction} Send a corrected fenced JSON action block, or respond in plain text.`,
						...notices,
					].join("\n\n"))
					: inputLine(context, ctx?.cwd ?? process.cwd(), notices, connection.seeded);
				let line = plannedLine;
				const replacement = await options?.onPayload?.(JSON.parse(line), model);
				if (replacement !== undefined) {
					const envelope = object(replacement);
					const text = object(envelope?.message)?.content;
					if (envelope?.event !== "user" || typeof text !== "string") throw new Error("Invalid replacement AGY user message.");
					line = encodeUserText(text);
				}
				signal.throwIfAborted();
				const reply = await chat.ask({
					line, signal,
					onEvent: options?.onProviderStreamEvent ? (event) => options.onProviderStreamEvent!(event, model) : undefined,
					onConversationStart: !standalone && ctx
						? (id) => ctx.ui.notify(`agy --conversation=${id}`, "warning") : undefined,
				});
				signal.throwIfAborted();
				addUsage(output.usage, reply.usage);
				if (chat.closed) throw new Error("AGY chat closed before the turn finished.");
				connection.seeded = true;
				// A replacement can omit or override either block. Resend both after a changed payload.
				connection.instructions = line === plannedLine ? instructions : undefined;
				connection.catalog = line === plannedLine ? catalog : undefined;
				const action = standalone ? undefined : parseToolReply(reply.text, tools);
				if (action?.kind === "invalid" && turn.corrections < 2) {
					turn.corrections += 1;
					correction = action.reason;
					continue;
				}
				if (action?.kind === "tools") {
					thinking([reply.thinking, action.prose].filter(Boolean).join("\n\n"));
					turn.lastCallIds = new Set(action.calls.map(({ id }) => id));
					for (const call of action.calls) {
						const contentIndex = output.content.length;
						output.content.push(call);
						stream.push({ type: "toolcall_start", contentIndex, partial: output });
						stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: output });
					}
					output.stopReason = "toolUse";
				} else {
					thinking(reply.thinking);
					answer(reply.text);
				}
				if (standalone) void closeChat(chat);
				release();
				stream.push({ type: "done", reason: output.stopReason === "toolUse" ? "toolUse" : "stop", message: output });
				return;
			}
		};
		void run().catch((error: unknown) => {
			const timedOut = sources[1].aborted && !controller.signal.aborted && !options?.signal?.aborted;
			output.stopReason = signal.aborted && !timedOut ? "aborted" : "error";
			output.errorMessage = timedOut ? "AGY chat timed out." : error instanceof Error ? error.message : "AGY chat failed.";
			if (mainChat?.chat === chat) mainChat = undefined;
			if (chat) void closeChat(chat, error instanceof Error ? error : undefined);
			release();
			stream.push({ type: "error", reason: output.stopReason, error: output });
		}).finally(() => stream.end());
		return stream;
	}

	pi.registerProvider(PROVIDER, {
		name: "Antigravity CLI (draft)", api: PROVIDER, baseUrl: "cli:agy", apiKey: "agy-local-cli",
		models: Array.from(MODEL_LEVELS, ([id, thinkingLevelMap]) => ({
			id, name: id, input: ["text"], reasoning: true, thinkingLevelMap, contextWindow: 262_144, maxTokens: 16_384,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		})),
		streamSimple,
	});
}
