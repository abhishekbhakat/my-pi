# AGY CLI relay design

## Chat lifetime

`process.ts` writes the temporary `pi-bridge` agent file (with `excludeDefaultComponents: true`, `tools: []`, and `commandExecutionPolicy: off`) inside a private temporary directory and launches AGY with newline-delimited JSON over stdin and stdout, session-only lightweight `--settings`, and process-local `AGY_CLI_*` env toggles. The extension never writes global AGY config under `~/.gemini/**`. Before sending the first message, Pi checks that AGY selected the configured agent and did not enable automatic permission approval.

Pi reuses one AGY process across human turns and tool continuations. Session changes, compaction, `/tree` navigation, and model changes close the previous chat and open a fresh one from the current Pi transcript. When you change the thinking level for the same model and that selects a different AGY variant, Pi ends the idle AGY process and resumes the same AGY conversation with `--conversation` and the new `--model` variant in the same temporary directory with the same session-only settings and process-local environment. Resumed requests keep the existing conversation ID, cumulative usage baseline, and prior notices without replaying the transcript. Capability requests and requests that disable tool use get separate chats without tool access.

After AGY exits, Pi uses `agy conversations clean` to remove the local conversation by full ID. Session shutdown waits for pending cleanup, including when the custom `/delete` or `/xdelete` command closes the session. If the command fails or exceeds its five-second timeout, AGY may leave the conversation on disk. Pi does not scan or delete conversations from earlier runs.

Each provider request has a 240-second timeout. Pi does not count tool cycles toward a turn limit.

## Catalog and dispatch

Pi sends its workspace instructions, including the skill list, and full tool definitions on the first request of each AGY chat. Pi tracks the two blocks separately and omits each one until its content changes. The same rule applies to tool continuations and corrections. If a payload hook changes the message, Pi resends both blocks on the next request because the replacement may omit or override them.

`wire.ts` reads the trailing action block, checks tool names against the active catalog, and checks required arguments and declared top-level JSON types. A failed check rejects the whole batch. Pi can send up to two correction messages for the human turn. If AGY still returns an invalid block, Pi shows the last reply as text without running any calls from it.

`index.ts` emits valid calls in order in one assistant message. Pi sends the tool results together as transcript data and shows a final text reply once. Tool schema checks do not authorize an action. Pi still applies its tool execution checks.

After a reply, Pi looks for a thinking summary in AGY's local SQLite conversation database under `~/.gemini/antigravity-cli/conversations/`. Pi shows any summary it finds in a thinking block, along with any prose before a tool action block. The summary depends on AGY's database format and when AGY writes the response. Pi does not stream the summary or include thinking blocks when it sends the transcript back to AGY.

## Transcript replay

Pi sends workspace instructions, tool definitions, and tool result text without imposing an input size limit or shortening them. In a fresh AGY chat, Pi sends the latest user message and any messages that follow it before the earlier transcript. Pi labels both sections and keeps messages in chronological order within each section.

AGY can still truncate its input. A probe with Hydrogen at low kept the tail of a roughly 150 KB message and lost it at 200 KB. The model's context window does not guarantee that AGY will accept an individual message of that size.

## Token usage

AGY reports cumulative conversation counters, which Pi converts to per-request usage and caps cached tokens at the request's prompt count. If Pi requests a correction, it counts output and reasoning across replies and uses the final reply's context size for compaction.

## Data boundary

AGY receives Pi workspace instructions, the workspace path, the tool catalog, and either the transcript or the messages since AGY's last reply. Google receives this data through AGY, including any file contents or sensitive values that appear in tool results. Review what you send before working with private data.

Pi passes AGY an allowlist of parent environment variables plus a fixed set of process-local `AGY_CLI_*` toggles (arbitrary user `AGY_*` variables are not inherited). It configures the bridge agent with `excludeDefaultComponents: true` (omitting AGY's default skills, rules, MCP server list, and subagent prompt sections for this agent), `tools: []`, and `commandExecutionPolicy: off`, and starts AGY with `--mode plan`, `--sandbox`, and session-only lightweight `--settings` (never saved to disk, including runtime `permissions.deny` rules for file, shell, URL, and MCP actions). The extension does not write global AGY config under `~/.gemini/**`. Pi still closes the process on a native tool or subagent event. Treat this as detection after AGY reports activity. It cannot prove a tool did not start or that AGY cannot access host files.
