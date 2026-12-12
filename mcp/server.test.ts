import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { DEMO_REPOS } from '../src/core/demoRepo.js';
import type { RepoSnapshot } from '../src/core/types.js';
import { startMcpServer } from './server.js';

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: {
    content?: Array<{ type: string; text: string }>;
    structuredContent?: {
      action?: string;
      trace?: { traceId: string; spans: Array<{ name: string }> };
    };
  };
  error?: { code: number; message: string };
}

function createRpcHarness(options: {
  maxConcurrentCalls?: number;
  callTimeoutMs?: number;
  loadFn: () => Promise<RepoSnapshot>;
}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const responses: JsonRpcResponse[] = [];
  let buffer = '';

  output.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let nlIdx: number;
    while ((nlIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (line) {
        responses.push(JSON.parse(line) as JsonRpcResponse);
      }
    }
  });

  startMcpServer({
    demo: true,
    maxConcurrentCalls: options.maxConcurrentCalls,
    callTimeoutMs: options.callTimeoutMs,
    input,
    output,
    snapshotLoader: { load: options.loadFn }
  });

  const send = (payload: unknown) => {
    input.write(`${JSON.stringify(payload)}\n`);
  };

  const waitForCount = async (count: number, timeoutMs = 2000): Promise<JsonRpcResponse[]> => {
    const deadline = Date.now() + timeoutMs;
    while (responses.length < count && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return responses;
  };

  return { send, waitForCount, close: () => input.end() };
}

describe('MCP server concurrency cap and per-call timeout', () => {
  it('returns JSON-RPC busy error (-32001) when concurrent tools/call requests exceed cap', async () => {
    const resolvers: Array<(snap: RepoSnapshot) => void> = [];
    const harness = createRpcHarness({
      maxConcurrentCalls: 2,
      callTimeoutMs: 5000,
      loadFn: () =>
        new Promise<RepoSnapshot>((resolveSnap) => {
          resolvers.push(resolveSnap);
        })
    });

    try {
      harness.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'hypergit_inspect_repo', arguments: {} }
      });
      harness.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hypergit_inspect_repo', arguments: {} }
      });
      harness.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'hypergit_inspect_repo', arguments: {} }
      });

      const busyResponses = await harness.waitForCount(1);
      assert.equal(busyResponses.length, 1);
      assert.equal(busyResponses[0].id, 3);
      assert.equal(busyResponses[0].error?.code, -32001);
      assert.match(busyResponses[0].error?.message ?? '', /busy|concurrency/i);

      // Release the 2 in-flight calls and verify they succeed with ExecutionTrace
      for (const r of resolvers) r(DEMO_REPOS[0]);
      const allResponses = await harness.waitForCount(3);
      assert.equal(allResponses.length, 3);
      const ok1 = allResponses.find((r) => r.id === 1);
      const ok2 = allResponses.find((r) => r.id === 2);
      assert.ok(ok1?.result?.structuredContent?.trace?.traceId);
      assert.ok(ok2?.result?.structuredContent?.trace?.spans.some((s) => s.name === 'snapshot.resolve'));
    } finally {
      harness.close();
    }
  });

  it('aborts stalled loaders with a timeout JSON-RPC error (-32002) and frees the slot', async () => {
    let callCount = 0;
    const harness = createRpcHarness({
      maxConcurrentCalls: 1,
      callTimeoutMs: 80,
      loadFn: () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<RepoSnapshot>(() => {
            // Intentionally stalled
          });
        }
        return Promise.resolve(DEMO_REPOS[0]);
      }
    });

    try {
      harness.send({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'hypergit_pr_review', arguments: {} }
      });

      const timedOut = await harness.waitForCount(1);
      assert.equal(timedOut[0].id, 10);
      assert.equal(timedOut[0].error?.code, -32002);
      assert.match(timedOut[0].error?.message ?? '', /timed out/i);

      // Slot should be released, so a subsequent call must succeed
      harness.send({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'hypergit_pr_review', arguments: {} }
      });

      const afterRecovery = await harness.waitForCount(2);
      const recovered = afterRecovery.find((r) => r.id === 11);
      assert.equal(recovered?.error, undefined);
      assert.equal(recovered?.result?.structuredContent?.action, 'pr_review');
      assert.ok(recovered?.result?.structuredContent?.trace?.spans.some((s) => s.name === 'pr.gates'));
    } finally {
      harness.close();
    }
  });
});
