import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fetchWithResilience, parseRetryAfterMs } from './httpResilience.js';

describe('hypergit fetchWithResilience', () => {
  it('retries transient HTTP 503 and network errors with backoff and succeeds on recovery', async () => {
    let attempts = 0;
    const delays: number[] = [];

    const mockFetch: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response('Service Unavailable', { status: 503 });
      }
      if (attempts === 2) {
        throw new TypeError('fetch failed');
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const res = await fetchWithResilience(
      'https://api.github.com/repos/superhypersource/hypergit',
      { method: 'GET' },
      {
        fetchImpl: mockFetch,
        maxRetries: 3,
        baseDelayMs: 100,
        maxDelayMs: 1000,
        random: () => 0.5,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );

    assert.equal(res.status, 200);
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [50, 100]);
  });

  it('fails fast on HTTP 400, 403, and 404 without retrying', async () => {
    for (const status of [400, 403, 404]) {
      let attempts = 0;
      const mockFetch: typeof fetch = async () => {
        attempts += 1;
        return new Response('client error', { status });
      };

      const res = await fetchWithResilience(
        'https://api.github.com/repos/superhypersource/missing',
        { method: 'GET' },
        {
          fetchImpl: mockFetch,
          maxRetries: 3,
          sleep: async () => {},
        },
      );

      assert.equal(res.status, status);
      assert.equal(attempts, 1);
    }
  });

  it('honors Retry-After header on HTTP 429 and enforces per-request timeout', async () => {
    assert.equal(parseRetryAfterMs('2', 5000), 2000);
    assert.equal(parseRetryAfterMs('60', 5000), 5000);

    const delays: number[] = [];
    let attempts = 0;
    const mockFetch: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'retry-after': '1' },
        });
      }
      return new Response('ok', { status: 200 });
    };

    const res = await fetchWithResilience(
      'https://api.github.com/repos/superhypersource/hypergit',
      {},
      {
        fetchImpl: mockFetch,
        maxRetries: 2,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(delays, [1000]);

    // Timeout cancellation test
    const stalledFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const keepAlive = setTimeout(() => {}, 5000);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(keepAlive);
          reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError'));
        });
      });

    await assert.rejects(
      () =>
        fetchWithResilience(
          'https://api.github.com/stalled',
          {},
          { fetchImpl: stalledFetch, timeoutMs: 40, maxRetries: 2 },
        ),
      (err: Error) => err.name === 'TimeoutError' || err.name === 'AbortError',
    );
  });
});
