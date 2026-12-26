import { compactToolRenderers } from "#compact-blocks";
import { registerBackground, type CapabilityBackground } from "#capability-background";
import { CAPABILITY_CHILD_ENV, registerCoderCommand, startCoder } from "#capability-coder";
import { resolveCapabilitySkills, snapshotContext } from "#capability-snapshot";
import { helperProgress } from "#capability-coder-progress";
import { renderCapabilityCall, renderCapabilityResult } from "#capability-message";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { registerCapabilityCommands, DEFAULT_TASKS } from "./commands";
import { BOOLEAN_GUY_DEF, BOOLEAN_GUY_SCHEMA, executeBooleanGuy } from "./booleanGuy";
import { loadCapabilityDefs } from "./definitions";
import { applyCapabilityPrune } from "./prune";
import { executeCapability } from "./runner";
import { GITOUT_MODES, type CapabilityDef, type CapabilityToolInput } from "./types";

const DEFAULT_PATHS_DESCRIPTION = "Relevant file or directory path";
const SCOUT_PATHS_DESCRIPTION =
	"File or directory path. Pass an absolute path when it is not under the session cwd. Relative paths resolve against cwd.";

function selectedSkills(description: string) {
	return Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description }));
}

function capabilityInputSchema(pathsDescription: string, acceptsSkills: boolean) {
	return Type.Object({
		task: Type.Optional(Type.String({ description: "Question, objective, or request for the helper capability. Omit for the tool's default task." })),
		paths: Type.Optional(Type.Array(Type.String({ description: pathsDescription }))),
		includeConversation: Type.Optional(Type.Boolean({ description: "Override the capability default for recent conversation context" })),
		includeTree: Type.Optional(Type.Boolean({ description: "Override the capability default for workspace tree context" })),
		includeDiff: Type.Optional(Type.Boolean({ description: "Override the capability default for git diff context" })),
		includeTimeline: Type.Optional(Type.Boolean({ description: "Override the capability default for action timeline context" })),
		...(acceptsSkills ? { skills: selectedSkills("Names of parent session skills to include. Omit for none.") } : {}),
	});
}

function registerCapabilityTool(pi: ExtensionAPI, def: CapabilityDef, background: CapabilityBackground): void {
	const pathsDescription = def.toolName === "code_scout" ? SCOUT_PATHS_DESCRIPTION : DEFAULT_PATHS_DESCRIPTION;
	const acceptsSkills = ["coder", "reasoning_coach", "patch_reviewer"].includes(def.toolName);
	const runsInBackground = acceptsSkills || def.toolName === "code_scout";
	pi.registerTool({
		name: def.toolName,
		label: def.label,
		description: `${def.description}${runsInBackground ? " Runs asynchronously. Returns run ID immediately; completion wakes this chat. Use capability_jobs for output or cancellation." : ""}`,
		promptSnippet: def.promptSnippet ?? def.description,
		promptGuidelines: def.promptGuidelines.length > 0 ? def.promptGuidelines : undefined,
		renderShell: "self",
		renderCall: renderCapabilityCall(def.label, DEFAULT_TASKS[def.toolName] ?? "default task"),
		renderResult: renderCapabilityResult(def.label),
		parameters: def.toolName === "coder" ? Type.Object({
			task: Type.String({ minLength: 1, description: "Bounded code change, assigned files, and acceptance checks." }),
			paths: Type.Optional(Type.Array(Type.String({ description: pathsDescription }))),
			gitout: Type.Optional(Type.Union(GITOUT_MODES.map(mode => Type.Literal(mode)), {
				description: "Git permissions for this run: allow, no-stage (no staging or unstaging), readonly (queries only), deny (no Git). Overrides coder.md and /gitout for this child only.",
			})),
			skills: selectedSkills("Names of parent session skills to expose. Omit for none. Include coding when writing or refactoring code."),
		}) : capabilityInputSchema(pathsDescription, acceptsSkills),
		execute: async (_callId, args, signal, onUpdate, ctx) => {
			const { skills: names, ...other } = args;
			const skills = acceptsSkills ? resolveCapabilitySkills(pi, names) : [];
			const input = { ...other, task: args.task ?? DEFAULT_TASKS[def.toolName] } as CapabilityToolInput;
			if (def.toolName === "coder") return startCoder(background, def, input, ctx, skills);
			if (runsInBackground) {
				const snapshot = snapshotContext(ctx);
				return background.start(def.toolName, ctx, (ownedSignal, _directory, channel) => executeCapability(pi, def, { ...input, previewLines: input.previewLines ?? 6 }, ownedSignal, helperProgress(channel), snapshot, skills), { model: def.model, effort: def.reasoningEffort });
			}
			return executeCapability(pi, def, input, signal, onUpdate, ctx);
		},
	});
}

export default function (pi: ExtensionAPI) {
	// Children load normal permission extensions, but never recursive delegates.
	if (process.env[CAPABILITY_CHILD_ENV] === "1") return;
	const background = registerBackground(pi);
	const capabilities = loadCapabilityDefs();
	const listed = [...capabilities, BOOLEAN_GUY_DEF];
	const capabilityToolNames = listed.filter((c) => c.toolName !== "coder").map((c) => c.toolName);

	for (const capability of capabilities) {
		registerCapabilityTool(pi, capability, background);
	}

	pi.registerTool({
		name: BOOLEAN_GUY_DEF.toolName,
		...compactToolRenderers(BOOLEAN_GUY_DEF.label),
		label: BOOLEAN_GUY_DEF.label,
		description: BOOLEAN_GUY_DEF.description,
		promptSnippet: BOOLEAN_GUY_DEF.promptSnippet,
		promptGuidelines: BOOLEAN_GUY_DEF.promptGuidelines,
		parameters: BOOLEAN_GUY_SCHEMA,
		execute: async (_callId, args, signal, onUpdate, ctx) =>
			executeBooleanGuy(pi, args as Parameters<typeof executeBooleanGuy>[1], signal, onUpdate, ctx),
	});

	registerCapabilityCommands(pi, capabilities, background);
	registerCoderCommand(pi);
	applyCapabilityPrune(pi, listed);

	function toggleCapabilities(): { enabled: boolean; names: string[] } {
		const active = pi.getActiveTools();
		const allActive = capabilityToolNames.every((name) => active.includes(name));

		if (allActive) {
			const filtered = active.filter((name) => !capabilityToolNames.includes(name));
			pi.setActiveTools(filtered);
			return { enabled: false, names: capabilityToolNames };
		}
		const merged = [...new Set([...active, ...capabilityToolNames])];
		pi.setActiveTools(merged);
		return { enabled: true, names: capabilityToolNames };
	}

	function setCapabilities(enable: boolean): { changed: boolean; names: string[] } {
		const active = pi.getActiveTools();

		if (enable) {
			const allActive = capabilityToolNames.every((name) => active.includes(name));
			if (allActive) return { changed: false, names: capabilityToolNames };
			const merged = [...new Set([...active, ...capabilityToolNames])];
			pi.setActiveTools(merged);
			return { changed: true, names: capabilityToolNames };
		}
		const noneActive = !capabilityToolNames.some((name) => active.includes(name));
		if (noneActive) return { changed: false, names: capabilityToolNames };
		const filtered = active.filter((name) => !capabilityToolNames.includes(name));
		pi.setActiveTools(filtered);
		return { changed: true, names: capabilityToolNames };
	}

	async function handleCapabilityCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
		if (capabilities.length === 0) {
			ctx.ui.notify("No capability tools found.", "warning");
			return;
		}

		const subcommand = args.trim().toLowerCase().split(/\s+/)[0] || "";

		// Bare /capability and /capabilities toggle, same as /intent.
		if (!subcommand || subcommand === "toggle") {
			const result = toggleCapabilities();
			const state = result.enabled ? "enabled" : "disabled";
			ctx.ui.notify(`Capability tools ${state}: ${result.names.join(", ")}`, "info");
			return;
		}

		if (subcommand === "list") {
			const active = pi.getActiveTools();
			const lines = listed
				.map((c) => {
					const status = active.includes(c.toolName) ? "[active]" : "[inactive]";
					return `${status} ${c.toolName} (${c.model})\n${c.description}`;
				})
				.join("\n\n");
			ctx.ui.notify(`Capability tools:\n\n${lines}`, "info");
			return;
		}

		if (subcommand === "on") {
			const result = setCapabilities(true);
			ctx.ui.notify(
				result.changed
					? `Capability tools enabled: ${result.names.join(", ")}`
					: "Capability tools are already enabled.",
				result.changed ? "info" : "warning",
			);
			return;
		}

		if (subcommand === "off") {
			const result = setCapabilities(false);
			ctx.ui.notify(
				result.changed
					? `Capability tools disabled: ${result.names.join(", ")}`
					: "Capability tools are already disabled.",
				result.changed ? "info" : "warning",
			);
			return;
		}

		ctx.ui.notify(
			`Unknown subcommand: "${subcommand}". Bare /capability toggles. Subcommands: list, toggle, on, off`,
			"warning",
		);
	}

	const commandOptions = {
		description: "Toggle capability helper tools (bare toggles; list, on, off)",
		getArgumentCompletions: (prefix: string) => {
			const subcommands = ["list", "toggle", "on", "off"];
			return subcommands
				.filter((cmd) => cmd.startsWith(prefix.toLowerCase()))
				.map((cmd) => ({
					value: cmd,
					label: cmd,
					description:
						cmd === "list"
							? "List capability tools"
							: cmd === "toggle"
								? "Toggle on/off"
								: cmd === "on"
									? "Enable"
									: "Disable",
				}));
		},
		handler: handleCapabilityCommand,
	};

	pi.registerCommand("capability", commandOptions);
	pi.registerCommand("capabilities", commandOptions);
}
