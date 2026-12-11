import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { handleMcpMessage, MCP_PROTOCOL_VERSION, MCP_TOOL_DEFINITIONS } from './server.js';

describe('hypergit MCP stdio contract conformance', () => {
  it('handles initialize with protocolVersion 2025-03-26 and serverInfo', async () => {
    const res = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.ok(res && 'result' in res);
    const result = res.result as {
      protocolVersion: string;
      capabilities: { tools: Record<string, unknown> };
      serverInfo: { name: string; version: string; organization: string; license: string };
    };
    assert.equal(MCP_PROTOCOL_VERSION, '2025-03-26');
    assert.equal(result.protocolVersion, '2025-03-26');
    assert.equal(result.serverInfo.name, 'hypergit-mcp');
    assert.equal(result.serverInfo.license, 'AGPL-3.0-or-later');
  });

  it('handles ping and ignores notifications without id', async () => {
    const pingRes = await handleMcpMessage({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' });
    assert.deepEqual(pingRes, { jsonrpc: '2.0', id: 'ping-1', result: {} });

    assert.equal(
      await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      null
    );
    assert.equal(
      await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/custom' }),
      null
    );
  });

  it('returns -32600 on invalid requests and -32601 on unknown methods', async () => {
    const nonObject = await handleMcpMessage(null);
    assert.equal(nonObject?.id, null);
    assert.equal(nonObject?.error?.code, -32600);

    const arrayPayload = await handleMcpMessage([]);
    assert.equal(arrayPayload?.id, null);
    assert.equal(arrayPayload?.error?.code, -32600);

    const badVersion = await handleMcpMessage({ jsonrpc: '1.0', id: 7, method: 'ping' });
    assert.equal(badVersion?.id, 7);
    assert.equal(badVersion?.error?.code, -32600);

    const missingMethod = await handleMcpMessage({ jsonrpc: '2.0', id: 8 });
    assert.equal(missingMethod?.id, 8);
    assert.equal(missingMethod?.error?.code, -32600);

    const unknownMethod = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 9,
      method: 'unknown/method'
    });
    assert.equal(unknownMethod?.id, 9);
    assert.equal(unknownMethod?.error?.code, -32601);
  });

  it('handles tools/list and tools/call with structuredContent', async () => {
    const listRes = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.ok(listRes && listRes.result);
    const listed = (listRes.result as { tools: typeof MCP_TOOL_DEFINITIONS }).tools;
    assert.equal(listed.length, MCP_TOOL_DEFINITIONS.length);
    assert.ok(listed.some((t) => t.name === 'hypergit_inspect_repo'));

    const callRes = await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'hypergit_inspect_repo',
          arguments: { demo: true }
        }
      },
      { defaults: { demo: true } }
    );
    assert.ok(callRes && callRes.result);
    const payload = callRes.result as {
      content: Array<{ type: string; text: string }>;
      structuredContent: { action: string; tuiText: string };
    };
    assert.equal(payload.content[0].type, 'text');
    assert.equal(payload.structuredContent.action, 'inspect_repo');
    assert.equal(payload.content[0].text, payload.structuredContent.tuiText);

    const unknownTool = await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'hypergit_does_not_exist', arguments: {} }
      },
      { defaults: { demo: true } }
    );
    assert.ok(unknownTool && unknownTool.result);
    assert.equal((unknownTool.result as { isError: boolean }).isError, true);
  });

  it('processes stdio lines sequentially and returns -32700 on invalid JSON', async () => {
    const serverPath = resolve(import.meta.dirname, 'server.js');
    const child = spawn(process.execPath, [serverPath, '--demo'], {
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

    const frames = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      '{broken-json',
      'null',
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'unknown/method' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'hypergit_inspect_repo', arguments: { demo: true } }
      }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'hypergit_branch_graph', arguments: { limit: 3 } }
      })
    ];

    for (const line of frames) {
      child.stdin.write(`${line}\n`);
    }
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolveExit, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolveExit(code));
    });

    assert.equal(exitCode, 0, `stderr: ${stderr}`);
    const responses = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            id: unknown;
            result?: Record<string, unknown>;
            error?: { code: number };
          }
      );

    assert.equal(responses.length, 7);
    assert.equal(responses[0].id, 1);
    assert.equal(responses[0].result?.protocolVersion, '2025-03-26');
    assert.equal(responses[1].id, 2);
    assert.deepEqual(responses[1].result, {});
    assert.equal(responses[2].id, null);
    assert.equal(responses[2].error?.code, -32700);
    assert.equal(responses[3].id, null);
    assert.equal(responses[3].error?.code, -32600);
    assert.equal(responses[4].id, 3);
    assert.equal(responses[4].error?.code, -32601);
    assert.equal(responses[5].id, 4);
    assert.ok(responses[5].result?.structuredContent);
    assert.equal(responses[6].id, 5);
    assert.ok(responses[6].result?.structuredContent);
  });
});
