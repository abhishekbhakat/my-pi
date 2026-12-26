---
name: browser-use
description: Drive local Blood Browser with open-source Browser Use CLI via CDP. Use for web interaction, DOM extraction, and form testing. No Chrome or cloud fallback.
---

# Browser Use

Install CLI if missing: `uv tool install 'browser-use==1.0.8'`. See [upstream CLI skill](https://github.com/browser-use/browser-use/blob/94784c1f7ecb6b0a5f565b7f9fba59e395b7e048/skills/browser-use/SKILL.md) for helpers and diagnostics.

## Local Blood Browser only

1. Start `blood-browser serve --cdp --host 127.0.0.1 --port 19222` in managed job. Verify that job is listening before connecting.
2. Pass `BU_CDP_URL=http://127.0.0.1:19222` on every browser CLI call. Unset `BU_CDP_WS` and use unique `BU_NAME` per task so stale settings or daemons cannot redirect connection.
3. If Blood Browser fails or lacks required feature, stop and report limit. Never fall back to Chrome, Chromium, Browser Use Cloud, or another remote browser. Ignore upstream cloud and Chrome instructions.

For Python SDK, pass `Browser(cdp_url='http://127.0.0.1:19222')` explicitly. Never use bare `Browser()` or omit browser when creating an `Agent`. Supply an explicit local model for agent runs; do not use default Browser Use model gateway.

## Blood Browser smoke test

```bash
env -u BU_CDP_WS BU_CDP_URL=http://127.0.0.1:19222 BU_NAME="blood-browser-smoke-$$" BH_TAB_MARKER=0 browser-use <<'PY'
new_tab('data:text/html,<title>Blood Browser smoke test</title><h1>CDP works</h1>')
print(page_info())
PY
```

Stop managed Blood Browser job when done. Expect minor layout differences from Chrome; use Chrome separately for pixel-exact visual checks.
