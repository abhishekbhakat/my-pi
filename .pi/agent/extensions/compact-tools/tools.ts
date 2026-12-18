import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
} from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";
import { buildToolBlock, WidthAwareLines } from "#compact-cards";
import { compactToolRenderers } from "#compact-blocks";
import { compactCodemodeRenderers } from "#compact-codemode";
import {
	prepareToolArguments,
	shapeBashError,
	shapeBashResult,
	shapeReadResult,
} from "#compact-shaping";
import { compactJobSummary } from "#jobs-format";
import { ELAPSED_KEY, TOOL_NAMES, type ToolName } from "#compact-constants";

type BuiltInTools = {
	read: ReturnType<typeof createReadTool>;
	write: ReturnType<typeof createWriteTool>;
	edit: ReturnType<typeof createEditTool>;
	bash: ReturnType<typeof createBashTool>;
	grep: ReturnType<typeof createGrepTool>;
	find: ReturnType<typeof createFindTool>;
	ls: ReturnType<typeof createLsTool>;
};

const toolCache = new Map<string, BuiltInTools>();

function getTools(cwd: string): BuiltInTools {
	let tools = toolCache.get(cwd);
	if (!tools) {
		tools = {
			read: createReadTool(cwd),
			write: createWriteTool(cwd),
			edit: createEditTool(cwd),
			bash: createBashTool(cwd),
			grep: createGrepTool(cwd),
			find: createFindTool(cwd),
			ls: createLsTool(cwd),
		};
		toolCache.set(cwd, tools);
	}
	return tools;
}

export function registerCompactTools(pi: ExtensionAPI): void {
	const seed = getTools(process.cwd());
	const startedAtByCallId = new Map<string, number>();
	const elapsedTimerByCallId = new Map<string, ReturnType<typeof setInterval>>();
	const owned = new Set<string>(TOOL_NAMES);

	function stopTimer(id: string | undefined): void {
		if (!id) return;
		const timer = elapsedTimerByCallId.get(id);
		if (timer) clearInterval(timer);
		elapsedTimerByCallId.delete(id);
	}

	function ensureTimer(id: string, invalidate: () => void): number {
		let started = startedAtByCallId.get(id);
		if (started === undefined) {
			started = Date.now();
			startedAtByCallId.set(id, started);
		}
		if (!elapsedTimerByCallId.has(id)) {
			const timer = setInterval(() => invalidate(), 1000);
			timer.unref?.();
			elapsedTimerByCallId.set(id, timer);
		}
		return started;
	}

	function elapsedFor(id: string | undefined, result: any): number {
		const persisted = Number(result?.details?.[ELAPSED_KEY]);
		if (Number.isFinite(persisted)) return persisted;
		const started = id ? startedAtByCallId.get(id) : undefined;
		return started === undefined ? 0 : Math.max(0, Date.now() - started);
	}

	pi.on("tool_execution_start", async (event) => {
		if (!owned.has(event.toolName)) return;
		if (!startedAtByCallId.has(event.toolCallId)) {
			startedAtByCallId.set(event.toolCallId, Date.now());
		}
	});

	pi.on("tool_execution_end", async (event) => {
		if (!owned.has(event.toolName)) return;
		stopTimer(event.toolCallId);
	});

	pi.on("tool_result", async (event) => {
		if (!owned.has(event.toolName)) return;
		const started = startedAtByCallId.get(event.toolCallId);
		if (started === undefined) return;
		return {
			details: {
				...(event.details ?? {}),
				[ELAPSED_KEY]: Math.max(0, Date.now() - started),
			},
		};
	});

	pi.on("session_shutdown", async () => {
		for (const timer of elapsedTimerByCallId.values()) clearInterval(timer);
		elapsedTimerByCallId.clear();
		startedAtByCallId.clear();
	});

	function compactToolRenderersFor(name: ToolName): ToolRenderers {
		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				if (!context?.isPartial) return new Container();
				const id = context.toolCallId;
				const started = ensureTimer(id, () => context.invalidate());
				const expanded = context.expanded ?? false;
				const lines = buildToolBlock(
					name,
					(args ?? {}) as Record<string, unknown>,
					{},
					{
						isPartial: true,
						expanded,
						elapsedMs: Date.now() - started,
					},
				);
				return new WidthAwareLines(
					() => lines,
					(text) => theme.bg("toolPendingBg", text),
					{ wrap: expanded },
				);
			},
			renderResult(result, options, theme, context) {
				const expanded = options?.expanded ?? false;
				if (options?.isPartial && !expanded) return new Container();
				const isError = context?.isError ?? result?.isError ?? false;
				const id = context?.toolCallId;
				if (options?.isPartial) {
					ensureTimer(id ?? "", () => context?.invalidate?.());
				} else {
					stopTimer(id);
				}
				const started = startedAtByCallId.get(id ?? "");
				const lines = buildToolBlock(
					name,
					(context?.args ?? {}) as Record<string, unknown>,
					result,
					{
						isError,
						isPartial: options?.isPartial ?? false,
						expanded,
						elapsedMs: started === undefined ? 0 : Math.max(0, Date.now() - started),
					},
				);
				return new WidthAwareLines(
					lines,
					(text) => theme.bg(isError ? "toolErrorBg" : "toolSuccessBg", text),
					{ wrap: expanded },
				);
			},
		};
	}

	function register(name: keyof BuiltInTools, source: BuiltInTools[keyof BuiltInTools], description?: string): void {
		const basePrepare = (source as any).prepareArguments as ((input: unknown) => unknown) | undefined;
		pi.registerTool({
			name,
			label: name,
			description: description ?? source.description,
			parameters: source.parameters,
			outputSchema: (source as any).outputSchema,
			constrainedSampling: (source as any).constrainedSampling,
			executionMode: (source as any).executionMode,
			promptSnippet: (source as any).promptSnippet,
			promptGuidelines: (source as any).promptGuidelines,
			prepareArguments: (args) => prepareToolArguments(name, args, basePrepare),
			...compactToolRenderersFor(name),
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				const tools = getTools(ctx.cwd);
				try {
					const result = await (tools[name].execute as any)(toolCallId, params, signal, onUpdate, ctx);
					if (name === "bash") return shapeBashResult(result);
					if (name === "read") return shapeReadResult(result, (params ?? {}) as Record<string, unknown>);
					return result;
				} catch (error) {
					if (name === "bash") throw shapeBashError(error);
					throw error;
				}
			},
		});
	}

	register("read", seed.read);
	register("write", seed.write);
	register("edit", seed.edit);
	register(
		"bash",
		seed.bash,
		"Execute bash commands (`uv run python -c`, `make --help`, `ssh`, etc.)",
	);
	register("grep", seed.grep);
	register("find", seed.find);
	register("ls", seed.ls);

	pi.registerToolRenderer((name, next) => {
		if (!name.startsWith("muse_")) return next();
		const registered = new Set(pi.getAllTools().map((tool) => tool.name));
		const canonical = name.slice("muse_".length);
		if (registered.has(name) || canonical.startsWith("muse_") || !registered.has(canonical)) return next();
		if (canonical === "codemode") return compactCodemodeRenderers;
		if (canonical === "jobs") return compactToolRenderers("jobs", { icon: "$", summary: compactJobSummary });
		return owned.has(canonical) ? compactToolRenderersFor(canonical as ToolName) : next();
	});
}
