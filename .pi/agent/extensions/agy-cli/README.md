# AGY CLI chat relay

Select `agy-cli/gemini-4-neon`, `agy-cli/gemini-4-carbon`, or `agy-cli/gemini-helium` in Pi. Use Pi's thinking picker to select the AGY variant. All three models offer `low`, `medium`, and `high`; Neon and Helium also offer `xhigh`. Pi passes the variant as `--model` without an `--effort` flag.

## Tool requests

AGY replies in text. To request a Pi tool, AGY ends its reply with one ```` ```pi-actions ```` fenced JSON block containing a `{"tool", "args"}` object or an array of those objects for independent actions:

```pi-actions
{"tool":"read","args":{"path":"README.md"}}
```

Ordinary Markdown code blocks (including ```` ```json ```` and tool-shaped examples) stay text and are not executed. Pi validates each requested action against its active tool list and the tool's full declared JSON Schema in `wire.ts` (without coercing values, filling defaults, or stripping fields). Pi runs valid calls through its tool pipeline and returns the results, including refusals. Invalid ```` ```pi-actions ```` blocks get up to two corrections per turn, and any failed check rejects the whole batch. If the block is still invalid, Pi shows AGY's last reply and runs none of its actions. A reply without a trailing ```` ```pi-actions ```` block ends the turn as text. There is no tool-cycle cap.

## Data and permissions

Pi configures the temporary `pi-bridge` agent with `excludeDefaultComponents: true` (dropping AGY's default skills, rules, MCP server list, and subagent prompt sections for this agent), `tools: []`, and `commandExecutionPolicy: off`. It launches AGY in plan mode with `--sandbox`, session-only lightweight `--settings` (including runtime `permissions.deny` rules for file, shell, URL, and MCP actions), and a limited environment with process-local `AGY_CLI_*` toggles. The extension does not write global AGY configuration under `~/.gemini/**`. Only `/agy-clear` deletes AGY data there, after you confirm. Pi still closes the chat if AGY reports a native tool step or subagent step. That check cannot undo an action that started, and the launch flags do not establish OS-level isolation.

Google receives the workspace instructions, workspace path, tool catalog, and transcript excerpts you send through AGY. Those excerpts can include tool results and refusals. Use a workspace whose contents you can share with Google.

## Long transcripts and progress

AGY 1.6.0 drops everything after about the first 192 KB of one message, without an error. Pi never sends a message over 150,000 bytes. It sends a longer transcript in parts and requires AGY to echo a random `END` code after each part, so a cut part stops the turn instead of losing history.

Pressing Esc or interrupting a helper keeps the AGY conversation, and the next turn resumes it with `--conversation`. While AGY works, Pi streams its thinking summary and reply text and shows the current phase in the working line.

## Commands

`/agy-clear` deletes AGY CLI data under `~/.gemini/antigravity-cli` after you confirm. It keeps `settings.json`, `bin`, `mcp`, and `antigravity-oauth-token`, so AGY stays configured and signed in. It deletes saved conversations, their `brain` folders, and log files right away, but skips any conversation another process has open. It deletes everything else, including `history.jsonl`, `knowledge`, `cache`, and `conversation_summaries.db`, only when no other `agy` process is running. Otherwise it reports how many are running. Close the other AGY sessions and run it again. Other Pi sessions that lose their AGY conversation start a fresh chat on their next turn and replay their history from Pi's transcript.

See [design.md](design.md) for chat resets, delivery in parts, progress, and tool catalog delivery.
