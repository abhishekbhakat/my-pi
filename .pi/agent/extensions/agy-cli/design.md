# AGY CLI relay design

## Chat lifetime

`process.ts` writes the temporary `pi-bridge` agent file (with `excludeDefaultComponents: true`, `tools: []`, and `commandExecutionPolicy: off`) inside a private temporary directory and launches AGY with newline-delimited JSON over stdin and stdout, session-only lightweight `--settings`, and process-local `AGY_CLI_*` env toggles. The extension never writes global AGY config under `~/.gemini/**`. Before sending the first message, Pi checks that AGY selected the configured agent and did not enable automatic permission approval.

Pi reuses one AGY process across human turns and tool continuations. Session changes, compaction, `/tree` navigation, and model changes close the previous chat and open a fresh one from the current Pi transcript. When you change the thinking level for the same model and that selects a different AGY variant, Pi ends the idle AGY process and resumes the same AGY conversation with `--conversation` and the new `--model` variant in the same temporary directory with the same session-only settings and process-local environment. Resumed requests keep the existing conversation ID, cumulative usage baseline, and prior notices without replaying the transcript. Capability requests and requests that disable tool use get separate chats without tool access.

When you press Esc, steer a helper with an interrupt, or a request times out, Pi stops the AGY process and keeps the conversation on disk. The next turn resumes it with `--conversation` and sends every Pi message after AGY's last completed reply. AGY can see a message twice after a resume, but it does not miss one. Pi resumes only a chat that already holds the transcript and a request it sent as one message. An abort during the first replay or during delivery in parts closes the chat, and the next turn starts a fresh one. A resume fails when AGY no longer has the conversation. AGY 1.6.0 then returns an `ERROR` result (`conversation "<id>" not found`) before `init`. In that case, Pi closes the chat and starts a fresh one in the same turn, replaying the transcript.

When Pi closes a chat and AGY exits, Pi uses `agy conversations clean` to remove the local conversation by full ID. Session shutdown waits for pending cleanup, including when the custom `/delete` or `/xdelete` command closes the session. If the command fails or exceeds its five-second timeout, AGY may leave the conversation on disk. `agy conversations clean` also leaves the conversation's `brain/<id>` folder behind. Pi does not scan or delete conversations from earlier runs unless you run `/agy-clear`.

`/agy-clear` (`clear.ts`) deletes AGY CLI data after you confirm. It refuses while a turn runs and needs an interactive confirmation. It first closes this session's AGY chat. Then it runs `agy conversations list --limit 0` to find conversations open in another process. A row it cannot parse counts as open. Next it runs `agy conversations clean --older-than 1s --yes`, removes `brain/<id>` folders of conversations that are not open, and removes the files in `log/`. If `pgrep -x agy` finds no other AGY process, it also removes every top-level entry under `~/.gemini/antigravity-cli` except `AGY_KEEP`: `settings.json`, `bin`, `mcp`, and `antigravity-oauth-token`. Otherwise it leaves that shared data and reports how many processes are running. It refuses a folder whose real path does not end in `.gemini/antigravity-cli`, and `rm` removes symlinks without following them. A failed `list` or `clean` stops it before it deletes anything else.

Each AGY request has its own 240-second timeout, including each history part and each resume. Pi does not count tool cycles toward a turn limit.

## Catalog and dispatch

Pi sends its workspace instructions, including the skill list, and full tool definitions on the first request of each AGY chat. Pi tracks the two blocks separately and omits each one until its content changes. The same rule applies to tool continuations and corrections. If a payload hook changes the message, Pi resends both blocks on the next request because the replacement may omit or override them.

`wire.ts` reads the trailing action block, checks tool names against the active catalog, and checks required arguments and declared top-level JSON types. A failed check rejects the whole batch. Pi can send up to two correction messages for the human turn. If AGY still returns an invalid block, Pi shows the last reply as text without running any calls from it.

`index.ts` emits valid calls in order in one assistant message, after any prose that preceded the action block. Pi sends the tool results together as transcript data. Tool schema checks do not authorize an action. Pi still applies its tool execution checks.

## Progress

AGY 1.6.0 prints nothing on stdout while the model thinks, then streams the reply as `text_delta` events. It does write a thinking summary into its local SQLite conversation database under `~/.gemini/antigravity-cli/conversations/` and extends it as the model thinks. A probe at Neon medium saw the summary grow from 318 to 1,609 characters over 14 seconds before the first reply text.

While a request runs, Pi waits for AGY to report the request's `user_input` step on stdout, then reads the summary once a second from the newest response step after it, and streams it as a thinking block. AGY's step indexes on stdout keep an earlier request's summary out of the new reply. A read-only open of the database fails while AGY has no write-ahead log files beside it, and Pi treats that as no summary yet. When reply text arrives, Pi streams it as text. Pi holds back everything from the first fence line, because a trailing fenced JSON block is a tool request, and shows the held text only when the reply ends as an answer. Main turns also set Pi's working line to the current phase: starting, resuming, sending a history part, thinking, or writing. The summary depends on AGY's database format. Pi does not include thinking blocks when it sends the transcript back to AGY.

## Transcript replay

Pi sends workspace instructions, tool definitions, and tool result text without shortening them. AGY 1.6.0 keeps about the first 192,000 bytes of one user message and drops the rest without an error. In one fresh chat, a 1.1 MB replay kept 192,001 bytes and AGY replaced the remainder with `<truncated 914156 bytes>`, so the model lost the newest half of the session. Pi never sends AGY a single message larger than 150,000 bytes (`PART_BYTES` in `seed.ts`).

A message under that limit goes out as one message. In a fresh AGY chat, Pi sends the latest user message and any messages that follow it before the earlier transcript.

A larger message goes out in parts. Pi lays it out in chronological order with one JSON message per line, ending with the latest user message, and splits it at line breaks into bodies of at most 149,000 bytes. A message longer than one body continues in the next part. Pi sends parts 1 to N-1 one at a time. Each ends with the line `END <code>`, where the code is random, and AGY must reply with that code. If AGY cut a part, its last line is gone, so a missing code stops the turn with an error instead of continuing with missing history. Part N says all parts arrived and asks AGY to answer. Acknowledgement replies stay out of Pi's transcript.

Pi does not check a replay against a context limit before sending it. AGY's models accept about 1M tokens, while Pi registers them with a 262,144-token context window, the same limit `models.json` sets for the `antigravity` provider, to decide when to compact. A replay above that window, such as a large session after `/tree` navigation, still goes to AGY in parts. When AGY answers, Pi keeps the reply, sees prompt usage above the window, and compacts the session without retrying the turn.

## Token usage

AGY reports cumulative conversation counters, which Pi converts to per-request usage. AGY 1.6.0 counts uncached prompt tokens in `input_tokens` and cached ones in `cache_read_tokens`. A probe that sent two 39 KB messages and a short question reported 9,068, then 17,594 and 9,069, then 19,747 and 24,615. Each request's two deltas add up to the context AGY held, so Pi reports that sum plus output as the request's total tokens and compacts the session when it nears the context window. If Pi sends history parts or requests a correction, it counts output and reasoning across all replies and uses the final reply's context size for compaction.

## Data boundary

AGY receives Pi workspace instructions, the workspace path, the tool catalog, and either the transcript or the messages since AGY's last reply. Google receives this data through AGY, including any file contents or sensitive values that appear in tool results. Review what you send before working with private data.

Pi passes AGY an allowlist of parent environment variables plus a fixed set of process-local `AGY_CLI_*` toggles (arbitrary user `AGY_*` variables are not inherited). It configures the bridge agent with `excludeDefaultComponents: true` (omitting AGY's default skills, rules, MCP server list, and subagent prompt sections for this agent), `tools: []`, and `commandExecutionPolicy: off`, and starts AGY with `--mode plan`, `--sandbox`, and session-only lightweight `--settings` (never saved to disk, including runtime `permissions.deny` rules for file, shell, URL, and MCP actions). The extension does not write global AGY config under `~/.gemini/**`. Only `/agy-clear` deletes AGY data there, after you confirm. Pi still closes the process on a native tool or subagent event. Treat this as detection after AGY reports activity. It cannot prove a tool did not start or that AGY cannot access host files.
