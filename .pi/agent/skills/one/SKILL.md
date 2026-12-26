---
name: one
description: Install One and build, run, and verify cross-platform One apps. Use when the user mentions One, onestack.dev, one create, one dev, one check, one test, one verify, one build, one mcp, one/ui, one/data, or One native apps. Load only the official topic docs needed for the task.
compatibility: "Standalone binary for macOS Apple Silicon and Linux x64/arm64. Bun is optional."
allowed-tools: Bash(command -v one), Bash(one *)
metadata:
  source: https://onestack.dev/skill.md
  homepage: https://onestack.dev/
---

# One

Help install One, set up coding-agent skills and MCP, and get a project running.

## 1. Install One globally

Check whether One is installed first:

```sh
one --version
```

Option A (recommended): standalone `one` binary for macOS Apple Silicon and Linux x64/arm64. It needs no Node, Bun, npm, or sudo:

```sh
curl -fsSL https://onestack.dev/install.sh | sh
```

Verify the install and keep it up to date:

```sh
one --version
one upgrade
```

Option B (with Bun): install globally or launch the creator directly:

```sh
bun add -g one
# Or run without installing globally:
bunx one
```

## 2. Load One docs

Fetch the parent skill first for architecture, core conventions, and links to every topic doc:

- Parent skill: https://onestack.dev/skill.md

Every doc and native reference page is available as raw Markdown by appending `.md` to its URL. Pull only topics relevant to the current app:

- App model and One UI controls: https://onestack.dev/docs/app-model.md
- Styling, `style()`, values, and gestures: https://onestack.dev/docs/styling.md
- Portable CSS rules: https://onestack.dev/docs/css-the-good-parts.md
- Styling reference: https://onestack.dev/docs/styling-reference.md
- Routing, loaders, API routes, and deploy: https://onestack.dev/docs/routing.md
- Data, SQLite (`one/data`), and sync: https://onestack.dev/docs/data.md
- Native builds and OS services: https://onestack.dev/docs/native.md
- Native API index: https://onestack.dev/native/overview.md
- Testing, verification, and MCP: https://onestack.dev/docs/testing.md

## 3. Create or run a project

Scaffold a full cross-platform app with file routing, strict portable types, `AGENTS.md`, and local `.one/docs/`:

```sh
one create my-app
cd my-app
one dev
```

Or start from a single `index.tsx` in an empty directory and run `one dev` directly. No `package.json` is required.

Build native apps with prebuilt runtimes, downloaded automatically on the first build:

```sh
one build --target ios-simulator
one build --target macos
one build --target android
one build --target linux
```

## 4. Connect the local MCP server

Add `.mcp.json` to the One project root so a compatible client can query bundled local docs and run `one check` and `one verify`:

```json
{
  "mcpServers": {
    "one": {
      "command": "one",
      "args": ["mcp"]
    }
  }
}
```

## 5. Coding conventions

- Use semantic HTML (`main`, `section`, `button`, `input`), CSS or `style()` from `one`, `one/ui` controls, and `One.*` device services.
- Use `one/ui` lists, sheets, menus, dialogs, tabs, popovers, Canvas, ShaderEffect, and Camera where appropriate.
- Use One services for haptics, notifications, passkeys, and secure storage.
- Never import React Native UI primitives (`View`, `Text`, `StyleSheet`) or One v2, Vite, or Metro APIs unless migrating an existing React Native screen with `native.reactNative: true`.
- When an app should look like a Mac, iPhone, or Android app, use `one/macos` (AppKit), `one/ios` (SwiftUI), and `one/android` (Compose) components in `*.macos.tsx`, `*.ios.tsx`, and `*.android.tsx` files for its chrome and controls.
- Put heavy CPU work in a top-level `export async function` whose first statement is `'use background'`.

Example component:

```tsx
import { One, style } from 'one'

export function SaveBar({ onSave }: { onSave: () => void }) {
  return (
    <section {...bar}>
      <button {...primaryButton} onClick={() => {
        One.Haptics.impact('light')
        onSave()
      }}>
        Save changes
      </button>
    </section>
  )
}

const bar = style({ display: 'flex', gap: 12, alignItems: 'center' })
const primaryButton = style({ padding: '10px 16px', borderRadius: 10 })
```

## 6. Verification loop

Before finishing any app change, run:

- `one check` for portable HTML, JSX, CSS, imports, and TypeScript.
- `one test` for cross-target `*.one.test.ts` suites.
- `one verify` for a production build plus light/dark layout, accessibility, overflow, and frame-budget audit.

Run long development servers and builds as managed background jobs. Stop project servers when finished.
