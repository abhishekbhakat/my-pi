---
name: tinyfish
description: 'TinyFish CLI (`tf`) for live web data in terminal: `tf search query "<q>" --pretty` for web search and `tf fetch content get <url> [<url>...] --pretty` for URL content extraction to clean markdown. Use whenever user needs web results, current facts, news, prices, dates, anything past training cutoff, or asks to fetch/read a URL. pi has no built-in MCP client, so `tf` CLI is the only TinyFish path here. Never wait for MCP tools to appear. Triggers: "use tinyfish", "search the web", "google", "look up online", "fetch this URL", "latest news", "what is the current".'
keywords: [tinyfish, tf, search, web search, fetch, url, browser agent, web agent, live data, doctor, upgrade]
---

# TinyFish

## Commands

Always use `tf` wrapper (`~/.pi/agent/bin/tf`, on PATH). Full nested subcommands are required.

Search, ranked results with snippets:

```bash
tf search query "<question or keywords>" --pretty
```

Flags: `--location`, `--language`, `--include-domains`, `--exclude-domains`, `--page`, `--pretty`.

Clean content from one or more URLs:

```bash
tf fetch content get <url> [<url>...] --pretty
```

Flags: `--format <markdown|html|json>`, `--links`, `--image-links`, `--per-url-timeout-ms <ms>`, `--highlights <query>` (beta, ranked verbatim snippets, max 10 URLs), `--max-snippets <1-20>`, `--max-characters <n>`, `--include-full-page-text`, `--if-none-match <etag>`, `--if-modified-since <http-date>`, `--include-etag-and-last-modified`, `--pretty`.

Drop `--pretty` to parse JSON. `results[].text` holds markdown body.

Other subcommands:

- `tf agent run [options] [goal]` / `tf agent batch` (browser automation)
- `tf browser session` (manage browser sessions)
- `tf profile`, `tf vault`, `tf wallet`, `tf upgrade`

Read `tf <subcommand> --help` before claiming capability absent.

Verified against CLI 0.47.2. pi ships no built-in MCP client; `connect` and `doctor` list `pi` for skill wiring only, not MCP tools.

## Credentials

Single source: `tinyfish-auth.json` beside this file (gitignored, install-copies it).

```json
{ "api_key": "sk-tinyfish-..." }
```

`tf` wrapper (`~/.pi/agent/bin/tf`) reads `api_key` from JSON, exports `TINYFISH_API_KEY`, and execs global `tinyfish`. Bare `tinyfish` without `tf` fails on credential unless `TINYFISH_API_KEY` is exported in env.

Update CLI when flags drift: `tinyfish upgrade` (or `npm i -g @tiny-fish/cli@latest`).

Key missing: ask user once. No blind retry. Do not run `tinyfish auth set` or `auth login`, which write a second plaintext key outside repo control. `tinyfish-auth.json` stays single source.

## Verify setup

```bash
tf doctor --harness pi --pretty
```

Real proof = live call. Run one `tf search query` or `tf fetch content get` and quote a returned title or snippet.

## Agent rules

1. Never echo key into chat, commits, logs, or tool output. Never `cat` the JSON.
2. Live `tf search query` or `tf fetch content get` works -> stop. Do not run `connect` or ask user to restart pi waiting for MCP tools.
3. Only run `tf connect` when user explicitly asks to wire another harness.
