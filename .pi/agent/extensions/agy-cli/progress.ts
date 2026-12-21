import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssistantMessage, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { CONVERSATION_ID, MAX_WIRE_BYTES } from "#agy-cli-transport";
import { extractStepThinking, object } from "#agy-cli-wire";

function openConversation(conversationId: string) {
	const path = join(homedir(), ".gemini", "antigravity-cli", "conversations", `${conversationId}.db`);
	return new DatabaseSync(path, { readOnly: true });
}

/**
 * Read the thinking summary of one AGY response step from AGY's local SQLite conversation database.
 * With `after`, read the newest response step whose index is greater, which is the step AGY is writing.
 * AGY 1.6.0 grows this summary while the model thinks, before it streams any reply text. A read-only
 * open fails while AGY has no write-ahead log files beside the database, so callers treat a miss as
 * "nothing yet" and never as "no newer step".
 */
export function readStepThinking(conversationId: string, stepIndex?: number, after?: number): string | undefined {
	if (!CONVERSATION_ID.test(conversationId)) return;
	try {
		const db = openConversation(conversationId);
		try {
			const select = "SELECT step_payload FROM steps WHERE step_type = 15";
			const row = stepIndex !== undefined
				? db.prepare(`${select} AND idx = ?`).get(stepIndex)
				: after !== undefined
					? db.prepare(`${select} AND idx > ? ORDER BY idx DESC LIMIT 1`).get(after)
					: db.prepare(`${select} ORDER BY idx DESC LIMIT 1`).get();
			const payload = object(row)?.step_payload;
			if (payload instanceof Uint8Array && payload.length <= MAX_WIRE_BYTES) return extractStepThinking(payload);
		} finally {
			db.close();
		}
	} catch {
		// AGY may not have written this step yet, or its database format may differ.
	}
}

const FENCE_LINE = /^ {0,3}(?:`{3,}|~{3,})/;
const PARTIAL_FENCE = /^ {0,3}[`~]{0,2}$/;

/**
 * Return the part of streamed reply text that is safe to show before the reply ends. Pi holds back
 * everything from the first fence line, because a trailing fenced JSON block is a tool request.
 */
export function visiblePrefix(text: string): string {
	let start = 0;
	for (;;) {
		const end = text.indexOf("\n", start);
		const line = end < 0 ? text.slice(start) : text.slice(start, end);
		if (FENCE_LINE.test(line)) return text.slice(0, start);
		if (end < 0) return PARTIAL_FENCE.test(line) ? text.slice(0, start) : text;
		start = end + 1;
	}
}

export type LiveReply = {
	thinking(text: string): void;
	delta(chunk: string): void;
	/** Close the blocks of one AGY reply with its final thinking and the text Pi keeps. */
	finish(thinking: string | undefined, text: string): void;
};

/** Stream one AGY reply into Pi as it arrives: thinking from AGY's database, then reply text. */
export function liveReply(stream: AssistantMessageEventStream, output: AssistantMessage): LiveReply {
	let thinkingPart: { type: "thinking"; thinking: string } | undefined;
	let thinkingIndex = -1;
	let thinkingOpen = false;
	let textPart: { type: "text"; text: string } | undefined;
	let textIndex = -1;
	let raw = "";
	function openThinking() {
		if (thinkingPart) return thinkingPart;
		thinkingIndex = output.content.length;
		thinkingPart = { type: "thinking", thinking: "" };
		output.content.push(thinkingPart);
		thinkingOpen = true;
		stream.push({ type: "thinking_start", contentIndex: thinkingIndex, partial: output });
		return thinkingPart;
	}
	function closeThinking() {
		if (!thinkingPart || !thinkingOpen) return;
		thinkingOpen = false;
		stream.push({ type: "thinking_end", contentIndex: thinkingIndex, content: thinkingPart.thinking, partial: output });
	}
	function growThinking(text: string) {
		const part = openThinking();
		// AGY appends to the summary. Pi cannot retract streamed text, so it skips a rewritten summary.
		if (!text.startsWith(part.thinking) || text === part.thinking) return;
		const delta = text.slice(part.thinking.length);
		part.thinking = text;
		stream.push({ type: "thinking_delta", contentIndex: thinkingIndex, delta, partial: output });
	}
	function growText(text: string) {
		if (!textPart) {
			if (!text.trim()) return;
			closeThinking();
			textIndex = output.content.length;
			textPart = { type: "text", text: "" };
			output.content.push(textPart);
			stream.push({ type: "text_start", contentIndex: textIndex, partial: output });
		}
		if (!text.startsWith(textPart.text) || text === textPart.text) return;
		const delta = text.slice(textPart.text.length);
		textPart.text = text;
		stream.push({ type: "text_delta", contentIndex: textIndex, delta, partial: output });
	}
	return {
		thinking(text) {
			if (text && !textPart) growThinking(text);
		},
		delta(chunk) {
			raw += chunk;
			growText(visiblePrefix(raw));
		},
		finish(thinking, text) {
			if (thinking) {
				// Skip late thinking once reply text has opened so blocks never render out of order or shift contentIndex.
				if (thinkingOpen || (!thinkingPart && !textPart)) growThinking(thinking);
				else if (thinkingPart && thinking.startsWith(thinkingPart.thinking)) thinkingPart.thinking = thinking;
			}
			closeThinking();
			if (text) growText(text);
			if (textPart) {
				// The saved message keeps the final text even when it differs from the streamed prefix.
				textPart.text = text;
				stream.push({ type: "text_end", contentIndex: textIndex, content: text, partial: output });
			}
		},
	};
}
