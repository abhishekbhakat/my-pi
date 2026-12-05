# AGY CLI chat relay

AGY 1.5.24 still advertises native tools, and a benign chat does not prove that AGY cannot use them. E1 and E1b in `design.md` have not run.

Design, evidence, experiments, and open questions live in `design.md`.

## How it works

The provider holds one AGY chat for the Pi session. It sends further NDJSON user messages on the same stdin across tool cycles and human turns. If the process exits, Pi opens a fresh chat and seeds it from the current transcript. Both `session_before_compact` and `session_compact` close the process and discard its conversation ID. The next request sends the compacted transcript to a new chat. Abort closes the affected process, and shutdown closes the session chat. Capability calls and requests with tool use disabled get a separate text-only chat.

The extension runs this command from a private temporary directory:

```sh
agy --agent pi-bridge --print= --input-format stream-json --output-format stream-json --print-timeout 240s --disable-slash-commands --model <slug> --mode plan --sandbox
```

The workspace contains a `.agents/agents/pi-bridge.md` definition with `tools: []` and `commandExecutionPolicy: off`. The extension adds no MCP configuration or permission override. It waits for `init.agent` to identify `pi-bridge` and refuses `always-proceed` before sending the transcript. A native AGY tool or subagent event closes the process. That reaction cannot prevent a tool from having already started.

When Pi tools are active, Pi calls OpenRouter's `qwen/qwen4-35b-a3b:nitro` with reasoning effort `none`. Configure an OpenRouter API key in Pi or set `OPENROUTER_API_KEY`. Pi passes the user's request, AGY's latest message, available tool definitions, and up to three recent Pi tool results. The bridge model may request one Pi tool, send text to AGY, or end the turn. Pi dispatches tool calls through its own pipeline and sends the tool result, including refusals, to AGY as a user message. A human turn can make six AGY requests.

Pi shows each AGY reply in a thinking block and repeats the final reply as the visible answer. Pi hides OpenRouter prose and never converts Pi tool results into thinking blocks. The AGY reply must pass transport checks before Pi displays it.

## Evidence and limits

- `verified-1.5.24`: A live `gemini-4-neon-low` run accepted two NDJSON user messages on the same stdin. Both results returned `SUCCESS` with the same conversation ID. The second reply recalled a word from the first prompt. Closing and reopening produced a different ID.
- `observed-not-proven`: The three benign smoke turns emitted no native tool steps. Both init events still advertised built-ins and reported `request-review`. Neither `tools: []` nor AGY's `--sandbox` proves OS isolation.
- `verified-e2e`: The OpenRouter model drives pi's native tool calling. A full pi run on 2026-12-05 produced a pi `read` call, relayed the result to AGY, and returned AGY's answer as the visible text.
- `hypothesis`: The route translates AGY requests reliably beyond the single verified case. Unit tests use a stub bridge model, and the compaction hooks were exercised with a stub.
- `hypothesis`: AGY can authenticate and chat inside a separately enforced OS sandbox without access to workspace files. E1 and E1b in `design.md` have not run.

Google receives Pi instructions, transcript excerpts, and relayed tool results. OpenRouter receives the data described above. AGY starts with a limited set of environment variables, excluding the OpenRouter key. Do not send real workspace data until you have reviewed what each provider receives and verified containment.

## Reproduce the smoke test

From `.pi/agent/extensions`, run `bun agy-cli/smoke.ts` with an authenticated AGY CLI. The test sends synthetic text and prints the raw init and result events. It does not call OpenRouter or install the extension.

Select `agy-cli/gemini-4-neon`, `agy-cli/gemini-4-carbon`, or `agy-cli/gemini-4-hydrogen` in Pi. Use Pi's thinking picker to select the AGY variant. All three offer `low`, `medium`, and `high`; Neon and Hydrogen also offer `xhigh`. Changing the effort opens a fresh AGY conversation seeded from the Pi transcript.
