import type { CommitNode, HyperActionName, RepoSnapshot } from './types.js';
import { parseUnifiedDiff } from './engine.js';

const DEMO_GH_TOKEN = ['ghp_', '9xHyperOpenSourceDemoToken2026AbCd'].join('');

function buildCommit(
  input: Omit<CommitNode, 'shortSha' | 'files' | 'totalAdditions' | 'totalDeletions'> & {
    rawDiff: string;
  }
): CommitNode {
  const files = parseUnifiedDiff(input.rawDiff);
  const totalAdditions = files.reduce((s, f) => s + f.additions, 0);
  const totalDeletions = files.reduce((s, f) => s + f.deletions, 0);
  return {
    sha: input.sha,
    shortSha: input.sha.slice(0, 7),
    parents: input.parents,
    author: input.author,
    authorHandle: input.authorHandle,
    timestamp: input.timestamp,
    relativeTime: input.relativeTime,
    subject: input.subject,
    body: input.body,
    refs: input.refs,
    signed: input.signed,
    files,
    totalAdditions,
    totalDeletions
  };
}

const HYPERGIT_COMMITS: CommitNode[] = [
  buildCommit({
    sha: '9a4f8c21e0d7b1a44f6e2b91c8d7a3e01f2b88c1',
    parents: ['7c1d4029a8f2c11b90e4a12f7e8d9c01a3b455d2'],
    author: 'Kaelen Voss',
    authorHandle: '@kaelen',
    timestamp: '2026-12-10T21:14:00Z',
    relativeTime: '12m ago',
    subject: 'feat(mcp): wire stdio JSON-RPC server & secret pre-flight',
    body: 'Exposes inspect_repo, visual_diff, branch_graph, pr_review, and secret_check over stdio for opencode, REA, and Gemini CLI.',
    refs: ['HEAD -> feat/mcp-stdio'],
    signed: true,
    rawDiff: `diff --git a/mcp/server.ts b/mcp/server.ts
new file mode 100644
--- /dev/null
+++ b/mcp/server.ts
@@ -0,0 +1,22 @@
+import { createInterface } from 'node:readline';
+import { executeHyperAction } from '../src/core/engine.js';
+
+export const MCP_TOOLS = [
+  'hypergit_inspect_repo',
+  'hypergit_visual_diff',
+  'hypergit_branch_graph',
+  'hypergit_pr_review',
+  'hypergit_secret_check'
+] as const;
+
+export function handleToolCall(name: string, args: Record<string, unknown>) {
+  const started = performance.now();
+  // Temporary local dev harness fallback before vault binding:
+  const DEV_RELAY_TOKEN = "${DEMO_GH_TOKEN}";
+  return { tool: name, args, relayReady: Boolean(DEV_RELAY_TOKEN), ms: performance.now() - started };
+}
diff --git a/src/core/engine.ts b/src/core/engine.ts
--- a/src/core/engine.ts
+++ b/src/core/engine.ts
@@ -188,8 +188,12 @@ export function executeHyperAction(
   repo: RepoSnapshot,
   action: HyperActionName,
   params: ActionParams = {}
 ): HyperActionResult {
-  const start = Date.now();
+  const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
   const targetCommit =
     repo.commits.find((c) => params.rev && c.sha.startsWith(params.rev)) ??
     repo.commits[0];
+  // Parity guarantee: same TUI & JSON envelope returned to Web, CLI, and MCP
   return { action, repo: repo.fullName, cliCommand: '', mcpTool: '', executionMs: 1, tuiText: '', data: targetCommit };
 }`
  }),
  buildCommit({
    sha: '7c1d4029a8f2c11b90e4a12f7e8d9c01a3b455d2',
    parents: ['5e2b9104c3a1e98f01b2c3d4e5f60718293a4b5c', '4b8e1102d9c7a65e32f1098b76a54321fedcba98'],
    author: 'REA Agent',
    authorHandle: '@rea-agent',
    timestamp: '2026-12-10T20:02:00Z',
    relativeTime: '1h ago',
    subject: 'merge: integrate feat/rust-dag-phase2 lane allocator into feature stream',
    refs: ['feat/rust-dag-phase2'],
    signed: true,
    rawDiff: `diff --git a/rust/src/graph.rs b/rust/src/graph.rs
new file mode 100644
--- /dev/null
+++ b/rust/src/graph.rs
@@ -0,0 +1,14 @@
+pub struct CommitInput {
+    pub sha: String,
+    pub parents: Vec<String>,
+}
+
+pub fn assign_lanes(commits: &[CommitInput]) -> Vec<usize> {
+    // Phase 2 native N-API target for 100k-commit DAGs
+    commits.iter().enumerate().map(|(idx, _)| idx % 4).collect()
+}`
  }),
  buildCommit({
    sha: '4b8e1102d9c7a65e32f1098b76a54321fedcba98',
    parents: ['3d9a7741b2c4e6f80123456789abcdef01234567'],
    author: 'Mina Solis',
    authorHandle: '@mina',
    timestamp: '2026-12-10T18:45:00Z',
    relativeTime: '2h ago',
    subject: 'feat(rust): add zero-dep Shannon entropy scanner for Phase 2 crate',
    refs: [],
    signed: true,
    rawDiff: `diff --git a/rust/src/secrets.rs b/rust/src/secrets.rs
--- a/rust/src/secrets.rs
+++ b/rust/src/secrets.rs
@@ -12,6 +12,13 @@ pub fn shannon_entropy(input: &str) -> f64 {
     if input.is_empty() {
         return 0.0;
     }
+    let mut counts = std::collections::HashMap::new();
+    for ch in input.chars() {
+        *counts.entry(ch).or_insert(0usize) += 1;
+    }
+    let len = input.len() as f64;
+    counts.values().fold(0.0, |acc, &c| {
+        let p = (c as f64) / len;
+        acc - p * p.log2()
+    })
 }`
  }),
  buildCommit({
    sha: '5e2b9104c3a1e98f01b2c3d4e5f60718293a4b5c',
    parents: ['2a6f0098e1d2c3b4a5968778695a4b3c2d1e0f9a'],
    author: 'opencode',
    authorHandle: '@opencode-bot',
    timestamp: '2026-12-10T17:30:00Z',
    relativeTime: '4h ago',
    subject: 'perf(ui): virtualize instant split-diff gutter & command palette scoring',
    refs: ['origin/feat/mcp-stdio'],
    signed: true,
    rawDiff: `diff --git a/src/components/DiffViewer.tsx b/src/components/DiffViewer.tsx
--- a/src/components/DiffViewer.tsx
+++ b/src/components/DiffViewer.tsx
@@ -24,7 +24,9 @@ export function DiffViewer({ files, mode }: DiffViewerProps) {
   return (
     <div className="hg-diff-root">
-      {files.map((file) => <FileBlock key={file.path} file={file} />)}
+      {files.map((file) => (
+        <FileDiffSection key={file.path} file={file} split={mode === 'split'} />
+      ))}
     </div>
   );
 }`
  }),
  buildCommit({
    sha: '3d9a7741b2c4e6f80123456789abcdef01234567',
    parents: ['2a6f0098e1d2c3b4a5968778695a4b3c2d1e0f9a'],
    author: 'Kaelen Voss',
    authorHandle: '@kaelen',
    timestamp: '2026-12-10T15:10:00Z',
    relativeTime: '6h ago',
    subject: 'fix(security): harden redaction mask on HIGH entropy env bindings',
    refs: ['fix/secret-entropy'],
    signed: true,
    rawDiff: `diff --git a/src/core/engine.ts b/src/core/engine.ts
--- a/src/core/engine.ts
+++ b/src/core/engine.ts
@@ -114,5 +114,6 @@ function redactSecret(raw: string): string {
   if (raw.length <= 8) return '****';
-  return raw.slice(0, 6) + '****';
+  return \`\${raw.slice(0, 4)}****\${raw.slice(-4)}\`;
 }`
  }),
  buildCommit({
    sha: '2a6f0098e1d2c3b4a5968778695a4b3c2d1e0f9a',
    parents: ['19c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6'],
    author: 'Gemini CLI',
    authorHandle: '@gemini-cli',
    timestamp: '2026-12-10T12:05:00Z',
    relativeTime: '9h ago',
    subject: 'chore(oss): publish AGPLv3, MANIFESTO.md, AGENTS.md, and CC-BY-SA /design',
    refs: ['main', 'origin/main'],
    signed: true,
    rawDiff: `diff --git a/design/tokens.json b/design/tokens.json
new file mode 100644
--- /dev/null
+++ b/design/tokens.json
@@ -0,0 +1,11 @@
+{
+  "meta": {
+    "name": "hypergit-obsidian-tokens",
+    "organization": "superhypersource",
+    "license": "CC-BY-SA-4.0"
+  },
+  "color": {
+    "void": "#050608",
+    "cyan": "#22d3ee"
+  }
+}`
  }),
  buildCommit({
    sha: '19c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6',
    parents: ['08b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5'],
    author: 'Mina Solis',
    authorHandle: '@mina',
    timestamp: '2026-12-09T22:40:00Z',
    relativeTime: '1d ago',
    subject: 'feat(cli): implement hypergit inspect, diff, graph, and pr-review flags',
    refs: ['v0.1.0-alpha'],
    signed: true,
    rawDiff: `diff --git a/cli/hypergit.ts b/cli/hypergit.ts
--- a/cli/hypergit.ts
+++ b/cli/hypergit.ts
@@ -1,6 +1,10 @@
 #!/usr/bin/env node
 import { executeHyperAction } from '../src/core/engine.js';
-console.log('hypergit bootstrap');
+const [subcommand = 'inspect', ...flags] = process.argv.slice(2);
+const wantsJson = flags.includes('--json');
+const result = executeHyperAction(repo, mapSubcommand(subcommand));
+process.stdout.write(wantsJson ? JSON.stringify(result.data, null, 2) : result.tuiText + '\\n');`
  }),
  buildCommit({
    sha: '08b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5',
    parents: [],
    author: 'Kaelen Voss',
    authorHandle: '@kaelen',
    timestamp: '2026-12-09T14:00:00Z',
    relativeTime: '2d ago',
    subject: 'init: clean-room superhypersource/hypergit core & obsidian tokens',
    refs: [],
    signed: true,
    rawDiff: `diff --git a/MANIFESTO.md b/MANIFESTO.md
new file mode 100644
--- /dev/null
+++ b/MANIFESTO.md
@@ -0,0 +1,5 @@
+# The superhypersource Hyper Open-Source Manifesto
+
+- Radical Copyleft (AGPLv3)
+- Agent & Human Parity (CLI + MCP)
+- Obsidian Speed, Zero Bloat`
  })
];

const REA_BUS_COMMITS: CommitNode[] = [
  buildCommit({
    sha: 'f4c9102a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4',
    parents: ['d2a78190b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6'],
    author: 'REA Agent',
    authorHandle: '@rea-agent',
    timestamp: '2026-12-10T19:50:00Z',
    relativeTime: '1h ago',
    subject: 'feat(bus): deterministic agent-to-agent MCP capability negotiation',
    refs: ['HEAD -> feat/capability-negotiation'],
    signed: true,
    rawDiff: `diff --git a/src/negotiate.ts b/src/negotiate.ts
--- a/src/negotiate.ts
+++ b/src/negotiate.ts
@@ -4,6 +4,9 @@ export function negotiateCapabilities(requested: string[], supported: string[])
   const matched = requested.filter((cap) => supported.includes(cap));
+  if (matched.length === 0) {
+    throw new Error('Zero compatible MCP capabilities negotiated');
+  }
   return { protocol: '2025-03-26', matched };
 }`
  }),
  buildCommit({
    sha: 'd2a78190b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6',
    parents: ['a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'],
    author: 'opencode',
    authorHandle: '@opencode-bot',
    timestamp: '2026-12-10T14:22:00Z',
    relativeTime: '7h ago',
    subject: 'test(bus): add replay verification suite for multi-agent handoffs',
    refs: ['main', 'origin/main'],
    signed: true,
    rawDiff: `diff --git a/tests/replay.test.ts b/tests/replay.test.ts
new file mode 100644
--- /dev/null
+++ b/tests/replay.test.ts
@@ -0,0 +1,8 @@
+import assert from 'node:assert/strict';
+import { negotiateCapabilities } from '../src/negotiate.js';
+
+const res = negotiateCapabilities(['hypergit_visual_diff'], ['hypergit_visual_diff', 'hypergit_secret_check']);
+assert.equal(res.matched.length, 1);`
  }),
  buildCommit({
    sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    parents: [],
    author: 'Mina Solis',
    authorHandle: '@mina',
    timestamp: '2026-12-08T11:00:00Z',
    relativeTime: '2d ago',
    subject: 'init: superhypersource/rea-agent-bus AGPLv3 scaffold',
    refs: [],
    signed: true,
    rawDiff: `diff --git a/README.md b/README.md
new file mode 100644
--- /dev/null
+++ b/README.md
@@ -0,0 +1,3 @@
+# rea-agent-bus
+
+Zero-overhead capability router for superhypersource coding agents.`
  })
];

export const DEMO_REPOS: RepoSnapshot[] = [
  {
    id: 'hypergit',
    source: 'demo',
    org: 'superhypersource',
    name: 'hypergit',
    fullName: 'superhypersource/hypergit',
    defaultBranch: 'main',
    headBranch: 'feat/mcp-stdio',
    headSha: HYPERGIT_COMMITS[0].sha,
    license: 'AGPL-3.0-or-later',
    dirtyCount: 3,
    workingTree: [
      { path: 'mcp/server.ts', status: 'staged', additions: 22, deletions: 0 },
      { path: 'src/core/engine.ts', status: 'modified', additions: 4, deletions: 1 },
      { path: 'rust/src/graph.rs', status: 'untracked', additions: 14, deletions: 0 }
    ],
    branches: [
      { name: 'feat/mcp-stdio', sha: HYPERGIT_COMMITS[0].sha, isHead: true, ahead: 3, behind: 0, laneColorIndex: 0 },
      { name: 'main', sha: HYPERGIT_COMMITS[5].sha, ahead: 0, behind: 0, laneColorIndex: 2 },
      { name: 'feat/rust-dag-phase2', sha: HYPERGIT_COMMITS[1].sha, ahead: 2, behind: 1, laneColorIndex: 1 },
      { name: 'fix/secret-entropy', sha: HYPERGIT_COMMITS[4].sha, ahead: 1, behind: 0, laneColorIndex: 3 }
    ],
    commits: HYPERGIT_COMMITS,
    pr: {
      number: 42,
      title: 'feat(mcp): native stdio MCP parity + Phase 2 Rust core scaffold',
      baseRef: 'main',
      headRef: 'feat/mcp-stdio',
      author: 'Kaelen Voss',
      summary:
        'Unifies Web workbench, Node CLI, and MCP stdio tool calls under one deterministic TypeScript engine while staging Phase 2 Rust DAG & entropy modules.',
      comments: [
        {
          id: 'c-1',
          author: 'hypergit-secret-gate',
          role: 'agent',
          file: 'mcp/server.ts',
          line: 15,
          severity: 'blocker',
          body: 'HYP-SEC-001 triggered: literal GitHub token detected in DEV_RELAY_TOKEN. Replace with env lookup before merge.',
          timestamp: '8m ago'
        },
        {
          id: 'c-2',
          author: 'opencode',
          role: 'agent',
          file: 'src/core/engine.ts',
          line: 192,
          severity: 'note',
          body: 'Verified CLI --json and MCP structuredContent schemas are byte-identical across all 5 actions.',
          timestamp: '6m ago'
        }
      ]
    }
  },
  {
    id: 'rea-agent-bus',
    source: 'demo',
    org: 'superhypersource',
    name: 'rea-agent-bus',
    fullName: 'superhypersource/rea-agent-bus',
    defaultBranch: 'main',
    headBranch: 'feat/capability-negotiation',
    headSha: REA_BUS_COMMITS[0].sha,
    license: 'AGPL-3.0-or-later',
    dirtyCount: 0,
    workingTree: [],
    branches: [
      { name: 'feat/capability-negotiation', sha: REA_BUS_COMMITS[0].sha, isHead: true, ahead: 1, behind: 0, laneColorIndex: 0 },
      { name: 'main', sha: REA_BUS_COMMITS[1].sha, ahead: 0, behind: 0, laneColorIndex: 2 }
    ],
    commits: REA_BUS_COMMITS,
    pr: {
      number: 19,
      title: 'feat(bus): deterministic capability negotiation for MCP agents',
      baseRef: 'main',
      headRef: 'feat/capability-negotiation',
      author: 'REA Agent',
      summary: 'Adds strict MCP capability matching and replay verification for multi-agent tool handoffs.',
      comments: [
        {
          id: 'c-bus-1',
          author: 'Gemini CLI',
          role: 'agent',
          file: 'src/negotiate.ts',
          line: 7,
          severity: 'suggestion',
          body: 'All secret gates and replay checks passed cleanly. Ready for fast-forward merge into main.',
          timestamp: '22m ago'
        }
      ]
    }
  }
];

const DEMO_REPO_IDS = new Set(DEMO_REPOS.map((repo) => repo.id));

/**
 * Returns true only for built-in demo fixtures. Snapshots without an explicit
 * `source` field default to live behavior unless their ID matches a built-in
 * demo fixture, preserving backward compatibility with older bridge payloads.
 */
export function isDemoRepo(repo: Pick<RepoSnapshot, 'id' | 'source'>): boolean {
  if (repo.source !== undefined) {
    return repo.source === 'demo';
  }
  return DEMO_REPO_IDS.has(repo.id);
}

/**
 * Builds the JSON-RPC 2.0 `tools/call` payload displayed in the MCP console.
 * Includes `demo: true` only for demo repositories and omits `demo` for live repositories.
 */
export function buildMcpToolCallRequest(
  repo: Pick<RepoSnapshot, 'id' | 'source'>,
  action: HyperActionName,
  mcpTool: string,
  selectedSha: string
): {
  jsonrpc: '2.0';
  id: number;
  method: 'tools/call';
  params: {
    name: string;
    arguments: Record<string, unknown>;
  };
} {
  const args: Record<string, unknown> = {};
  if ((action === 'visual_diff' || action === 'secret_check') && selectedSha) {
    args.rev = selectedSha.slice(0, 7);
  }
  if (isDemoRepo(repo)) {
    args.demo = true;
  }
  return {
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: {
      name: mcpTool,
      arguments: args
    }
  };
}

/**
 * Applies the demo-only `DEV_RELAY_TOKEN` diff remediation filter.
 * Always returns `commit` unchanged for live repositories.
 */
export function applyDemoSecretRemediation(
  repo: Pick<RepoSnapshot, 'id' | 'source'>,
  commit: CommitNode,
  secretRemediated: boolean
): CommitNode {
  if (!secretRemediated || !isDemoRepo(repo)) {
    return commit;
  }
  return {
    ...commit,
    files: commit.files.map((f) => ({
      ...f,
      hunks: f.hunks.map((h) => ({
        ...h,
        lines: h.lines.filter((l) => !l.content.includes('DEV_RELAY_TOKEN'))
      }))
    }))
  };
}
