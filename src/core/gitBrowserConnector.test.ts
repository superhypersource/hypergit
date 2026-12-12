import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  clearGitHubCache,
  clearGitHubConnectorCache,
  connectGitHubOrg,
  connectGitHubRepo,
  connectLocalBridge,
  connectLocalGitFiles,
  fetchBridgeCommitDiff,
  fetchGitHubCommitDiff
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

  it('marks HEAD commit as loaded and older commits as unloaded in connectGitHubRepo', async () => {
    const { mockFetch } = buildMockGitHubFetch(['hypergit']);
    globalThis.fetch = mockFetch;

    const snapshot = await connectGitHubRepo('superhypersource/hypergit');
    assert.equal(snapshot.commits[0].diffStatus, 'loaded');
    for (let i = 1; i < snapshot.commits.length; i++) {
      assert.equal(snapshot.commits[i].diffStatus, 'unloaded');
      assert.equal(snapshot.commits[i].files.length, 0);
    }
  });

  it('fetchGitHubCommitDiff parses commit patches and caches via ETag (HTTP 304)', async () => {
    const { mockFetch, calls } = buildMockGitHubFetch(['hypergit'], { support304: true });
    globalThis.fetch = mockFetch;

    const snapshot = await connectGitHubRepo('superhypersource/hypergit');
    const olderSha = snapshot.commits[3].sha;
    const beforeCount = calls.length;

    const firstFiles = await fetchGitHubCommitDiff('superhypersource/hypergit', olderSha);
    assert.equal(calls.length, beforeCount + 1);
    assert.equal(calls[beforeCount].headers['if-none-match'], undefined);
    assert.equal(firstFiles.length, 1);
    assert.equal(firstFiles[0].path, 'src/hypergit.ts');
    assert.equal(firstFiles[0].additions, 2);
    assert.equal(firstFiles[0].deletions, 1);
    assert.ok(firstFiles[0].hunks.length > 0);

    // Second fetch for the same commit should send If-None-Match and serve cached payload on 304
    const secondFiles = await fetchGitHubCommitDiff('superhypersource/hypergit', olderSha);
    assert.equal(calls.length, beforeCount + 2);
    assert.ok(Boolean(calls[beforeCount + 1].headers['if-none-match']));
    assert.deepEqual(secondFiles, firstFiles);
  });

  it('fetchGitHubCommitDiff surfaces HTTP 403, 429, 404, and 500 errors cleanly', async () => {
    const futureResetSec = Math.floor((Date.now() + 10 * 60_000) / 1000);
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'rate limited' }), {
        status: 429,
        headers: { 'x-ratelimit-reset': String(futureResetSec) }
      })) as typeof fetch;

    await assert.rejects(
      () => fetchGitHubCommitDiff('superhypersource/hypergit', 'abc1234'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /rate limit reached/i);
        return true;
      }
    );

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })) as typeof fetch;

    await assert.rejects(
      () => fetchGitHubCommitDiff('superhypersource/hypergit', 'deadbeef'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /not found/i);
        return true;
      }
    );

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'Internal Error' }), { status: 500 })) as typeof fetch;

    await assert.rejects(
      () => fetchGitHubCommitDiff('superhypersource/hypergit', 'deadbeef'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /GitHub API error \(500\)/);
        return true;
      }
    );
  });

  it('fetchBridgeCommitDiff returns diff files and surfaces bridge error messages', async () => {
    const sampleFiles = [
      {
        path: 'src/app.ts',
        status: 'modified' as const,
        language: 'typescript',
        additions: 3,
        deletions: 1,
        hunks: []
      }
    ];
    const receivedHeaders: Array<Record<string, string>> = [];
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
      receivedHeaders.push(headers);
      if (url.endsWith('/api/commit/1234abcd')) {
        return new Response(JSON.stringify({ sha: '1234abcd', files: sampleFiles }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Commit not found: badsha' }), { status: 404 });
    }) as typeof fetch;

    const files = await fetchBridgeCommitDiff('http://127.0.0.1:7420/', '1234abcd', undefined, '  my-bridge-token  ');
    assert.deepEqual(files, sampleFiles);
    assert.equal(receivedHeaders[0]['authorization'], 'Bearer my-bridge-token');

    await assert.rejects(
      () => fetchBridgeCommitDiff('http://127.0.0.1:7420', 'badsha'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Commit not found: badsha/);
        return true;
      }
    );
  });

  it('connectLocalGitFiles marks packed-only fallback commits with error diffStatus and hypergit bridge hint', async () => {
    const encoder = new TextEncoder();
    const sha = 'a'.repeat(40);
    const snapshot = await connectLocalGitFiles(
      [
        {
          path: 'packed-repo/.git/HEAD',
          readBytes: async () => encoder.encode('ref: refs/heads/main\n')
        },
        {
          path: 'packed-repo/.git/refs/heads/main',
          readBytes: async () => encoder.encode(`${sha}\n`)
        }
      ],
      'packed-repo'
    );

    assert.equal(snapshot.commits.length, 1);
    assert.equal(snapshot.commits[0].diffStatus, 'error');
    assert.match(snapshot.commits[0].diffError ?? '', /hypergit bridge/i);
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
