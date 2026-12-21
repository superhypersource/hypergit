import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadRepoSnapshot } from '../cli/gitLoader.js';
import { DEMO_REPOS } from '../src/core/demoRepo.js';
import { executeHyperAction } from '../src/core/engine.js';
import {
  createMcpRequestHandler,
  MCP_TOOL_DEFINITIONS,
  type JsonRpcResponse
} from './server.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(currentDir, '..', '..');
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

async function runStdioSession(
  requests: Array<string | Record<string, unknown>>,
  args: string[] = []
): Promise<{
  exitCode: number | null;
  responses: JsonRpcResponse[];
  stderr: string;
}> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [serverEntry, ...args], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: GIT_ENV
    });

    const responses: JsonRpcResponse[] = [];
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (trimmed) {
        responses.push(JSON.parse(trimmed) as JsonRpcResponse);
      }
    });

    child.on('error', rejectPromise);
    child.on('close', (code) => {
      resolvePromise({ exitCode: code, responses, stderr });
    });

    for (const req of requests) {
      const payload = typeof req === 'string' ? req : JSON.stringify(req);
      child.stdin.write(`${payload}\n`);
    }
    child.stdin.end();
  });
}

describe('hypergit MCP server protocol, strict schemas, pinning, and write tools', () => {
  it('declares repoPath, demo, and additionalProperties: false on all 9 tools', () => {
    assert.equal(MCP_TOOL_DEFINITIONS.length, 9);
    for (const tool of MCP_TOOL_DEFINITIONS) {
      assert.equal(
        tool.inputSchema.additionalProperties,
        false,
        `${tool.name} must set additionalProperties: false`
      );
      assert.ok('repoPath' in tool.inputSchema.properties, `${tool.name} must declare repoPath`);
      assert.ok('demo' in tool.inputSchema.properties, `${tool.name} must declare demo`);
    }
  });

  it('loadRepoSnapshot throws explicit error on invalid Git path instead of returning DEMO_REPOS[0]', async () => {
    const nonGitDir = await mkdtemp(join(tmpdir(), 'hypergit-nongit-'));
    try {
      await assert.rejects(
        () => loadRepoSnapshot({ repoPath: nonGitDir }),
        /Failed to load Git repository/
      );
    } finally {
      await rm(nonGitDir, { recursive: true, force: true });
    }

    // Explicit demo: true still returns DEMO_REPOS[0]
    const demo = await loadRepoSnapshot({ demo: true });
    assert.equal(demo.fullName, DEMO_REPOS[0].fullName);
  });

  it('executeHyperAction throws explicit error when rev is not found instead of falling back to commits[0]', () => {
    assert.throws(
      () => executeHyperAction(DEMO_REPOS[0], 'visual_diff', { rev: 'deadbeef0000' }),
      /Revision not found: deadbeef0000/
    );
  });

  it('handles stdio JSON-RPC initialize, ping, null/malformed JSON, tools/list, strict validation, and ordering', async () => {
    const { exitCode, responses, stderr } = await runStdioSession(
      [
        'not-valid-json',
        'null',
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
        { jsonrpc: '2.0', id: 3, method: 'tools/list' },
        { jsonrpc: '2.0', id: 4, method: 'unknown/method' },
        {
          jsonrpc: '2.0',
          id: 'unknown-tool',
          method: 'tools/call',
          params: { name: 'hypergit_nonexistent', arguments: {} }
        },
        {
          jsonrpc: '2.0',
          id: 'bad-args',
          method: 'tools/call',
          params: { name: 'hypergit_branch_graph', arguments: { limit: 'not-a-number' } }
        },
        {
          jsonrpc: '2.0',
          id: 'missing-rev',
          method: 'tools/call',
          params: { name: 'hypergit_visual_diff', arguments: { rev: 'no-such-rev-xyz' } }
        },
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'hypergit_inspect_repo', arguments: {} }
        },
        {
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'hypergit_branch_graph', arguments: { limit: 2 } }
        }
      ],
      ['--demo']
    );

    assert.equal(exitCode, 0, `stderr: ${stderr}`);
    assert.equal(responses.length, 11);

    // Parse error
    assert.equal(responses[0].error?.code, -32700);

    // Null JSON -> -32600 without crashing
    assert.equal(responses[1].id, null);
    assert.equal(responses[1].error?.code, -32600);

    // Initialize
    const initResult = responses[2].result as { protocolVersion: string; serverInfo: { name: string } };
    assert.equal(responses[2].id, 1);
    assert.equal(initResult.serverInfo.name, 'hypergit-mcp');

    // Ping
    assert.equal(responses[3].id, 2);
    assert.deepEqual(responses[3].result, {});

    // tools/list
    const listResult = responses[4].result as {
      tools: Array<{
        name: string;
        inputSchema: { properties: Record<string, unknown>; additionalProperties?: boolean };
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
      assert.equal(tool.inputSchema.additionalProperties, false, `${name} must reject unknown properties`);
    }

    // Method not found
    assert.equal(responses[5].id, 4);
    assert.equal(responses[5].error?.code, -32601);

    // Unknown tool (MCP 2025-03-26 invalid params error -32602)
    assert.equal(responses[6].id, 'unknown-tool');
    assert.equal(responses[6].error?.code, -32602);
    assert.equal(responses[6].result, undefined);

    // Invalid args -> preserves id, -32602
    assert.equal(responses[7].id, 'bad-args');
    assert.equal(responses[7].error?.code, -32602);

    // Missing rev -> preserves id, explicit error
    assert.equal(responses[8].id, 'missing-rev');
    assert.ok(responses[8].error);
    assert.match(responses[8].error?.message ?? '', /Revision not found/);

    // Ordered execution
    assert.equal(responses[9].id, 10);
    assert.ok(responses[9].result);
    assert.equal(responses[10].id, 11);
    assert.ok(responses[10].result);
  });

  it('enforces --repo pinning and surfaces Git errors without falling back to demo data', async () => {
    const nonGitDir = await mkdtemp(join(tmpdir(), 'hypergit-pinned-nongit-'));
    try {
      const pinnedReal = await runStdioSession(
        [
          {
            jsonrpc: '2.0',
            id: 'override-path',
            method: 'tools/call',
            params: { name: 'hypergit_inspect_repo', arguments: { repoPath: nonGitDir } }
          },
          {
            jsonrpc: '2.0',
            id: 'override-demo',
            method: 'tools/call',
            params: { name: 'hypergit_inspect_repo', arguments: { demo: true } }
          },
          {
            jsonrpc: '2.0',
            id: 'valid-pinned',
            method: 'tools/call',
            params: { name: 'hypergit_inspect_repo', arguments: {} }
          }
        ],
        ['--repo', REPO_ROOT]
      );

      assert.equal(pinnedReal.exitCode, 0, `stderr: ${pinnedReal.stderr}`);
      assert.equal(pinnedReal.responses[0].id, 'override-path');
      assert.equal(pinnedReal.responses[0].error?.code, -32602);
      assert.equal(pinnedReal.responses[1].id, 'override-demo');
      assert.equal(pinnedReal.responses[1].error?.code, -32602);
      assert.equal(pinnedReal.responses[2].id, 'valid-pinned');
      assert.ok(pinnedReal.responses[2].result);

      const pinnedBroken = await runStdioSession(
        [
          {
            jsonrpc: '2.0',
            id: 'git-fail',
            method: 'tools/call',
            params: { name: 'hypergit_inspect_repo', arguments: {} }
          }
        ],
        ['--repo', nonGitDir]
      );

      assert.equal(pinnedBroken.exitCode, 0, `stderr: ${pinnedBroken.stderr}`);
      assert.equal(pinnedBroken.responses[0].id, 'git-fail');
      assert.ok(pinnedBroken.responses[0].error);
      assert.match(pinnedBroken.responses[0].error?.message ?? '', /Failed to load Git repository/);
    } finally {
      await rm(nonGitDir, { recursive: true, force: true });
    }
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

  it('rejects write tools in demo mode and enforces schema, path, and branch guardrails', async () => {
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

      // Reject missing required message on commit with strict JSON Schema validation (-32602)
      const missingMsg = await handleRequest({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'hypergit_commit', arguments: { repoPath: repoDir } }
      });
      assert.equal(missingMsg?.error?.code, -32602);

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
});
