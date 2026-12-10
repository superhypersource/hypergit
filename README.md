<div align="center">

<img src="./design/hypergit-mark.svg" alt="hypergit mark" width="76" height="76" />

# hypergit — superhypersource

Clean-room, Hyper Open-Source, obsidian dark-mode Git workbench, TUI mirror, Node CLI, and stdio MCP server for [`superhypersource`](https://github.com/superhypersource).

**Built in public & Co-architected with Gemini**, powered by `opencode` + **REA (Research → Engineer → Audit)** + **Craft Anything** clean-room methodology.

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
npm run build
```

Serve the built static output (`dist/`) with any static HTTP server (opening `index.html` directly from `file://` may be restricted by browser CORS rules):

```bash
npx serve dist
```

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
