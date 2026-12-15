import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  clearGitHubCache,
  clearGitHubConnectorCache,
  connectGitHubOrg,
  connectGitHubRepo,
  connectLocalBridge,
  fetchGitHubCommitDetail
} from './gitBrowserConnector.js';

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
}

function makeCommits(repoName: string, count = 8) {
  return Array.from({ length: count }, (_, idx) => ({
    sha: `${repoName.slice(0, 4).padEnd(4, '0')}${String(idx).padStart(36, '0')}`,
    parents:
      idx < count - 1
        ? [{ sha: `${repoName.slice(0, 4).padEnd(4, '0')}${String(idx + 1).padStart(36, '0')}` }]
        : [],
    commit: {
      message: `Commit #${idx} on ${repoName}\n\nDetailed body ${idx}`,
      author: {
        name: 'Hyper Dev',
        email: 'dev@superhypersource.org',
        date: new Date(Date.now() - idx * 3600_000).toISOString()
      },
      verification: { verified: idx === 0 }
    },
    author: { login: 'hyperdev' }
  }));
}

function buildMockGitHubFetch(repoNames: string[], options?: { support304?: boolean }) {
  const calls: RecordedCall[] = [];
  const etags = new Map<string, string>();
  const support304 = options?.support304 ?? true;

  const repoMap = new Map(
    repoNames.map((name) => [
      name,
      {
        meta: {
          name,
          full_name: `superhypersource/${name}`,
          default_branch: 'main',
          license: { spdx_id: 'AGPL-3.0' },
          owner: { login: 'superhypersource' }
        },
        branches: [
          { name: 'main', commit: { sha: `${name.slice(0, 4).padEnd(4, '0')}${'0'.repeat(36)}` } }
        ],
        commits: makeCommits(name, 8),
        pulls: [
          {
            number: 12,
            title: `Update ${name}`,
            body: 'Automated PR summary',
            base: { ref: 'main' },
            head: { ref: 'feat/update' },
            user: { login: 'hyperdev' }
          }
        ]
      }
    ])
  );

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHeaders)) {
      headers[k.toLowerCase()] = v;
    }
    calls.push({ url, headers });

    const etagKey = `${headers['authorization'] ? 'auth' : 'anon'}:${url}`;
    const existingEtag = etags.get(etagKey);
    if (support304 && existingEtag && headers['if-none-match'] === existingEtag) {
      return {
        ok: false,
        status: 304,
        headers: new Headers({ etag: existingEtag }),
        json: async () => {
          throw new Error('res.json() must not be called on 304 Not Modified');
        }
      } as unknown as Response;
    }

    let payload: unknown = null;
    if (url.startsWith('https://api.github.com/users/superhypersource/repos')) {
      payload = repoNames.map((name) => ({ full_name: `superhypersource/${name}` }));
    } else {
      const repoMatch = /^https:\/\/api\.github\.com\/repos\/superhypersource\/([^/?]+)(.*)$/.exec(url);
      if (repoMatch) {
        const [, name, rest] = repoMatch;
        const fixture = repoMap.get(name);
        if (fixture) {
          if (rest === '') {
            payload = fixture.meta;
          } else if (rest.startsWith('/branches')) {
            payload = fixture.branches;
          } else if (rest.startsWith('/commits?')) {
            payload = fixture.commits;
          } else if (rest.startsWith('/pulls')) {
            payload = fixture.pulls;
          } else if (rest.startsWith('/commits/')) {
            const sha = rest.slice('/commits/'.length);
            const commit = fixture.commits.find((c) => c.sha === sha) ?? fixture.commits[0];
            payload = {
              ...commit,
              files: [
                {
                  filename: `src/${name}.ts`,
                  status: 'modified',
                  additions: 2,
                  deletions: 1,
                  patch: '@@ -1,2 +1,3 @@\n-export const v = 1;\n+export const v = 2;\n+export const ok = true;'
                }
              ]
            };
          }
        }
      }
    }

    if (payload === null) {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }

    const etag = `W/"etag-${calls.length}-${encodeURIComponent(url)}"`;
    etags.set(etagKey, etag);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        etag
      }
    });
  };

  return { mockFetch, calls };
}

describe('gitBrowserConnector GitHub REST optimizations', () => {
  const originalFetch = globalThis.fetch;
  const originalSessionStorage = globalThis.sessionStorage;

  beforeEach(() => {
    clearGitHubCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: originalSessionStorage,
      configurable: true,
      writable: true
    });
    clearGitHubCache();
  });

  it('connectGitHubRepo sends 5 requests (HEAD diff only) instead of 10', async () => {
    const { mockFetch, calls } = buildMockGitHubFetch(['hypergit']);
    globalThis.fetch = mockFetch;

    const snapshot = await connectGitHubRepo('superhypersource/hypergit');

    assert.equal(calls.length, 5);
    assert.equal(snapshot.fullName, 'superhypersource/hypergit');
    assert.equal(snapshot.commits.length, 8);
    assert.equal(snapshot.commits[0].files.length, 1);
    assert.equal(snapshot.commits[0].files[0].path, 'src/hypergit.ts');
    assert.equal(snapshot.commits[0].totalAdditions, 2);
    assert.equal(snapshot.commits[0].totalDeletions, 1);
    // Older commits do not trigger eager detail fetches
    for (let i = 1; i < snapshot.commits.length; i++) {
      assert.equal(snapshot.commits[i].files.length, 0);
    }
  });

  it('connectGitHubOrg for 5 repositories sends 6 requests on cold cache (lazy-loading secondary repos)', async () => {
    const repos = ['hypergit', 'super-cli', 'repostitch', 'devstack-box', '.github'];
    const { mockFetch, calls } = buildMockGitHubFetch(repos);
    globalThis.fetch = mockFetch;

    const snapshots = await connectGitHubOrg('https://github.com/superhypersource');

    assert.equal(calls.length, 6);
    assert.equal(snapshots.length, 5);
    assert.equal(snapshots[0].hydrated, true);
    assert.equal(snapshots[0].commits[0].files.length, 1);
    assert.ok(snapshots[0].commits[0].files[0].hunks.length > 0);
    for (const snap of snapshots.slice(1)) {
      assert.equal(snap.hydrated, false);
      assert.equal(snap.commits.length, 0);
    }
  });

  it('revalidates via If-None-Match and returns cached snapshots on HTTP 304 responses', async () => {
    const repos = ['hypergit', 'super-cli'];
    const { mockFetch, calls } = buildMockGitHubFetch(repos, { support304: true });
    globalThis.fetch = mockFetch;

    const first = await connectGitHubOrg('https://github.com/superhypersource');
    assert.equal(calls.length, 6);
    assert.ok(calls.every((c) => !c.headers['if-none-match']));

    // Simulate a page reload where in-memory snapshot cache is cleared while ETag cache persists
    clearGitHubConnectorCache();

    const second = await connectGitHubOrg('https://github.com/superhypersource');
    assert.equal(calls.length, 12);

    const secondPassCalls = calls.slice(6);
    assert.ok(secondPassCalls.every((c) => Boolean(c.headers['if-none-match'])));
    assert.equal(second.length, first.length);
    assert.equal(second[0].fullName, first[0].fullName);
    assert.equal(second[0].commits[0].files[0].path, first[0].commits[0].files[0].path);
  });

  it('attaches Authorization Bearer header when token is provided and omits it otherwise', async () => {
    const { mockFetch, calls } = buildMockGitHubFetch(['hypergit']);
    globalThis.fetch = mockFetch;

    await connectGitHubRepo('superhypersource/hypergit');
    const anonCalls = calls.slice(0, 5);
    assert.ok(anonCalls.every((c) => c.headers['authorization'] === undefined));

    const testToken = 'test-session-token';
    await connectGitHubRepo('superhypersource/hypergit', testToken);
    const authCalls = calls.slice(5);
    assert.equal(authCalls.length, 5);
    assert.ok(authCalls.every((c) => c.headers['authorization'] === `Bearer ${testToken}`));
    // Auth cache key is isolated from anon cache key, so first auth call has no If-None-Match
    assert.ok(authCalls.every((c) => c.headers['if-none-match'] === undefined));
  });

  it('formats HTTP 403 error with X-RateLimit-Reset and actionable token/local folder guidance', async () => {
    const futureResetSec = Math.floor((Date.now() + 15 * 60_000) / 1000);
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: {
          'x-ratelimit-reset': String(futureResetSec)
        }
      })) as typeof fetch;

    await assert.rejects(
      () => connectGitHubRepo('superhypersource/hypergit'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /rate limit reached/i);
        assert.match(err.message, /resets in ~\d+m/i);
        assert.match(err.message, /optional GitHub token/i);
        assert.match(err.message, /local folder/i);
        return true;
      }
    );
  });

  it('falls back cleanly when sessionStorage throws QuotaExceededError and bounds cache to 100 entries', async () => {
    const throwingStorage: Storage = {
      length: 0,
      clear() {},
      key() {
        return null;
      },
      getItem() {
        return null;
      },
      removeItem() {},
      setItem() {
        throw new Error('QuotaExceededError');
      }
    };
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: throwingStorage,
      configurable: true,
      writable: true
    });

    const repoNames = Array.from({ length: 22 }, (_, i) => `repo-${i}`);
    const { mockFetch, calls } = buildMockGitHubFetch(repoNames, { support304: true });
    globalThis.fetch = mockFetch;

    // 22 repos * 5 requests = 110 unique URLs (> 100 entry FIFO cap)
    for (const name of repoNames) {
      const snap = await connectGitHubRepo(`superhypersource/${name}`);
      assert.equal(snap.name, name);
    }
    assert.equal(calls.length, 110);

    // Clear in-memory snapshot cache so re-fetches exercise the 100-entry ETag cache
    clearGitHubConnectorCache();

    // repo-0 was evicted (FIFO), so re-fetching it should not send If-None-Match on its first endpoint
    await connectGitHubRepo('superhypersource/repo-0');
    const repo0Retry = calls.slice(110);
    assert.equal(repo0Retry[0].headers['if-none-match'], undefined);

    // repo-21 is still within the newest 100 entries, so re-fetching it should send If-None-Match
    await connectGitHubRepo('superhypersource/repo-21');
    const repo21Retry = calls.slice(115);
    assert.ok(repo21Retry.every((c) => Boolean(c.headers['if-none-match'])));
  });

  function createMemoryStorage(options?: { maxBytes?: number }) {
    const store = new Map<string, string>();
    const maxBytes = options?.maxBytes;
    let totalWrittenBytes = 0;
    const setItemCalls: Array<{ key: string; bytes: number }> = [];
    const getItemCalls: string[] = [];

    const currentBytes = () => {
      let sum = 0;
      for (const [k, v] of store.entries()) {
        sum += k.length + v.length;
      }
      return sum;
    };

    const storage: Storage = {
      get length() {
        return store.size;
      },
      clear() {
        store.clear();
      },
      key(index: number) {
        return Array.from(store.keys())[index] ?? null;
      },
      getItem(key: string) {
        getItemCalls.push(key);
        return store.has(key) ? store.get(key)! : null;
      },
      removeItem(key: string) {
        store.delete(key);
      },
      setItem(key: string, value: string) {
        const strVal = String(value);
        if (maxBytes !== undefined) {
          const prevSize = store.has(key) ? key.length + store.get(key)!.length : 0;
          const nextSize = currentBytes() - prevSize + key.length + strVal.length;
          if (nextSize > maxBytes) {
            const err = new Error('QuotaExceededError');
            err.name = 'QuotaExceededError';
            throw err;
          }
        }
        store.set(key, strVal);
        totalWrittenBytes += strVal.length;
        setItemCalls.push({ key, bytes: strVal.length });
      }
    };

    return {
      storage,
      store,
      setItemCalls,
      getItemCalls,
      get totalWrittenBytes() {
        return totalWrittenBytes;
      }
    };
  }

  it('persists entries per key with v2 index, cleans up legacy v1 blob, and lazily hydrates across reloads via HTTP 304', async () => {
    const mem = createMemoryStorage();
    const V1_KEY = 'hypergit:gh-etag-cache:v1';
    const V2_INDEX_KEY = 'hypergit:gh-etag-cache:v2:index';
    const V2_ENTRY_PREFIX = 'hypergit:gh-etag-cache:v2:entry:';

    mem.storage.setItem(V1_KEY, JSON.stringify([['stale-key', { etag: 'W/"old"', data: {} }]]));
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: mem.storage,
      configurable: true,
      writable: true
    });

    const { mockFetch, calls } = buildMockGitHubFetch(['hypergit', 'super-cli'], { support304: true });
    globalThis.fetch = mockFetch;

    const first = await connectGitHubRepo('superhypersource/hypergit');
    await connectGitHubRepo('superhypersource/super-cli');
    assert.equal(calls.length, 10);

    // Legacy v1 blob is removed and v2 per-entry keys + compact index are populated
    assert.equal(mem.store.has(V1_KEY), false);
    assert.equal(mem.store.has(V2_INDEX_KEY), true);
    const indexKeys = JSON.parse(mem.store.get(V2_INDEX_KEY)!) as string[];
    assert.equal(indexKeys.length, 10);
    for (const k of indexKeys) {
      assert.equal(mem.store.has(`${V2_ENTRY_PREFIX}${k}`), true);
    }

    // Simulate a fresh page reload with a separate module instance sharing globalThis.sessionStorage
    mem.getItemCalls.length = 0;
    const reloaded = (await import(
      `./gitBrowserConnector.js?reload-hydration=${Date.now()}`
    )) as typeof import('./gitBrowserConnector.js');

    const second = await reloaded.connectGitHubRepo('superhypersource/hypergit');
    assert.equal(calls.length, 15);
    const reloadCalls = calls.slice(10);
    assert.ok(reloadCalls.every((c) => Boolean(c.headers['if-none-match'])));
    assert.equal(second.fullName, first.fullName);
    assert.equal(second.commits[0].files[0].path, first.commits[0].files[0].path);

    // Lazy hydration only read the v2 index and the 5 entries for hypergit (not super-cli's 5 entries)
    const entryReads = mem.getItemCalls.filter((k) => k.startsWith(V2_ENTRY_PREFIX));
    assert.equal(entryReads.length, 5);
    assert.ok(entryReads.every((k) => k.includes('/repos/superhypersource/hypergit')));
  });

  it('evicts oldest persisted entries on QuotaExceededError while keeping etagMemoryCache intact', async () => {
    // First measure exact bytes for 1 repo (5 entries) so we can set a quota that fits ~1 repo + index
    const probe = createMemoryStorage();
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: probe.storage,
      configurable: true,
      writable: true
    });
    const probeFetch = buildMockGitHubFetch(['repo-a']);
    globalThis.fetch = probeFetch.mockFetch;
    await connectGitHubRepo('superhypersource/repo-a');
    let oneRepoBytes = 0;
    for (const [k, v] of probe.store.entries()) {
      oneRepoBytes += k.length + v.length;
    }
    clearGitHubCache();

    // Allow ~1.4x one repo so repo-b forces eviction of oldest persisted entries from repo-a
    const quotaBytes = Math.ceil(oneRepoBytes * 1.4);
    const bounded = createMemoryStorage({ maxBytes: quotaBytes });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: bounded.storage,
      configurable: true,
      writable: true
    });

    const { mockFetch, calls } = buildMockGitHubFetch(['repo-a', 'repo-b'], { support304: true });
    globalThis.fetch = mockFetch;

    await connectGitHubRepo('superhypersource/repo-a');
    await connectGitHubRepo('superhypersource/repo-b');
    assert.equal(calls.length, 10);

    const indexKeys = JSON.parse(bounded.store.get('hypergit:gh-etag-cache:v2:index')!) as string[];
    assert.ok(indexKeys.length > 0 && indexKeys.length < 10);
    // Newest repo-b entries survived eviction in storage
    assert.ok(indexKeys.some((k) => k.includes('/repos/superhypersource/repo-b')));
    // Oldest repo-a entry was evicted from storage
    assert.equal(
      bounded.store.has('hypergit:gh-etag-cache:v2:entry:anon:https://api.github.com/repos/superhypersource/repo-a'),
      false
    );

    // etagMemoryCache still holds repo-a intact despite storage eviction
    clearGitHubConnectorCache();
    await connectGitHubRepo('superhypersource/repo-a');
    const repoARetry = calls.slice(10);
    assert.ok(repoARetry.every((c) => Boolean(c.headers['if-none-match'])));
  });

  it('recovers cleanly from malformed JSON in v2 index and individual entry keys', async () => {
    const V2_INDEX_KEY = 'hypergit:gh-etag-cache:v2:index';
    const V2_ENTRY_PREFIX = 'hypergit:gh-etag-cache:v2:entry:';

    // Case 1: Malformed v2 index
    const mem1 = createMemoryStorage();
    mem1.storage.setItem(V2_INDEX_KEY, '{not-valid-json');
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: mem1.storage,
      configurable: true,
      writable: true
    });
    const fetch1 = buildMockGitHubFetch(['hypergit'], { support304: true });
    globalThis.fetch = fetch1.mockFetch;

    const reloaded1 = (await import(
      `./gitBrowserConnector.js?corrupt-index=${Date.now()}`
    )) as typeof import('./gitBrowserConnector.js');
    const snap1 = await reloaded1.connectGitHubRepo('superhypersource/hypergit');
    assert.equal(snap1.fullName, 'superhypersource/hypergit');
    const repairedIndex = JSON.parse(mem1.store.get(V2_INDEX_KEY)!) as string[];
    assert.equal(repairedIndex.length, 5);

    // Case 2: Valid index with a corrupt entry payload
    const mem2 = createMemoryStorage();
    const corruptCacheKey = 'anon:https://api.github.com/repos/superhypersource/hypergit';
    mem2.storage.setItem(V2_INDEX_KEY, JSON.stringify([corruptCacheKey]));
    mem2.storage.setItem(`${V2_ENTRY_PREFIX}${corruptCacheKey}`, '{corrupt-entry-json');
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: mem2.storage,
      configurable: true,
      writable: true
    });
    const fetch2 = buildMockGitHubFetch(['hypergit'], { support304: true });
    globalThis.fetch = fetch2.mockFetch;

    const reloaded2 = (await import(
      `./gitBrowserConnector.js?corrupt-entry=${Date.now()}`
    )) as typeof import('./gitBrowserConnector.js');
    const snap2 = await reloaded2.connectGitHubRepo('superhypersource/hypergit');
    assert.equal(snap2.fullName, 'superhypersource/hypergit');
    assert.equal(fetch2.calls[0].headers['if-none-match'], undefined);
    // Corrupt entry was replaced with valid serialized entry
    const repairedEntry = JSON.parse(mem2.store.get(`${V2_ENTRY_PREFIX}${corruptCacheKey}`)!) as { etag: string };
    assert.equal(typeof repairedEntry.etag, 'string');
  });

  it('clearGitHubCache removes all per-entry keys, v2 index, and legacy v1 key while preserving unrelated keys', async () => {
    const mem = createMemoryStorage();
    mem.storage.setItem('hypergit:gh-etag-cache:v1', 'legacy');
    mem.storage.setItem('hypergit:unrelated-pref', 'keep-me');
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: mem.storage,
      configurable: true,
      writable: true
    });

    const { mockFetch } = buildMockGitHubFetch(['hypergit']);
    globalThis.fetch = mockFetch;

    await connectGitHubRepo('superhypersource/hypergit');
    // Re-seed v1 key to verify clearGitHubCache removes it explicitly too
    mem.storage.setItem('hypergit:gh-etag-cache:v1', 'legacy-again');
    assert.ok(mem.store.size >= 7);

    clearGitHubCache();

    assert.equal(mem.store.has('hypergit:gh-etag-cache:v1'), false);
    assert.equal(mem.store.has('hypergit:gh-etag-cache:v2:index'), false);
    for (const key of mem.store.keys()) {
      assert.equal(key.startsWith('hypergit:gh-etag-cache:v2:entry:'), false);
    }
    assert.equal(mem.store.get('hypergit:unrelated-pref'), 'keep-me');
  });

  it('scales linearly O(K * P) in serialized sessionStorage bytes across 100 writes', async () => {
    const mem = createMemoryStorage();
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: mem.storage,
      configurable: true,
      writable: true
    });

    const patchBody = `+${'x'.repeat(200)}\n`.repeat(50); // ~10 KiB per commit payload
    let callCount = 0;
    globalThis.fetch = (async (input) => {
      callCount++;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const sha = url.slice(url.lastIndexOf('/') + 1);
      return new Response(
        JSON.stringify({
          sha,
          files: [
            {
              filename: `src/file-${callCount}.ts`,
              status: 'modified',
              additions: 50,
              deletions: 0,
              patch: `@@ -0,0 +1,50 @@\n${patchBody}`
            }
          ]
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            etag: `W/"commit-${callCount}"`
          }
        }
      );
    }) as typeof fetch;

    const count = 100;
    for (let i = 0; i < count; i++) {
      const sha = String(i).padStart(40, 'a');
      await fetchGitHubCommitDetail('superhypersource/hypergit', sha);
    }

    assert.equal(callCount, count);
    const indexKeys = JSON.parse(mem.store.get('hypergit:gh-etag-cache:v2:index')!) as string[];
    assert.equal(indexKeys.length, count);

    // Compute exact sum of stored entry payload sizes (~1 MiB)
    let cumulativePayloadBytes = 0;
    for (const key of indexKeys) {
      cumulativePayloadBytes += mem.store.get(`hypergit:gh-etag-cache:v2:entry:${key}`)!.length;
    }

    // With per-entry persistence, total written bytes = O(K * P) + small index overhead (~0.5 MiB),
    // far below quadratic monolithic persistence (~50x cumulativePayloadBytes = ~50 MiB).
    assert.ok(
      mem.totalWrittenBytes < cumulativePayloadBytes * 2,
      `Expected linear totalWrittenBytes (< ${cumulativePayloadBytes * 2}), got ${mem.totalWrittenBytes}`
    );
  });
});

describe('connectLocalBridge authentication', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('sends Authorization Bearer header when token is provided and omits it when empty', async () => {
    const receivedHeaders: Array<Record<string, string>> = [];
    globalThis.fetch = (async (_input, init) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
      receivedHeaders.push(headers);
      return new Response(
        JSON.stringify({
          id: 'repo',
          org: 'local',
          name: 'demo',
          fullName: 'local/demo',
          defaultBranch: 'main',
          headBranch: 'main',
          headSha: 'abc1234',
          license: 'MIT',
          dirtyCount: 0,
          workingTree: [],
          branches: [],
          commits: [],
          pr: { number: 1, title: 'Local', baseRef: 'main', headRef: 'main', author: 'dev', summary: '', comments: [] }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const withToken = await connectLocalBridge('http://127.0.0.1:7420/', '  my-bridge-token  ');
    assert.equal(withToken.id, 'bridge:local/demo');
    assert.equal(receivedHeaders[0]['authorization'], 'Bearer my-bridge-token');

    await connectLocalBridge('http://127.0.0.1:7420', '   ');
    assert.equal(receivedHeaders[1]['authorization'], undefined);
  });

  it('throws actionable errors on HTTP 401 and HTTP 403 responses', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })) as typeof fetch;

    await assert.rejects(
      () => connectLocalBridge('http://127.0.0.1:7420'),
      /HTTP 401.*bearer token/i
    );

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })) as typeof fetch;

    await assert.rejects(
      () => connectLocalBridge('http://127.0.0.1:7420', 'my-bridge-token'),
      /HTTP 403.*--allow-origin/i
    );
  });
});
