import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  clearGitHubCache,
  clearGitHubConnectorCache,
  connectGitHubOrg,
  connectGitHubRepo,
  connectLocalBridge,
  connectLocalGitFiles,
  readDirectoryPickerGitEntries,
  type LocalFileEntry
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
});

function makeGitObjectEntry(sha: string, type: 'commit' | 'tree' | 'blob', body: Uint8Array): LocalFileEntry {
  const header = new TextEncoder().encode(`${type} ${body.length}\0`);
  const full = new Uint8Array(header.length + body.length);
  full.set(header, 0);
  full.set(body, header.length);
  const compressed = new Uint8Array(deflateSync(full));
  return {
    path: `.git/objects/${sha.slice(0, 2)}/${sha.slice(2)}`,
    readBytes: async () => compressed
  };
}

function encodeTreeBody(items: Array<{ mode: string; name: string; sha: string }>): Uint8Array {
  const chunks: Uint8Array[] = [];
  const enc = new TextEncoder();
  for (const item of items) {
    const prefix = enc.encode(`${item.mode} ${item.name}\0`);
    const shaBytes = new Uint8Array(20);
    for (let i = 0; i < 20; i++) {
      shaBytes[i] = parseInt(item.sha.slice(i * 2, i * 2 + 2), 16);
    }
    const entry = new Uint8Array(prefix.length + 20);
    entry.set(prefix, 0);
    entry.set(shaBytes, prefix.length);
    chunks.push(entry);
  }
  const totalLen = chunks.reduce((s, c) => s + c.length, 0);
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function makeCommitEntry(commitSha: string, treeSha: string): LocalFileEntry {
  const body = new TextEncoder().encode(
    `tree ${treeSha}\nauthor Dev <dev@example.com> 1700000000 +0000\ncommitter Dev <dev@example.com> 1700000000 +0000\n\ntest commit\n`
  );
  return makeGitObjectEntry(commitSha, 'commit', body);
}

function makeHeadEntries(commitSha: string): LocalFileEntry[] {
  const enc = new TextEncoder();
  return [
    { path: '.git/HEAD', readBytes: async () => enc.encode('ref: refs/heads/main\n') },
    { path: '.git/refs/heads/main', readBytes: async () => enc.encode(`${commitSha}\n`) }
  ];
}

function makeMockDirHandle(
  name: string,
  children: Record<string, FileSystemHandle>
): FileSystemDirectoryHandle {
  return {
    kind: 'directory',
    name,
    async getDirectoryHandle(childName: string) {
      const found = children[childName];
      if (!found || found.kind !== 'directory') throw new Error('NotFoundError');
      return found as FileSystemDirectoryHandle;
    },
    async *entries() {
      for (const [k, v] of Object.entries(children)) {
        yield [k, v] as [string, FileSystemHandle];
      }
    }
  } as unknown as FileSystemDirectoryHandle;
}

function makeMockFileHandle(name: string, content = 'x'): FileSystemFileHandle {
  const bytes = new TextEncoder().encode(content);
  return {
    kind: 'file',
    name,
    async getFile() {
      return {
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        }
      };
    }
  } as unknown as FileSystemFileHandle;
}

describe('gitBrowserConnector bounded local .git traversals', () => {
  it('terminates cleanly on cyclic Git tree SHAs and emits a truncation notice', async () => {
    const commitSha = '1'.repeat(40);
    const treeASha = 'a'.repeat(40);
    const treeBSha = 'b'.repeat(40);
    const blobSha = 'c'.repeat(40);

    const entries: LocalFileEntry[] = [
      ...makeHeadEntries(commitSha),
      makeCommitEntry(commitSha, treeASha),
      makeGitObjectEntry(blobSha, 'blob', new TextEncoder().encode('hello\n')),
      makeGitObjectEntry(
        treeASha,
        'tree',
        encodeTreeBody([
          { mode: '100644', name: 'root.txt', sha: blobSha },
          { mode: '40000', name: 'sub', sha: treeBSha }
        ])
      ),
      makeGitObjectEntry(
        treeBSha,
        'tree',
        encodeTreeBody([{ mode: '40000', name: 'loop', sha: treeASha }])
      )
    ];

    let notice = '';
    const snapshot = await connectLocalGitFiles(entries, 'cyclic-repo', {
      onTruncated: (msg) => {
        notice = msg;
      }
    });

    assert.equal(snapshot.commits.length, 1);
    assert.ok(snapshot.truncationNotice);
    assert.match(snapshot.truncationNotice, /cyclic Git tree SHA/i);
    assert.equal(notice, snapshot.truncationNotice);
  });

  it('caps deep Git trees and oversized tree entry counts cleanly', async () => {
    const commitSha = '2'.repeat(40);
    const blobSha = 'd'.repeat(40);
    const depthCount = 12;
    const treeShas = Array.from({ length: depthCount }, (_, i) =>
      `${(i + 1).toString(16).padStart(40, '0')}`
    );

    const entries: LocalFileEntry[] = [
      ...makeHeadEntries(commitSha),
      makeCommitEntry(commitSha, treeShas[0]),
      makeGitObjectEntry(blobSha, 'blob', new TextEncoder().encode('leaf\n'))
    ];

    for (let i = 0; i < depthCount; i++) {
      const items =
        i < depthCount - 1
          ? [
              { mode: '100644', name: `f${i}.txt`, sha: blobSha },
              { mode: '40000', name: `d${i}`, sha: treeShas[i + 1] }
            ]
          : [{ mode: '100644', name: 'deepest.txt', sha: blobSha }];
      entries.push(makeGitObjectEntry(treeShas[i], 'tree', encodeTreeBody(items)));
    }

    const deepSnap = await connectLocalGitFiles(entries, 'deep-repo', { maxTreeDepth: 4 });
    assert.ok(deepSnap.truncationNotice);
    assert.match(deepSnap.truncationNotice, /tree depth limit \(4\)/i);

    const entryCapSnap = await connectLocalGitFiles(entries, 'entry-cap-repo', { maxTreeEntries: 2 });
    assert.ok(entryCapSnap.truncationNotice);
    assert.match(entryCapSnap.truncationNotice, /tree entry limit \(2\)/i);
  });

  it('caps deep and oversized .git directory picker walks cleanly', async () => {
    // Build a deeply nested .git/d0/d1/.../d10/leaf
    let currentDir = makeMockDirHandle('d10', { 'leaf.txt': makeMockFileHandle('leaf.txt') });
    for (let i = 9; i >= 0; i--) {
      currentDir = makeMockDirHandle(`d${i}`, { [`d${i + 1}`]: currentDir });
    }
    const deepRoot = makeMockDirHandle('repo', {
      '.git': makeMockDirHandle('.git', {
        HEAD: makeMockFileHandle('HEAD', 'ref: refs/heads/main\n'),
        d0: currentDir
      })
    });

    let deepNotice = '';
    const deepEntries = await readDirectoryPickerGitEntries(deepRoot, {
      maxGitWalkDepth: 3,
      onTruncated: (msg) => {
        deepNotice = msg;
      }
    });
    assert.ok(deepEntries.some((e) => e.path === '.git/HEAD'));
    assert.ok(!deepEntries.some((e) => e.path.includes('leaf.txt')));
    assert.match(deepNotice, /walk depth limit \(3\)/i);

    // Build an oversized .git folder with 25 files, capped at 5
    const manyFiles: Record<string, FileSystemHandle> = {};
    for (let i = 0; i < 25; i++) {
      manyFiles[`file-${i}`] = makeMockFileHandle(`file-${i}`);
    }
    const wideRoot = makeMockDirHandle('wide-repo', {
      '.git': makeMockDirHandle('.git', manyFiles)
    });

    let wideNotice = '';
    const wideEntries = await readDirectoryPickerGitEntries(wideRoot, {
      maxGitFiles: 5,
      onTruncated: (msg) => {
        wideNotice = msg;
      }
    });
    assert.equal(wideEntries.length, 5);
    assert.match(wideNotice, /file count limit \(5\)/i);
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
