export const GITOUT_MODES = ["allow", "no-stage", "readonly", "deny"] as const;
export type GitoutToolMode = typeof GITOUT_MODES[number];

export interface CapabilityDef {
	/** Coder default overrides the session mode unless the call specifies gitout. */
	gitout?: GitoutToolMode;
	name: string;
	toolName: string;
	label: string;
	description: string;
	model: string;
	systemPrompt: string;
	file: string;
	promptSnippet?: string;
	promptGuidelines: string[];
	includeConversation: boolean;
	includeTree: boolean;
	includeGitStatus: boolean;
	includeGitDiff: boolean;
	includeChangedFiles: boolean;
	includeTimeline: boolean;
	timelineModel: string;
	timelineReasoningEffort?: string;
	maxContextChars: number;
	maxConversationChars: number;
	maxTreeChars: number;
	maxTimelineChars: number;
	maxFiles: number;
	maxCodeFileChars: number;
	maxStructuredFileChars: number;
	ignorePaths: string[];
	reasoningEffort?: string;
	/** When true, directory paths expand into ranked source files for Path Context. */
	expandDirectories: boolean;
	/** Max auto-picked files per expanded directory. */
	expandFilesPerDir: number;
	/** When true, one retry if the model opens with a no-tools/can't-read refusal. */
	refusalRetry: boolean;
	/** Opt-in in-process tools the scout may call (currently only "read"). */
	scoutTools?: string[];
	/** Max model rounds that may emit scout tool calls before a forced text report. */
	maxToolRounds?: number;
}

export interface CapabilityToolInput {
	/** Per-run override takes precedence over coder.md and the session mode. */
	gitout?: GitoutToolMode;
	task: string;
	paths?: string[];
	includeConversation?: boolean;
	includeTree?: boolean;
	includeDiff?: boolean;
	includeTimeline?: boolean;
	/** When true, only staged/cached git changes (used by /patch-review command). */
	stagedOnly?: boolean;
	previewLines?: number;
}

export interface CapabilityContextSection {
	title: string;
	content: string;
}

export interface CapabilityContextBundle {
	sections: CapabilityContextSection[];
	autoPaths: string[];
	fileContents?: Record<string, string>;
	/** True when commit_message found an empty staged index (skip model call). */
	stagedEmpty?: boolean;
	/** Count of Path Context blocks that are real file bodies (kind code/structured). */
	pathCodeFiles?: number;
	/** Workspace-relative files auto-expanded from directories. */
	expandedFiles?: string[];
}
