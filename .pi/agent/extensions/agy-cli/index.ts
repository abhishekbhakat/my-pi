import {
	createAssistantMessageEventStream,
	getCurrentTools,
	type Api, type AssistantMessage, type Model, type ModelThinkingLevel, type SimpleStreamOptions, type TranscriptContext, type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bridgeAction, checkBridgeTools, prepareBridge } from "#agy-cli-bridge";
import { openAgy, type AgyChat, type AgyReply } from "#agy-cli-process";
import { emptyUsage, encodeUserText, inputLine, object, trailingToolResults, TURN_MS } from "#agy-cli-wire";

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

type TurnState = { lastCallIds?: ReadonlySet<string> };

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

function addCost(total: Usage["cost"], usage: Usage) {
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) total[key] += usage.cost[key];
}

export default function agyCli(pi: ExtensionAPI) {
	registerAgyCli(pi);
}

export function registerAgyCli(pi: ExtensionAPI, launch = openAgy, prepare = prepareBridge) {
	const active = new Set<AbortController>();
	let session: ExtensionContext | undefined;
	let main: TurnState | undefined;
	let mainChat: { key: string; chat: AgyChat; seeded: boolean } | undefined;
	let busy = false;
	pi.on("session_start", (_event, ctx) => {
		session = ctx;
	});
	async function resetChat(reason: string) {
		const error = new Error(reason);
		for (const controller of active) controller.abort(error);
		const previous = mainChat;
		mainChat = undefined;
		await previous?.chat.close(error);
	}
	pi.on("session_before_compact", () => resetChat("Pi started compaction."));
	pi.on("session_compact", () => resetChat("Pi completed compaction."));
	pi.on("session_shutdown", () => {
		session = undefined;
		main = undefined;
		return resetChat("Pi session closed.");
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
		let ownsMain = false;
		function release() {
			active.delete(controller);
			if (ownsMain) {
				ownsMain = false;
				busy = false;
			}
		}
		function thinking(reply: AgyReply) {
			if (!reply.text) return;
			const contentIndex = output.content.length;
			const part = { type: "thinking" as const, thinking: "" };
			output.content.push(part);
			stream.push({ type: "thinking_start", contentIndex, partial: output });
			for (const delta of reply.deltas) {
				part.thinking += delta;
				stream.push({ type: "thinking_delta", contentIndex, delta, partial: output });
			}
			stream.push({ type: "thinking_end", contentIndex, content: part.thinking, partial: output });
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
			checkBridgeTools(tools);
			if (!standalone) {
				if (busy) throw new Error("AGY chat already has an active Pi turn.");
				ownsMain = busy = true;
			}
			const results = trailingToolResults(context.messages);
			const previousCallIds = main?.lastCallIds;
			const continuation = previousCallIds && results.length > 0 && results.every(({ toolCallId }) => previousCallIds.has(toolCallId));
			const turn: TurnState = !standalone && continuation && main ? main : {};
			if (!standalone) main = turn;
			active.add(controller);
			if (tools.length && !ctx) throw new Error("AGY bridge has no active Pi model registry.");
			const translate = tools.length && ctx ? await prepare(ctx.modelRegistry, signal) : undefined;
			signal.throwIfAborted();
			const key = resolveAgyModel(model.id, options);
			let connection = standalone ? undefined : mainChat;
			if (connection && (connection.key !== key || connection.chat.closed)) {
				mainChat = undefined;
				await connection.chat.close();
				connection = undefined;
			}
			if (!connection) {
				chat = await launch(key, signal);
				signal.throwIfAborted();
				connection = { key, chat, seeded: false };
				if (!standalone) mainChat = connection;
			}
			chat = connection.chat;
			let line = inputLine(context, ctx?.cwd ?? process.cwd(), tools, connection.seeded);
			const cost = emptyUsage().cost;
			stream.push({ type: "start", partial: output });
			for (;;) {
				const replacement = await options?.onPayload?.(JSON.parse(line), model);
				if (replacement !== undefined) {
					const envelope = object(replacement);
					const text = object(envelope?.message)?.content;
					if (envelope?.event !== "user" || typeof text !== "string") throw new Error("Invalid replacement AGY user message.");
					line = encodeUserText(text);
				}
				signal.throwIfAborted();
				const reply = await chat.ask({ line, signal,
					onEvent: options?.onProviderStreamEvent ? (event) => options.onProviderStreamEvent!(event, model) : undefined });
				signal.throwIfAborted();
				connection.seeded = true;
				addCost(cost, reply.usage);
				output.usage = { ...reply.usage, cost };
				let parsed: ReturnType<typeof bridgeAction> | undefined;
				try {
					const decision = translate && reply.text.trim() ? await translate({ context, agy: reply.text, tools, signal }) : undefined;
					signal.throwIfAborted();
					if (chat.closed) throw new Error("AGY chat closed before the turn finished.");
					parsed = decision ? bridgeAction(decision, tools) : undefined;
				} catch (error) {
					// A failed bridge decision must not hide what AGY already said.
					thinking(reply);
					throw error;
				}
				if (parsed) addCost(cost, parsed.usage);
				const action = parsed?.action;
				// Relayed and tool-turn messages render as thinking; only the final reply renders as text.
				if (action && action.type !== "end") thinking(reply);
				if (action?.type === "send") {
					line = encodeUserText(action.text);
					continue;
				}
				if (action?.type === "tools") {
					turn.lastCallIds = new Set(action.calls.map(({ id }) => id));
					for (const call of action.calls) {
						const contentIndex = output.content.length;
						output.content.push(call);
						stream.push({ type: "toolcall_start", contentIndex, partial: output });
						stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: output });
					}
					output.stopReason = "toolUse";
				} else answer(reply.text);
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
			const closing = chat?.close(error instanceof Error ? error : undefined);
			void closing?.catch(() => {});
			release();
			stream.push({ type: "error", reason: output.stopReason, error: output });
		}).finally(() => {
			if (chat && chat !== mainChat?.chat) void chat.close().catch(() => {});
			stream.end();
		});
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
