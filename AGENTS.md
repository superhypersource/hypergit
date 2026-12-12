# AGENTS.md — Agent & Contributor Operating Guide for `hypergit`

**Organization:** [`superhypersource`](https://github.com/superhypersource)  
**Methodology:** `opencode` + **REA (Research → Engineer → Audit)** + **Craft Anything**

Welcome, coding agents (`opencode`, `REA`, `Gemini CLI`, and peer autonomous contributors).
This repository (`superhypersource/hypergit`) is designed to be operated and extended natively by both humans and agents.

## Architecture Map

- `src/core/` — Pure, runtime-agnostic TypeScript Git workbench engine (`types.ts`, `engine.ts`, `demoRepo.ts`, `gitBrowserConnector.ts`). Shared identically by the React web UI, Node CLI, and MCP server.
- `src/` — Obsidian dark-mode React + TypeScript + Vite command-palette-first web workbench & TUI mirror.
- `cli/` — Clean-room Node CLI (`hypergit`) supporting real local Git repositories, `hypergit bridge`, and `--demo` mode with `--json` and `--tui` output modes.
- `mcp/` — Native stdio JSON-RPC 2.0 Model Context Protocol server (`hypergit mcp`) exposing every Git action as an MCP tool.
- `rust/` — Phase 2 clean-room Rust crate (`hypergit_core`) for native DAG lane layout, hunk diff parsing, and Shannon-entropy secret scanning.
- `design/` — Open SVG marks, branch glyphs, and obsidian design tokens licensed under **CC-BY-SA 4.0**.

## Native Agent Commands (CLI & MCP Parity)

| Action                 | CLI Command                                                          | MCP Tool Name           |
| ---------------------- | -------------------------------------------------------------------- | ----------------------- |
| Inspect repository     | `hypergit inspect [--repo <path>] [--json \| --tui]`                 | `hypergit_inspect_repo` |
| Visual diff            | `hypergit diff [<rev>] [--file <path>] [--json \| --tui]`            | `hypergit_visual_diff`  |
| Branch / commit graph  | `hypergit graph [--limit <n>] [--json \| --tui]`                     | `hypergit_branch_graph` |
| PR review & gates      | `hypergit pr-review [--base <ref>] [--head <ref>] [--json \| --tui]` | `hypergit_pr_review`    |
| Secret & entropy check | `hypergit secret-check [--staged] [--json \| --tui]`                 | `hypergit_secret_check` |

## MCP Server Wiring (`opencode`, `REA`, `Gemini CLI`)

Run the MCP server over `stdio` after building:

```bash
npm run build:all
node dist-cli/mcp/server.js --repo .
```

## Local Verification & Git Hooks (CI Parity)

Activate the versioned pre-commit hook once per clone:

```bash
git config core.hooksPath .githooks
# or: npm run hooks:install
```

Before pushing or opening a pull request, run the exact checks enforced in `.github/workflows/ci.yml` and `.github/workflows/pages.yml`:

```bash
npm run lint                                                              # Biome lint
npm run format:check                                                      # Biome format check
npm run format                                                            # Auto-format JS/TS/JSON/CSS
npm run typecheck                                                         # TypeScript typecheck
npm test                                                                  # TypeScript & CLI tests
npm run build                                                             # Build web app
npm run secret-check:staged                                               # hypergit secret-check --staged
npm run secret-check                                                      # hypergit secret-check
cargo fmt --manifest-path rust/Cargo.toml --check                         # Rust format check
cargo clippy --manifest-path rust/Cargo.toml --all-targets -- -D warnings # Rust clippy
cargo test --manifest-path rust/Cargo.toml --locked                       # Rust unit & vector tests
```

## Design & Code Invariants

1. **Command-Palette First**: Every view, diff mode, Git connector, and agent tool must remain reachable via `⌘K` / `Ctrl+K` or `/`.
2. **Obsidian Palette**: Use tokens from `design/tokens.css` (`--bg-void: #050608`, `--bg-surface: #090b0f`, `--accent-cyan: #22d3ee`).
3. **Single Source of Truth**: Keep graph layout, diff parsing, secret detection, PR scoring, and TUI rendering inside `src/core/engine.ts` so Web, CLI, and MCP never drift.
4. **Zero Secrets, Always**: Never commit API tokens, `.env` files, private keys, or credentials. Run `hypergit secret-check` before every push.
5. **License Compliance**: Code files follow `AGPL-3.0-or-later`; `/design` assets follow `CC-BY-SA-4.0`.
