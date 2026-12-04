# Agent rules for my-pi

## Keep Anthropic as the default

In tracked `.pi/agent/settings.json`, `defaultProvider` stays `anthropic` and `defaultModel` stays an Anthropic model. Do not point either one at another provider, and do not change them while editing settings, `models.json`, or the install flow.

Most people who clone this repo have a Claude Code subscription, so their first session should start on Anthropic. Registering other providers in `models.json` and adding models to `enabledModels` is fine. Moving the default off Anthropic is not.

Untracked `userprofile.json` is personal data and may carry a different default for one machine. Keep that out of the tracked files.

## Never touch `~/.pi` directly

- Do **not** create, edit, copy, move, or delete anything under `~/.pi` (including `~/.pi/agent/`).
- Do **not** use `cp`, `rsync`, `ln`, redirects, or editors against `~/.pi/**`.
- The only way to install or update the live agent config is:

```bash
make install
```

Same command on Windows. Or call Node directly:

```bash
node scripts/pi.mjs install
```

Optional flags:

```bash
make install                  # overwrite protected config
make install ARGS="-h HOST"   # set models.json proxy host
make help                     # list targets
```

## Edit only the repo source

All agent config lives under this repository:

```text
.pi/agent/
```

Examples:

- extensions: `.pi/agent/extensions/`
- skills and themes: `.pi/agent/skills/`, `.pi/agent/themes/`
- global instructions: `.pi/agent/AGENTS.md`
- system replacement: `.pi/agent/SYSTEM.md`
- settings/models: `.pi/agent/settings.json`, `.pi/agent/models.json`, etc.
- decision models: `.pi/agent/deciders.json` (Jev/Clef/GLiDE/pplx registry for boolean guy, pruning, guards)

After changing source files, run `make install`. Install also merges repo `.pi/agent/auth.json` into `~/.pi/agent/auth.json` for `api_key` entries only (repo keys override, live-only keys stay). OAuth entries (`type: oauth`) never install from repo into live home.

`make setup` writes untracked `userprofile.json` (personalization data: settings, deciders, capability models, and api_key auth entries; OAuth entries stay out) and leaves tracked `.pi/agent` clean. `make install` merges that file onto the repo tree in a temp staging directory before copying to `~/.pi`. A stale or malformed profile never blocks install; affected sections warn and fall back to repo defaults. Edit `userprofile.json` directly or re-run `make setup` to regenerate it. Do not commit `userprofile.json` or `auth.json`.

## Sync live config back into the repo

To pull current live `~/.pi` state into this repository (reverse of install):

```bash
make sync
```

Or:

```bash
node scripts/pi.mjs sync
```

Optional flags:

```bash
make sync             # overwrite protected config in the repo
make sync ARGS="-p"   # also delete repo files missing from live (mirror/prune)
```

Sync copies extensions, skills, themes, and root config files. **Default is additive** (update/add only) so repo-only work is never wiped when live lags. Pass `-p` only when you intentionally want a live mirror. It skips runtime files (`bin/`, `sessions/`, `node_modules`, `package-lock.json`). `auth.json` merge: `api_key` both ways (incoming override, dest-only stay); oauth (`type: oauth`) one way only — live home into repo on sync. Nothing deleted. Keep `auth.json` gitignored.

## After install

Tell the user to run `/reload` or `/restart` inside pi so the running session picks up changes. Do not attempt to mutate the live `~/.pi` tree yourself.
