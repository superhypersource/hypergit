import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  bridgeCommitChanges,
  bridgeDiscardFile,
  bridgeStageFiles,
  bridgeUnstageFiles,
  clearGitHubCache,
  clearGitHubConnectorCache,
  connectGitHubOrg,
  connectGitHubRepo,
  connectLocalBridge,
  getBridgeConnectionUrl,
  hasBridgeConnection
} from './gitBrowserConnector.js';
import { DEMO_REPOS } from './demoRepo.js';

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

  it('retains local bridge URL and sends X-Hypergit-Token on stage, unstage, discard, and commit mutations', async () => {
    const requests: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const baseSnapshot = { ...DEMO_REPOS[0], fullName: 'local/bridge-demo' };
    const sessionToken = 'bridge-test-token-123';

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const headers: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
      }
      const body = typeof init?.body === 'string' ? init.body : undefined;
      requests.push({ url, method, headers, body });

      if (url.endsWith('/api/snapshot')) {
        return new Response(JSON.stringify(baseSnapshot), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-hypergit-token': sessionToken
          }
        });
      }

      return new Response(
        JSON.stringify({
          ok: true,
          sha: '1234567890abcdef1234567890abcdef12345678',
          shortSha: '1234567',
          snapshot: { ...baseSnapshot, dirtyCount: 0, workingTree: [] }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const connected = await connectLocalBridge('http://127.0.0.1:7420/');
    assert.equal(connected.id, 'bridge:local/bridge-demo');
    assert.equal(connected.bridgeUrl, 'http://127.0.0.1:7420');
    assert.equal(hasBridgeConnection(connected.id), true);
    assert.equal(getBridgeConnectionUrl(connected.id), 'http://127.0.0.1:7420');

    const stagedSnap = await bridgeStageFiles(connected.id, { paths: ['src/core/engine.ts'] });
    assert.equal(stagedSnap.id, 'bridge:local/bridge-demo');
    assert.equal(stagedSnap.bridgeUrl, 'http://127.0.0.1:7420');

    await bridgeUnstageFiles(connected.id, { all: true });
    await bridgeDiscardFile(connected.id, 'src/core/engine.ts');
    const commitRes = await bridgeCommitChanges(connected.id, {
      subject: 'feat: test bridge commit',
      body: 'body line'
    });
    assert.equal(commitRes.shortSha, '1234567');
    assert.equal(commitRes.snapshot.dirtyCount, 0);

    const mutationCalls = requests.slice(1);
    assert.equal(mutationCalls.length, 4);
    assert.deepEqual(
      mutationCalls.map((c) => c.url),
      [
        'http://127.0.0.1:7420/api/stage',
        'http://127.0.0.1:7420/api/unstage',
        'http://127.0.0.1:7420/api/discard',
        'http://127.0.0.1:7420/api/commit'
      ]
    );
    assert.ok(mutationCalls.every((c) => c.method === 'POST'));
    assert.ok(mutationCalls.every((c) => c.headers['x-hypergit-token'] === sessionToken));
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
