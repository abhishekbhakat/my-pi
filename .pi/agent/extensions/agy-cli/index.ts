import {
	createAssistantMessageEventStream,
	getCurrentTools,
	type Api, type AssistantMessage, type Model, type SimpleStreamOptions, type TranscriptContext, type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bridgeAction, checkBridgeTools, prepareBridge } from "#agy-cli-bridge";
import { openAgy, type AgyChat, type AgyReply } from "#agy-cli-process";
import { emptyUsage, encodeUserText, inputLine, object, TURN_MS } from "#agy-cli-wire";

const PROVIDER = "agy-cli";
export const CYCLE_LIMIT = 6;
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const MODEL_IDS = [
	"gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low",
	"gemini-4-carbon-medium", "gemini-4-carbon-high", "gemini-4-carbon-low",
	"gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low",
	"gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "gemini-pro-orchestrator-argon",
	"claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high",
	"claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high",
];

type Budget = { used: number; lastCallId?: string };

function modelEffort(options?: SimpleStreamOptions) {
	const explicit = options?.metadata?.agyEffort;
	if (explicit === undefined) return undefined;
	if (typeof explicit !== "string" || !EFFORTS.has(explicit)) throw new Error("Invalid AGY effort override.");
	return explicit;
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
	let main: Budget | undefined;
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
			const last = context.messages.filter((message) => message.role !== "system").at(-1);
			const continuation = last?.role === "toolResult" && last.toolCallId === main?.lastCallId;
			const budget: Budget = !standalone && continuation && main ? main : { used: 0 };
			if (!standalone) main = budget;
			active.add(controller);
			if (tools.length && !ctx) throw new Error("AGY bridge has no active Pi model registry.");
			const translate = tools.length && ctx ? await prepare(ctx.modelRegistry, signal) : undefined;
			signal.throwIfAborted();
			const effort = modelEffort(options);
			const key = `${model.id}:${effort ?? ""}`;
			let connection = standalone ? undefined : mainChat;
			if (connection && (connection.key !== key || connection.chat.closed)) {
				mainChat = undefined;
				await connection.chat.close();
				connection = undefined;
			}
			if (!connection) {
				chat = await launch(model.id, effort, signal);
				signal.throwIfAborted();
				connection = { key, chat, seeded: false };
				if (!standalone) mainChat = connection;
			}
			chat = connection.chat;
			let line = inputLine(context, ctx?.cwd ?? process.cwd(), tools, connection.seeded);
			const cost = emptyUsage().cost;
			stream.push({ type: "start", partial: output });
			for (;;) {
				if (budget.used >= CYCLE_LIMIT) throw new Error(`AGY chat reached its ${CYCLE_LIMIT}-cycle turn limit.`);
				budget.used += 1;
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
				thinking(reply);
				const decision = translate && reply.text.trim() ? await translate({ context, agy: reply.text, tools, signal }) : undefined;
				signal.throwIfAborted();
				if (chat.closed) throw new Error("AGY chat closed before the turn finished.");
				const parsed = decision ? bridgeAction(decision, tools) : undefined;
				if (parsed) addCost(cost, parsed.usage);
				const action = parsed?.action;
				if (action?.type === "send") {
					line = encodeUserText(action.text);
					continue;
				}
				if (action?.type === "tool" && budget.used >= CYCLE_LIMIT) {
					throw new Error(`AGY chat reached its ${CYCLE_LIMIT}-cycle turn limit before a tool result could be relayed.`);
				}
				if (action?.type === "tool") {
					budget.lastCallId = action.call.id;
					const contentIndex = output.content.length;
					output.content.push(action.call);
					stream.push({ type: "toolcall_start", contentIndex, partial: output });
					stream.push({ type: "toolcall_end", contentIndex, toolCall: action.call, partial: output });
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
		models: MODEL_IDS.map((id) => ({
			id, name: id, input: ["text"], reasoning: true, contextWindow: 262_144, maxTokens: 16_384,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		})),
		streamSimple,
	});
}
