import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { startMcpServer } from '../dist-cli/mcp/server.js';

function createStdioHarness(options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let rawOutput = '';
  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    rawOutput += chunk;
  });

  const done = startMcpServer({
    demo: true,
    ...options,
    input,
    output
  });

  return {
    send(frame) {
      input.write(`${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n`);
    },
    async closeAndCollect() {
      input.end();
      await done;
      return rawOutput
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    }
  };
}

describe('hypergit MCP 2025-03-26 mesh contract', () => {
  it('responds to initialize with 2025-03-26 and tools+logging capabilities, supports ping, and returns -32602 for unknown tools', async () => {
    const harness = createStdioHarness();
    harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    harness.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    harness.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    harness.send({ jsonrpc: '2.0', id: 3, method: 'logging/setLevel', params: { level: 'info' } });
    harness.send({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    harness.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'hypergit_nonexistent', arguments: {} }
    });
    harness.send({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'hypergit_inspect_repo',
        arguments: { demo: true },
        _meta: { progressToken: 'prog-1' }
      }
    });

    const frames = await harness.closeAndCollect();

    const initFrame = frames.find((f) => f.id === 1);
    assert.equal(initFrame?.result?.protocolVersion, '2025-03-26');
    assert.ok(initFrame?.result?.capabilities?.tools);
    assert.ok(initFrame?.result?.capabilities?.logging);

    const pingFrame = frames.find((f) => f.id === 2);
    assert.deepEqual(pingFrame?.result, {});

    const logFrame = frames.find((f) => f.id === 3);
    assert.deepEqual(logFrame?.result, {});

    const listFrame = frames.find((f) => f.id === 4);
    assert.ok(Array.isArray(listFrame?.result?.tools));
    assert.ok(listFrame.result.tools.some((t) => t.name === 'hypergit_inspect_repo'));

    const unknownToolFrame = frames.find((f) => f.id === 5);
    assert.equal(unknownToolFrame?.error?.code, -32602);
    assert.equal(unknownToolFrame?.result, undefined);

    const progressFrames = frames.filter(
      (f) => f.method === 'notifications/progress' && f.params?.progressToken === 'prog-1'
    );
    assert.ok(progressFrames.length >= 2, 'Expected notifications/progress events');

    const callFrame = frames.find((f) => f.id === 6);
    assert.ok(callFrame?.result?.structuredContent);
  });

  it('aborts in-flight snapshotLoader.load when notifications/cancelled arrives', async () => {
    let observedSignal = null;
    let aborted = false;

    const slowLoader = {
      load(options) {
        observedSignal = options.signal ?? null;
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            aborted = true;
            const err = new Error('Cancelled');
            err.name = 'AbortError';
            reject(err);
          };
          if (options.signal?.aborted) {
            onAbort();
            return;
          }
          options.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
    };

    const harness = createStdioHarness({ demo: false, snapshotLoader: slowLoader });
    harness.send({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'hypergit_inspect_repo', arguments: {} }
    });
    // Send cancellation immediately while snapshotLoader.load is pending.
    harness.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 42, reason: 'client_timeout' }
    });
    harness.send({ jsonrpc: '2.0', id: 43, method: 'ping' });

    const frames = await harness.closeAndCollect();

    assert.ok(observedSignal, 'Expected AbortSignal passed to snapshotLoader.load');
    assert.equal(aborted, true, 'Expected snapshotLoader.load to observe abort');
    assert.equal(
      frames.find((f) => f.id === 42),
      undefined,
      'Cancelled request must not emit a JSON-RPC response'
    );
    assert.deepEqual(frames.find((f) => f.id === 43)?.result, {});
  });

  it('bounds concurrent stdio tools/call jobs and returns -32001 on queue overflow without dropping protocol framing', async () => {
    const releaseFns = [];
    const slowLoader = {
      load(options) {
        return new Promise((resolveLoad, rejectLoad) => {
          const onAbort = () => {
            const err = new Error('Cancelled');
            err.name = 'AbortError';
            rejectLoad(err);
          };
          options.signal?.addEventListener('abort', onAbort, { once: true });
          releaseFns.push(() => {
            options.signal?.removeEventListener('abort', onAbort);
            resolveLoad({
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
            });
          });
        });
      }
    };

    const harness = createStdioHarness({
      demo: true,
      snapshotLoader: slowLoader,
      maxConcurrentToolCalls: 1,
      maxQueuedToolCalls: 1
    });

    // 1 runs immediately, 2 queues, 3 overflows with -32001, ping still succeeds
    harness.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'hypergit_inspect_repo', arguments: { demo: true } }
    });
    harness.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'hypergit_inspect_repo', arguments: { demo: true } }
    });
    harness.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'hypergit_inspect_repo', arguments: { demo: true } }
    });
    harness.send({ jsonrpc: '2.0', id: 4, method: 'ping' });

    // Cancel queued #2 before releasing #1
    harness.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 2, reason: 'cancel_queued' }
    });

    await new Promise((r) => setTimeout(r, 20));
    while (releaseFns.length > 0) {
      releaseFns.shift()();
    }

    const frames = await harness.closeAndCollect();
    assert.ok(frames.find((f) => f.id === 1)?.result?.structuredContent);
    assert.equal(frames.find((f) => f.id === 2), undefined, 'Cancelled queued request must not emit response');
    assert.equal(frames.find((f) => f.id === 3)?.error?.code, -32001);
    assert.deepEqual(frames.find((f) => f.id === 4)?.result, {});
  });
});
