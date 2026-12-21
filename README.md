<div align="center">

<img src="./design/hypergit-mark.svg" alt="hypergit mark" width="76" height="76" />

# hypergit — superhypersource

[![Live Workbench](https://img.shields.io/badge/Live_Workbench-GitHub_Pages-22D3EE?style=flat-square&logo=github)](https://superhypersource.github.io/hypergit/)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-A78BFA?style=flat-square)](./LICENSE)
[![Design: CC-BY-SA 4.0](https://img.shields.io/badge/Design-CC--BY--SA_4.0-34D399?style=flat-square)](./design/LICENSE)

**Live Web Workbench:** https://superhypersource.github.io/hypergit/

Clean-room, Hyper Open-Source, obsidian dark-mode Git workbench, TUI mirror, Node CLI, and stdio MCP server for [`superhypersource`](https://github.com/superhypersource).

**Built in public & Co-architected with Gemini**, powered by `opencode` + **REA (Research → Engineer → Audit)** + **Craft Anything** clean-room methodology.

<img src="./design/workbench-preview.png" alt="Hypergit — Obsidian Git Workbench Stitch Preview" width="900" />

</div>

---

## Architecture Overview

`hypergit` uses a **single deterministic core** shared across all three user and agent surfaces:

```text
hypergit/
├── src/core/       # Pure, runtime-agnostic Git workbench engine (DAG layout, diff, PR gates, secret scan)
├── src/            # Obsidian dark-mode React + TypeScript + Vite command-palette-first web UI & TUI mirror
├── cli/            # Clean-room Node CLI (`hypergit`) + local HTTP bridge for live repo inspection
├── mcp/            # Native stdio JSON-RPC 2.0 MCP server exposing every Git action as an MCP tool
├── rust/           # Phase 2 clean-room Rust crate (`hypergit_core`) for native graph, diff, and entropy checks
└── design/         # Open SVG marks, branch glyphs, and obsidian design tokens (CC-BY-SA 4.0)
```

Every capability (`inspect_repo`, `visual_diff`, `branch_graph`, `pr_review`, `secret_check`) executes through `src/core/engine.ts`, guaranteeing identical behavior across the Web UI, CLI (`--json` / `--tui`), and MCP `stdio` server.

---

## Build & Serve the Web Workbench

```bash
npm install
npm run dev       # Start Vite dev server
npm run typecheck # Verify TypeScript types (web + CLI)
npm run build     # Build static production bundle (dist/)
```

Serve the built static output (`dist/`) with any static HTTP server (opening `index.html` directly from `file://` may be restricted by browser CORS rules):

```bash
npx serve dist
```

### Workbench Shortcuts
- `Cmd/Ctrl + K` or `/` — Open Command Palette
- `1`–`4` — Switch between **Workbench (Graph & Diff)**, **PR Gates**, **Secret Check**, and **MCP Console**
- `j` / `k` — Step commits · `d` — Toggle Split/Unified diff · `t` — Toggle TUI Mirror · `?` — Keyboard map

## Build & Run the Node CLI and MCP Server

```bash
npm run build:cli
node dist-cli/cli/hypergit.js inspect --demo --tui
node dist-cli/cli/hypergit.js graph --demo --tui
node dist-cli/cli/hypergit.js diff --demo --tui
node dist-cli/cli/hypergit.js pr-review --demo --json
node dist-cli/cli/hypergit.js secret-check --demo --json
```

Start the native MCP stdio server (for `opencode`, `REA`, or `Gemini CLI`):

```bash
node dist-cli/mcp/server.js --demo
```

### MCP Stdio Contract

`hypergit`, `devstack-box`, and `super-cli` share one zero-dependency MCP stdio contract:

- **Protocol version:** `2025-03-26` advertised in `initialize`.
- **Framing & ordering:** Newline-delimited JSON-RPC 2.0 over `stdin`/`stdout`, processed sequentially with `for await (const line of rl)` so replies never arrive out of order. Diagnostics go strictly to `stderr`.
- **Validation & standard methods:** Invalid JSON returns `-32700`, non-object or non-`2.0` frames return `-32600`, notifications without `id` return `null` (no stdout frame), `ping` returns `{}`, and unknown methods return `-32601`.
- **Pure handler:** `mcp/server.ts` exports `handleMcpMessage` for direct `node --test` conformance testing alongside `structuredContent` tool responses.

Or connect the web workbench to a local repository via the `Connect Git` button (GitHub Live, local `.git` folder picker, or local CLI bridge):

```bash
node dist-cli/cli/hypergit.js bridge --repo /path/to/your/repo
```

## Phase 2 Rust Core

```bash
cd rust
cargo test
```

## Licensing

- Code (`src/`, `cli/`, `mcp/`, `rust/`): `AGPL-3.0-or-later` (see [LICENSE](./LICENSE))
- Visual Design & Tokens (`design/`): `CC-BY-SA-4.0` (see [design/LICENSE](./design/LICENSE))
