# The superhypersource Hyper Open-Source Manifesto

**Organization:** [`superhypersource`](https://github.com/superhypersource)  
**Canonical Org Manifesto:** [`superhypersource/.github/MANIFESTO.md`](https://github.com/superhypersource/.github/blob/main/MANIFESTO.md)

`hypergit` adheres to the `superhypersource` **Super & Hyper Open-Source** standards across every layer of the stack.

## 1. CLI + MCP-First Parity

Every capability exposed in the visual workbench (`inspect_repo`, `visual_diff`, `branch_graph`, `pr_review`, `secret_check`) is backed by a single deterministic TypeScript/Rust core and exposed simultaneously as:

- A zero-bloat keyboard-driven Web/TUI workbench
- A deterministic Node CLI (`hypergit`)
- A native Model Context Protocol (`mcp`) `stdio` tool server for `opencode`, `REA`, `Gemini CLI`, and peer coding agents

## 2. Clean-Room Methodology (`opencode` + REA + Craft Anything)

`hypergit` follows the `superhypersource` **REA (Research → Engineer → Audit)** pipeline:

- **Research:** Study specifications and failure modes before implementation.
- **Engineer:** Keep business logic pure, modular, and strictly typed across shared seams.
- **Audit:** Verify with TypeScript strict checks, automated unit tests, Rust core tests, visual checks, and secret gates before pushing.

## 3. Radical Copyleft (AGPLv3) + Open Design (CC-BY-SA 4.0)

- **Code (`LICENSE`):** Licensed under **GNU AGPLv3** (`AGPL-3.0-or-later`) as a networked developer workbench and collaborative platform so deployed improvements remain open to the community.
- **Design (`/design`):** All visual primitives, obsidian color tokens, SVG marks, and graph glyphs are published under **CC-BY-SA 4.0**.

## 4. Fast Day-1 TypeScript, Phase 2 Rust Core

Rapid modular TypeScript ships on Day 1 with clean FFI/IPC boundaries (`rust/`) ready for high-throughput Rust native execution in Phase 2.

## 5. Zero Secrets, Always

Every commit and PR passes deterministic rule and Shannon-entropy secret gates (`hypergit secret-check`) before merge or push.
