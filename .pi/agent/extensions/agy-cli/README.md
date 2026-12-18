# AGY CLI chat relay

Select `agy-cli/gemini-4-neon`, `agy-cli/gemini-4-carbon`, or `agy-cli/gemini-4-hydrogen` in Pi. Use Pi's thinking picker to select the AGY variant. All three models offer `low`, `medium`, and `high`; Neon and Hydrogen also offer `xhigh`. Pi passes the variant as `--model` without an `--effort` flag.

## Tool requests

AGY replies in text. To request a Pi tool, AGY ends its reply with one fenced JSON block containing a `{"tool", "args"}` object or an array of those objects for independent actions:

```json
{"tool":"read","args":{"path":"README.md"}}
```

Pi checks the batch against its active tool list and the declared argument requirements and types in `wire.ts`. Pi runs valid calls through its tool pipeline and returns the results, including refusals. Invalid blocks get up to two corrections per turn. If the block is still invalid, Pi shows AGY's last reply and runs none of its actions. A reply without an action block ends the turn as text. There is no tool-cycle cap.

## Data and permissions

Pi configures the temporary `pi-bridge` agent with `excludeDefaultComponents: true` (dropping AGY's default skills, rules, MCP server list, and subagent prompt sections for this agent), `tools: []`, and `commandExecutionPolicy: off`. It launches AGY in plan mode with `--sandbox`, session-only lightweight `--settings` (including runtime `permissions.deny` rules for file, shell, URL, and MCP actions), and a limited environment with process-local `AGY_CLI_*` toggles. The extension does not write global AGY configuration under `~/.gemini/**`. Pi still closes the chat if AGY reports a native tool step or subagent step. That check cannot undo an action that started, and the launch flags do not establish OS-level isolation.

Google receives the workspace instructions, workspace path, tool catalog, and transcript excerpts you send through AGY. Those excerpts can include tool results and refusals. Use a workspace whose contents you can share with Google.

## Long transcripts and progress

AGY 1.6.0 drops everything after about the first 192 KB of one message, without an error. Pi never sends a message over 150,000 bytes. It sends a longer transcript in parts and requires AGY to echo a random `END` code after each part, so a cut part stops the turn instead of losing history.

Pressing Esc or interrupting a helper keeps the AGY conversation, and the next turn resumes it with `--conversation`. While AGY works, Pi streams its thinking summary and reply text and shows the current phase in the working line.

See [design.md](design.md) for chat resets, delivery in parts, progress, and tool catalog delivery.
