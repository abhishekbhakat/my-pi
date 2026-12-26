import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { evaluateGitout, parseMode, resolveGitoutMode } from "./policy.ts";

export default function gitout(pi: ExtensionAPI) {
	const child = process.env.PI_CAPABILITY_CHILD === "1";
	// Enforce everywhere by default so the status bar mode matches real behavior.
	// Opt back into child-only enforcement with GITOUT_CHILD_ONLY=1.
	const active = child || process.env.GITOUT_CHILD_ONLY !== "1";
	const currentMode = () => resolveGitoutMode(process.env.GITOUT_MODE);
	const updateStatus = (ctx: ExtensionContext) => {
		const label = active ? `gitout: ${currentMode()}` : `gitout: ${currentMode()} (coders only)`;
		ctx.ui.setStatus("gitout", label);
	};
	pi.on("session_start", (_event, ctx) => updateStatus(ctx));
	pi.registerCommand("gitout", {
		description: "Set Git permissions for this session and new coder runs: allow, no-stage (default), readonly, deny, status",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (!arg || arg === "status") {
				const raw = JSON.stringify(process.env.GITOUT_MODE) ?? "unset";
				const scope = active ? "active in this session and new coder runs" : "new coder runs only (GITOUT_CHILD_ONLY=1)";
				ctx.ui.notify(`gitout: ${currentMode()} (GITOUT_MODE=${raw}). Enforcement: ${scope}. Default no-stage when unset. Session-local changes reset on restart.`, "info");
				return;
			}
			const mode = parseMode(arg);
			if (child || !mode) {
				ctx.ui.notify(child ? "Set gitout in the parent before starting coder." : "Usage: /gitout [allow|no-stage|readonly|deny|status]", "warning");
				return;
			}
			process.env.GITOUT_MODE = mode;
			updateStatus(ctx);
			ctx.ui.notify(`gitout: ${mode} active in this session${active ? " and new coder runs" : " (coder runs only)"}. Running children keep their previous mode.`, "info");
		},
	});
	pi.on("tool_call", event => {
		if (!active) return;
		let command: string | undefined;
		if (event.toolName === "bash" && typeof event.input.command === "string") {
			command = event.input.command;
		} else if (event.toolName === "jobs" && event.input.action === "spawn" && typeof event.input.command === "string") {
			command = event.input.command;
		}
		if (command === undefined) return;
		const result = evaluateGitout(command, currentMode());
		if (!result.allowed) return { block: true, reason: result.reason };
	});
}
