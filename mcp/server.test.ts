import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMcpRequestHandler, type JsonRpcResponse } from './server.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const serverEntry = resolve(currentDir, 'server.js');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'MCP Test Dev',
  GIT_AUTHOR_EMAIL: 'mcp-test@example.com',
  GIT_COMMITTER_NAME: 'MCP Test Dev',
  GIT_COMMITTER_EMAIL: 'mcp-test@example.com'
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: GIT_ENV
  }).trim();
}

function createTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hypergit-mcp-test-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'MCP Test Dev']);
  git(dir, ['config', 'user.email', 'mcp-test@example.com']);
  return dir;
}

async function runStdioSession(requests: Array<string | Record<string, unknown>>): Promise<JsonRpcResponse[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [serverEntry], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: GIT_ENV
    });

    const responses: JsonRpcResponse[] = [];
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed) {
        responses.push(JSON.parse(trimmed) as JsonRpcResponse);
      }
    });

    child.on('error', rejectPromise);
    child.on('close', () => {
      resolvePromise(responses);
    });

    for (const req of requests) {
      const payload = typeof req === 'string' ? req : JSON.stringify(req);
      child.stdin.write(`${payload}\n`);
    }
    child.stdin.end();
  });
}

describe('hypergit MCP server protocol, schemas, and write tools', () => {
  it('handles stdio JSON-RPC initialize, tools/list (all 9 tools with repoPath & demo), and errors', async () => {
    const responses = await runStdioSession([
      'not-valid-json',
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'unknown/method' },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'hypergit_nonexistent', arguments: {} }
      }
    ]);

    assert.equal(responses.length, 5);

    // Parse error
    assert.equal(responses[0].error?.code, -32700);

    // Initialize
    const initResult = responses[1].result as { protocolVersion: string; serverInfo: { name: string } };
    assert.equal(responses[1].id, 1);
    assert.equal(initResult.serverInfo.name, 'hypergit-mcp');

    // tools/list
    const listResult = responses[2].result as {
      tools: Array<{
        name: string;
        inputSchema: { properties: Record<string, unknown> };
      }>;
    };
    assert.equal(listResult.tools.length, 9);
    const expectedTools = [
      'hypergit_inspect_repo',
      'hypergit_visual_diff',
      'hypergit_branch_graph',
      'hypergit_pr_review',
      'hypergit_secret_check',
      'hypergit_stage',
      'hypergit_unstage',
      'hypergit_commit',
      'hypergit_branch'
    ];
    for (const name of expectedTools) {
      const tool = listResult.tools.find((t) => t.name === name);
      assert.ok(tool, `expected tool ${name} in tools/list`);
      assert.ok('repoPath' in tool.inputSchema.properties, `${name} must declare repoPath`);
      assert.ok('demo' in tool.inputSchema.properties, `${name} must declare demo`);
    }

    // Method not found
    assert.equal(responses[3].id, 3);
    assert.equal(responses[3].error?.code, -32601);

    // Unknown tool (MCP 2025-03-26 invalid params error -32602)
    assert.equal(responses[4].id, 4);
    assert.equal(responses[4].error?.code, -32602);
    assert.equal(responses[4].result, undefined);
  });

  it('sets isError: true on failing secret_check and blocked pr_review while preserving structuredContent', async () => {
    const { handleRequest } = createMcpRequestHandler();

    const secretResp = await handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'hypergit_secret_check',
        arguments: { demo: true }
      }
    });
    const secretRes = secretResp?.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
      structuredContent: { data: { passed: boolean; criticalCount: number } };
    };
    assert.equal(secretRes.isError, true);
    assert.equal(secretRes.structuredContent.data.passed, false);
    assert.ok(secretRes.structuredContent.data.criticalCount >= 1);

    const prResp = await handleRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'hypergit_pr_review',
        arguments: { demo: true }
      }
    });
    const prRes = prResp?.result as {
      isError?: boolean;
      structuredContent: { data: { mergeable: boolean } };
    };
    assert.equal(prRes.isError, true);
    assert.equal(prRes.structuredContent.data.mergeable, false);
  });

  it('executes stage, unstage, secret-gated commit, branch, and cache invalidation in a real temp repo', async () => {
    const repoDir = createTempRepo();
    try {
      writeFileSync(join(repoDir, 'app.ts'), 'export const v = 1;\nexport const keep = 2;\n');
      git(repoDir, ['add', 'app.ts']);
      git(repoDir, ['commit', '-m', 'initial commit']);

      const { handleRequest } = createMcpRequestHandler();

      // Modify app.ts and inspect -> non-zero additions and deletions
      writeFileSync(join(repoDir, 'app.ts'), 'export const v = 2;\nexport const keep = 2;\nexport const added = 3;\n');
      const inspectBefore = await handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'hypergit_inspect_repo', arguments: { repoPath: repoDir } }
      });
      const beforeData = (inspectBefore?.result as {
        structuredContent: {
          data: { workingTree: Array<{ path: string; status: string; additions: number; deletions: number }> };
        };
      }).structuredContent.data;
      assert.equal(beforeData.workingTree.length, 1);
      assert.equal(beforeData.workingTree[0].status, 'modified');
      assert.equal(beforeData.workingTree[0].additions, 2);
      assert.equal(beforeData.workingTree[0].deletions, 1);

      // Stage app.ts
      const stageResp = await handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hypergit_stage', arguments: { repoPath: repoDir, paths: ['app.ts'] } }
      });
      const stageResult = stageResp?.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent: { data: { ok: boolean; stagedFiles: Array<{ path: string }> } };
      };
      assert.notEqual(stageResult.isError, true);
      assert.equal(stageResult.structuredContent.data.ok, true);
      assert.equal(stageResult.structuredContent.data.stagedFiles[0].path, 'app.ts');
      assert.ok(stageResult.content[0].text.includes('HYPERGIT STAGE :: OK'));

      // Inspect immediately after stage -> cache must be invalidated and show status === 'staged'
      const inspectAfterStage = await handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'hypergit_inspect_repo', arguments: { repoPath: repoDir } }
      });
      const afterStageData = (inspectAfterStage?.result as {
        structuredContent: { data: { workingTree: Array<{ status: string; additions: number; deletions: number }> } };
      }).structuredContent.data;
      assert.equal(afterStageData.workingTree[0].status, 'staged');
      assert.equal(afterStageData.workingTree[0].additions, 2);
      assert.equal(afterStageData.workingTree[0].deletions, 1);

      // Unstage app.ts
      const unstageResp = await handleRequest({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'hypergit_unstage', arguments: { repoPath: repoDir, paths: ['app.ts'] } }
      });
      const unstageResult = unstageResp?.result as {
        isError?: boolean;
        structuredContent: { data: { ok: boolean; stagedFiles: unknown[] } };
      };
      assert.notEqual(unstageResult.isError, true);
      assert.equal(unstageResult.structuredContent.data.stagedFiles.length, 0);

      // Stage and commit clean change
      await handleRequest({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'hypergit_stage', arguments: { repoPath: repoDir, paths: ['app.ts'] } }
      });
      const commitResp = await handleRequest({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'hypergit_commit', arguments: { repoPath: repoDir, message: 'update app values' } }
      });
      const commitResult = commitResp?.result as {
        isError?: boolean;
        structuredContent: { data: { ok: boolean; committed: boolean; sha: string } };
      };
      assert.notEqual(commitResult.isError, true);
      assert.equal(commitResult.structuredContent.data.committed, true);
      const headSha = git(repoDir, ['rev-parse', 'HEAD']);
      assert.equal(commitResult.structuredContent.data.sha, headSha);

      // Stage a secret and attempt commit -> must block with isError: true and NOT create commit
      const fakeSecret = ['ghp_', '1234567890AbCdEfGhIjKlMn'].join('');
      writeFileSync(join(repoDir, 'leak.ts'), `export const token = "${fakeSecret}";\n`);
      await handleRequest({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'hypergit_stage', arguments: { repoPath: repoDir, paths: ['leak.ts'] } }
      });

      const blockedCommitResp = await handleRequest({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'hypergit_commit', arguments: { repoPath: repoDir, message: 'leaky commit' } }
      });
      const blockedCommitRes = blockedCommitResp?.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent: {
          data: {
            ok: boolean;
            committed: boolean;
            secretReport: { passed: boolean; criticalCount: number; findings: Array<{ redactedPreview: string }> };
          };
        };
      };
      assert.equal(blockedCommitRes.isError, true);
      assert.equal(blockedCommitRes.structuredContent.data.committed, false);
      assert.equal(blockedCommitRes.structuredContent.data.secretReport.passed, false);
      assert.equal(blockedCommitRes.structuredContent.data.secretReport.criticalCount, 1);
      assert.ok(blockedCommitRes.structuredContent.data.secretReport.findings[0].redactedPreview.includes('****'));
      assert.ok(!JSON.stringify(blockedCommitResp).includes(fakeSecret), 'raw secret must never leak');
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), headSha, 'HEAD must not advance on blocked commit');

      // Clean up staged secret file before branch tests
      await handleRequest({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'hypergit_unstage', arguments: { repoPath: repoDir, paths: ['leak.ts'] } }
      });

      // Branch create + checkout
      const branchCreateResp = await handleRequest({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'hypergit_branch',
          arguments: { repoPath: repoDir, operation: 'create', name: 'feat/mcp-write', checkout: true }
        }
      });
      const branchCreateRes = branchCreateResp?.result as {
        isError?: boolean;
        structuredContent: { data: { ok: boolean; headBranch: string } };
      };
      assert.notEqual(branchCreateRes.isError, true);
      assert.equal(branchCreateRes.structuredContent.data.headBranch, 'feat/mcp-write');

      // Switch back to main and safely delete feat/mcp-write
      const checkoutMain = await handleRequest({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'hypergit_branch',
          arguments: { repoPath: repoDir, operation: 'checkout', name: 'main' }
        }
      });
      assert.notEqual((checkoutMain?.result as { isError?: boolean }).isError, true);

      const deleteBranch = await handleRequest({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'hypergit_branch',
          arguments: { repoPath: repoDir, operation: 'delete', name: 'feat/mcp-write' }
        }
      });
      assert.notEqual((deleteBranch?.result as { isError?: boolean }).isError, true);
      assert.equal(git(repoDir, ['branch', '--list', 'feat/mcp-write']), '');
    } finally {
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('rejects write tools in demo mode and enforces path and branch guardrails', async () => {
    const repoDir = createTempRepo();
    try {
      writeFileSync(join(repoDir, 'seed.txt'), 'seed\n');
      git(repoDir, ['add', 'seed.txt']);
      git(repoDir, ['commit', '-m', 'seed']);

      const { handleRequest } = createMcpRequestHandler();

      // Reject in demo mode
      const demoStage = await handleRequest({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'hypergit_stage', arguments: { demo: true, paths: ['seed.txt'] } }
      });
      assert.equal((demoStage?.result as { isError?: boolean }).isError, true);

      // Reject missing required message on commit
      const missingMsg = await handleRequest({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'hypergit_commit', arguments: { repoPath: repoDir } }
      });
      assert.equal((missingMsg?.result as { isError?: boolean }).isError, true);

      // Reject leading dash in path
      const dashPath = await handleRequest({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'hypergit_stage', arguments: { repoPath: repoDir, paths: ['-all'] } }
      });
      assert.equal((dashPath?.result as { isError?: boolean }).isError, true);

      // Reject path escaping repo root
      const escapePath = await handleRequest({
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: { name: 'hypergit_stage', arguments: { repoPath: repoDir, paths: ['../outside.txt'] } }
      });
      assert.equal((escapePath?.result as { isError?: boolean }).isError, true);

      // Reject leading dash in branch name
      const dashBranch = await handleRequest({
        jsonrpc: '2.0',
        id: 24,
        method: 'tools/call',
        params: {
          name: 'hypergit_branch',
          arguments: { repoPath: repoDir, operation: 'create', name: '-bad-branch' }
        }
      });
      assert.equal((dashBranch?.result as { isError?: boolean }).isError, true);
    } finally {
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('loads diffs for commits older than latest 5, honors limit > 12, and runs real gate-ts in pr_review', async () => {
    const repoDir = createTempRepo();
    try {
      // Create 15 commits with distinct files
      const shas: string[] = [];
      for (let i = 1; i <= 15; i++) {
        writeFileSync(join(repoDir, `file-${i}.ts`), `export const n${i} = ${i};\n`);
        git(repoDir, ['add', `file-${i}.ts`]);
        git(repoDir, ['commit', '-m', `commit ${i}`]);
        shas.push(git(repoDir, ['rev-parse', 'HEAD']));
      }

      const { handleRequest } = createMcpRequestHandler();

      // Inspect visual_diff for commit #2 (13 commits behind HEAD -> beyond 5-commit patch batch & 12-commit default log)
      const oldSha = shas[1];
      const diffResp = await handleRequest({
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: {
          name: 'hypergit_visual_diff',
          arguments: { repoPath: repoDir, rev: oldSha.slice(0, 7) }
        }
      });
      const diffRes = diffResp?.result as {
        isError?: boolean;
        structuredContent: {
          data: { commit: { sha: string; subject: string }; files: Array<{ path: string; additions: number }> };
        };
      };
      assert.notEqual(diffRes.isError, true);
      assert.equal(diffRes.structuredContent.data.commit.sha, oldSha);
      assert.equal(diffRes.structuredContent.data.files.length, 1);
      assert.equal(diffRes.structuredContent.data.files[0].path, 'file-2.ts');
      assert.equal(diffRes.structuredContent.data.files[0].additions, 1);

      // Branch graph with limit: 15 returns all 15 commits
      const graphResp = await handleRequest({
        jsonrpc: '2.0',
        id: 31,
        method: 'tools/call',
        params: {
          name: 'hypergit_branch_graph',
          arguments: { repoPath: repoDir, limit: 15 }
        }
      });
      const graphNodes = (graphResp?.result as {
        structuredContent: { data: { nodes: unknown[] } };
      }).structuredContent.data.nodes;
      assert.equal(graphNodes.length, 15);

      // Add passing package.json typecheck script and run pr_review -> gate-ts passes
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'temp-ts-repo',
          license: 'MIT',
          scripts: { typecheck: 'node -e "process.exit(0)"' }
        })
      );
      git(repoDir, ['add', 'package.json']);
      git(repoDir, ['commit', '-m', 'add passing typecheck']);

      const passPrResp = await handleRequest({
        jsonrpc: '2.0',
        id: 32,
        method: 'tools/call',
        params: { name: 'hypergit_pr_review', arguments: { repoPath: repoDir } }
      });
      const passPrRes = passPrResp?.result as {
        isError?: boolean;
        structuredContent: {
          data: {
            mergeable: boolean;
            gates: Array<{ id: string; status: string; durationMs: number }>;
          };
        };
      };
      assert.notEqual(passPrRes.isError, true);
      assert.equal(passPrRes.structuredContent.data.mergeable, true);
      const passTsGate = passPrRes.structuredContent.data.gates.find((g) => g.id === 'gate-ts');
      assert.equal(passTsGate?.status, 'pass');
      assert.ok((passTsGate?.durationMs ?? 0) > 0);

      // Switch typecheck script to fail -> pr_review must return isError: true and gate-ts === 'fail'
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'temp-ts-repo',
          license: 'MIT',
          scripts: { typecheck: 'node -e "console.error(\'TS2322 type mismatch\'); process.exit(1)"' }
        })
      );
      git(repoDir, ['add', 'package.json']);
      git(repoDir, ['commit', '-m', 'break typecheck']);

      const failPrResp = await handleRequest({
        jsonrpc: '2.0',
        id: 33,
        method: 'tools/call',
        params: { name: 'hypergit_pr_review', arguments: { repoPath: repoDir } }
      });
      const failPrRes = failPrResp?.result as {
        isError?: boolean;
        structuredContent: {
          data: {
            mergeable: boolean;
            gates: Array<{ id: string; status: string; detail: string; durationMs: number }>;
          };
        };
      };
      assert.equal(failPrRes.isError, true);
      assert.equal(failPrRes.structuredContent.data.mergeable, false);
      const failTsGate = failPrRes.structuredContent.data.gates.find((g) => g.id === 'gate-ts');
      assert.equal(failTsGate?.status, 'fail');
      assert.ok(failTsGate?.detail.includes('TS2322'));

      // Bounded timeout on slow gate-ts must fail cleanly instead of stalling
      writeFileSync(
        join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'temp-ts-repo',
          license: 'MIT',
          scripts: { typecheck: 'node -e "setTimeout(() => {}, 10000)"' }
        })
      );
      git(repoDir, ['add', 'package.json']);
      git(repoDir, ['commit', '-m', 'slow typecheck']);

      const prevTimeout = process.env.HYPERGIT_CHECK_TIMEOUT_MS;
      process.env.HYPERGIT_CHECK_TIMEOUT_MS = '250';
      try {
        const timeoutPrResp = await handleRequest({
          jsonrpc: '2.0',
          id: 34,
          method: 'tools/call',
          params: { name: 'hypergit_pr_review', arguments: { repoPath: repoDir } }
        });
        const timeoutPrRes = timeoutPrResp?.result as {
          isError?: boolean;
          structuredContent: {
            data: { gates: Array<{ id: string; status: string; detail: string }> };
          };
        };
        assert.equal(timeoutPrRes.isError, true);
        const timeoutGate = timeoutPrRes.structuredContent.data.gates.find((g) => g.id === 'gate-ts');
        assert.equal(timeoutGate?.status, 'fail');
        assert.match(timeoutGate?.detail ?? '', /timed out/i);
      } finally {
        if (prevTimeout === undefined) {
          delete process.env.HYPERGIT_CHECK_TIMEOUT_MS;
        } else {
          process.env.HYPERGIT_CHECK_TIMEOUT_MS = prevTimeout;
        }
      }
    } finally {
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('executes real gate-rust check when Cargo.toml exists in repository root', async () => {
    const repoDir = createTempRepo();
    try {
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      writeFileSync(
        join(repoDir, 'Cargo.toml'),
        [
          '[package]',
          'name = "temp_rust_gate"',
          'version = "0.1.0"',
          'edition = "2021"',
          'license = "MIT"'
        ].join('\n')
      );
      writeFileSync(
        join(repoDir, 'src', 'lib.rs'),
        '#[test]\nfn it_works() { assert_eq!(2 + 2, 4); }\n'
      );
      git(repoDir, ['add', 'Cargo.toml', 'src/lib.rs']);
      git(repoDir, ['commit', '-m', 'add rust crate']);

      const { handleRequest } = createMcpRequestHandler();
      const prResp = await handleRequest({
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: { name: 'hypergit_pr_review', arguments: { repoPath: repoDir } }
      });
      const prRes = prResp?.result as {
        isError?: boolean;
        structuredContent: {
          data: {
            mergeable: boolean;
            gates: Array<{ id: string; status: string; detail: string; durationMs: number }>;
          };
        };
      };
      const rustGate = prRes.structuredContent.data.gates.find((g) => g.id === 'gate-rust');
      assert.ok(rustGate, 'expected gate-rust in PR review');
      assert.equal(rustGate.status, 'pass');
      assert.ok(rustGate.durationMs > 0);
      assert.notEqual(prRes.isError, true);
      assert.equal(prRes.structuredContent.data.mergeable, true);
    } finally {
      rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('enforces canonical realpath allowedRoots on repoPath (blocking outside paths and symlink escapes)', async () => {
    const allowedParent = mkdtempSync(join(tmpdir(), 'hypergit-mcp-allowed-'));
    const outsideParent = mkdtempSync(join(tmpdir(), 'hypergit-mcp-outside-'));
    try {
      const allowedRepo = join(allowedParent, 'in-root');
      const outsideRepo = join(outsideParent, 'out-of-root');
      mkdirSync(allowedRepo, { recursive: true });
      mkdirSync(outsideRepo, { recursive: true });

      for (const dir of [allowedRepo, outsideRepo]) {
        git(dir, ['init', '-b', 'main']);
        git(dir, ['config', 'user.name', 'MCP Test Dev']);
        git(dir, ['config', 'user.email', 'mcp-test@example.com']);
        writeFileSync(join(dir, 'index.ts'), 'export const ok = true;\n');
        git(dir, ['add', 'index.ts']);
        git(dir, ['commit', '-m', 'init']);
      }

      const escapeSymlink = join(allowedParent, 'escape-link');
      symlinkSync(outsideRepo, escapeSymlink, 'dir');

      const { handleRequest } = createMcpRequestHandler({ allowedRoots: [allowedParent] });

      // 1. In-root repo succeeds
      const okResp = await handleRequest({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'hypergit_inspect_repo', arguments: { repoPath: allowedRepo } }
      });
      assert.equal(okResp?.error, undefined);
      assert.ok(okResp?.result);

      // 2. Out-of-root repo rejected with -32602
      const outResp = await handleRequest({
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: { name: 'hypergit_inspect_repo', arguments: { repoPath: outsideRepo } }
      });
      assert.equal(outResp?.error?.code, -32602);
      assert.match(outResp?.error?.message ?? '', /outside allowed MCP roots/i);

      // 3. Symlink inside allowed root pointing outside is rejected via realpath
      const symlinkResp = await handleRequest({
        jsonrpc: '2.0',
        id: 103,
        method: 'tools/call',
        params: { name: 'hypergit_inspect_repo', arguments: { repoPath: escapeSymlink } }
      });
      assert.equal(symlinkResp?.error?.code, -32602);
      assert.match(symlinkResp?.error?.message ?? '', /outside allowed MCP roots/i);

      // 4. Write tool targeting outside root is also rejected before executing git
      const writeOutResp = await handleRequest({
        jsonrpc: '2.0',
        id: 104,
        method: 'tools/call',
        params: { name: 'hypergit_stage', arguments: { repoPath: outsideRepo, all: true } }
      });
      assert.equal(writeOutResp?.error?.code, -32602);
      assert.match(writeOutResp?.error?.message ?? '', /outside allowed MCP roots/i);
    } finally {
      rmSync(allowedParent, { recursive: true, force: true });
      rmSync(outsideParent, { recursive: true, force: true });
    }
  });

  it('bounds concurrent tools/call execution, queues excess calls up to cap, and rejects overflow with -32001', async () => {
    let activeLoads = 0;
    let maxObservedConcurrent = 0;
    const resolvers: Array<() => void> = [];

    const gatedLoader = {
      async load() {
        activeLoads += 1;
        maxObservedConcurrent = Math.max(maxObservedConcurrent, activeLoads);
        await new Promise<void>((resolveWait) => {
          resolvers.push(resolveWait);
        });
        activeLoads -= 1;
        return {
          id: 'demo',
          org: 'superhypersource',
          name: 'demo',
          fullName: 'superhypersource/demo',
          defaultBranch: 'main',
          headBranch: 'main',
          headSha: 'abc1234',
          license: 'AGPL-3.0-or-later',
          dirtyCount: 0,
          workingTree: [],
          branches: [{ name: 'main', sha: 'abc1234', isHead: true }],
          commits: [],
          pr: {
            number: 1,
            title: 'Test',
            baseRef: 'main',
            headRef: 'main',
            author: 'dev',
            summary: '',
            comments: []
          }
        };
      }
    };

    const { handleRequest } = createMcpRequestHandler({
      demo: true,
      snapshotLoader: gatedLoader,
      maxConcurrentToolCalls: 2,
      maxQueuedToolCalls: 1
    });

    const p1 = handleRequest({
      jsonrpc: '2.0',
      id: 201,
      method: 'tools/call',
      params: { name: 'hypergit_inspect_repo', arguments: { demo: true } }
    });
    const p2 = handleRequest({
      jsonrpc: '2.0',
      id: 202,
      method: 'tools/call',
      params: { name: 'hypergit_inspect_repo', arguments: { demo: true } }
    });
    const p3 = handleRequest({
      jsonrpc: '2.0',
      id: 203,
      method: 'tools/call',
      params: { name: 'hypergit_inspect_repo', arguments: { demo: true } }
    });
    const p4Overflow = handleRequest({
      jsonrpc: '2.0',
      id: 204,
      method: 'tools/call',
      params: { name: 'hypergit_inspect_repo', arguments: { demo: true } }
    });

    // Overflow rejects immediately with -32001 while p1 & p2 are running and p3 is queued
    const overflowResp = await p4Overflow;
    assert.equal(overflowResp?.id, 204);
    assert.equal(overflowResp?.error?.code, -32001);
    assert.match(overflowResp?.error?.message ?? '', /server busy/i);
    assert.equal(activeLoads, 2);
    assert.equal(maxObservedConcurrent, 2);

    // Release first two slots so p3 runs next
    while (resolvers.length > 0) {
      resolvers.shift()!();
    }
    await Promise.all([p1, p2]);
    // Wait a tick for p3 to enter load()
    await new Promise((r) => setTimeout(r, 10));
    while (resolvers.length > 0) {
      resolvers.shift()!();
    }

    const r3 = await p3;
    assert.equal(r3?.id, 203);
    assert.equal(r3?.error, undefined);
    assert.equal(maxObservedConcurrent, 2);
  });
});
