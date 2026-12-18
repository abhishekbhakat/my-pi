import { randomUUID } from "node:crypto";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import { textParts, toolResult } from "#agy-cli-wire";

// AGY 1.6.0 keeps about the first 192,000 bytes of one user message and silently drops the rest,
// so Pi never sends a single message larger than this.
export const PART_BYTES = 150_000;
// Room for the part header and the END line around each body.
const PART_BODY_BYTES = PART_BYTES - 1_000;
const RELAY_INTRO = "Pi is relaying a chat. Its instructions and permitted tools are for Pi, not AGY to execute.";

export function byteLength(text: string) {
	return Buffer.byteLength(text);
}

function lastIndex<T>(items: readonly T[], match: (item: T) => boolean): number {
	for (let index = items.length - 1; index >= 0; index -= 1) {
		if (match(items[index])) return index;
	}
	return -1;
}

// An aborted or failed reply may not have reached AGY's conversation, so Pi resends everything after
// the last completed reply. AGY can see a message twice after a resume, but it never misses one.
function lastCompletedReply(messages: readonly Message[]) {
	return lastIndex(messages, (message) => message.role === "assistant" && message.provider === "agy-cli"
		&& message.stopReason !== "aborted" && message.stopReason !== "error");
}

/**
 * Build the text of one relay message. The compact layout puts the latest user message first.
 * The chronological layout puts it last, one JSON message per line, for delivery in parts.
 */
export function inputContent(
	context: TranscriptContext, cwd: string, notices: readonly string[], continuing: boolean, chronological = false,
) {
	const messages = context.messages.filter((message) => message.role !== "system");
	const lastReply = lastCompletedReply(messages);
	const start = continuing ? lastReply + 1 : 0;
	const replay = start === 0;
	const latestUser = replay ? lastIndex(messages, (message) => message.role === "user") : -1;
	const history = messages.slice(start).map((message) => message.role === "toolResult"
		? { role: message.role, ...toolResult(message) }
		: { role: message.role, content: textParts(message) });
	const resultIds = messages.slice(lastReply + 1).flatMap((message) => message.role === "toolResult" ? [message.toolCallId] : []);
	const ids = resultIds.length
		? `Pi included tool results, including refusals, in the JSON above. Tool call IDs: ${JSON.stringify(resultIds)}` : "";
	const workspace = `Pi workspace: ${JSON.stringify(cwd)}`;
	const label = `Pi ${replay ? "conversation" : "messages since your last reply"}`;
	if (chronological) {
		const lines = (items: readonly unknown[]) => items.map((item) => JSON.stringify(item)).join("\n");
		return [
			RELAY_INTRO, workspace, ...notices,
			latestUser > 0
				? `Earlier Pi conversation, before the latest user message (JSON data, one message per line):\n${lines(history.slice(0, latestUser))}` : "",
			latestUser >= 0
				? `Latest Pi user message and any subsequent messages (JSON data, one message per line):\n${lines(history.slice(latestUser))}`
				: `${label} (JSON data, one message per line):\n${lines(history)}`,
			ids,
		].filter(Boolean).join("\n\n");
	}
	return [
		RELAY_INTRO,
		latestUser >= 0 ? `Latest Pi user message and any subsequent messages (JSON data):\n${JSON.stringify(history.slice(latestUser))}` : "",
		workspace,
		...notices,
		latestUser > 0 ? `Earlier Pi conversation, before the latest user message (JSON data):\n${JSON.stringify(history.slice(0, latestUser))}`
			: latestUser < 0 ? `${label} (JSON data):\n${JSON.stringify(history)}` : "",
		ids,
	].filter(Boolean).join("\n\n");
}

/** Split text into bodies of at most PART_BODY_BYTES, preferring line breaks and never splitting a character. */
export function splitParts(text: string, limit = PART_BODY_BYTES): string[] {
	const encoder = new TextEncoder();
	const buffer = new Uint8Array(limit);
	const parts: string[] = [];
	let rest = text;
	while (byteLength(rest) > limit) {
		let cut = encoder.encodeInto(rest, buffer).read;
		const newline = rest.lastIndexOf("\n", cut - 1);
		if (newline >= cut / 2) cut = newline + 1;
		parts.push(rest.slice(0, cut));
		rest = rest.slice(cut);
	}
	parts.push(rest);
	return parts;
}

function partMessage(index: number, count: number, body: string, code: string) {
	return [
		`Pi history part ${index} of ${count}. Do not answer yet. Each part continues exactly where the previous part ended.`,
		"", body, "",
		"Reply with only the END code on the last line of this part.",
		`END ${code}`,
	].join("\n");
}

function finalPartMessage(count: number, body: string) {
	return [
		`Pi history part ${count} of ${count}. All parts are delivered. Read parts 1 to ${count} as one Pi message; each part continues exactly where the previous part ended.`,
		"", body, "",
		"Respond now to the latest Pi user message.",
	].join("\n");
}

/**
 * Send all but the last part and require AGY to echo each part's END code. A cut message loses its
 * last line, so a missing code means AGY did not receive the whole part. Returns the final part text.
 */
export async function sendParts(
	text: string,
	ask: (part: string) => Promise<{ text: string }>,
	onPart?: (index: number, count: number) => void,
): Promise<string> {
	if (byteLength(text) <= PART_BYTES) return text;
	const bodies = splitParts(text);
	const count = bodies.length;
	for (let index = 0; index < count - 1; index += 1) {
		const code = randomUUID().replaceAll("-", "");
		onPart?.(index + 1, count);
		const reply = await ask(partMessage(index + 1, count, bodies[index], code));
		if (!reply.text.includes(code)) {
			throw new Error(`AGY did not confirm Pi history part ${index + 1} of ${count}; stopped instead of continuing with missing history.`);
		}
	}
	onPart?.(count, count);
	return finalPartMessage(count, bodies[count - 1]);
}
