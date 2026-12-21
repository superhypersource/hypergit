import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { DEMO_REPOS } from '../src/core/demoRepo.js';
import { executeHyperAction } from '../src/core/engine.js';
import type { HyperActionName } from '../src/core/types.js';
import { createBridgeServer, MAX_ACTION_BODY_BYTES } from './hypergit.js';

interface HttpResponseResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendRawRequest(
  port: number,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    chunked?: boolean;
  }
): Promise<HttpResponseResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );

    req.on('error', (err) => {
      reject(err);
    });

    if (options.body !== undefined) {
      if (options.chunked) {
        const buf = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, 'utf8');
        const chunkSize = 16 * 1024;
        for (let offset = 0; offset < buf.length; offset += chunkSize) {
          req.write(buf.subarray(offset, offset + chunkSize));
        }
        req.end();
      } else {
        req.end(options.body);
      }
    } else {
      req.end();
    }
  });
}

describe('hypergit bridge server security hardening', () => {
  let server: http.Server;
  let port: number;
  const bridgeToken = 'a'.repeat(64);

  before(async () => {
    server = createBridgeServer({
      demo: true,
      allowOrigins: ['https://workbench.example.test'],
      bridgeToken
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    port = addr.port;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('rejects disallowed Origin headers with HTTP 403 and no Access-Control-Allow-Origin', async () => {
    const res = await sendRawRequest(port, {
      method: 'GET',
      path: '/api/snapshot',
      headers: {
        Origin: 'https://evil.example',
        Authorization: `Bearer ${bridgeToken}`
      }
    });

    assert.equal(res.status, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(res.headers['vary'], 'Origin');
  });

  it('rejects spoofed localhost subdomain origins with HTTP 403', async () => {
    const res = await sendRawRequest(port, {
      method: 'OPTIONS',
      path: '/api/snapshot',
      headers: {
        Origin: 'http://localhost.evil.example:5173'
      }
    });

    assert.equal(res.status, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  });

  it('allows OPTIONS preflight from loopback and explicit --allow-origin without bearer token', async () => {
    for (const origin of [
      'http://localhost:5173',
      'http://127.0.0.1:4173',
      'https://workbench.example.test'
    ]) {
      const res = await sendRawRequest(port, {
        method: 'OPTIONS',
        path: '/api/snapshot',
        headers: { Origin: origin }
      });

      assert.equal(res.status, 204, `expected 204 for ${origin}`);
      assert.equal(res.headers['access-control-allow-origin'], origin);
      assert.equal(res.headers['vary'], 'Origin');
      assert.ok(
        String(res.headers['access-control-allow-headers'] ?? '').includes('Authorization'),
        'Access-Control-Allow-Headers should include Authorization'
      );
    }
  });

  it('returns HTTP 401 when bearer token is missing or invalid on GET /api/snapshot and POST /api/action', async () => {
    const missingGet = await sendRawRequest(port, {
      method: 'GET',
      path: '/api/snapshot',
      headers: { Origin: 'http://localhost:5173' }
    });
    assert.equal(missingGet.status, 401);

    const wrongGet = await sendRawRequest(port, {
      method: 'GET',
      path: '/api/snapshot',
      headers: {
        Origin: 'http://localhost:5173',
        Authorization: 'Bearer wrong-token'
      }
    });
    assert.equal(wrongGet.status, 401);

    const wrongLengthPost = await sendRawRequest(port, {
      method: 'POST',
      path: '/api/action',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${'0'.repeat(64)}`
      },
      body: JSON.stringify({ action: 'inspect_repo' })
    });
    assert.equal(wrongLengthPost.status, 401);
  });

  it('allows requests without an Origin header (e.g. curl) when presenting a valid bearer token', async () => {
    const res = await sendRawRequest(port, {
      method: 'GET',
      path: '/api/snapshot',
      headers: {
        Authorization: `Bearer ${bridgeToken}`
      }
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    const parsed = JSON.parse(res.body) as { fullName?: string };
    assert.ok(parsed.fullName);
  });

  it('rejects oversized POST /api/action payloads with HTTP 413', async () => {
    const oversizedPayload = JSON.stringify({
      action: 'inspect_repo',
      params: { snippet: 'A'.repeat(MAX_ACTION_BODY_BYTES + 1024) }
    });

    const withContentLength = await sendRawRequest(port, {
      method: 'POST',
      path: '/api/action',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(oversizedPayload, 'utf8')),
        Authorization: `Bearer ${bridgeToken}`
      },
      body: oversizedPayload
    });
    assert.equal(withContentLength.status, 413);

    const chunked = await sendRawRequest(port, {
      method: 'POST',
      path: '/api/action',
      headers: {
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
        Authorization: `Bearer ${bridgeToken}`
      },
      body: oversizedPayload,
      chunked: true
    });
    assert.equal(chunked.status, 413);
  });

  it('rejects unknown action names and non-object payloads in POST /api/action with HTTP 400 and succeeds for valid actions', async () => {
    const nonObjectRes = await sendRawRequest(port, {
      method: 'POST',
      path: '/api/action',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${bridgeToken}`
      },
      body: JSON.stringify(['inspect_repo'])
    });
    assert.equal(nonObjectRes.status, 400);
    assert.match(nonObjectRes.body, /JSON object/);

    const badParamsRes = await sendRawRequest(port, {
      method: 'POST',
      path: '/api/action',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${bridgeToken}`
      },
      body: JSON.stringify({ action: 'inspect_repo', params: 'not-an-object' })
    });
    assert.equal(badParamsRes.status, 400);
    assert.match(badParamsRes.body, /params must be a JSON object/);

    const invalidRes = await sendRawRequest(port, {
      method: 'POST',
      path: '/api/action',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${bridgeToken}`
      },
      body: JSON.stringify({ action: 'delete_everything' })
    });
    assert.equal(invalidRes.status, 400);
    assert.match(invalidRes.body, /Unknown action/);

    const validRes = await sendRawRequest(port, {
      method: 'POST',
      path: '/api/action',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${bridgeToken}`
      },
      body: JSON.stringify({ action: 'inspect_repo' })
    });
    assert.equal(validRes.status, 200);
    assert.equal(validRes.headers['access-control-allow-origin'], 'http://127.0.0.1:5173');
    const result = JSON.parse(validRes.body) as { action?: string };
    assert.equal(result.action, 'inspect_repo');
  });

  it('executeHyperAction throws an explicit error for unsupported action names', () => {
    const demoRepo = DEMO_REPOS[0];
    assert.throws(
      () => executeHyperAction(demoRepo, 'nonexistent_action' as HyperActionName),
      /Unsupported hypergit action/
    );
  });
});
