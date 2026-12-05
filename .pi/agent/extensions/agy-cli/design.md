# AGY CLI relay design

## Chat lifetime

`process.ts` launches AGY from a private temporary directory and uses newline-delimited JSON over stdin and stdout. Before sending the first message, Pi checks that AGY selected the configured agent and did not enable automatic permission approval.

Pi reuses one AGY process across human turns and tool continuations. A session start or either compaction hook closes the previous chat. The next request opens a fresh chat with the current Pi transcript. Changing the model or thinking level also opens a fresh chat if it changes the selected AGY variant. Capability requests and requests that disable tool use get separate text-only chats.

Each provider request has a 240-second timeout. Pi does not count tool cycles toward a turn limit.

## Catalog and dispatch

On the first message of each chat, Pi sends tool names, descriptions, argument schemas, and a reminder of the fenced JSON format. On later messages, Pi sends names alone unless the serialized definitions change. If a payload hook changes the outgoing message, Pi sends the full definitions again on the next request.

`wire.ts` reads the trailing action block, checks tool names against the active catalog, and checks required arguments and declared top-level JSON types. A failed check rejects the whole batch. Pi can send up to two correction messages for the human turn. If AGY still returns an invalid block, Pi shows the last reply as text without running any calls from it.

`index.ts` emits valid calls in order in one assistant message. Pi shows the prose before the action block as thinking, sends the tool results together as transcript data, and shows a final text reply once. Tool schema checks do not authorize an action. Pi still applies its tool execution checks.

## Data boundary

AGY receives Pi workspace instructions, the workspace path, the tool catalog, and either the transcript or the messages since AGY's last reply. Google receives this data through AGY, including any file contents or sensitive values that appear in tool results. Review what you send before working with private data.

Pi passes AGY an allowlist of environment variables and configures `tools: []`, `commandExecutionPolicy: off`, plan mode, and `--sandbox`. Pi closes the process on a native tool or subagent event. Treat this as detection after AGY reports activity. It cannot prove a tool did not start or that AGY cannot access host files.
