import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBridgeServer } from './hypergit.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const cliEntry = resolve(currentDir, 'hypergit.js');
const mcpEntry = resolve(currentDir, '..', 'mcp', 'server.js');

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function httpRequest(
  port: number,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
    agent?: http.Agent;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolveRes, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers,
        agent: options.agent,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolveRes({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('hypergit bridge and MCP lifecycle, probes, and body limits', () => {
  it('bridge GET /health returns 200 when ready and 503 while draining', async () => {
    let draining = false;
    const server = createBridgeServer({ demo: true, isDraining: () => draining });
    await new Promise<void>((resolveListen) =>
      server.listen(0, '127.0.0.1', () => resolveListen()),
    );
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const okRes = await httpRequest(port, { method: 'GET', path: '/health' });
      assert.equal(okRes.status, 200);
      const okBody = JSON.parse(okRes.body) as {
        status: string;
        ready: boolean;
        draining: boolean;
      };
      assert.equal(okBody.status, 'ok');
      assert.equal(okBody.ready, true);
      assert.equal(okBody.draining, false);

      draining = true;
      const drainRes = await httpRequest(port, { method: 'GET', path: '/health' });
      assert.equal(drainRes.status, 503);
      assert.equal(drainRes.headers.connection, 'close');
      const drainBody = JSON.parse(drainRes.body) as {
        status: string;
        ready: boolean;
        draining: boolean;
      };
      assert.equal(drainBody.status, 'draining');
      assert.equal(drainBody.ready, false);
      assert.equal(drainBody.draining, true);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('bridge POST /api/action rejects payloads exceeding byte cap with HTTP 413 and Connection: close without buffering full stream', async () => {
    const bridgeToken = 'test-lifecycle-bridge-token';
    const server = createBridgeServer({ demo: true, maxBodyBytes: 512, bridgeToken });
    await new Promise<void>((resolveListen) =>
      server.listen(0, '127.0.0.1', () => resolveListen()),
    );
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      // 1. Oversized with Content-Length
      const oversized = JSON.stringify({ action: 'inspect_repo', pad: 'x'.repeat(2048) });
      const res = await httpRequest(port, {
        method: 'POST',
        path: '/api/action',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(oversized)),
        },
        body: oversized,
      });
      assert.equal(res.status, 413);
      assert.equal(res.headers.connection, 'close');

      // 2. Chunked stream exceeding limit without Content-Length
      const chunkedRes = await new Promise<{ status: number; headers: http.IncomingHttpHeaders }>(
        (resolveRes, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port,
              method: 'POST',
              path: '/api/action',
              headers: {
                Authorization: `Bearer ${bridgeToken}`,
                'Content-Type': 'application/json',
                'Transfer-Encoding': 'chunked',
              },
            },
            (response) => {
              response.resume();
              response.on('end', () => {
                resolveRes({ status: response.statusCode ?? 0, headers: response.headers });
              });
            },
          );
          req.on('error', (err) => {
            // ECONNRESET / EPIPE is expected if server destroys socket after 413
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== 'ECONNRESET' && code !== 'EPIPE') {
              reject(err);
            }
          });
          req.write('{"action":"inspect_repo","pad":"');
          req.write('a'.repeat(1024));
          req.end('"}');
        },
      );
      assert.equal(chunkedRes.status, 413);
      assert.equal(chunkedRes.headers.connection, 'close');
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('bridge exits non-zero without stack trace on EADDRINUSE and exits cleanly on SIGTERM under keep-alive traffic', async () => {
    const port = await getFreePort();

    // 1. EADDRINUSE
    const blocker = net.createServer();
    await new Promise<void>((resolveListen) =>
      blocker.listen(port, '127.0.0.1', () => resolveListen()),
    );
    try {
      const bindFail = await new Promise<{ code: number | null; stderr: string }>((resolveExit) => {
        const child = spawn(
          process.execPath,
          [cliEntry, 'bridge', '--demo', '--port', String(port)],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('exit', (code) => resolveExit({ code, stderr }));
      });
      assert.notEqual(bindFail.code, 0);
      assert.match(bindFail.stderr, /EADDRINUSE/i);
      assert.doesNotMatch(bindFail.stderr, /at Server\.listen|node:events/);
    } finally {
      await new Promise<void>((resolveClose) => blocker.close(() => resolveClose()));
    }

    // 2. Live SIGTERM under keep-alive traffic
    const child = spawn(process.execPath, [cliEntry, 'bridge', '--demo', '--port', String(port)], {
      env: {
        ...process.env,
        HYPERGIT_SHUTDOWN_TIMEOUT_MS: '500',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    await new Promise<void>((resolveStart, reject) => {
      const timer = setTimeout(() => reject(new Error('hypergit bridge failed to start')), 5000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes('hypergit bridge listening on')) {
          clearTimeout(timer);
          resolveStart();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`hypergit bridge exited early with code ${code}`));
      });
    });

    const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const health = await httpRequest(port, {
        method: 'GET',
        path: '/health',
        agent: keepAliveAgent,
        headers: { Connection: 'keep-alive' },
      });
      assert.equal(health.status, 200);

      const started = Date.now();
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => {
          child.once('exit', (code, signal) => resolveExit({ code, signal }));
        },
      );

      child.kill('SIGTERM');
      const { code, signal } = await exitPromise;
      const elapsed = Date.now() - started;

      assert.equal(signal, null);
      assert.equal(code, 0);
      assert.ok(elapsed < 2000, `Expected bounded exit, took ${elapsed}ms`);
    } finally {
      keepAliveAgent.destroy();
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });

  it('MCP server responds to ping with empty result object and exits cleanly on SIGTERM', async () => {
    const child = spawn(process.execPath, [mcpEntry, '--demo'], {
      env: {
        ...process.env,
        HYPERGIT_SHUTDOWN_TIMEOUT_MS: '500',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    try {
      const pingResponse = await new Promise<{
        jsonrpc: string;
        id: unknown;
        result: Record<string, unknown>;
      }>((resolvePing, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for MCP ping response')),
          5000,
        );
        child.stdout.on('data', (chunk) => {
          stdout += chunk;
          const lines = stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
          if (lines.length > 0) {
            clearTimeout(timer);
            resolvePing(
              JSON.parse(lines[0]) as {
                jsonrpc: string;
                id: unknown;
                result: Record<string, unknown>;
              },
            );
          }
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'ping' })}\n`);
      });

      assert.equal(pingResponse.jsonrpc, '2.0');
      assert.equal(pingResponse.id, 77);
      assert.deepEqual(pingResponse.result, {});

      const started = Date.now();
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => {
          child.once('exit', (code, signal) => resolveExit({ code, signal }));
        },
      );

      child.kill('SIGTERM');
      const { code, signal } = await exitPromise;
      const elapsed = Date.now() - started;

      assert.equal(signal, null);
      assert.equal(code, 0);
      assert.ok(elapsed < 2000, `Expected bounded MCP shutdown, took ${elapsed}ms`);
      assert.match(stderr, /Received SIGTERM/);

      for (const line of stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)) {
        const parsed = JSON.parse(line) as { jsonrpc: string };
        assert.equal(parsed.jsonrpc, '2.0');
      }
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });
});
