---
name: monid-sft
description: >-
  Monid SFT (Simple Free Tools) via the `monid` CLI: 22 free ($0) public
  social-data endpoints for YouTube, TikTok, Instagram, Reddit and LinkedIn
  (profiles, search, posts, comments, transcripts). Use for free public
  social lookups instead of paid scraping. Live catalog:
  https://monid.ai/tools/sft and https://app.monid.ai/tools/sft.
  Triggers: "sft", "simple free tools", "free youtube transcript",
  "free tiktok profile", "free reddit comments", "linkedin people search".
keywords: [monid, sft, simple free tools, free, youtube, tiktok, instagram, reddit, linkedin, social, transcript]
---

# Monid SFT (Simple Free Tools)

SFT is Monid's own free-tier provider (`sft`): public social data, one simple
schema per endpoint, $0 per call. Listing and inspecting endpoints is free.
Running an endpoint still needs a Monid API key, but charges nothing.

- Live page: https://monid.ai/tools/sft (dashboard mirror: https://app.monid.ai/tools/sft)
- Live list without a key: `curl 'https://api.monid.ai/public/v1/endpoints?provider=sft&limit=100'`
- Limits per workspace: 300/day across all sft endpoints; 50/hour and 200/day
  shared across the instagram/youtube/tiktok/x/reddit/linkedin free tools.
  Public data only: private, deleted or unavailable target returns 404.

## Setup

The `monid` CLI (`npm install -g @monid-ai/cli`) is installed by `make install`
when the `browser` skill group is active. If `monid` is missing, ask the user
before installing it.

1. Get an API key at https://app.monid.ai (dashboard, API keys).
2. Add it in a terminal (never paste keys into chat):

```bash
monid keys add -k <key> -l pi
monid whoami
monid balance
```

## Workflow

Always inspect before running. Copy provider and endpoint strings exactly
from `discover` or `inspect` output; input field names come from the inspect
schema, never guess them.

```bash
monid discover -q "Sft" -j
monid inspect -p sft -e /free/youtube/transcript -j
monid run -p sft -e /free/youtube/transcript -i '<json-from-inspect-schema>' -j
```

- Large input: `-f <input.json>` instead of `-i`. Long jobs: add `-w`.
  Save result body: `-o <file>`. Save full run record: `--save <file>`.
- An empty result from one endpoint does not prove the data does not exist.
  Try the sibling endpoint for the same platform before giving up.

## Endpoints (provider `sft`, all free)

| Platform | Endpoint | Returns |
| --- | --- | --- |
| YouTube | `/free/youtube/channel` | Channel profile |
| YouTube | `/free/youtube/channel-videos` | Channel's latest videos |
| YouTube | `/free/youtube/video` | Video details |
| YouTube | `/free/youtube/search` | Video search |
| YouTube | `/free/youtube/transcript` | Video transcript |
| YouTube | `/free/youtube/comments` | Top comments on a video |
| TikTok | `/free/tiktok/profile` | Public TikTok profile |
| TikTok | `/free/tiktok/videos` | Account's latest videos |
| TikTok | `/free/tiktok/video` | Video details |
| TikTok | `/free/tiktok/search` | Video search |
| TikTok | `/free/tiktok/transcript` | Video transcript |
| TikTok | `/free/tiktok/comments` | Comments on a video |
| Instagram | `/free/instagram/profile` | Public Instagram profile |
| Instagram | `/free/instagram/posts` | Account's recent posts |
| Instagram | `/free/instagram/reels` | Account's recent reels |
| Instagram | `/free/instagram/comments` | Comments on a post |
| Reddit | `/free/reddit/user` | Reddit user's public profile |
| Reddit | `/free/reddit/post` | Reddit post |
| Reddit | `/free/reddit/comments` | Comments on a post |
| Reddit | `/free/reddit/search` | Post search |
| Reddit | `/free/reddit/subreddit-posts` | Subreddit hot/new/top posts |
| LinkedIn | `/free/linkedin/search` | People search by title, company or location |

This table is a snapshot. New sft endpoints appear on the live page first;
re-check with the public list URL above before claiming coverage is complete.

## Links

- Catalog page: https://monid.ai/tools/sft
- Dashboard: https://app.monid.ai/tools/sft
- General Monid skill shipped with the CLI: `monid skill get`
- CLI source: https://github.com/monid-ai/cli
