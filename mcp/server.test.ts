import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { loadRepoSnapshot } from '../cli/gitLoader.js';
import { DEMO_REPOS } from '../src/core/demoRepo.js';
import { executeHyperAction } from '../src/core/engine.js';
import { MCP_TOOL_DEFINITIONS } from './server.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const MCP_ENTRY = resolve(REPO_ROOT, 'dist-cli', 'mcp', 'server.js');

async function runStdioSession(
  args: string[],
  lines: string[]
): Promise<{
  exitCode: number | null;
  responses: Array<Record<string, unknown>>;
  stderr: string;
}> {
  const child = spawn(process.execPath, [MCP_ENTRY, ...args], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  for (const line of lines) {
    child.stdin.write(`${line}\n`);
  }
  child.stdin.end();

  const exitCode = await new Promise<number | null>((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolveExit(code));
  });

  const responses = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

  return { exitCode, responses, stderr };
}

test('MCP_TOOL_DEFINITIONS includes repoPath, demo, and additionalProperties: false on all tools', () => {
  assert.equal(MCP_TOOL_DEFINITIONS.length, 5);
  for (const tool of MCP_TOOL_DEFINITIONS) {
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must set additionalProperties: false`);
    assert.ok('repoPath' in tool.inputSchema.properties, `${tool.name} must declare repoPath`);
    assert.ok('demo' in tool.inputSchema.properties, `${tool.name} must declare demo`);
  }
});

test('loadRepoSnapshot throws explicit error on invalid Git path instead of returning DEMO_REPOS[0]', async () => {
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

test('executeHyperAction throws explicit error when rev is not found instead of falling back to commits[0]', () => {
  assert.throws(
    () => executeHyperAction(DEMO_REPOS[0], 'visual_diff', { rev: 'deadbeef0000' }),
    /Revision not found: deadbeef0000/
  );
});

test('hypergit MCP stdio conformance: initialize, ping, null JSON, malformed JSON, unknown tool, invalid args, ordering', async () => {
  const { exitCode, responses, stderr } = await runStdioSession(
    ['--demo'],
    [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'conformance-client', version: '1.0.0' }
        }
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      'null',
      '{broken-json',
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'unknown-tool',
        method: 'tools/call',
        params: { name: 'hypergit_nope', arguments: {} }
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'bad-args',
        method: 'tools/call',
        params: { name: 'hypergit_branch_graph', arguments: { limit: 'not-a-number' } }
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'missing-rev',
        method: 'tools/call',
        params: { name: 'hypergit_visual_diff', arguments: { rev: 'no-such-rev-xyz' } }
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'hypergit_inspect_repo', arguments: {} }
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'hypergit_branch_graph', arguments: { limit: 2 } }
      })
    ]
  );

  assert.equal(exitCode, 0, `stderr: ${stderr}`);
  assert.equal(responses.length, 10);

  // 1. initialize
  assert.equal(responses[0].id, 1);
  assert.equal((responses[0].result as { serverInfo: { name: string } }).serverInfo.name, 'hypergit-mcp');

  // 2. ping
  assert.equal(responses[1].id, 2);
  assert.deepEqual(responses[1].result, {});

  // 3. null JSON -> -32600 without crashing
  assert.equal(responses[2].id, null);
  assert.equal((responses[2].error as { code: number }).code, -32600);

  // 4. malformed JSON -> -32700 without crashing
  assert.equal(responses[3].id, null);
  assert.equal((responses[3].error as { code: number }).code, -32700);

  // 5. server still alive and replies to ping
  assert.equal(responses[4].id, 3);
  assert.deepEqual(responses[4].result, {});

  // 6. unknown tool -> preserves id, -32602
  assert.equal(responses[5].id, 'unknown-tool');
  assert.equal((responses[5].error as { code: number }).code, -32602);

  // 7. invalid args -> preserves id, -32602
  assert.equal(responses[6].id, 'bad-args');
  assert.equal((responses[6].error as { code: number }).code, -32602);

  // 8. missing rev -> preserves id, explicit error
  assert.equal(responses[7].id, 'missing-rev');
  assert.ok(responses[7].error);
  assert.match((responses[7].error as { message: string }).message, /Revision not found/);

  // 9 & 10. ordered execution
  assert.equal(responses[8].id, 10);
  assert.ok(responses[8].result);
  assert.equal(responses[9].id, 11);
  assert.ok(responses[9].result);
});

test('hypergit MCP enforces --repo pinning and surfaces Git errors without falling back to demo data', async () => {
  const nonGitDir = await mkdtemp(join(tmpdir(), 'hypergit-pinned-nongit-'));
  try {
    // Pinned to real repo: rejects repoPath override and demo: true
    const pinnedReal = await runStdioSession(
      ['--repo', REPO_ROOT],
      [
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'override-path',
          method: 'tools/call',
          params: { name: 'hypergit_inspect_repo', arguments: { repoPath: nonGitDir } }
        }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'override-demo',
          method: 'tools/call',
          params: { name: 'hypergit_inspect_repo', arguments: { demo: true } }
        }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'valid-pinned',
          method: 'tools/call',
          params: { name: 'hypergit_inspect_repo', arguments: {} }
        })
      ]
    );

    assert.equal(pinnedReal.exitCode, 0, `stderr: ${pinnedReal.stderr}`);
    assert.equal(pinnedReal.responses[0].id, 'override-path');
    assert.equal((pinnedReal.responses[0].error as { code: number }).code, -32602);
    assert.equal(pinnedReal.responses[1].id, 'override-demo');
    assert.equal((pinnedReal.responses[1].error as { code: number }).code, -32602);
    assert.equal(pinnedReal.responses[2].id, 'valid-pinned');
    assert.ok(pinnedReal.responses[2].result);

    // Pinned to non-Git directory: returns explicit error instead of DEMO_REPOS[0]
    const pinnedBroken = await runStdioSession(
      ['--repo', nonGitDir],
      [
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'git-fail',
          method: 'tools/call',
          params: { name: 'hypergit_inspect_repo', arguments: {} }
        })
      ]
    );

    assert.equal(pinnedBroken.exitCode, 0, `stderr: ${pinnedBroken.stderr}`);
    assert.equal(pinnedBroken.responses[0].id, 'git-fail');
    assert.ok(pinnedBroken.responses[0].error);
    assert.match(
      (pinnedBroken.responses[0].error as { message: string }).message,
      /Failed to load Git repository/
    );
  } finally {
    await rm(nonGitDir, { recursive: true, force: true });
  }
});
