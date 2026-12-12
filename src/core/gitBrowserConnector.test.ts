import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  clearAllHostTokens,
  clearGitHubCache,
  connectGitHubOrg,
  connectGitHubRepo,
  connectGitRepo,
  parseGitNamespaceUrl,
  parseGitRemoteUrl,
  setHostToken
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

  it('connectGitHubOrg for 5 repositories sends 26 requests on cold cache instead of 51', async () => {
    const repos = ['hypergit', 'super-cli', 'repostitch', 'devstack-box', '.github'];
    const { mockFetch, calls } = buildMockGitHubFetch(repos);
    globalThis.fetch = mockFetch;

    const snapshots = await connectGitHubOrg('https://github.com/superhypersource');

    assert.equal(calls.length, 26);
    assert.equal(snapshots.length, 5);
    for (const snap of snapshots) {
      assert.equal(snap.commits[0].files.length, 1);
      assert.ok(snap.commits[0].files[0].hunks.length > 0);
    }
  });

  it('revalidates via If-None-Match and returns cached snapshots on HTTP 304 responses', async () => {
    const repos = ['hypergit', 'super-cli'];
    const { mockFetch, calls } = buildMockGitHubFetch(repos, { support304: true });
    globalThis.fetch = mockFetch;

    const first = await connectGitHubOrg('https://github.com/superhypersource');
    assert.equal(calls.length, 11);
    assert.ok(calls.every((c) => !c.headers['if-none-match']));

    const second = await connectGitHubOrg('https://github.com/superhypersource');
    assert.equal(calls.length, 22);

    const secondPassCalls = calls.slice(11);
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

    // repo-0 was evicted (FIFO), so re-fetching it should not send If-None-Match on its first endpoint
    await connectGitHubRepo('superhypersource/repo-0');
    const repo0Retry = calls.slice(110);
    assert.equal(repo0Retry[0].headers['if-none-match'], undefined);

    // repo-21 is still within the newest 100 entries, so re-fetching it should send If-None-Match
    await connectGitHubRepo('superhypersource/repo-21');
    const repo21Retry = calls.slice(115);
    assert.ok(repo21Retry.every((c) => Boolean(c.headers['if-none-match'])));
  });
});

describe('forge-agnostic Git host adapters', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearGitHubCache();
    clearAllHostTokens();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearGitHubCache();
    clearAllHostTokens();
  });

  it('parses GitHub, GitLab (nested groups), Forgejo, Gitea, and SSH URLs', () => {
    const gh = parseGitRemoteUrl('superhypersource/hypergit');
    assert.equal(gh?.provider, 'github');
    assert.equal(gh?.origin, 'https://github.com');
    assert.equal(gh?.fullPath, 'superhypersource/hypergit');

    const gl = parseGitRemoteUrl('https://gitlab.example.com/org/sub/service.git');
    assert.equal(gl?.provider, 'gitlab');
    assert.equal(gl?.origin, 'https://gitlab.example.com');
    assert.equal(gl?.owner, 'org/sub');
    assert.equal(gl?.repo, 'service');

    const fg = parseGitRemoteUrl('https://codeberg.org/forge-org/app');
    assert.equal(fg?.provider, 'forgejo');
    assert.equal(fg?.origin, 'https://codeberg.org');

    const ssh = parseGitRemoteUrl('git@gitea.internal:team/tool.git');
    assert.equal(ssh?.provider, 'gitea');
    assert.equal(ssh?.host, 'gitea.internal');
    assert.equal(ssh?.fullPath, 'team/tool');

    const ns = parseGitNamespaceUrl('https://gitlab.example.com/my-group');
    assert.equal(ns?.provider, 'gitlab');
    assert.equal(ns?.namespace, 'my-group');
  });

  it('connects to GitLab REST API v4 and isolates tokens strictly by host origin', async () => {
    setHostToken('https://github.com', 'ghp_secret_should_never_leak');
    setHostToken('https://gitlab.example.com', 'glpat_scoped_token');

    const calls: RecordedCall[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = v;
      calls.push({ url, headers });

      if (url.endsWith('/api/v4/projects/team%2Fsub%2Fapp')) {
        return new Response(
          JSON.stringify({
            name: 'app',
            path_with_namespace: 'team/sub/app',
            default_branch: 'main',
            namespace: { full_path: 'team/sub' }
          }),
          { status: 200 }
        );
      }
      if (url.includes('/repository/branches')) {
        return new Response(JSON.stringify([{ name: 'main', commit: { id: 'a'.repeat(40) } }]), {
          status: 200
        });
      }
      if (url.includes('/repository/commits?')) {
        return new Response(
          JSON.stringify([
            {
              id: 'a'.repeat(40),
              parent_ids: [],
              title: 'Initial GitLab commit',
              message: 'Initial GitLab commit\n\nBody text',
              author_name: 'Alice',
              author_email: 'alice@example.com',
              authored_date: new Date().toISOString()
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/merge_requests')) {
        return new Response(
          JSON.stringify([
            {
              iid: 7,
              title: 'Add Forgejo support',
              description: 'MR summary',
              target_branch: 'main',
              source_branch: 'feat/forge',
              author: { username: 'alice' }
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/diff')) {
        return new Response(
          JSON.stringify([
            {
              old_path: 'src/index.ts',
              new_path: 'src/index.ts',
              diff: '@@ -1,1 +1,2 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;'
            }
          ]),
          { status: 200 }
        );
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const snapshot = await connectGitRepo('https://gitlab.example.com/team/sub/app');
    assert.equal(snapshot.id, 'gl:gitlab.example.com/team/sub/app');
    assert.equal(snapshot.fullName, 'team/sub/app');
    assert.equal(snapshot.pr.number, 7);
    assert.equal(snapshot.commits[0].files.length, 1);
    assert.equal(snapshot.commits[0].totalAdditions, 2);
    assert.equal(snapshot.commits[0].totalDeletions, 1);

    // Verify GitLab received only its own token and never the GitHub token
    assert.ok(calls.length >= 4);
    assert.ok(calls.every((c) => c.headers['private-token'] === 'glpat_scoped_token'));
    assert.ok(calls.every((c) => c.headers['authorization'] === undefined));
  });

  it('connects to Forgejo/Gitea REST API v1 and never leaks GitHub tokens', async () => {
    setHostToken('https://github.com', 'ghp_only_for_github');

    const calls: RecordedCall[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = v;
      calls.push({ url, headers });

      if (url.endsWith('/api/v1/repos/libre/workbench')) {
        return new Response(
          JSON.stringify({
            name: 'workbench',
            full_name: 'libre/workbench',
            default_branch: 'main',
            owner: { login: 'libre' }
          }),
          { status: 200 }
        );
      }
      if (url.includes('/branches')) {
        return new Response(JSON.stringify([{ name: 'main', commit: { id: 'b'.repeat(40) } }]), {
          status: 200
        });
      }
      if (url.includes('/commits?')) {
        return new Response(
          JSON.stringify([
            {
              sha: 'b'.repeat(40),
              parents: [],
              commit: {
                message: 'Initial Forgejo commit',
                author: { name: 'Bob', email: 'bob@codeberg.org', date: new Date().toISOString() }
              },
              author: { login: 'bob' }
            }
          ]),
          { status: 200 }
        );
      }
      if (url.includes('/pulls')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith('.diff')) {
        return new Response(
          'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1,1 +1,2 @@\n # Workbench\n+Offline ready\n',
          { status: 200 }
        );
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const snapshot = await connectGitRepo('https://codeberg.org/libre/workbench');
    assert.equal(snapshot.id, 'forgejo:codeberg.org/libre/workbench');
    assert.equal(snapshot.fullName, 'libre/workbench');
    assert.equal(snapshot.commits[0].files[0].path, 'README.md');
    assert.ok(calls.every((c) => c.headers['authorization'] === undefined));
  });

  it('surfaces an actionable CORS error when a self-hosted GitLab/Forgejo instance blocks browser fetch', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    await assert.rejects(
      () => connectGitRepo('https://git.selfhosted.local/org/repo'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /CORS/i);
        assert.match(err.message, /Access-Control-Allow-Origin/i);
        assert.match(err.message, /Local \.git Folder|Local CLI Bridge/i);
        return true;
      }
    );
  });
});
