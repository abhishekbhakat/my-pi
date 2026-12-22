---
name: atlassian
description: >-
  Access Atlassian Jira and Confluence through the official Atlassian MCP
  server with local metadata caching. Use when the user asks to find, read,
  create, or update Jira issues, Confluence pages, or other Atlassian content.
---

# Atlassian

Endpoint: `https://mcp.atlassian.com/v2/mcp`. Transport: OAuth via pinned `mcp-remote` stdio proxy in `mcp-config.json`. Config holds no tokens.

## Authorize

On first use, expired access, or auth error, agent runs this directly (do not ask user to run it):

```bash
npx -y -p mcp-remote@0.15.2 mcp-remote-client https://mcp.atlassian.com/v2/mcp --transport http-only --auth-timeout 300 --client-metadata-url https://pi.dev/oauth/client.json --callback-path /callback
```

Browser opens; tell user to approve there. Never print auth URL, codes, or tokens. Proxy owns `~/.mcp-auth`; never read, print, or delete it.

## Local cache (default ON)

Toggle with `/atlassian-cache [on|off|status]` (alias `/atlasian-cache`) or `<product> cache on|off|status`. Stored locally at `~/.pi/agent/atlassian-cache/` (override `ATLASSIAN_CACHE_DIR`), untracked by git, `make install`, and `make sync`.

Scopes (`jira` and `confluence` share all scopes; omit `--cloud <id>` only when one cached site exists):
- `--global`: MCP `tools`, `sites`, `direct_tools`, `deferred_operations`, `cli_notes`
- `--shared`: per-site `site`, `users`, `teams`
- `--project <KEY>`: Jira board, `issue_types`, `custom_fields`, `transitions`, `sprints`
- `--space <KEY>`: Confluence `space` metadata and `pages` index (`id`, `title`, `parentId`, `url`, `version`, `updatedAt`, `cachedAt`, `labels`)

```bash
jira cache status | on | off | refresh
jira cache list [--cloud <id>]
jira cache get (--global|--shared|--project <KEY>|--space <KEY>) [--cloud <id>] [--key <dot.path>]
jira cache set <scope> [--cloud <id>] (--args '<json>'|--args-file <path>) [--key <dot.path>] [--merge]
jira cache delete <scope> [--cloud <id>] [--key <dot.path>]
jira cache clear (--all|--global|--cloud <id>|--project <KEY>|--space <KEY>)
```

Read-through (ON, default config, no `--no-cache`): `tools` (24 h TTL) and `sites` (7 d TTL, clean JSON only). Pass `--no-cache` to bypass. `get`, `search`, `discover`, `describe`, and `call` always hit live MCP. When cache is OFF, `cache get`/`set`/`refresh` skip I/O and live commands bypass cache; `status`, `delete`, and `clear` still run.

## Cache-first workflow

1. Check `<product> cache list` and `cache get` (`--global`, `--shared`, `--project`, or `--space`) before calling `sites`, `discover`, `listJiraBoards`, `searchTeams`, `lookupJiraAccountId`, or Confluence space/page searches.
2. On miss, staleness flag, or failure, run live MCP calls, then persist durable discoveries via `cache set ... --merge`.
3. Jira sprints: refresh when `end_date` passed, `sprintsStale` is true, or sprint assignment fails.
4. Confluence pages: use cached space/page metadata to locate IDs and hierarchy. Always call live `getConfluenceContent` before updating a page to verify current `version`. Immediately update or delete `--key pages.<pageId>` after create, update, or delete.
5. Never cache raw Confluence page bodies (`storage`, `atlas_doc_format`), secrets/tokens, or `~/.mcp-auth`. Caps: 256 KB/file, 8 KB/string. Keep org-specific IDs out of tracked repo files.

## Jira and Confluence CLIs

`jira` and `confluence` are on PATH:

```bash
jira sites [--no-cache]
jira tools [--all] [--no-cache]
confluence tools [--all] [--no-cache]
jira describe searchJiraIssuesUsingJql
confluence describe searchConfluence
jira search --args '<json-object>'
confluence get --args-file /path/to/arguments.json
jira discover --args '<json-object>'
jira call executeRead --args-file /path/to/arguments.json
```

`get` and `search` alias primary read tools. Pass required schema args including `cloudId`. Use `--args-file` for large or sensitive JSON. For deferred ops, inspect `discover` schema (or cached `deferred_operations`), then call `executeRead`, `executeWrite`, or `executeDestructive`. `call` requires `--write` for write/unknown tools and `--destructive` for destructive tools; never call either without explicit user request. On auth failure, rerun Authorize.
