import { spawn } from "node:child_process";
import { copyToClipboard } from "@earendil-works/pi-coding-agent";

const MACOS_RICH_COPY_JXA = `
ObjC.import("AppKit");
ObjC.import("Foundation");
const stdin = $.NSFileHandle.fileHandleWithStandardInput;
const data = stdin.readDataToEndOfFile;
const raw = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
const payload = JSON.parse(raw);
const pb = $.NSPasteboard.generalPasteboard;
pb.clearContents;
pb.declareTypesOwner(["public.html", "public.utf8-plain-text"], null);
pb.setStringForType(payload.html, "public.html");
pb.setStringForType(payload.plain, "public.utf8-plain-text");
`;

function runProcessWithStdin(cmd: string, args: string[], stdinText: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "pipe"] });
		let stderr = "";
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error(stderr.trim() || `${cmd} exited with code ${code}`));
		});
		child.stdin?.end(stdinText);
	});
}

export async function copyPlainText(text: string): Promise<void> {
	await copyToClipboard(text);
}

/**
 * Copy a table as a native rich clipboard entry (HTML + plain TSV fallback).
 * Pasting into Excel, Google Sheets, Notion, Apple Notes, Slack, or Word inserts a real table.
 */
export async function copyNativeRichTable(html: string, tsvFallback: string): Promise<void> {
	if (process.platform === "darwin") {
		const wrappedHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`;
		const payload = JSON.stringify({ html: wrappedHtml, plain: tsvFallback });
		await runProcessWithStdin("osascript", ["-l", "JavaScript", "-e", MACOS_RICH_COPY_JXA], payload);
		return;
	}
	if (process.platform === "linux") {
		try {
			await runProcessWithStdin("wl-copy", ["-t", "text/html"], html);
			return;
		} catch {
			try {
				await runProcessWithStdin("xclip", ["-selection", "clipboard", "-t", "text/html"], html);
				return;
			} catch {
				// Fall through to plain TSV copy
			}
		}
	}
	await copyToClipboard(tsvFallback);
}
